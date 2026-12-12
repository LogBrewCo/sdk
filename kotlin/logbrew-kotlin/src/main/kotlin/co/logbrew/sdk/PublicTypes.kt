package co.logbrew.sdk

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.time.Instant

class SdkException(
    val code: String,
    val detailMessage: String,
) : RuntimeException("$code: $detailMessage")

class TransportException(
    val code: String,
    message: String,
    val retryable: Boolean = false,
) : RuntimeException(message) {
    companion object {
        fun network(message: String): TransportException = TransportException("network_failure", message, retryable = true)
    }
}

/** Content-free description of one event the bounded queue rejected. */
data class EventDrop(
    val eventId: String,
    val eventType: String,
    val reason: String,
    val droppedEvents: Int,
)

/**
 * A transport's final status. For a 429, [retryAfter] is the readable `Retry-After` delay (a past HTTP date is
 * zero) and [code] is the `code` string from the JSON body. Either is null when the response has none. The
 * Android crash store uses them to wait and send again, or to keep the reports for the next launch.
 */
data class TransportResponse
    @JvmOverloads
    constructor(
        val statusCode: Int,
        val attempts: Int,
        val retryAfter: Duration? = null,
        val code: String? = null,
    ) {
        init {
            if (retryAfter?.isNegative == true) {
                throw SdkException("validation_error", "retry_after must be non-negative")
            }
        }
    }

fun interface Transport {
    fun send(
        apiKey: String,
        body: String,
    ): TransportResponse
}

data class HttpTransportRequest(
    val endpoint: String,
    val headers: Map<String, String>,
    val body: String,
    val connectTimeoutMillis: Int,
    val readTimeoutMillis: Int,
)

fun interface HttpTransportRequester {
    fun send(request: HttpTransportRequest): Int
}

class HttpTransport(
    endpoint: String = DEFAULT_ENDPOINT,
    headers: Map<String, String> = emptyMap(),
    connectTimeoutMillis: Int = DEFAULT_TIMEOUT_MILLIS,
    readTimeoutMillis: Int = DEFAULT_TIMEOUT_MILLIS,
    private val requester: HttpTransportRequester? = null,
) : Transport {
    val endpoint: String = endpoint
    val headers: Map<String, String> = copyHeaders(headers)
    val connectTimeoutMillis: Int = validateTimeout("HTTP connect timeout", connectTimeoutMillis)
    val readTimeoutMillis: Int = validateTimeout("HTTP read timeout", readTimeoutMillis)

    private val endpointUrl: URL = parseEndpoint(endpoint)

    override fun send(
        apiKey: String,
        body: String,
    ): TransportResponse {
        Validation.requireNonEmpty("api_key", apiKey)
        Validation.requireNonEmpty("body", body)
        val request =
            HttpTransportRequest(
                endpoint = endpoint,
                headers = requestHeaders(apiKey),
                body = body,
                connectTimeoutMillis = connectTimeoutMillis,
                readTimeoutMillis = readTimeoutMillis,
            )
        return requester?.let { TransportResponse(it.send(request), 1) } ?: sendWithHttpURLConnection(request)
    }

    private fun requestHeaders(apiKey: String): Map<String, String> {
        val values =
            linkedMapOf(
                "content-type" to "application/json",
                "authorization" to "Bearer $apiKey",
            )
        values.putAll(headers)
        return values
    }

    private fun sendWithHttpURLConnection(request: HttpTransportRequest): TransportResponse {
        val connection = endpointUrl.openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.connectTimeout = request.connectTimeoutMillis
            connection.readTimeout = request.readTimeoutMillis
            request.headers.forEach { (name, value) ->
                connection.setRequestProperty(name, value)
            }
            val bytes = request.body.toByteArray(StandardCharsets.UTF_8)
            connection.outputStream.use { output ->
                output.write(bytes)
            }
            val statusCode = connection.responseCode
            if (statusCode != TOO_MANY_REQUESTS) {
                return TransportResponse(statusCode, 1)
            }
            val retryAfter =
                connection.headerFields
                    .filterKeys { it?.equals("retry-after", ignoreCase = true) == true }
                    .values
                    .flatten()
            return TransportResponse(
                statusCode,
                1,
                parseRetryAfter(retryAfter, Instant.now()),
                readRateLimitCode(connection.errorStream),
            )
        } catch (error: IOException) {
            throw TransportException.network("http transport failed: ${error.message ?: error.javaClass.simpleName}")
        } finally {
            connection.disconnect()
        }
    }

    companion object {
        const val DEFAULT_ENDPOINT: String = "https://api.logbrew.co/v1/events"
        const val DEFAULT_TIMEOUT_MILLIS: Int = 10_000

        private fun parseEndpoint(endpoint: String): URL {
            requireConfigurationNonEmpty("HTTP transport endpoint", endpoint)
            val uri =
                try {
                    URI(endpoint)
                } catch (error: Exception) {
                    throw SdkException("configuration_error", "HTTP transport endpoint must be a valid URI")
                }
            val scheme = uri.scheme?.lowercase()
            if (scheme != "http" && scheme != "https") {
                throw SdkException("configuration_error", "HTTP transport endpoint must use http or https")
            }
            if (uri.host.isNullOrBlank()) {
                throw SdkException("configuration_error", "HTTP transport endpoint must include a host")
            }
            return try {
                uri.toURL()
            } catch (error: Exception) {
                throw SdkException("configuration_error", "HTTP transport endpoint must be a valid URL")
            }
        }

        private fun validateTimeout(
            label: String,
            timeoutMillis: Int,
        ): Int {
            if (timeoutMillis <= 0) {
                throw SdkException("configuration_error", "$label must be positive")
            }
            return timeoutMillis
        }

        private fun copyHeaders(headers: Map<String, String>): Map<String, String> {
            val safeHeaders = linkedMapOf<String, String>()
            headers.forEach { (name, value) ->
                requireConfigurationNonEmpty("HTTP header name", name)
                requireConfigurationNonEmpty("HTTP header value", value)
                safeHeaders[name] = value
            }
            return safeHeaders.toMap()
        }

        private fun requireConfigurationNonEmpty(
            label: String,
            value: String,
        ) {
            if (value.isBlank()) {
                throw SdkException("configuration_error", "$label must be non-empty")
            }
        }
    }
}

