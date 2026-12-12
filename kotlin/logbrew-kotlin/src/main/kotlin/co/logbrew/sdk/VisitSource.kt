package co.logbrew.sdk

import java.net.URLDecoder

private val campaignQueryKeys = listOf("utm_source", "utm_medium", "utm_campaign")
private val webSchemes = setOf("http", "https")
private const val MAX_VISIT_SOURCE_LENGTH = 100
private const val REPLACEMENT_CHARACTER = '�'

// Scheme, authority, and query. java.net.URI rejects links that apps receive, so this reads the text.
private val linkPattern = Regex("^([a-z][a-z0-9+.-]*):(?://([^/?#]*))?[^?#]*(?:\\?([^#]*))?", RegexOption.IGNORE_CASE)
private val hostPattern = Regex("^(?:[^@]*@)?(\\[[^]]*]|[^:]*)")

private class VisitLink(
    val scheme: String,
    val host: String,
    val query: String,
)

/**
 * The visit source of a link, with the browser SDK rules: the 3 campaign query values and the host of an
 * outside web referrer, each at most 100 characters.
 */
internal fun visitSourceTags(
    url: String,
    referrer: String?,
): Map<String, String> {
    val tags = linkedMapOf<String, String>()
    val link = parseLink(url)
    for (key in campaignQueryKeys) {
        visitSourceValue(link?.let { firstQueryValue(it.query, key) })?.let { tags[key] = it }
    }
    val outside = referrer?.let(::parseLink)
    val domain = visitSourceValue(outside?.host)
    if (outside != null && outside.scheme in webSchemes && domain != null && domain != link?.host) {
        tags["referrer_domain"] = domain
    }
    return tags
}

/** Adds the source under the context's own tags, unless the result would exceed the tag limit. */
internal fun TelemetryContext?.withVisitSource(source: Map<String, String>): TelemetryContext? {
    if (source.isEmpty()) {
        return this
    }
    val merged = source + (this?.tags ?: emptyMap())
    if (merged.size > MAX_CONTEXT_TAGS) {
        return this
    }
    return (this ?: TelemetryContext()).copy(tags = merged)
}

private fun parseLink(text: String): VisitLink? {
    val match = linkPattern.find(text.trim()) ?: return null
    val (scheme, authority, query) = match.destructured
    val host = hostPattern.find(authority)?.groupValues?.get(1) ?: ""
    return VisitLink(scheme.lowercase(), host.lowercase(), query)
}

private fun firstQueryValue(
    query: String,
    key: String,
): String? {
    for (pair in query.split('&')) {
        if (decodedQueryText(pair.substringBefore('=')) == key) {
            return decodedQueryText(pair.substringAfter('=', ""))
        }
    }
    return null
}

/** Decodes a query name or value the way a browser's URLSearchParams does: `+` is a space. */
private fun decodedQueryText(text: String): String? =
    try {
        URLDecoder.decode(text, "UTF-8").takeUnless { REPLACEMENT_CHARACTER in it }
    } catch (_: IllegalArgumentException) {
        null
    }

private fun visitSourceValue(value: String?): String? {
    val trimmed = value?.trim().orEmpty()
    if (
        trimmed.isEmpty() ||
        trimmed.codePointCount(0, trimmed.length) > MAX_VISIT_SOURCE_LENGTH ||
        trimmed.hasForbiddenControl()
    ) {
        return null
    }
    return trimmed
}
