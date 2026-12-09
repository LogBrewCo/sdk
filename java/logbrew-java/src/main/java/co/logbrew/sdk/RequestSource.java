package co.logbrew.sdk;

import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Where a request came from, with the browser SDK's campaign rules: the {@code utm_source},
 * {@code utm_medium}, and {@code utm_campaign} query values and the host name of an outside
 * {@code Referer}. Nothing else from the URL or the header, and no value over 100 characters.
 */
final class RequestSource {
    private static final int MAX_VALUE = 100;
    private static final String[] CAMPAIGN_KEYS = {"utm_source", "utm_medium", "utm_campaign"};

    private RequestSource() {
    }

    static Map<String, String> tags(String requestHost, String rawQuery, String referer) {
        Map<String, String> tags = new LinkedHashMap<>();
        Map<String, String> query = firstQueryValues(rawQuery);
        for (String key : CAMPAIGN_KEYS) {
            String value = TelemetryValues.boundedOrNull(query.get(key), MAX_VALUE);
            if (value != null) {
                tags.put(key, value);
            }
        }
        String domain = TelemetryValues.boundedOrNull(refererHost(referer), MAX_VALUE);
        if (domain != null && !domain.equals(bareHost(requestHost))) {
            tags.put("referrer_domain", domain);
        }
        return tags.isEmpty() ? Collections.emptyMap() : Collections.unmodifiableMap(tags);
    }

    private static Map<String, String> firstQueryValues(String rawQuery) {
        Map<String, String> values = new LinkedHashMap<>();
        if (rawQuery == null) {
            return values;
        }
        for (String pair : rawQuery.split("&", -1)) {
            int separator = pair.indexOf('=');
            String key = separator < 0 ? pair : pair.substring(0, separator);
            String value = separator < 0 ? "" : pair.substring(separator + 1);
            try {
                values.putIfAbsent(URLDecoder.decode(key, StandardCharsets.UTF_8), URLDecoder.decode(value, StandardCharsets.UTF_8));
            } catch (IllegalArgumentException ignored) {
                // A malformed escape skips only its own pair.
            }
        }
        return values;
    }

    private static String refererHost(String referer) {
        if (referer == null) {
            return null;
        }
        try {
            URI uri = new URI(referer.trim());
            String scheme = uri.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return null;
            }
            return bareHost(uri.getHost());
        } catch (URISyntaxException error) {
            return null;
        }
    }

    private static String bareHost(String host) {
        if (host == null) {
            return null;
        }
        String name = host.startsWith("[") && host.endsWith("]") ? host.substring(1, host.length() - 1) : host;
        return name.toLowerCase(Locale.ROOT);
    }
}
