package co.logbrew.sdk;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.Authenticator;
import java.net.CookieHandler;
import java.net.InetSocketAddress;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.Collections;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;

/**
 * Dependency-free test runner for explicit Java HttpClient tracing helpers.
 */
public final class LogBrewHttpClientTracingTest {
    private int testsRun;

    public static void main(String[] args) {
        new LogBrewHttpClientTracingTest().run();
    }

    private void run() {
        testSendInjectsTraceparentAndQueuesSanitizedSpan();
        testSendPreservesOriginalErrorsAndRecordsTypeOnlyFailure();
        testSendAsyncRecordsCompletionSpan();
        testDispatchErrorsAreRethrownAndRecorded();
        testRealHttpCaptureFailurePreservesResults();
        testRequestIssueCarriesRouteTemplateBreadcrumb();
        LogBrewHttpClientStreamingTest.run();
        System.out.println("java http client tracing tests ok (" + testsRun + " tests)");
    }

    private void testSendInjectsTraceparentAndQueuesSanitizedSpan() {
        LogBrewClient client = sampleClient();
        FakeHttpClient httpClient = FakeHttpClient.responding(202);
        LogBrewTraceContext parent = LogBrewTraceContext.fromTraceparent(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
            "a7ad6b7169203330"
        );
        String authHeader = "Author" + "ization";
        String authValue = "Bea" + "rer redacted";
        HttpRequest request = HttpRequest.newBuilder(URI.create(
                "https://api.example.invalid/orders/123?debug=redacted#frag"))
            .header("traceparent", "00-11111111111111111111111111111111-2222222222222222-01")
            .header(authHeader, authValue)
            .GET()
            .build();

        HttpResponse<String> response;
        LogBrewTrace.Scope scope = LogBrewTrace.activate(parent);
        try {
            response = LogBrewHttpClientTracing.send(
                client,
                httpClient,
                request,
                HttpResponse.BodyHandlers.ofString(),
                LogBrewHttpClientTracing.ClientRequest.create()
                    .routeTemplate("https://api.example.invalid/orders/{id}?debug=redacted#frag")
                    .eventIdPrefix("java_http_client_test")
                    .spanId("b7ad6b7169203331")
                    .metadata(Map.of(
                        "component", "checkout",
                        "url", "https://api.example.invalid/orders/123?debug=redacted",
                        "headers", authHeader + ": " + authValue,
                        "payload", "private body"
                    ))
                    .nowSequence(
                        Instant.parse("2026-06-03T10:00:00Z"),
                        Instant.parse("2026-06-03T10:00:00.042Z")
                    )
            );
        } catch (IOException error) {
            throw new AssertionError(error);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new AssertionError(error);
        } finally {
            scope.close();
        }

        assertEquals(202, response.statusCode(), "response status");
        assertTrue(response == httpClient.lastResponse, "original response object returned");
        HttpRequest captured = httpClient.lastRequest;
        assertEquals(parent.traceId(), Traceparent.parse(firstHeader(captured, "traceparent")).traceId(), "trace id");
        assertEquals("b7ad6b7169203331", Traceparent.parse(firstHeader(captured, "traceparent")).parentSpanId(), "span id");
        assertEquals("00", firstHeader(captured, "traceparent").substring(0, 2), "traceparent version");
        assertEquals(authValue, firstHeader(captured, authHeader), "app-owned headers preserved");

        String payload = client.previewJson();
        assertContains(payload, "\"id\": \"java_http_client_test_span_b7ad6b7169203331\"");
        assertContains(payload, "\"type\": \"span\"");
        assertContains(payload, "\"name\": \"http.client:GET /orders/{id}\"");
        assertContains(payload, "\"traceId\": \"" + parent.traceId().toLowerCase(java.util.Locale.ROOT) + "\"");
        assertContains(payload, "\"parentSpanId\": \"" + parent.spanId() + "\"");
        assertContains(payload, "\"spanId\": \"b7ad6b7169203331\"");
        assertContains(payload, "\"status\": \"ok\"");
        assertContains(payload, "\"durationMs\": 42.0");
        assertContains(payload, "\"source\": \"http.client\"");
        assertContains(payload, "\"method\": \"GET\"");
        assertContains(payload, "\"routeTemplate\": \"/orders/{id}\"");
        assertContains(payload, "\"statusCode\": 202");
        assertContains(payload, "\"http.request.method\": \"GET\"");
        assertContains(payload, "\"http.route\": \"/orders/{id}\"");
        assertContains(payload, "\"http.response.status_code\": 202");
        assertContains(payload, "\"component\": \"checkout\"");
        assertNotContains(payload, "api.example.invalid");
        assertNotContains(payload, "debug=redacted");
        assertNotContains(payload, authHeader);
        assertNotContains(payload, authValue);
        assertNotContains(payload, "private body");
        assertNotContains(payload, "11111111111111111111111111111111");
        testsRun++;
    }

