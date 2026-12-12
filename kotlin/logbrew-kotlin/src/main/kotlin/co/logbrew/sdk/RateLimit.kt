package co.logbrew.sdk

import java.io.IOException
import java.io.InputStream
import java.time.DateTimeException
import java.time.Duration
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.ResolverStyle
import java.util.Locale
import kotlin.random.Random

internal const val TOO_MANY_REQUESTS = 429
private const val MIN_RATE_LIMIT_WAIT_MILLIS = 1_000L
private const val MAX_RATE_LIMIT_WAIT_MILLIS = 3_600_000L
private const val MAX_BACKOFF_MILLIS = 30_000L
private const val MAX_ERROR_BODY_BYTES = 4_096
private val maxRateLimitWait = Duration.ofMillis(MAX_RATE_LIMIT_WAIT_MILLIS)
private val rateLimitCode = Regex("\"code\"\\s*:\\s*\"(rate_limited|usage_limit_exceeded)\"")
private val imfFixdate =
    DateTimeFormatter
        .ofPattern("EEE, dd MMM uuuu HH:mm:ss 'GMT'", Locale.US)
        .withResolverStyle(ResolverStyle.STRICT)

/**
 * Reads one `Retry-After` value: delta-seconds or an IMF-fixdate HTTP date. A past date is zero, and a delay
 * over 1 hour is 1 hour. Returns null for no value, more than one value, or a value it cannot read.
 */
internal fun parseRetryAfter(
    values: List<String>,
    now: Instant,
): Duration? {
    val value = values.singleOrNull() ?: return null
    if (value.isNotEmpty() && value.all { it in '0'..'9' }) {
        return value.toLongOrNull()?.let { minOf(Duration.ofSeconds(it), maxRateLimitWait) } ?: maxRateLimitWait
    }
    val target =
        try {
            LocalDateTime.parse(value, imfFixdate)
        } catch (_: DateTimeException) {
            return null
        }
    if (imfFixdate.format(target) != value) {
        return null
    }
    return Duration.between(now, target.toInstant(ZoneOffset.UTC)).coerceIn(Duration.ZERO, maxRateLimitWait)
}

/** Reads at most 4 KiB of a 429 body only to find its `code`. The body is never kept, logged, or reported. */
internal fun readRateLimitCode(body: InputStream?): String? =
    try {
        body?.use { stream ->
            val buffer = ByteArray(MAX_ERROR_BODY_BYTES + 1)
            var size = 0
            while (size < buffer.size) {
                val read = stream.read(buffer, size, buffer.size - size)
                if (read < 0) {
                    break
                }
                size += read
            }
            if (size > MAX_ERROR_BODY_BYTES) {
                null
            } else {
                rateLimitCode.find(String(buffer, 0, size, Charsets.UTF_8))?.groupValues?.get(1)
            }
        }
    } catch (_: IOException) {
        null
    }

/**
 * Returns how long to wait before a rate-limited batch is sent again, or null when delivery pauses until the
 * next launch: for `usage_limit_exceeded`, and for a 429 with neither a readable `Retry-After` nor
 * `rate_limited`. The wait is the `Retry-After` delay, or a backoff that doubles from 1 second to 30 seconds
 * with each wait in a row, clamped to 1 second through 1 hour, plus up to 10 percent jitter, clamped to 1 hour
 * again.
 */
internal fun rateLimitWaitMillis(
    retryAfter: Duration?,
    code: String?,
    earlierWaitsInARow: Int,
): Long? {
    if (code == "usage_limit_exceeded") {
        return null
    }
    val delay =
        retryAfter?.let { minOf(it, maxRateLimitWait).toMillis() }
            ?: if (code == "rate_limited") backoffMillis(earlierWaitsInARow) else return null
    val clamped = delay.coerceIn(MIN_RATE_LIMIT_WAIT_MILLIS, MAX_RATE_LIMIT_WAIT_MILLIS)
    return (clamped + Random.nextLong(clamped / 10 + 1)).coerceAtMost(MAX_RATE_LIMIT_WAIT_MILLIS)
}

private fun backoffMillis(earlierWaitsInARow: Int): Long =
    (MIN_RATE_LIMIT_WAIT_MILLIS shl earlierWaitsInARow.coerceIn(0, 5)).coerceAtMost(MAX_BACKOFF_MILLIS)
