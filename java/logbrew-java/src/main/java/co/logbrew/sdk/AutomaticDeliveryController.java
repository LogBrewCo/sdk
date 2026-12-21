package co.logbrew.sdk;

import java.util.Objects;
import java.util.function.BooleanSupplier;

/** Owns the single lazy scheduler for an automatic client. */
final class AutomaticDeliveryController implements LogBrewClient.DeliveryObserver {
    private static final long PAUSE_PROBE_MAX_DELAY_MILLIS = 300_000L;
    private final LogBrewClient client;
    private final Transport transport;
    private final AutomaticDeliveryOptions options;
    private final AutomaticDeliveryScheduler.Factory schedulerFactory;
    private final AutomaticDeliveryScheduler.Jitter jitter;
    private final BooleanSupplier processOwnership;
    private AutomaticDeliveryScheduler.Scheduler scheduler;
    private Wake wake = Wake.NONE;
    private LogBrewClient.DeliverySession retrySession;
    private long generation;
    private boolean stopping;
    private int activeOperations;
    private boolean wakeCoalesced;
    private int retryAttempts;
    private DeliveryHealth.Activity activity = DeliveryHealth.Activity.IDLE;
    private DeliveryHealth.Outcome lastOutcome = DeliveryHealth.Outcome.NONE;
    private DeliveryHealth.PauseReason pauseReason = DeliveryHealth.PauseReason.NONE;
    private DeliveryHealth.DropReason lastDropReason = DeliveryHealth.DropReason.NONE;
    private long automaticAttempts;
    private long transportAttempts;
    private long acceptedBatches;
    private long acceptedEvents;
    private int consecutiveFailures;
    private long acceptedServerRetryHints;
    private long rejectedServerRetryHints;

    AutomaticDeliveryController(
        LogBrewClient client,
        Transport transport,
        AutomaticDeliveryOptions options
    ) {
        this(
            client,
            transport,
            options,
            AutomaticDeliveryScheduler::createDefault,
            AutomaticDeliveryScheduler::selectJitter,
            currentProcessOwnership()
        );
    }

    AutomaticDeliveryController(
        LogBrewClient client,
        Transport transport,
        AutomaticDeliveryOptions options,
        AutomaticDeliveryScheduler.Factory schedulerFactory,
        AutomaticDeliveryScheduler.Jitter jitter,
        BooleanSupplier processOwnership
    ) {
        this.client = Objects.requireNonNull(client, "client");
        this.transport = Objects.requireNonNull(transport, "transport");
        this.options = Objects.requireNonNull(options, "options");
        this.schedulerFactory = Objects.requireNonNull(schedulerFactory, "schedulerFactory");
        this.jitter = Objects.requireNonNull(jitter, "jitter");
        this.processOwnership = Objects.requireNonNull(processOwnership, "processOwnership");
    }

    void onQueueChanged(int queuedEvents) {
        synchronized (this) {
            if (!ownsProcessLocked() || stopping || isPausedLocked() || queuedEvents <= 0) {
                return;
            }
            if (activeOperations > 0) {
                wakeCoalesced = true;
                return;
            }
            if (retrySession != null && wake.pending()) {
                wakeCoalesced = true;
                return;
            }
            long delayMillis = queuedEvents >= options.queueThreshold()
                ? 0L
                : options.flushIntervalMillis();
            if (wake.pending() && delayMillis > 0L) {
                return;
            }
            scheduleSafelyLocked(delayMillis, DeliveryHealth.Activity.SCHEDULED, DeliveryHealth.RetryDelaySource.NONE);
        }
    }

    void onDropped(String reason) {
        synchronized (this) {
            lastDropReason = "event_too_large".equals(reason)
                ? DeliveryHealth.DropReason.EVENT_TOO_LARGE
                : DeliveryHealth.DropReason.QUEUE_OVERFLOW;
            lastOutcome = DeliveryHealth.Outcome.DROPPED;
        }
    }

    void onQueueCleared() {
        synchronized (this) {
            generation++;
            cancelWakeLocked();
            retrySession = null;
            retryAttempts = 0;
            wakeCoalesced = false;
            if (!isPausedLocked()) {
                activity = DeliveryHealth.Activity.IDLE;
            }
        }
    }