    private void testSendPreservesOriginalErrorsAndRecordsTypeOnlyFailure() {
        LogBrewClient client = sampleClient();
        IOException original = new IOException("sensitive connection detail");
        FakeHttpClient httpClient = FakeHttpClient.throwing(original);
        HttpRequest request = HttpRequest.newBuilder(URI.create("https://api.example.invalid/fail?debug=redacted"))
            .GET()
            .build();

        IOException error = expectException(IOException.class, () ->
            LogBrewHttpClientTracing.send(
                client,
                httpClient,
                request,
                HttpResponse.BodyHandlers.discarding(),
                LogBrewHttpClientTracing.ClientRequest.create()
                    .routeTemplate("/fail")
                    .eventIdPrefix("java_http_client_failure")
                    .spanId("b7ad6b7169203332")
                    .nowSequence(
                        Instant.parse("2026-06-03T10:00:01Z"),
                        Instant.parse("2026-06-03T10:00:01.005Z")
                    )
            )
        );

        assertTrue(error == original, "original IO error identity");
        String payload = client.previewJson();
        assertContains(payload, "\"id\": \"java_http_client_failure_span_b7ad6b7169203332\"");
        assertContains(payload, "\"name\": \"http.client:GET /fail\"");
        assertContains(payload, "\"status\": \"error\"");
        assertContains(payload, "\"durationMs\": 5.0");
        assertContains(payload, "\"name\": \"exception\"");
        assertContains(payload, "\"exceptionType\": \"IOException\"");
        assertContains(payload, "\"exceptionEscaped\": true");
        assertNotContains(payload, "sensitive connection detail");
        assertNotContains(payload, "api.example.invalid");
        assertNotContains(payload, "debug=redacted");
        testsRun++;
    }

    private void testSendAsyncRecordsCompletionSpan() {
        LogBrewClient client = sampleClient();
        FakeHttpClient httpClient = FakeHttpClient.responding(503);
        HttpRequest request = HttpRequest.newBuilder(URI.create("https://api.example.invalid/retry"))
            .POST(HttpRequest.BodyPublishers.ofString("payload should not be captured"))
            .build();

        HttpResponse<String> response = LogBrewHttpClientTracing.sendAsync(
            client,
            httpClient,
            request,
            HttpResponse.BodyHandlers.ofString(),
            LogBrewHttpClientTracing.ClientRequest.create()
                .routeTemplate("/retry")
                .eventIdPrefix("java_http_client_async")
                .spanId("b7ad6b7169203333")
                .nowSequence(
                    Instant.parse("2026-06-03T10:00:02Z"),
                    Instant.parse("2026-06-03T10:00:02.011Z")
                )
        ).join();

        assertEquals(503, response.statusCode(), "async response status");
        assertTrue(response == httpClient.lastResponse, "original async response object returned");
        assertEquals("traceparent", httpClient.lastRequest.headers().map().keySet().stream()
            .filter(name -> "traceparent".equalsIgnoreCase(name))
            .findFirst()
            .orElse("missing"), "async traceparent header");

        String payload = client.previewJson();
        assertContains(payload, "\"id\": \"java_http_client_async_span_b7ad6b7169203333\"");
        assertContains(payload, "\"name\": \"http.client:POST /retry\"");
        assertContains(payload, "\"status\": \"error\"");
        assertContains(payload, "\"statusCode\": 503");
        assertContains(payload, "\"durationMs\": 11.0");
        assertNotContains(payload, "payload should not be captured");
        testsRun++;
    }

