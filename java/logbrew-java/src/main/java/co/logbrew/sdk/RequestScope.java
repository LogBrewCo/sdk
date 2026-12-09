package co.logbrew.sdk;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The user, visit source, and breadcrumbs of one request or unit of traced work, shared by every thread
 * that runs inside its trace scope.
 */
final class RequestScope {
    private static final int MAX_LOG_MESSAGE = 512;
    private static final int MAX_LOGGER_NAME = 256;
    private static final int MAX_URL = 256;

    private final Deque<Map<String, Object>> breadcrumbs = new ArrayDeque<>();
    private boolean breadcrumbsTruncated;
    private TelemetryContext user;
    private Map<String, String> source = Collections.emptyMap();

    synchronized void user(TelemetryContext value) {
        user = value;
    }

    synchronized TelemetryContext user() {
        return user;
    }

    synchronized void source(Map<String, String> tags) {
        source = tags;
    }

    synchronized Map<String, String> source() {
        return source;
    }

    synchronized void addBreadcrumb(Map<String, Object> breadcrumb) {
        if (breadcrumbs.size() == IssueDiagnostics.MAX_BREADCRUMBS) {
            breadcrumbs.removeFirst();
            breadcrumbsTruncated = true;
        }
        breadcrumbs.addLast(breadcrumb);
    }

    /** Adds this scope's breadcrumbs to an issue that has none of its own. */
    synchronized void attachBreadcrumbs(Map<String, Object> issue) {
        if (breadcrumbs.isEmpty() || issue.containsKey("breadcrumbs")) {
            return;
        }
        issue.put("breadcrumbs", new ArrayList<>(breadcrumbs));
        if (breadcrumbsTruncated) {
            issue.put("breadcrumbsTruncated", Boolean.TRUE);
        }
    }

    /**
     * Records one logger message as a breadcrumb of the active scope. Only the level, logger
     * name, and message template are kept, so logger arguments never reach breadcrumbs.
     */
    static void recordLog(String timestamp, String level, String logger, String template) {
        RequestScope scope = current();
        String message = bounded(template, MAX_LOG_MESSAGE);
        if (scope == null || message.isEmpty()) {
            return;
        }
        try {
            IssueBreadcrumb breadcrumb = IssueBreadcrumb.create(timestamp, "logging")
                .type("debug")
                .level(level)
                .message(message);
            String loggerName = bounded(logger, MAX_LOGGER_NAME);
            if (!loggerName.isEmpty()) {
                Map<String, Object> data = new LinkedHashMap<>();
                data.put("logger", loggerName);
                breadcrumb.data(data);
            }
            scope.addBreadcrumb(breadcrumb.toMap());
        } catch (RuntimeException ignored) {
            // Breadcrumbs are advisory and never change logging behavior.
        }
    }

    /** Returns the scope of the trace active on this thread, or {@code null} outside one. */
    static RequestScope current() {
        LogBrewTrace.Active active = LogBrewTrace.active();
        return active == null ? null : active.scope;
    }

    /**
     * Records one outgoing HTTP call as a breadcrumb of the scope that started it. Callers pass
     * only the URL part their span already records.
     */
    static void recordHttp(RequestScope scope, String timestamp, String method, String url, int statusCode, boolean failed) {
        if (scope == null) {
            return;
        }
        try {
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("method", method);
            String boundedUrl = bounded(url, MAX_URL);
            if (!boundedUrl.isEmpty()) {
                data.put("url", boundedUrl);
            }
            if (statusCode > 0) {
                data.put("status_code", Integer.valueOf(statusCode));
            }
            String level = failed || statusCode >= 500 ? "error" : statusCode >= 400 ? "warning" : "info";
            scope.addBreadcrumb(IssueBreadcrumb.create(timestamp, "http.client")
                .type("http")
                .level(level)
                .data(data)
                .toMap());
        } catch (RuntimeException ignored) {
            // Breadcrumbs are advisory and never change the app's HTTP result.
        }
    }

    private static String bounded(String value, int maximum) {
        if (value == null) {
            return "";
        }
        StringBuilder result = new StringBuilder();
        value.codePoints()
            .limit(maximum)
            .forEach(codePoint -> result.appendCodePoint(Character.isISOControl(codePoint) ? ' ' : codePoint));
        return result.toString().trim();
    }
}