    void resume() {
        synchronized (this) {
            requireOwnedProcessLocked();
            if (stopping) {
                throw new SdkException("shutdown_error", "client is shutting down");
            }
            pauseReason = DeliveryHealth.PauseReason.NONE;
            consecutiveFailures = 0;
            retryAttempts = 0;
            generation++;
            cancelWakeLocked();
            activity = DeliveryHealth.Activity.IDLE;
        }
        int queuedEvents = client.pendingEvents();
        synchronized (this) {
            requireOwnedProcessLocked();
            if (stopping || isPausedLocked()) {
                return;
            }
            if (queuedEvents > 0) {
                scheduleSafelyLocked(0L, DeliveryHealth.Activity.SCHEDULED, DeliveryHealth.RetryDelaySource.NONE);
            }
        }
    }

    State snapshot() {
        synchronized (this) {
            ownsProcessLocked();
            return new State(
                activity,
                lastOutcome,
                pauseReason,
                lastDropReason,
                wake.source,
                stopping,
                activeOperations > 0,
                wakeCoalesced,
                automaticAttempts,
                transportAttempts,
                acceptedBatches,
                acceptedEvents,
                consecutiveFailures,
                wake.delayMillis,
                acceptedServerRetryHints,
                rejectedServerRetryHints
            );
        }
    }

    TransportResponse shutdown() {
        return shutdown(transport);
    }

    TransportResponse flush(Transport explicitTransport) {
        AutomaticDeliveryTransport observed = new AutomaticDeliveryTransport(explicitTransport);
        LogBrewClient.DeliverySession session;
        final long operationGeneration;
        client.rejectDeliveryReentrancy();
        synchronized (this) {
            requireOwnedProcessLocked();
            if (stopping) {
                throw new SdkException("shutdown_error", "client is shutting down");
            }
            generation++;
            cancelWakeLocked();
            beginOperationLocked();
            activity = DeliveryHealth.Activity.IN_FLIGHT;
            wakeCoalesced = false;
            automaticAttempts = saturatedAdd(automaticAttempts, 1L);
            session = retrySession;
            operationGeneration = generation;
        }

        boolean completedCurrent = false;
        try {
            if (session == null) {
                session = client.beginAutomaticDelivery();
                synchronized (this) {
                    if (retrySession == null) {
                        retrySession = session;
                    }
                    session = retrySession;
                }
            }
            TransportResponse response = client.deliverAutomatically(observed, false, session, this);
            synchronized (this) {
                if (operationGeneration == generation && !stopping) {
                    generation++;
                    cancelWakeLocked();
                    recordCompletedLocked(response);
                    retrySession = null;
                    retryAttempts = 0;
                    pauseReason = DeliveryHealth.PauseReason.NONE;
                    completedCurrent = true;
                }
            }
            return response;
        } catch (RuntimeException error) {
            synchronized (this) {
                if (stopping) {
                    recordOverlappedFailureLocked(observed.failureKind());
                } else if (operationGeneration == generation) {
                    handleFailureLocked(observed);
                }
            }
            throw stableDeliveryFailure(error);
        } finally {
            int queuedEvents = client.pendingEvents();
            synchronized (this) {
                transportAttempts = saturatedAdd(transportAttempts, observed.attempts());
                endOperationLocked();
                if (completedCurrent && !stopping && !isPausedLocked() && queuedEvents > 0) {
                    scheduleSafelyLocked(
                        queuedEvents >= options.queueThreshold() ? 0L : options.flushIntervalMillis(),
                        DeliveryHealth.Activity.SCHEDULED,
                        DeliveryHealth.RetryDelaySource.NONE
                    );
                } else if (completedCurrent && !stopping) {
                    activity = DeliveryHealth.Activity.IDLE;
                }
            }
        }
    }

    TransportResponse shutdown(Transport shutdownTransport) {
        AutomaticDeliveryScheduler.Scheduler current;
        AutomaticDeliveryTransport observed = new AutomaticDeliveryTransport(shutdownTransport);
        client.rejectDeliveryReentrancy();
        synchronized (this) {
            requireOwnedProcessLocked();
            stopping = true;
            generation++;
            cancelWakeLocked();
            activity = DeliveryHealth.Activity.IN_FLIGHT;
            beginOperationLocked();
            wakeCoalesced = false;
            current = scheduler;
            automaticAttempts = saturatedAdd(automaticAttempts, 1L);
        }
        stopSchedulerNow(current);
        boolean completed = false;
        try {
            TransportResponse response = client.deliverAutomatically(observed, true, null, this);
            synchronized (this) {
                recordCompletedLocked(response);
                retrySession = null;
                activity = DeliveryHealth.Activity.IDLE;
                pauseReason = DeliveryHealth.PauseReason.NONE;
            }
            completed = true;
            return response;
        } catch (RuntimeException error) {
            synchronized (this) {
                recordTerminalLocked(observed.failureKind());
            }
            throw stableDeliveryFailure(error);
        } finally {
            synchronized (this) {
                transportAttempts = saturatedAdd(transportAttempts, observed.attempts());
                endOperationLocked();
                if (!completed) {
                    stopping = false;
                    scheduler = null;
                }
            }
            if (completed) {
                stopScheduler(current);
            }
        }
    }