class RecordingTransport(
    scriptedResponses: Iterable<Any> = listOf(202),
) : Transport {
    private val responses = ArrayDeque(scriptedResponses.toList().ifEmpty { listOf(202) })
    private val mutableSentBodies = mutableListOf<String>()

    val sentBodies: List<String>
        get() = mutableSentBodies.toList()

    val lastBody: String?
        get() = mutableSentBodies.lastOrNull()

    override fun send(
        apiKey: String,
        body: String,
    ): TransportResponse {
        Validation.requireNonEmpty("api_key", apiKey)
        Validation.requireNonEmpty("body", body)
        mutableSentBodies += body
        return when (val next = responses.removeFirstOrNull() ?: 202) {
            is TransportException -> throw next
            is SdkException -> throw next
            is TransportResponse -> next.copy(attempts = 1)
            is Int -> TransportResponse(next, 1)
            else -> throw SdkException("transport_error", "invalid scripted transport response")
        }
    }

    companion object {
        fun alwaysAccept(): RecordingTransport = RecordingTransport(listOf(202))
    }
}

data class AndroidContext(
    private val values: Map<String, Any?>,
    private val telemetryContext: TelemetryContext? = null,
) {
    fun withActivityName(activityName: String): AndroidContext = withMetadata("activityName", activityName)

    fun withScreenName(screenName: String): AndroidContext = withMetadata("screenName", screenName)

    fun withDeviceModel(deviceModel: String): AndroidContext =
        withMetadata("deviceModel", deviceModel)
            .withTelemetryContext(
                TelemetryContext(resource = TelemetryResource(device = TelemetryDevice(model = deviceModel))),
            )

    fun withOsVersion(osVersion: String): AndroidContext =
        withMetadata("osVersion", osVersion)
            .withTelemetryContext(
                TelemetryContext(
                    resource = TelemetryResource(operatingSystem = TelemetryOperatingSystem("Android", osVersion)),
                ),
            )

    fun withSessionId(sessionId: String): AndroidContext =
        withMetadata("sessionId", sessionId)
            .withTelemetryContext(TelemetryContext(session = TelemetrySessionContext(sessionId)))

    fun withApplication(
        name: String? = null,
        version: String? = null,
        build: String? = null,
    ): AndroidContext =
        withTelemetryContext(
            TelemetryContext(
                resource = TelemetryResource(application = TelemetryApplication(name, version, build)),
            ),
        )

    fun withTelemetryContext(context: TelemetryContext): AndroidContext =
        copy(telemetryContext = TelemetryContext.merge(telemetryContext, context))

    fun withMetadata(
        key: String,
        value: Any?,
    ): AndroidContext {
        Validation.requireNonEmpty("android metadata key", key)
        return copy(values = values + (key to Validation.requireMetadataValue(key, value)))
    }

    internal fun toMetadata(): Map<String, Any?> = values.toMap()

    internal fun toTelemetryContext(): TelemetryContext? = telemetryContext

    internal fun merging(other: AndroidContext?): AndroidContext {
        if (other == null) {
            return this
        }
        return AndroidContext(
            values = values + other.values,
            telemetryContext = TelemetryContext.merge(telemetryContext, other.telemetryContext),
        )
    }

    companion object {
        fun create(): AndroidContext = AndroidContext(emptyMap())
    }
}

