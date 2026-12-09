package co.logbrew.sdk;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.Callable;

/**
 * Request-local active trace, user, and breadcrumb helpers for Java services.
 *
 * <p>The active trace is stored in a thread-local scope. Apps that hop threads
 * can wrap tasks explicitly instead of relying on global instrumentation.</p>
 */
public final class LogBrewTrace {
    private static final ThreadLocal<Active> CURRENT = new ThreadLocal<>();

    private LogBrewTrace() {
    }

    /**
     * Returns the active LogBrew trace for the current thread, if one exists.
     */
    public static Optional<LogBrewTraceContext> current() {
        return Optional.ofNullable(currentTrace());
    }

    /**
     * Makes a trace context active until the returned scope is closed.
     *
     * <p>A trace activated inside another one shares its user and breadcrumbs.</p>
     */
    public static Scope activate(LogBrewTraceContext context) {
        Active outer = CURRENT.get();
        return activate(context, outer == null ? new RequestScope() : outer.scope);
    }

    static Scope activate(LogBrewTraceContext context, RequestScope scope) {
        return new Scope(new Active(Objects.requireNonNull(context, "context"), scope));
    }

    /**
     * Attaches an opaque user ID to every later event of the active trace scope.
     *
     * <p>Pass an app-owned opaque ID, not an email address or name. Outside an active
     * trace the call does nothing and returns {@code false}, so one request's user never
     * reaches another request's events.</p>
     */
    public static boolean setUser(String id) {
        return setUser(id, "user");
    }

    /**
     * Attaches an opaque {@code user} or {@code anonymous} ID to every later event of the
     * active trace scope, and returns {@code false} outside an active trace.
     */
    public static boolean setUser(String id, String kind) {
        TelemetryContext user = TelemetryContext.builder().subject(id, kind).build();
        Active active = CURRENT.get();
        if (active == null) {
            return false;
        }
        active.scope.user(user);
        return true;
    }

    /**
     * Records where the active request came from, so every later log, issue, span, and metric
     * of the request carries the {@code utm_source}, {@code utm_medium}, {@code utm_campaign},
     * and {@code referrer_domain} tags it has.
     *
     * <p>It reads only those 3 query values of {@code requestUrl} and the host name of the
     * {@code referer} header when that host is not the request's own, and skips values over 100
     * characters. Tags the app sets win. {@link LogBrewServletFilter} calls it for you. It
     * returns {@code false} outside an active trace or when the request has no visit source.</p>
     */
    public static boolean setRequestSource(String requestUrl, String referer) {
        Active active = CURRENT.get();
        if (active == null || requestUrl == null) {
            return false;
        }
        URI url;
        try {
            url = new URI(requestUrl.trim());
        } catch (URISyntaxException error) {
            return false;
        }
        Map<String, String> tags = RequestSource.tags(url.getHost(), url.getRawQuery(), referer);
        if (tags.isEmpty()) {
            return false;
        }
        active.scope.source(tags);
        return true;
    }

    /**
     * Adds one breadcrumb to the active trace scope, and returns {@code false} outside an
     * active trace. Issues of that scope carry its newest 64 breadcrumbs unless they set
     * their own.
     */
    public static boolean addBreadcrumb(IssueBreadcrumb breadcrumb) {
        Map<String, Object> value = Objects.requireNonNull(breadcrumb, "breadcrumb").toMap();
        Active active = CURRENT.get();
        if (active == null) {
            return false;
        }
        active.scope.addBreadcrumb(value);
        return true;
    }

    static Active active() {
        return CURRENT.get();
    }

    private static LogBrewTraceContext currentTrace() {
        Active active = CURRENT.get();
        return active == null ? null : active.trace;
    }

    /**
     * Returns active trace metadata merged with app metadata.
     */
    public static Map<String, Object> metadataWithCurrentTrace(Map<String, ?> metadata) {
        return metadataWithTrace(currentTrace(), metadata);
    }

    /**
     * Returns trace metadata merged with app metadata.
     */
    public static Map<String, Object> metadataWithTrace(LogBrewTraceContext context, Map<String, ?> metadata) {
        Map<String, Object> values = new LinkedHashMap<>();
        Map<String, Object> copiedMetadata = Validation.copyMetadata(metadata);
        if (copiedMetadata != null) {
            values.putAll(copiedMetadata);
        }
        if (context != null) {
            values.putAll(context.metadata());
        }
        return Collections.unmodifiableMap(values);
    }

    /** Returns shared context with the active trace, when one exists. */
    public static TelemetryContext contextWithCurrentTrace(TelemetryContext context) {
        LogBrewTraceContext current = currentTrace();
        return current == null ? context : contextWithTrace(current, context);
    }

    /** Returns shared context with exact trace and span correlation. */
    public static TelemetryContext contextWithTrace(
        LogBrewTraceContext trace,
        TelemetryContext context
    ) {
        return TelemetryContext.withTrace(context, Objects.requireNonNull(trace, "trace"));
    }

    /**
     * Wraps a runnable with the current trace, user, and breadcrumbs so explicit async handoffs keep them.
     */
    public static Runnable wrapCurrent(Runnable runnable) {
        Objects.requireNonNull(runnable, "runnable");
        Active captured = CURRENT.get();
        return () -> {
            Scope scope = captured == null ? Scope.clear() : new Scope(captured);
            try {
                runnable.run();
            } finally {
                scope.close();
            }
        };
    }

    /**
     * Wraps a callable with the current trace, user, and breadcrumbs so explicit async handoffs keep them.
     */
    public static <T> Callable<T> wrapCurrent(Callable<T> callable) {
        Objects.requireNonNull(callable, "callable");
        Active captured = CURRENT.get();
        return () -> {
            Scope scope = captured == null ? Scope.clear() : new Scope(captured);
            try {
                return callable.call();
            } finally {
                scope.close();
            }
        };
    }

    /**
     * Auto-closeable active trace scope.
     */
    public static final class Scope implements AutoCloseable {
        private final Active previous;
        private boolean closed;

        private Scope(Active active) {
            this.previous = CURRENT.get();
            CURRENT.set(active);
        }

        private Scope() {
            this.previous = CURRENT.get();
            CURRENT.remove();
        }

        private static Scope clear() {
            return new Scope();
        }

        @Override
        public void close() {
            if (closed) {
                return;
            }
            if (previous == null) {
                CURRENT.remove();
            } else {
                CURRENT.set(previous);
            }
            closed = true;
        }
    }

    static final class Active {
        final LogBrewTraceContext trace;
        final RequestScope scope;

        private Active(LogBrewTraceContext trace, RequestScope scope) {
            this.trace = trace;
            this.scope = scope;
        }
    }
}