    @Override
    public void onBatchAccepted(int eventCount, int attempts) {
        synchronized (this) {
            acceptedBatches = saturatedAdd(acceptedBatches, 1L);
            acceptedEvents = saturatedAdd(acceptedEvents, eventCount);
        }
    }

    private void runScheduled(long scheduledGeneration) {
        AutomaticDeliveryTransport observed = new AutomaticDeliveryTransport(transport);
        LogBrewClient.DeliverySession session;
        boolean needsSession;
        final long operationGeneration;
        synchronized (this) {
            if (!ownsProcessLocked() || stopping || scheduledGeneration != generation) {
                return;
            }
            wake = Wake.NONE;
            beginOperationLocked();
            activity = DeliveryHealth.Activity.IN_FLIGHT;
            automaticAttempts = saturatedAdd(automaticAttempts, 1L);
            needsSession = retrySession == null;
            session = retrySession;
            operationGeneration = generation;
        }
        boolean succeeded = false;
        try {
            if (needsSession) {
                LogBrewClient.DeliverySession created = client.beginAutomaticDelivery();
                synchronized (this) {
                    if (operationGeneration != generation || stopping) {
                        return;
                    }
                    if (retrySession == null) {
                        retrySession = created;
                    }
                    session = retrySession;
                }
            }
            TransportResponse response = client.deliverAutomatically(observed, false, session, this);
            synchronized (this) {
                if (operationGeneration == generation && !stopping) {
                    recordCompletedLocked(response);
                    retrySession = null;
                    retryAttempts = 0;
                    pauseReason = DeliveryHealth.PauseReason.NONE;
                    succeeded = true;
                }
            }
        } catch (RuntimeException error) {
            synchronized (this) {
                if (stopping) {
                    recordOverlappedFailureLocked(observed.failureKind());
                } else if (operationGeneration == generation) {
                    handleFailureLocked(observed);
                }
            }
        } finally {
            int queuedEvents = client.pendingEvents();
            synchronized (this) {
                transportAttempts = saturatedAdd(transportAttempts, observed.attempts());
                endOperationLocked();
                if (succeeded && !stopping && !isPausedLocked() && queuedEvents > 0) {
                    long delayMillis = wakeCoalesced || queuedEvents >= options.queueThreshold()
                        ? 0L
                        : options.flushIntervalMillis();
                    wakeCoalesced = false;
                    scheduleSafelyLocked(delayMillis, DeliveryHealth.Activity.SCHEDULED, DeliveryHealth.RetryDelaySource.NONE);
                } else if (succeeded && !stopping) {
                    wakeCoalesced = false;
                    activity = DeliveryHealth.Activity.IDLE;
                }
                if (activeOperations > 0) {
                    activity = DeliveryHealth.Activity.IN_FLIGHT;
                }
            }
        }
    }