data class ReleaseAttributes(
    val version: String,
    val commit: String? = null,
    val notes: String? = null,
    val metadata: Map<String, Any?> = emptyMap(),
    val context: TelemetryContext? = null,
) {
    fun withCommit(commit: String): ReleaseAttributes = copy(commit = commit)

    fun withNotes(notes: String): ReleaseAttributes = copy(notes = notes)

    fun withMetadata(metadata: Map<String, Any?>): ReleaseAttributes = copy(metadata = metadata)

    fun withContext(context: TelemetryContext): ReleaseAttributes = copy(context = context.normalized())

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("release version", version)
        commit?.let { Validation.requireNonEmpty("release commit", it) }
        return OrderedJsonObject()
            .add("version", version)
            .addIfNotNull("commit", commit)
            .addIfNotNull("notes", notes)
            .addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    companion object {
        fun create(version: String): ReleaseAttributes = ReleaseAttributes(version)
    }
}

data class EnvironmentAttributes(
    val name: String,
    val region: String? = null,
    val metadata: Map<String, Any?> = emptyMap(),
    val context: TelemetryContext? = null,
) {
    fun withRegion(region: String): EnvironmentAttributes = copy(region = region)

    fun withMetadata(metadata: Map<String, Any?>): EnvironmentAttributes = copy(metadata = metadata)

    fun withContext(context: TelemetryContext): EnvironmentAttributes = copy(context = context.normalized())

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("environment name", name)
        return OrderedJsonObject()
            .add("name", name)
            .addIfNotNull("region", region)
            .addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    companion object {
        fun create(name: String): EnvironmentAttributes = EnvironmentAttributes(name)
    }
}

