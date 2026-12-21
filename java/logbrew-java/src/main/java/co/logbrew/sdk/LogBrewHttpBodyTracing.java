package co.logbrew.sdk;

import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Flow;

/** Observes body terminal signals without replacing the app's response or body. */
final class LogBrewHttpBodyTracing {
    @FunctionalInterface
    interface CompletionHandler {
        void finish(HttpResponse<?> response, int statusCode, Throwable error, boolean cancelled);
    }

    private final Object monitor = new Object();
    private final CountDownLatch captureFinished = new CountDownLatch(1);
    private final CompletionHandler handler;
    private boolean bodyStarted;
    private boolean bodyFinished;
    private boolean responseFinished;
    private boolean captured;
    private boolean cancelling;
    private Thread capturingThread;
    private int statusCode;
    private HttpResponse<?> response;
    private Throwable error;

    LogBrewHttpBodyTracing(CompletionHandler handler) {
        this.handler = handler;
    }

    <T> HttpResponse.BodyHandler<T> observe(HttpResponse.BodyHandler<T> downstream) {
        return info -> {
            synchronized (monitor) {
                bodyStarted = true;
                statusCode = info.statusCode();
            }
            return new Subscriber<>(downstream.apply(info));
        };
    }

    void responseComplete(HttpResponse<?> value, Throwable failure) {
        CaptureStep step;
        synchronized (monitor) {
            response = value;
            responseFinished = true;
            if (failure != null && error == null) {
                error = cancelling ? new CancellationException() : failure;
            }
            step = captureStepLocked();
        }
        finishCapture(step);
    }

    private void bodyComplete(Throwable failure) {
        CaptureStep step;
        synchronized (monitor) {
            if (!bodyFinished) {
                bodyFinished = true;
                if (cancelling) {
                    error = new CancellationException();
                } else if (failure != null && error == null) {
                    error = failure;
                }
            }
            step = captureStepLocked();
        }
        finishCapture(step);
    }

    private CaptureStep captureStepLocked() {
        if (captured) {
            return capturingThread == Thread.currentThread() ? CaptureStep.NONE : CaptureStep.WAIT;
        }
        if (!responseFinished || bodyStarted && !bodyFinished && error == null) {
            return CaptureStep.NONE;
        }
        captured = true;
        capturingThread = Thread.currentThread();
        return new CaptureStep(new Completion(response, statusCode, error, cancelling), false);
    }

    private void finishCapture(CaptureStep step) {
        if (step.completion != null) {
            try {
                handler.finish(
                    step.completion.response,
                    step.completion.statusCode,
                    step.completion.error,
                    step.completion.cancelled
                );
            } finally {
                synchronized (monitor) {
                    capturingThread = null;
                }
                captureFinished.countDown();
            }
            return;
        }
        if (step.waitForCapture) {
            awaitCapture();
        }
    }

    private void awaitCapture() {
        boolean interrupted = false;
        try {
            while (true) {
                try {
                    captureFinished.await();
                    return;
                } catch (InterruptedException ignored) {
                    interrupted = true;
                }
            }
        } finally {
            if (interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static final class CaptureStep {
        private static final CaptureStep NONE = new CaptureStep(null, false);
        private static final CaptureStep WAIT = new CaptureStep(null, true);

        private final Completion completion;
        private final boolean waitForCapture;

        private CaptureStep(Completion completion, boolean waitForCapture) {
            this.completion = completion;
            this.waitForCapture = waitForCapture;
        }
    }

    private static final class Completion {
        private final HttpResponse<?> response;
        private final int statusCode;
        private final Throwable error;
        private final boolean cancelled;

        private Completion(HttpResponse<?> response, int statusCode, Throwable error, boolean cancelled) {
            this.response = response;
            this.statusCode = statusCode;
            this.error = error;
            this.cancelled = cancelled;
        }
    }

    private final class Subscriber<T> implements HttpResponse.BodySubscriber<T> {
        private final HttpResponse.BodySubscriber<T> downstream;

        private Subscriber(HttpResponse.BodySubscriber<T> downstream) {
            this.downstream = downstream;
        }

        @Override
        public CompletionStage<T> getBody() {
            return downstream.getBody();
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            try {
                downstream.onSubscribe(new Flow.Subscription() {
                    @Override
                    public void request(long count) {
                        subscription.request(count);
                    }

                    @Override
                    public void cancel() {
                        synchronized (monitor) {
                            if (!bodyFinished) {
                                cancelling = true;
                            }
                        }
                        try {
                            subscription.cancel();
                        } finally {
                            bodyComplete(new CancellationException());
                        }
                    }
                });
            } catch (RuntimeException | Error failure) {
                bodyComplete(failure);
                throw failure;
            }
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            try {
                downstream.onNext(buffers);
            } catch (RuntimeException | Error failure) {
                bodyComplete(failure);
                throw failure;
            }
        }

        @Override
        public void onError(Throwable failure) {
            try {
                bodyComplete(failure);
            } finally {
                downstream.onError(failure);
            }
        }

        @Override
        public void onComplete() {
            try {
                bodyComplete(null);
            } finally {
                downstream.onComplete();
            }
        }
    }
}