    private void handleFailureLocked(AutomaticDeliveryTransport observed) {
        AutomaticDeliveryTransport.FailureKind failureKind = observed.failureKind();
        RetryAfterDirective retryAfterDirective = observed.retryAfterDirective();
        consecutiveFailures = saturatedIncrement(consecutiveFailures);
        if (failureKind == AutomaticDeliveryTransport.FailureKind.RATE_LIMITED) {
            scheduleRateLimitWaitLocked(retryAfterDirective);
            return;
        }
        if (failureKind == AutomaticDeliveryTransport.FailureKind.RETRYABLE
            && retryAttempts < options.maxRetryAttempts()) {
            retryAttempts++;
            lastOutcome = DeliveryHealth.Outcome.RETRYABLE_FAILURE;
            pauseReason = DeliveryHealth.PauseReason.NONE;
            long clientDelayMillis = retryDelayLocked(retryAttempts);
            long delayMillis = clientDelayMillis;
            DeliveryHealth.RetryDelaySource source = DeliveryHealth.RetryDelaySource.CLIENT;
            if (retryAfterDirective.outcome() == RetryAfterDirective.Outcome.ACCEPTED) {
                acceptedServerRetryHints = saturatedAdd(acceptedServerRetryHints, 1L);
                long serverDelayMillis = Math.min(
                    retryAfterDirective.delayMillis(),
                    options.maxRetryDelayMillis()
                );
                if (serverDelayMillis >= clientDelayMillis) {
                    delayMillis = serverDelayMillis;
                    source = DeliveryHealth.RetryDelaySource.SERVER;
                }
            } else if (retryAfterDirective.outcome() == RetryAfterDirective.Outcome.REJECTED) {
                rejectedServerRetryHints = saturatedAdd(rejectedServerRetryHints, 1L);
            }
            scheduleSafelyLocked(delayMillis, DeliveryHealth.Activity.RETRYING, source);
            return;
        }
        pauseTerminalLocked(failureKind);
        if (observed.ingestFailed()) {
            schedulePauseProbeLocked();
        }
    }

    /** Resends the paused batch later, so delivery resumes on its own once ingest accepts it again. */
    private void schedulePauseProbeLocked() {
        long delayMillis = pauseProbeDelayMillis(options.maxRetryDelayMillis(), consecutiveFailures, jitter);
        scheduleSafelyLocked(delayMillis, DeliveryHealth.Activity.PAUSED, DeliveryHealth.RetryDelaySource.CLIENT);
    }

    /**
     * Doubles from the max retry delay with each consecutive failure, up to 5 minutes or the max retry
     * delay when it is longer, then keeps half to all of that ceiling as jitter.
     */
    static long pauseProbeDelayMillis(
        long maxRetryDelayMillis,
        int failures,
        AutomaticDeliveryScheduler.Jitter jitter
    ) {
        long maximum = Math.max(maxRetryDelayMillis, PAUSE_PROBE_MAX_DELAY_MILLIS);
        long ceiling = maxRetryDelayMillis;
        for (int failure = 1; failure < failures && ceiling < maximum; failure++) {
            ceiling = Math.min(ceiling * 2L, maximum);
        }
        return equalJitter(ceiling, jitter);
    }

    /** Waits out a rate limit, then resends the same frozen batch without an application call. */
    private void scheduleRateLimitWaitLocked(RetryAfterDirective retryAfterDirective) {
        boolean server = retryAfterDirective.outcome() == RetryAfterDirective.Outcome.ACCEPTED;
        long maximum = AutomaticDeliveryOptions.MAX_SCHEDULE_DELAY.toMillis();
        long delayMillis = server ? retryAfterDirective.delayMillis() : retryDelayLocked(consecutiveFailures);
        delayMillis = Math.min(Math.max(delayMillis, 1_000L), maximum);
        long jittered = jitter.select(delayMillis, delayMillis + delayMillis / 10L);
        if (server) {
            acceptedServerRetryHints = saturatedAdd(acceptedServerRetryHints, 1L);
        }
        lastOutcome = DeliveryHealth.Outcome.RETRYABLE_FAILURE;
        pauseReason = DeliveryHealth.PauseReason.NONE;
        scheduleSafelyLocked(
            Math.min(Math.max(jittered, delayMillis), maximum),
            DeliveryHealth.Activity.RETRYING,
            server ? DeliveryHealth.RetryDelaySource.SERVER : DeliveryHealth.RetryDelaySource.CLIENT
        );
    }

    private void recordTerminalLocked(AutomaticDeliveryTransport.FailureKind failureKind) {
        consecutiveFailures = saturatedIncrement(consecutiveFailures);
        pauseTerminalLocked(failureKind);
    }

    private void recordOverlappedFailureLocked(AutomaticDeliveryTransport.FailureKind failureKind) {
        consecutiveFailures = saturatedIncrement(consecutiveFailures);
        lastOutcome = failureKind == AutomaticDeliveryTransport.FailureKind.RETRYABLE
            ? DeliveryHealth.Outcome.RETRYABLE_FAILURE
            : DeliveryHealth.Outcome.TERMINAL_FAILURE;
        activity = DeliveryHealth.Activity.IN_FLIGHT;
    }