data class IssueAttributes(
    val title: String,
    val level: String,
    val message: String? = null,
    val metadata: Map<String, Any?> = emptyMap(),
    val exception: IssueException? = null,
    val exceptionChain: IssueExceptionChain? = null,
    val stackFrames: List<IssueStackFrame>? = null,
    val breadcrumbs: List<IssueBreadcrumb>? = null,
    val breadcrumbsTruncated: Boolean? = null,
    val context: TelemetryContext? = null,
) {
    fun withMessage(message: String): IssueAttributes = copy(message = message)

    fun withMetadata(metadata: Map<String, Any?>): IssueAttributes = copy(metadata = metadata)

    fun withException(exception: IssueException): IssueAttributes = copy(exception = exception)

    fun withExceptionChain(exceptionChain: IssueExceptionChain): IssueAttributes = copy(exceptionChain = exceptionChain)

    fun withStackFrame(frame: IssueStackFrame): IssueAttributes =
        copy(stackFrames = normalizeIssueStackFrames(stackFrames.orEmpty() + frame))

    fun withStackFrames(frames: List<IssueStackFrame>): IssueAttributes = copy(stackFrames = normalizeIssueStackFrames(frames))

    fun withBreadcrumb(breadcrumb: IssueBreadcrumb): IssueAttributes =
        copy(breadcrumbs = normalizeIssueBreadcrumbs(breadcrumbs.orEmpty() + breadcrumb))

    fun withBreadcrumbs(breadcrumbs: List<IssueBreadcrumb>): IssueAttributes = copy(breadcrumbs = normalizeIssueBreadcrumbs(breadcrumbs))

    fun withBreadcrumbsTruncated(truncated: Boolean): IssueAttributes = copy(breadcrumbsTruncated = truncated)

    fun withContext(context: TelemetryContext): IssueAttributes = copy(context = context.normalized())

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("issue title", title)
        val normalizedLevel = Validation.normalizeSeverity("issue level", level)
        val normalizedFrames = normalizeIssueStackFrames(stackFrames)
        val normalizedBreadcrumbs = normalizeIssueBreadcrumbs(breadcrumbs)
        return OrderedJsonObject()
            .add("title", title)
            .add("level", normalizedLevel)
            .addIfNotNull("message", message)
            .addIfNotNull("exception", exception?.toJsonObject())
            .addIfNotNull("exceptionChain", exceptionChain?.toJsonObject(exception, normalizedFrames))
            .addIfNotNull("stackFrames", normalizedFrames?.map { it.toJsonObject() })
            .addIfNotNull("breadcrumbs", normalizedBreadcrumbs?.map { it.toJsonObject() })
            .addIfNotNull("breadcrumbsTruncated", breadcrumbsTruncated)
            .addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    companion object {
        fun create(
            title: String,
            level: String,
        ): IssueAttributes = IssueAttributes(title, level)

        /**
         * Creates a handled issue with safe exception identity and bounded structured frames.
         * The exception message and raw stack text are omitted unless [message] is explicit.
         */
        fun fromThrowable(
            throwable: Throwable,
            title: String? = null,
            mechanismType: String = "kotlin.exception",
            handled: Boolean = true,
            message: String? = null,
        ): IssueAttributes = issueAttributesFromThrowable(throwable, title, mechanismType, handled, message)
    }
}

data class LogAttributes(
    val message: String,
    val level: String,
    val logger: String? = null,
    val metadata: Map<String, Any?> = emptyMap(),
    val context: TelemetryContext? = null,
) {
    fun withLogger(logger: String): LogAttributes = copy(logger = logger)

    fun withMetadata(metadata: Map<String, Any?>): LogAttributes = copy(metadata = metadata)

    fun withContext(context: TelemetryContext): LogAttributes = copy(context = context.normalized())

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("log message", message)
        val normalizedLevel = Validation.normalizeSeverity("log level", level)
        return OrderedJsonObject()
            .add("message", message)
            .add("level", normalizedLevel)
            .addIfNotNull("logger", logger)
            .addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    companion object {
        fun create(
            message: String,
            level: String,
        ): LogAttributes = LogAttributes(message, level)
    }
}

data class SpanAttributes(
    val name: String,
    val traceId: String,
    val spanId: String,
    val status: String,
    val parentSpanId: String? = null,
    val durationMs: Double? = null,
    val metadata: Map<String, Any?> = emptyMap(),
    val events: List<SpanEventSummary> = emptyList(),
    val links: List<SpanLinkSummary> = emptyList(),
    val context: TelemetryContext? = null,
) {
    fun withParentSpanId(parentSpanId: String): SpanAttributes = copy(parentSpanId = parentSpanId)

    fun withDurationMs(durationMs: Double): SpanAttributes = copy(durationMs = durationMs)

    fun withMetadata(metadata: Map<String, Any?>): SpanAttributes = copy(metadata = metadata)

    fun withEvent(event: SpanEventSummary): SpanAttributes = copy(events = events + event)

    fun withEvents(events: List<SpanEventSummary>): SpanAttributes = copy(events = this.events + events)

    fun withLink(link: SpanLinkSummary): SpanAttributes = copy(links = links + link)

    fun withLinks(links: List<SpanLinkSummary>): SpanAttributes = copy(links = this.links + links)

    fun withContext(context: TelemetryContext): SpanAttributes = copy(context = context.normalized())

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("span name", name)
        Validation.requireNonEmpty("span traceId", traceId)
        Validation.requireNonEmpty("span spanId", spanId)
        Validation.requireAllowedValue("span status", status, LogBrewClient.spanStatuses)
        parentSpanId?.let { Validation.requireNonEmpty("span parentSpanId", it) }
        if (durationMs != null && (durationMs < 0 || durationMs.isNaN() || durationMs.isInfinite())) {
            throw SdkException("validation_error", "span durationMs must be non-negative")
        }
        if (events.size > 8) {
            throw SdkException("validation_error", "span events must contain at most 8 entries")
        }
        val normalizedLinks = normalizeSpanLinks(links)

        return OrderedJsonObject()
            .add("name", name)
            .add("traceId", traceId)
            .add("spanId", spanId)
            .addIfNotNull("parentSpanId", parentSpanId)
            .add("status", status)
            .also { payload ->
                if (durationMs != null) {
                    payload.add("durationMs", durationMs)
                }
                if (events.isNotEmpty()) {
                    payload.add("events", events.map { it.toJsonObject() })
                }
                if (normalizedLinks.isNotEmpty()) {
                    payload.add("links", normalizedLinks.map { it.toJsonObject() })
                }
            }.addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    companion object {
        fun create(
            name: String,
            traceId: String,
            spanId: String,
            status: String,
        ): SpanAttributes = SpanAttributes(name, traceId, spanId, status)
    }
}

