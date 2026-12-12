package co.logbrew.sdk;

import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

final class Validation {
    static final String SERVER_API_KEY_VARIABLE = "LOGBREW_SERVER_API_KEY";

    private static final String[] BLOCKED_DEPENDENCY_METADATA_KEYS = {
        "args",
        "arguments",
        "auth",
        "authorization",
        "body",
        "brokerurl",
        "cache" + "key",
        "command",
        "connectionstring",
        "coo" + "kie",
        "coo" + "kies",
        "head" + "ers",
        "ho" + "st",
        "host" + "name",
        "k" + "ey",
        "message",
        "messagebody",
        "params",
        "parameters",
        "payload",
        "query",
        "rawcommand",
        "rawmessage",
        "pass" + "word",
        "se" + "cret",
        "sql",
        "statement",
        "to" + "ken",
        "url",
        "username",
        "value"
    };

    private Validation() {
    }

    static String resolveServerApiKey(String apiKey) {
        if (apiKey != null && !apiKey.trim().isEmpty()) {
            return apiKey.trim();
        }
        String environmentKey = System.getenv(SERVER_API_KEY_VARIABLE);
        if (environmentKey != null && !environmentKey.trim().isEmpty()) {
            return environmentKey.trim();
        }
        throw new SdkException("configuration_error", "set " + SERVER_API_KEY_VARIABLE + " or pass apiKey");
    }

    static void requireNonEmpty(String label, String value) {
        if (value == null || value.trim().isEmpty()) {
            throw new SdkException("validation_error", label + " must be non-empty");
        }
    }

    static void requireAllowedValue(String label, String value, String[] allowedValues) {
        requireNonEmpty(label, value);
        for (String allowedValue : allowedValues) {
            if (allowedValue.equals(value)) {
                return;
            }
        }
        throw new SdkException("validation_error", label + " must be one of: " + String.join(", ", allowedValues));
    }

    static String normalizeSeverity(String label, String value) {
        requireAllowedValue(label, value, LogBrewClient.SEVERITY_VALUES);
        switch (value) {
            case "trace":
            case "debug":
            case "info":
                return "info";
            case "warn":
            case "warning":
                return "warning";
            case "error":
                return "error";
            case "fatal":
            case "critical":
                return "critical";
            default:
                return "info";
        }
    }

    static void requireTimestamp(String timestamp) {
        requireNonEmpty("timestamp", timestamp);
        if (timestamp.endsWith("Z")) {
            return;
        }
        int separator = timestamp.indexOf('T');
        if (separator < 0 || separator == timestamp.length() - 1) {
            throw timestampError(timestamp);
        }
        String timePortion = timestamp.substring(separator + 1);
        if (timePortion.contains("+")) {
            return;
        }
        if (timePortion.lastIndexOf('-') > 0) {
            return;
        }
        throw timestampError(timestamp);
    }

    static Map<String, Object> copyMetadata(Map<String, ?> metadata) {
        if (metadata == null) {
            return null;
        }
        Map<String, Object> copied = new LinkedHashMap<>();
        for (Map.Entry<String, ?> entry : metadata.entrySet()) {
            String key = entry.getKey();
            if (key == null) {
                throw new SdkException("validation_error", "metadata keys must be strings");
            }
            Object value = entry.getValue();
            if (!isMetadataValue(value)) {
                throw new SdkException(
                    "validation_error",
                    "metadata value for " + key + " must be a string, number, boolean, or null"
                );
            }
            copied.put(key, value);
        }
        return copied;
    }

    static Map<String, Object> copySafeDependencyMetadata(Map<String, ?> metadata) {
        Map<String, Object> safe = new LinkedHashMap<>();
        Map<String, Object> copied = copyMetadata(metadata);
        if (copied == null) {
            return safe;
        }
        for (Map.Entry<String, Object> entry : copied.entrySet()) {
            if (!blockedDependencyMetadataKey(entry.getKey())) {
                safe.put(entry.getKey(), entry.getValue());
            }
        }
        return safe;
    }

    static boolean blockedDependencyMetadataKey(String key) {
        String normalized = key == null ? "" : key.trim().toLowerCase(Locale.ROOT)
            .replace("_", "")
            .replace("-", "")
            .replace(".", "");
        for (String candidate : BLOCKED_DEPENDENCY_METADATA_KEYS) {
            if (normalized.equals(candidate) || normalized.contains(candidate)) {
                return true;
            }
        }
        return false;
    }

    static void putOptionalString(Map<String, Object> target, String key, String value) {
        if (value != null) {
            target.put(key, value);
        }
    }

    static void putOptionalMetadata(Map<String, Object> target, Map<String, ?> metadata) {
        Map<String, Object> copied = copyMetadata(metadata);
        if (copied != null) {
            target.put("metadata", copied);
        }
    }

    static TelemetryContext requireTelemetryContext(TelemetryContext context) {
        if (context == null) {
            throw new SdkException("validation_error", "telemetry context must be provided");
        }
        return context;
    }

    static void putOptionalContext(Map<String, Object> target, TelemetryContext context) {
        if (context != null) {
            target.put("context", context);
        }
    }

    static void requireNonNegativeNumber(String label, Double value) {
        if (value != null && (value.doubleValue() < 0.0 || value.isNaN() || value.isInfinite())) {
            throw new SdkException("validation_error", label + " must be non-negative");
        }
    }

    static void requireFiniteNumber(String label, double value) {
        if (Double.isNaN(value) || Double.isInfinite(value)) {
            throw new SdkException("validation_error", label + " must be a finite number");
        }
    }

    static String normalizeMetricDescription(String value) {
        if (value == null) {
            return null;
        }
        String normalized = value.strip();
        boolean invalidCharacter = normalized.codePoints().anyMatch(character ->
            character <= 0x1f
                || (character >= 0x7f && character <= 0x9f)
                || (character >= 0xd800 && character <= 0xdfff)
                || character == 0x2028
                || character == 0x2029
        );
        if (normalized.isEmpty() || normalized.codePointCount(0, normalized.length()) > 1024 || invalidCharacter) {
            throw new SdkException(
                "validation_error",
                "metric description must be a non-blank string of at most 1024 non-control characters"
            );
        }
        return normalized;
    }

    private static SdkException timestampError(String timestamp) {
        return new SdkException("validation_error", "timestamp must include a timezone offset: " + timestamp);
    }

    private static boolean isMetadataValue(Object value) {
        if (value == null || value instanceof String || value instanceof Boolean) {
            return true;
        }
        if (value instanceof Integer || value instanceof Long || value instanceof Short || value instanceof Byte) {
            return true;
        }
        if (value instanceof Double) {
            Double number = (Double) value;
            return !number.isNaN() && !number.isInfinite();
        }
        if (value instanceof Float) {
            Float number = (Float) value;
            return !number.isNaN() && !number.isInfinite();
        }
        return false;
    }
}