    private void pauseTerminalLocked(AutomaticDeliveryTransport.FailureKind failureKind) {
        lastOutcome = DeliveryHealth.Outcome.TERMINAL_FAILURE;
        if (failureKind == AutomaticDeliveryTransport.FailureKind.AUTHENTICATION) {
            pauseReason = DeliveryHealth.PauseReason.AUTHENTICATION;
        } else if (failureKind == AutomaticDeliveryTransport.FailureKind.QUOTA
            || failureKind == AutomaticDeliveryTransport.FailureKind.RATE_LIMITED) {
            pauseReason = DeliveryHealth.PauseReason.QUOTA;
        } else if (failureKind == AutomaticDeliveryTransport.FailureKind.RETRYABLE) {
            pauseReason = DeliveryHealth.PauseReason.RETRY_EXHAUSTED;
        } else {
            pauseReason = DeliveryHealth.PauseReason.NON_RETRYABLE;
        }
        activity = DeliveryHealth.Activity.PAUSED;
        wakeCoalesced = false;
        cancelWakeLocked();
    }

    private void recordCompletedLocked(TransportResponse response) {
        if (response.acceptedEvents() > 0) {
            lastOutcome = DeliveryHealth.Outcome.ACCEPTED;
        } else {
            lastOutcome = DeliveryHealth.Outcome.EMPTY;
        }
        consecutiveFailures = 0;
    }

    private long retryDelayLocked(int attempts) {
        long cap = options.initialRetryDelayMillis();
        for (int attempt = 1; attempt < attempts; attempt++) {
            if (cap >= options.maxRetryDelayMillis() / 2L) {
                cap = options.maxRetryDelayMillis();
                break;
            }
            cap *= 2L;
        }
        return equalJitter(Math.min(cap, options.maxRetryDelayMillis()), jitter);
    }

    private static long equalJitter(long cap, AutomaticDeliveryScheduler.Jitter jitter) {
        long minimum = (cap / 2L) + (cap % 2L);
        long selected = jitter.select(minimum, cap);
        return selected < minimum || selected > cap ? cap : selected;
    }

    private void scheduleSafelyLocked(
        long delayMillis,
        DeliveryHealth.Activity scheduledActivity,
        DeliveryHealth.RetryDelaySource source
    ) {
        try {
            cancelWakeLocked();
            long scheduledGeneration = ++generation;
            wake = Wake.scheduled(
                schedulerLocked().schedule(() -> runScheduled(scheduledGeneration), delayMillis),
                delayMillis,
                source
            );
            activity = scheduledActivity;
        } catch (RuntimeException error) {
            recordTerminalLocked(AutomaticDeliveryTransport.FailureKind.NON_RETRYABLE);
        }
    }

    private AutomaticDeliveryScheduler.Scheduler schedulerLocked() {
        if (scheduler == null) {
            scheduler = schedulerFactory.create();
            if (scheduler == null) {
                throw new SdkException("automatic_delivery_error", "scheduler factory returned no scheduler");
            }
        }
        return scheduler;
    }

    private void cancelWakeLocked() {
        wake.cancel();
        wake = Wake.NONE;
    }

    private boolean ownsProcessLocked() {
        if (processOwnership.getAsBoolean()) {
            return true;
        }
        generation++;
        cancelWakeLocked();
        retrySession = null;
        pauseReason = DeliveryHealth.PauseReason.PROCESS_OWNERSHIP;
        lastOutcome = DeliveryHealth.Outcome.TERMINAL_FAILURE;
        activity = DeliveryHealth.Activity.PAUSED;
        return false;
    }

    private void requireOwnedProcessLocked() {
        if (!ownsProcessLocked()) {
            throw new SdkException(
                "process_ownership_error",
                "automatic delivery belongs to a different process"
            );
        }
    }

    private boolean isPausedLocked() {
        return pauseReason != DeliveryHealth.PauseReason.NONE;
    }

    private void beginOperationLocked() {
        if (activeOperations < Integer.MAX_VALUE) {
            activeOperations++;
        }
    }

    private void endOperationLocked() {
        if (activeOperations > 0) {
            activeOperations--;
        }
    }

    private static void stopScheduler(AutomaticDeliveryScheduler.Scheduler current) {
        if (current == null) {
            return;
        }
        try {
            current.shutdown();
            if (!current.awaitTermination(5_000L)) {
                current.shutdownNow();
                current.awaitTermination(5_000L);
            }
        } catch (InterruptedException error) {
            stopSchedulerNow(current);
            Thread.currentThread().interrupt();
        } catch (RuntimeException error) {
            stopSchedulerNow(current);
        }
    }