data class SpanEventSummary(
    val name: String,
    val timestamp: String? = null,
    val metadata: Map<String, Any?> = emptyMap(),
) {
    fun withTimestamp(timestamp: String): SpanEventSummary = copy(timestamp = timestamp)

    fun withMetadata(metadata: Map<String, Any?>): SpanEventSummary = copy(metadata = metadata)

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("span event name", name)
        timestamp?.let { Validation.requireTimestamp(it) }
        return OrderedJsonObject()
            .add("name", name)
            .addIfNotNull("timestamp", timestamp)
            .addMetadata(metadata)
    }

    companion object {
        fun create(name: String): SpanEventSummary = SpanEventSummary(name)
    }
}

data class MetricAttributes(
    val name: String,
    val kind: String,
    val value: Double,
    val unit: String,
    val temporality: String,
    val metadata: Map<String, Any?> = emptyMap(),
    val context: TelemetryContext? = null,
    val description: String? = null,
) {
    fun withMetadata(metadata: Map<String, Any?>): MetricAttributes = copy(metadata = metadata)

    fun withContext(context: TelemetryContext): MetricAttributes = copy(context = context.normalized())

    /** Adds a stable display meaning; never use identifiers or changing values. */
    fun withDescription(description: String): MetricAttributes = copy(description = description)

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("metric name", name)
        Validation.requireAllowedValue("metric kind", kind, LogBrewClient.metricKinds)
        Validation.requireFiniteNumber("metric value", value)
        Validation.requireNonEmpty("metric unit", unit)
        Validation.requireAllowedValue("metric temporality for $kind", temporality, allowedTemporalities())
        if (requiresNonNegativeValue() && value < 0.0) {
            throw SdkException("validation_error", "metric $kind value must be non-negative")
        }

        return OrderedJsonObject()
            .add("name", name)
            .addIfNotNull("description", Validation.normalizeMetricDescription(description))
            .add("kind", kind)
            .add("value", value)
            .add("unit", unit)
            .add("temporality", temporality)
            .addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    private fun allowedTemporalities(): Set<String> =
        if (kind == "gauge") {
            LogBrewClient.instantTemporality
        } else {
            LogBrewClient.deltaCumulativeTemporalities
        }

    private fun requiresNonNegativeValue(): Boolean = kind == "counter" || kind == "histogram"

    companion object {
        fun create(
            name: String,
            kind: String,
            value: Double,
            unit: String,
            temporality: String,
        ): MetricAttributes = MetricAttributes(name, kind, value, unit, temporality)
    }
}

data class ActionAttributes(
    val name: String,
    val status: String,
    val metadata: Map<String, Any?> = emptyMap(),
    val context: TelemetryContext? = null,
) {
    fun withMetadata(metadata: Map<String, Any?>): ActionAttributes = copy(metadata = metadata)

    fun withContext(context: TelemetryContext): ActionAttributes = copy(context = context.normalized())

    internal fun toJsonObject(): OrderedJsonObject {
        Validation.requireNonEmpty("action name", name)
        Validation.requireAllowedValue("action status", status, LogBrewClient.actionStatuses)
        return OrderedJsonObject()
            .add("name", name)
            .add("status", status)
            .addMetadata(metadata)
            .addIfNotNull("context", context?.toJsonObject())
    }

    companion object {
        fun create(
            name: String,
            status: String,
        ): ActionAttributes = ActionAttributes(name, status)
    }
}
