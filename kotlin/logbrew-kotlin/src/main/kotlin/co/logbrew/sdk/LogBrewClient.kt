package co.logbrew.sdk

import java.time.Duration
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

class LogBrewClient private constructor(
    private val apiKey: String,
    sdkName: String,
    sdkVersion: String,
    private val maxRetries: Int,
    private val context: TelemetryContext?,
    private val maxQueueEvents: Int,
    private val maxQueueBytes: Long,
    private val onEventDropped: ((EventDrop) -> Unit)?,
) {
    private val sdk =
        OrderedJsonObject()
            .add("name", sdkName)
            .add("language", "kotlin")
            .add("version", sdkVersion)
    private val stateLock = ReentrantLock()
    private val events = mutableListOf<Event>()
    private val breadcrumbStore = IssueBreadcrumbStore()
    private val reportingDrop = ThreadLocal<Boolean>()
    private var pendingEventBytes = 0L
    private var droppedEvents = 0
    private var closed = false

    @Volatile
    private var visitSource = emptyMap<String, String>()

    fun pendingEvents(): Int = stateLock.withLock { events.size }

    /** Returns the encoded UTF-8 bytes of the queued events. */
    fun pendingEventBytes(): Long = stateLock.withLock { pendingEventBytes }

    /** Returns how many events the bounded queue rejected since the client was created. */
    fun droppedEvents(): Int = stateLock.withLock { droppedEvents }

    fun previewJson(): String = stateLock.withLock { batchJson(events) }

    private fun batchJson(batch: List<Event>): String =
        JsonWriter.write(
            OrderedJsonObject()
                .add("sdk", sdk)
                .add("events", batch.map { it.toJsonObject() }),
        )

    fun release(
        id: String,
        timestamp: String,
        attributes: ReleaseAttributes,
    ) {
        pushEvent("release", id, timestamp, attributes.copy(context = resolvedContext(attributes.context)).toJsonObject())
    }

    fun environment(
        id: String,
        timestamp: String,
        attributes: EnvironmentAttributes,
    ) {
        pushEvent("environment", id, timestamp, attributes.copy(context = resolvedContext(attributes.context)).toJsonObject())
    }

    fun issue(
        id: String,
        timestamp: String,
        attributes: IssueAttributes,
    ) {
        val snapshot = stateLock.withLock { breadcrumbStore.snapshot() }
        pushEvent("issue", id, timestamp, resolvedIssue(attributes, snapshot).toJsonObject())
    }

    private fun resolvedIssue(
        attributes: IssueAttributes,
        snapshot: BreadcrumbSnapshot,
    ): IssueAttributes {
        val resolvedContext = resolvedContext(attributes.context)
        return attributes
            .withBreadcrumbSnapshot(snapshot)
            .withResolvedTraceMetadata(resolvedContext?.trace)
            .copy(context = resolvedContext)
    }

    /**
     * Encodes [issue] with the queued events and hands the batch to [write]. The queue empties after
     * [write] returns, so a process that survives the crash sends no event twice. When another thread
     * holds the client for longer than [lockWaitMillis], the batch holds the issue alone.
     */
    internal fun moveToCrashBatch(
        issue: StoredIssue,
        lockWaitMillis: Long,
        write: (String) -> Unit,
    ) {
        val locked =
            try {
                stateLock.tryLock(lockWaitMillis, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                false
            }
        try {
            val snapshot = if (locked) breadcrumbStore.snapshot() else BreadcrumbSnapshot(emptyList(), truncated = false)
            val crash = Event("issue", issue.timestamp, issue.id, resolvedIssue(issue.attributes, snapshot).toJsonObject())
            write(batchJson(if (locked) events + crash else listOf(crash)))
            if (locked) {
                events.clear()
                pendingEventBytes = 0
            }
        } finally {
            if (locked) {
                stateLock.unlock()
            }
        }
    }

    /** The client context as JSON, which the next launch attaches to this launch's exit records. */
    internal fun launchContextJson(): String? = context?.let { JsonWriter.write(it.toJsonObject()) }

    /** Encodes one issue from an earlier launch with that launch's context and no breadcrumbs. */
    internal fun exitBatchJson(
        issue: StoredIssue,
        launchContextJson: String?,
    ): String {
        val attributes =
            issue.attributes
                .copy(context = null)
                .toJsonObject()
                .addIfNotNull("context", launchContextJson?.let(::RawJson) ?: context?.toJsonObject())
        return batchJson(listOf(Event("issue", issue.timestamp, issue.id, attributes)))
    }

    /** Sends a batch from the crash store with the retry budget of [flush], outside the queue. */
    internal fun sendStoredBatch(
        transport: Transport,
        body: String,
    ): StoredBatchOutcome =
        try {
            val response = deliver(transport, body)
            when (response.statusCode) {
                in 200..299 -> StoredBatchOutcome.Delivered
                TOO_MANY_REQUESTS -> StoredBatchOutcome.RateLimited(response.retryAfter, response.code)
                401, 403, 408 -> StoredBatchOutcome.RetryLater
                in 400..499 -> StoredBatchOutcome.Rejected
                else -> StoredBatchOutcome.RetryLater
            }
        } catch (_: SdkException) {
            StoredBatchOutcome.RetryLater
        }

    fun log(
        id: String,
        timestamp: String,
        attributes: LogAttributes,
    ) {
        val resolvedContext = resolvedContext(attributes.context)
        val resolved =
            attributes
                .withResolvedTraceMetadata(resolvedContext?.trace)
                .copy(context = resolvedContext)
        pushEvent("log", id, timestamp, resolved.toJsonObject())
    }

    fun span(
        id: String,
        timestamp: String,
        attributes: SpanAttributes,
    ) {
        val resolvedContext = resolvedSpanContext(attributes.context, attributes.telemetryTraceContext())
        pushEvent("span", id, timestamp, attributes.copy(context = resolvedContext).toJsonObject())
    }

    fun metric(
        id: String,
        timestamp: String,
        attributes: MetricAttributes,
    ) {
        val resolvedContext = resolvedContext(attributes.context)
        val resolved =
            attributes
                .withResolvedTraceMetadata(resolvedContext?.trace)
                .copy(context = resolvedContext)
        pushEvent("metric", id, timestamp, resolved.toJsonObject())
    }

    fun action(
        id: String,
        timestamp: String,
        attributes: ActionAttributes,
    ) {
        val resolvedContext = resolvedContext(attributes.context)
        val resolved =
            attributes
                .withResolvedTraceMetadata(resolvedContext?.trace)
                .copy(context = resolvedContext)
        pushEvent("action", id, timestamp, resolved.toJsonObject())
    }

    /**
     * Records where the app was opened from, so every later event carries it as the `utm_source`,
     * `utm_medium`, `utm_campaign`, and `referrer_domain` tags. Call it with the link that opened the app:
     * `intent.dataString` in an Android activity, and `referrer?.toString()` as the [referrer]. It reads
     * only those 3 query values and the host of an outside web [referrer], and skips values over 100
     * characters. Each call replaces the source of the previous link. Tags the app sets win.
     */
    @JvmOverloads
    fun setVisitSource(
        url: String,
        referrer: String? = null,
    ) {
        visitSource = visitSourceTags(url, referrer)
    }

    /** Adds one privacy-bounded breadcrumb to future issue snapshots. */
    fun addBreadcrumb(breadcrumb: IssueBreadcrumb) {
        stateLock.withLock {
            requireOpen()
            breadcrumbStore.add(breadcrumb)
        }
    }

    /** Clears all client breadcrumbs and their truncation marker. */
    fun clearBreadcrumbs() {
        stateLock.withLock {
            requireOpen()
            breadcrumbStore.clear()
        }
    }

    fun flush(transport: Transport): TransportResponse {
        stateLock.withLock {
            if (closed) {
                throw SdkException("shutdown_error", "client is already shut down")
            }
            return flushInternal(transport)
        }
    }

    fun shutdown(transport: Transport): TransportResponse {
        stateLock.withLock {
            if (closed) {
                throw SdkException("shutdown_error", "client is already shut down")
            }
            val response = flushInternal(transport)
            closed = true
            return response
        }
    }

    private fun pushEvent(
        type: String,
        id: String,
        timestamp: String,
        attributes: OrderedJsonObject,
    ) {
        Validation.requireNonEmpty("event id", id)
        Validation.requireTimestamp(timestamp)
        val event = Event(type, timestamp, id, attributes)
        val eventBytes = JsonWriter.write(event.toJsonObject()).toByteArray(Charsets.UTF_8).size
        val drop =
            stateLock.withLock {
                requireOpen()
                val reason =
                    when {
                        eventBytes > maxQueueBytes -> "event_too_large"
                        events.size >= maxQueueEvents -> "queue_overflow"
                        eventBytes > maxQueueBytes - pendingEventBytes -> "queue_bytes_overflow"
                        else -> null
                    }
                if (reason == null) {
                    events += event
                    pendingEventBytes += eventBytes
                    return
                }
                if (droppedEvents < Int.MAX_VALUE) {
                    droppedEvents++
                }
                EventDrop(id, type, reason, droppedEvents)
            }
        val handler = onEventDropped ?: return
        if (reportingDrop.get() == true) {
            return
        }
        reportingDrop.set(true)
        try {
            handler(drop)
        } catch (_: Exception) {
            // Drop callbacks are advisory and must never interrupt app telemetry.
        } finally {
            reportingDrop.set(false)
        }
    }

    private fun resolvedContext(eventContext: TelemetryContext?): TelemetryContext? {
        var value = context
        value = TelemetryContext.merge(value, LogBrewTelemetry.currentContext())
        val activeTrace = LogBrewTrace.currentTraceContext()?.toTelemetryTraceContext()
        if (activeTrace != null) {
            value = TelemetryContext.merge(value, TelemetryContext(trace = activeTrace))
        }
        return TelemetryContext.merge(value, eventContext).withVisitSource(visitSource)
    }

    private fun resolvedSpanContext(
        eventContext: TelemetryContext?,
        signalTrace: TelemetryTraceContext?,
    ): TelemetryContext? {
        var value = TelemetryContext.merge(context.withoutTrace(), LogBrewTelemetry.currentContext().withoutTrace())
        value = TelemetryContext.merge(value, eventContext.withoutTrace())
        return TelemetryContext.merge(value, signalTrace?.let { TelemetryContext(trace = it) }).withVisitSource(visitSource)
    }

    private fun requireOpen() {
        if (closed) {
            throw SdkException("shutdown_error", "client is already shut down")
        }
    }

    private fun flushInternal(transport: Transport): TransportResponse {
        if (events.isEmpty()) {
            return TransportResponse(204, 0)
        }

        val response = deliver(transport, batchJson(events))
        if (response.statusCode == 401) {
            throw SdkException("unauthenticated", "transport rejected the API key")
        }
        if (response.statusCode !in 200..299) {
            throw SdkException("transport_error", "unexpected transport status ${response.statusCode}")
        }
        events.clear()
        pendingEventBytes = 0
        return response
    }

    /** Sends [body] and retries network failures and 5xx responses up to the retry budget. */
    private fun deliver(
        transport: Transport,
        body: String,
    ): TransportResponse {
        val maxAttempts = maxRetries + 1
        for (attempt in 1..maxAttempts) {
            try {
                val response = transport.send(apiKey, body)
                if (response.statusCode < 500 || attempt == maxAttempts) {
                    return response.copy(attempts = attempt)
                }
            } catch (error: TransportException) {
                if (!error.retryable || attempt == maxAttempts) {
                    throw SdkException(error.code, error.message ?: error.code)
                }
            }
        }

        throw SdkException("transport_error", "exhausted retries")
    }

    companion object {
        internal val severityValues = setOf("trace", "debug", "info", "warn", "warning", "error", "fatal", "critical")
        internal val spanStatuses = setOf("ok", "error")
        internal val actionStatuses = setOf("queued", "running", "success", "failure")
        internal val metricKinds = setOf("counter", "gauge", "histogram")
        internal val instantTemporality = setOf("instant")
        internal val deltaCumulativeTemporalities = setOf("delta", "cumulative")
        const val DEFAULT_MAX_QUEUE_EVENTS = 1_000
        const val DEFAULT_MAX_QUEUE_BYTES = 4L * 1024 * 1024

        /** Creates a client. A null or blank [apiKey] reads `LOGBREW_SERVER_API_KEY`. The client trims the key it sends. */
        @JvmOverloads
        fun create(
            apiKey: String? = null,
            sdkName: String,
            sdkVersion: String,
            maxRetries: Int = 2,
            context: TelemetryContext? = null,
            includeAutomaticContext: Boolean = true,
            maxQueueEvents: Int = DEFAULT_MAX_QUEUE_EVENTS,
            maxQueueBytes: Long = DEFAULT_MAX_QUEUE_BYTES,
            onEventDropped: ((EventDrop) -> Unit)? = null,
        ): LogBrewClient {
            val resolvedApiKey = Validation.resolveServerApiKey(apiKey)
            Validation.requireNonEmpty("sdk_name", sdkName)
            Validation.requireNonEmpty("sdk_version", sdkVersion)
            if (maxRetries < 0) {
                throw SdkException("validation_error", "max_retries must be non-negative")
            }
            if (maxQueueEvents <= 0 || maxQueueBytes <= 0) {
                throw SdkException("validation_error", "queue bounds must be positive")
            }
            val baseContext =
                TelemetryContext.merge(
                    if (includeAutomaticContext) automaticTelemetryContext() else null,
                    context,
                )
            return LogBrewClient(
                resolvedApiKey,
                sdkName,
                sdkVersion,
                maxRetries,
                baseContext,
                maxQueueEvents,
                maxQueueBytes,
                onEventDropped,
            )
        }
    }
}

private fun TelemetryContext?.withoutTrace(): TelemetryContext? {
    if (this == null || trace == null) {
        return this
    }
    if (resource == null && session == null && subject == null && tags == null) {
        return null
    }
    return copy(trace = null).normalized()
}

private fun IssueAttributes.withResolvedTraceMetadata(trace: TelemetryTraceContext?): IssueAttributes =
    copy(metadata = resolvedTraceMetadata(metadata, trace))

private fun LogAttributes.withResolvedTraceMetadata(trace: TelemetryTraceContext?): LogAttributes =
    copy(metadata = resolvedTraceMetadata(metadata, trace))

private fun MetricAttributes.withResolvedTraceMetadata(trace: TelemetryTraceContext?): MetricAttributes =
    copy(metadata = resolvedTraceMetadata(metadata, trace))

private fun ActionAttributes.withResolvedTraceMetadata(trace: TelemetryTraceContext?): ActionAttributes =
    copy(metadata = resolvedTraceMetadata(metadata, trace))

private fun SpanAttributes.telemetryTraceContext(): TelemetryTraceContext? {
    val active = LogBrewTrace.currentTraceContext()
    if (
        active != null &&
        active.traceId.equals(traceId, ignoreCase = true) &&
        active.spanId.equals(spanId, ignoreCase = true) &&
        active.parentSpanId.equals(parentSpanId, ignoreCase = true)
    ) {
        return active.toTelemetryTraceContext()
    }
    return try {
        TelemetryContext(
            trace =
                TelemetryTraceContext(
                    traceId = traceId,
                    spanId = spanId,
                    parentSpanId = parentSpanId,
                ),
        ).normalized().trace
    } catch (_: SdkException) {
        null
    }
}

private fun resolvedTraceMetadata(
    metadata: Map<String, Any?>,
    trace: TelemetryTraceContext?,
): Map<String, Any?> {
    if (trace == null) {
        return metadata
    }
    val traceKeys = setOf("traceId", "spanId", "parentSpanId", "traceFlags", "traceSampled")
    val merged = linkedMapOf<String, Any?>()
    metadata.forEach { (key, value) -> if (key !in traceKeys) merged[key] = value }
    merged["traceId"] = trace.traceId
    trace.spanId?.let { merged["spanId"] = it }
    trace.parentSpanId?.let { merged["parentSpanId"] = it }
    trace.sampled?.let { sampled ->
        merged["traceFlags"] = if (sampled) "01" else "00"
        merged["traceSampled"] = sampled
    }
    return merged.toMap()
}

/** One issue that goes to the crash store, not to the queue. */
internal class StoredIssue(
    val id: String,
    val timestamp: String,
    val attributes: IssueAttributes,
)

internal sealed interface StoredBatchOutcome {
    data object Delivered : StoredBatchOutcome

    /** The batch can never be accepted, so the store drops it. */
    data object Rejected : StoredBatchOutcome

    /** The store keeps the batch and sends nothing more until the next launch. */
    data object RetryLater : StoredBatchOutcome

    /** A 429, which [rateLimitWaitMillis] turns into a timed wait or a pause until the next launch. */
    class RateLimited(
        val retryAfter: Duration?,
        val code: String?,
    ) : StoredBatchOutcome
}

private data class Event(
    val type: String,
    val timestamp: String,
    val id: String,
    val attributes: OrderedJsonObject,
) {
    fun toJsonObject(): OrderedJsonObject =
        OrderedJsonObject()
            .add("type", type)
            .add("timestamp", timestamp)
            .add("id", id)
            .add("attributes", attributes)
}