    private static void stopSchedulerNow(AutomaticDeliveryScheduler.Scheduler current) {
        try {
            current.shutdownNow();
        } catch (RuntimeException ignored) {
            // A completed shutdown remains authoritative even if scheduler teardown fails.
        }
    }

    private static long saturatedAdd(long left, long right) {
        return right > Long.MAX_VALUE - left ? Long.MAX_VALUE : left + right;
    }

    private static int saturatedIncrement(int value) {
        return value == Integer.MAX_VALUE ? value : value + 1;
    }

    private static BooleanSupplier currentProcessOwnership() {
        ProcessHandle owner = ProcessHandle.current();
        return () -> ProcessHandle.current().equals(owner);
    }

    private static SdkException stableDeliveryFailure(RuntimeException error) {
        if (error instanceof SdkException) {
            return (SdkException) error;
        }
        return new SdkException("transport_error", "automatic transport callback failed");
    }

    /** The one pending wake; its delay and delay source end when it fires or is cancelled. */
    private static final class Wake {
        static final Wake NONE = new Wake(null, 0L, DeliveryHealth.RetryDelaySource.NONE);

        final AutomaticDeliveryScheduler.ScheduledTask task;
        final long delayMillis;
        final DeliveryHealth.RetryDelaySource source;

        private Wake(
            AutomaticDeliveryScheduler.ScheduledTask task,
            long delayMillis,
            DeliveryHealth.RetryDelaySource source
        ) {
            this.task = task;
            this.delayMillis = delayMillis;
            this.source = source;
        }

        static Wake scheduled(
            AutomaticDeliveryScheduler.ScheduledTask task,
            long delayMillis,
            DeliveryHealth.RetryDelaySource source
        ) {
            return new Wake(Objects.requireNonNull(task, "task"), delayMillis, source);
        }

        boolean pending() {
            return task != null && !task.isDone();
        }

        void cancel() {
            if (task != null) {
                task.cancel();
            }
        }
    }

    static final class State {
        final DeliveryHealth.Activity activity;
        final DeliveryHealth.Outcome lastOutcome;
        final DeliveryHealth.PauseReason pauseReason;
        final DeliveryHealth.DropReason lastDropReason;
        final DeliveryHealth.RetryDelaySource retryDelaySource;
        final boolean stopping;
        final boolean inFlight;
        final boolean wakeCoalesced;
        final long automaticAttempts;
        final long transportAttempts;
        final long acceptedBatches;
        final long acceptedEvents;
        final int consecutiveFailures;
        final long scheduledDelayMillis;
        final long acceptedServerRetryHints;
        final long rejectedServerRetryHints;

        State(
            DeliveryHealth.Activity activity,
            DeliveryHealth.Outcome lastOutcome,
            DeliveryHealth.PauseReason pauseReason,
            DeliveryHealth.DropReason lastDropReason,
            DeliveryHealth.RetryDelaySource retryDelaySource,
            boolean stopping,
            boolean inFlight,
            boolean wakeCoalesced,
            long automaticAttempts,
            long transportAttempts,
            long acceptedBatches,
            long acceptedEvents,
            int consecutiveFailures,
            long scheduledDelayMillis,
            long acceptedServerRetryHints,
            long rejectedServerRetryHints
        ) {
            this.activity = activity;
            this.lastOutcome = lastOutcome;
            this.pauseReason = pauseReason;
            this.lastDropReason = lastDropReason;
            this.retryDelaySource = retryDelaySource;
            this.stopping = stopping;
            this.inFlight = inFlight;
            this.wakeCoalesced = wakeCoalesced;
            this.automaticAttempts = automaticAttempts;
            this.transportAttempts = transportAttempts;
            this.acceptedBatches = acceptedBatches;
            this.acceptedEvents = acceptedEvents;
            this.consecutiveFailures = consecutiveFailures;
            this.scheduledDelayMillis = scheduledDelayMillis;
            this.acceptedServerRetryHints = acceptedServerRetryHints;
            this.rejectedServerRetryHints = rejectedServerRetryHints;
        }

        static State manual() {
            return new State(
                DeliveryHealth.Activity.IDLE,
                DeliveryHealth.Outcome.NONE,
                DeliveryHealth.PauseReason.NONE,
                DeliveryHealth.DropReason.NONE,
                DeliveryHealth.RetryDelaySource.NONE,
                false,
                false,
                false,
                0L,
                0L,
                0L,
                0L,
                0,
                0L,
                0L,
                0L
            );
        }
    }

}