    private void testRequestIssueCarriesRouteTemplateBreadcrumb() {
        LogBrewClient client = sampleClient();
        HttpRequest request = HttpRequest.newBuilder(URI.create(
                "https://api.example.invalid/orders/order_123?debug=redacted"))
            .GET()
            .build();

        LogBrewTrace.Scope scope = LogBrewTrace.activate(LogBrewTraceContext.generate());
        try {
            LogBrewHttpClientTracing.sendAsync(
                client,
                FakeHttpClient.responding(404),
                request,
                HttpResponse.BodyHandlers.ofString(),
                LogBrewHttpClientTracing.ClientRequest.create().routeTemplate("/orders/{id}")
            ).join();
            client.issue("evt_issue_orders", "2026-06-03T10:00:03Z", IssueAttributes.create("Order load failed", "error"));
        } finally {
            scope.close();
        }

        String payload = client.previewJson();
        assertContains(payload, "\"category\": \"http.client\"");
        assertContains(payload, "\"level\": \"warning\"");
        assertContains(payload, "\"url\": \"/orders/{id}\"");
        assertContains(payload, "\"status_code\": 404");
        assertNotContains(payload, "order_123");
        assertNotContains(payload, "api.example.invalid");
        assertNotContains(payload, "debug=redacted");
        testsRun++;
    }

    private void testDispatchErrorsAreRethrownAndRecorded() {
        for (boolean async : new boolean[] {false, true}) {
            LogBrewClient client = sampleClient();
            Error original = new Error("private dispatch fixture");
            FakeHttpClient httpClient = FakeHttpClient.failingDispatch(original);
            HttpRequest request = HttpRequest.newBuilder(URI.create("https://api.example.invalid/dispatch")).build();
            LogBrewHttpClientTracing.ClientRequest config = LogBrewHttpClientTracing.ClientRequest.create()
                .routeTemplate("/dispatch");

            Error error = expectException(Error.class, () -> {
                if (async) {
                    LogBrewHttpClientTracing.sendAsync(
                        client, httpClient, request, HttpResponse.BodyHandlers.discarding(), config);
                } else {
                    LogBrewHttpClientTracing.send(
                        client, httpClient, request, HttpResponse.BodyHandlers.discarding(), config);
                }
            });

            assertTrue(error == original, "original dispatch error identity");
            String payload = client.previewJson();
            assertContains(payload, "\"status\": \"error\"");
            assertContains(payload, "\"exceptionType\": \"Error\"");
            assertNotContains(payload, "private dispatch fixture");
        }
        testsRun++;
    }

    private void testRealHttpCaptureFailurePreservesResults() {
        HttpServer server;
        try {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        } catch (IOException error) {
            throw new AssertionError(error);
        }
        AtomicReference<String> propagated = new AtomicReference<>();
        server.createContext("/status", exchange -> {
            propagated.set(exchange.getRequestHeaders().getFirst("traceparent"));
            exchange.sendResponseHeaders(202, -1);
            exchange.close();
        });
        server.start();
        try {
            HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
            HttpRequest request = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + server.getAddress().getPort() + "/status?private=fixture"))
                .timeout(Duration.ofSeconds(2)).build();
            for (boolean async : new boolean[] {false, true}) {
                for (boolean failResponse : new boolean[] {false, true}) {
                    for (boolean failCapture : new boolean[] {false, true}) {
                        LogBrewClient client = sampleClient();
                        AtomicInteger ticks = new AtomicInteger();
                        AtomicInteger captureErrors = new AtomicInteger();
                        IllegalStateException original = new IllegalStateException("private response fixture");
                        HttpResponse.BodyHandler<Void> handler = info -> {
                            if (failResponse) {
                                throw original;
                            }
                            return HttpResponse.BodySubscribers.discarding();
                        };
                        LogBrewHttpClientTracing.ClientRequest config = LogBrewHttpClientTracing.ClientRequest.create()
                            .routeTemplate("https://route.example.invalid?private=/private-route#fragment")
                            .now(() -> {
                                if (ticks.getAndIncrement() > 0 && failCapture) {
                                    throw new IllegalStateException("private clock fixture");
                                }
                                return Instant.now();
                            })
                            .onError(error -> {
                                assertEquals("capture_error", error.code(), "advisory error code");
                                assertNotContains(error.detailMessage(), "private clock fixture");
                                captureErrors.incrementAndGet();
                                throw new IllegalStateException("private advisory fixture");
                            });
                        LogBrewTraceContext parent = LogBrewTraceContext.create(
                            "11111111111111111111111111111111", "2222222222222222");
                        LogBrewTrace.Scope scope = LogBrewTrace.activate(parent);
                        try {
                            HttpResponse<Void> response = async
                                ? LogBrewHttpClientTracing.sendAsync(client, http, request, handler, config)
                                    .get(3, TimeUnit.SECONDS)
                                : LogBrewHttpClientTracing.send(client, http, request, handler, config);
                            assertTrue(!failResponse, "failed body handler must retain its error");
                            assertEquals(202, response.statusCode(), "real HTTP response retained");
                        } catch (Exception error) {
                            assertTrue(failResponse, "successful HTTP request must not fail: " + error);
                            Throwable cause = error;
                            while (cause.getCause() != null && cause != original) {
                                cause = cause.getCause();
                            }
                            assertTrue(cause == original, "original body handler error retained");
                        } finally {
                            assertTrue(LogBrewTrace.current().orElseThrow() == parent, "active parent trace survives");
                            scope.close();
                        }
                        assertEquals(parent.traceId(), Traceparent.parse(propagated.get()).traceId(), "wire trace correlation");
                        assertEquals(failCapture ? 1 : 0, captureErrors.get(), "advisory capture error count");
                        assertEquals(failCapture ? 0 : 1, client.pendingEvents(), "complete telemetry event count");
                        String payload = client.previewJson();
                        if (!failCapture) {
                            Traceparent.Context wire = Traceparent.parse(propagated.get());
                            assertContains(payload, "\"spanId\": \"" + wire.parentSpanId() + "\"");
                            assertContains(payload, "\"parentSpanId\": \"" + parent.spanId() + "\"");
                            assertContains(payload, "\"status\": \"" + (failResponse ? "error" : "ok") + "\"");
                            assertContains(payload, "\"routeTemplate\": \"/\"");
                        }
                        assertNotContains(payload, "private");
                        assertNotContains(payload, "127.0.0.1");
                    }
                }
            }
        } finally {
            server.stop(0);
        }
        assertTrue(LogBrewTrace.current().isEmpty(), "no context leaked after real HTTP requests");
        testsRun++;
    }

    private static String firstHeader(HttpRequest request, String name) {
        return request.headers().firstValue(name).orElseThrow(() ->
            new AssertionError("missing header " + name));
    }

    private static LogBrewClient sampleClient() {
        return LogBrewClient.create("LOGBREW_API_KEY", "logbrew-java", "0.1.0");
    }

    private static <T extends Throwable> T expectException(Class<T> expectedType, ThrowingRunnable callback) {
        try {
            callback.run();
        } catch (Throwable error) {
            if (expectedType.isInstance(error)) {
                return expectedType.cast(error);
            }
            throw new AssertionError("expected " + expectedType.getSimpleName() + " but got " + error, error);
        }
        throw new AssertionError("expected " + expectedType.getSimpleName());
    }

    private static void assertContains(String value, String needle) {
        if (!value.contains(needle)) {
            throw new AssertionError("expected " + value + " to contain " + needle);
        }
    }

    private static void assertNotContains(String value, String needle) {
        if (value.contains(needle)) {
            throw new AssertionError("expected " + value + " to omit " + needle);
        }
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) {
            throw new AssertionError("expected true: " + label);
        }
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (!expected.equals(actual)) {
            throw new AssertionError(label + ": expected " + expected + " but got " + actual);
        }
    }

    private interface ThrowingRunnable {
        void run() throws Exception;
    }

    private static final class FakeHttpClient extends HttpClient {
        private final int statusCode;
        private final IOException error;
        private final Error dispatchError;
        private HttpRequest lastRequest;
        private HttpResponse<?> lastResponse;

        private FakeHttpClient(int statusCode, IOException error, Error dispatchError) {
            this.statusCode = statusCode;
            this.error = error;
            this.dispatchError = dispatchError;
        }

        static FakeHttpClient responding(int statusCode) {
            return new FakeHttpClient(statusCode, null, null);
        }

        static FakeHttpClient throwing(IOException error) {
            return new FakeHttpClient(0, error, null);
        }

        static FakeHttpClient failingDispatch(Error dispatchError) {
            return new FakeHttpClient(0, null, dispatchError);
        }

        @Override
        public Optional<CookieHandler> cookieHandler() {
            return Optional.empty();
        }

        @Override
        public Optional<Duration> connectTimeout() {
            return Optional.empty();
        }

        @Override
        public Redirect followRedirects() {
            return Redirect.NEVER;
        }

        @Override
        public Optional<ProxySelector> proxy() {
            return Optional.empty();
        }

        @Override
        public SSLContext sslContext() {
            return null;
        }

        @Override
        public SSLParameters sslParameters() {
            return null;
        }

        @Override
        public Optional<Authenticator> authenticator() {
            return Optional.empty();
        }

        @Override
        public HttpClient.Version version() {
            return HttpClient.Version.HTTP_1_1;
        }

        @Override
        public Optional<Executor> executor() {
            return Optional.empty();
        }

        @Override
        public <T> HttpResponse<T> send(
            HttpRequest request,
            HttpResponse.BodyHandler<T> responseBodyHandler
        ) throws IOException {
            lastRequest = request;
            if (dispatchError != null) {
                throw dispatchError;
            }
            if (error != null) {
                throw error;
            }
            HttpResponse<T> response = new FakeHttpResponse<>(request, statusCode);
            lastResponse = response;
            return response;
        }

        @Override
        public <T> CompletableFuture<HttpResponse<T>> sendAsync(
            HttpRequest request,
            HttpResponse.BodyHandler<T> responseBodyHandler
        ) {
            lastRequest = request;
            if (dispatchError != null) {
                throw dispatchError;
            }
            if (error != null) {
                CompletableFuture<HttpResponse<T>> future = new CompletableFuture<>();
                future.completeExceptionally(error);
                return future;
            }
            HttpResponse<T> response = new FakeHttpResponse<>(request, statusCode);
            lastResponse = response;
            return CompletableFuture.completedFuture(response);
        }

        @Override
        public <T> CompletableFuture<HttpResponse<T>> sendAsync(
            HttpRequest request,
            HttpResponse.BodyHandler<T> responseBodyHandler,
            HttpResponse.PushPromiseHandler<T> pushPromiseHandler
        ) {
            return sendAsync(request, responseBodyHandler);
        }
    }

    private static final class FakeHttpResponse<T> implements HttpResponse<T> {
        private final HttpRequest request;
        private final int statusCode;

        private FakeHttpResponse(HttpRequest request, int statusCode) {
            this.request = request;
            this.statusCode = statusCode;
        }

        @Override
        public int statusCode() {
            return statusCode;
        }

        @Override
        public HttpRequest request() {
            return request;
        }

        @Override
        public Optional<HttpResponse<T>> previousResponse() {
            return Optional.empty();
        }

        @Override
        public T body() {
            throw new UnsupportedOperationException("the fake client does not run body handlers, so it has no body");
        }

        @Override
        public HttpHeaders headers() {
            return HttpHeaders.of(Collections.emptyMap(), (name, value) -> true);
        }

        @Override
        public URI uri() {
            return request.uri();
        }

        @Override
        public HttpClient.Version version() {
            return HttpClient.Version.HTTP_1_1;
        }

        @Override
        public Optional<SSLSession> sslSession() {
            return Optional.empty();
        }
    }
}
