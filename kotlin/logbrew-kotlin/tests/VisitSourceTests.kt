import co.logbrew.sdk.IssueAttributes
import co.logbrew.sdk.LogAttributes
import co.logbrew.sdk.LogBrewClient
import co.logbrew.sdk.SpanAttributes
import co.logbrew.sdk.TelemetryContext

object VisitSourceTests {
    private const val TIMESTAMP = "2026-12-12T10:00:00Z"
    private val eventStart = Regex("\"id\":\\s*\"evt_")
    private val tagSet = Regex("\"tags\":\\s*\\{([^}]*)}")
    private val tagEntry = Regex("\"([^\"]+)\":\\s*\"([^\"]*)\"")
    private val escapedUnit = Regex("\\\\u([0-9a-fA-F]{4})")

    fun runAll() {
        run("every_event_carries_the_campaign_and_referring_host_of_the_opening_link", ::everyEventCarriesTheOpeningLink)
        run("app_tags_win_and_the_next_link_replaces_the_source", ::appTagsWinAndTheNextLinkReplacesTheSource)
        run("unsafe_values_and_same_site_or_non_web_referrers_are_skipped", ::unsafeValuesAndReferrersAreSkipped)
        run("a_full_tag_set_keeps_the_app_tags_and_still_sends_the_event", ::fullTagSetKeepsTheAppTags)
    }

    private fun run(
        name: String,
        test: () -> Unit,
    ) {
        try {
            test()
        } catch (error: Throwable) {
            throw IllegalStateException("$name failed", error)
        }
    }

    private fun everyEventCarriesTheOpeningLink() {
        val client = newClient()
        client.setVisitSource(
            "https://user@Shop.example:8443/products/42?utm_source=newsletter&utm_medium=email" +
                "&utm_campaign=spring+sale%21&utm_term=boots&email=ada%40example.com#reviews",
            "https://reader@News.Example.org:8443/story/9?ref=1",
        )
        log(client, "evt_log_open")
        client.issue("evt_issue_open", TIMESTAMP, IssueAttributes(title = "Checkout failed", level = "error"))
        client.span(
            "evt_span_open",
            TIMESTAMP,
            SpanAttributes(
                name = "GET /products/:id",
                traceId = "4bf92f3577b34da6a3ce929d0e0e4736",
                spanId = "00f067aa0ba902b7",
                status = "ok",
            ),
        )

        val expected =
            mapOf(
                "utm_source" to "newsletter",
                "utm_medium" to "email",
                "utm_campaign" to "spring sale!",
                "referrer_domain" to "news.example.org",
            )
        expectTags(client, expected, expected, expected)
    }

    private fun appTagsWinAndTheNextLinkReplacesTheSource() {
        val client = newClient(mapOf("utm_source" to "partner"))
        client.setVisitSource("checkout://cart?utm_source=ads&utm_medium=cpc")
        log(client, "evt_log_campaign")
        log(client, "evt_log_event_tag", TelemetryContext(tags = mapOf("utm_medium" to "push")))
        client.setVisitSource("checkout://orders")
        log(client, "evt_log_direct")

        expectTags(
            client,
            mapOf("utm_source" to "partner", "utm_medium" to "cpc"),
            mapOf("utm_source" to "partner", "utm_medium" to "push"),
            mapOf("utm_source" to "partner"),
        )
    }

    private fun unsafeValuesAndReferrersAreSkipped() {
        val client = newClient()
        val link =
            "https://shop.example/?utm_source=${"a".repeat(101)}&utm_source=second" +
                "&utm_medium=${"%F0%9F%8D%BA".repeat(100)}&utm_campaign=%20%0A"
        client.setVisitSource(link, "https://SHOP.example/home")
        log(client, "evt_log_same_site")
        client.setVisitSource(link, "android-app://com.example.reader")
        log(client, "evt_log_app_referrer")
        client.setVisitSource("https://shop.example/?utm_source=%E0%A4%A&utm_medium=email&utm_campaign=%FF", "not a link")
        log(client, "evt_log_malformed")
        client.setVisitSource("https://shop.example/?utm_source=bell%07ring&utm_medium=email&utm_campaign=50%off")
        log(client, "evt_log_control")
        client.setVisitSource("not a link")
        log(client, "evt_log_not_a_link")

        val beers = mapOf("utm_medium" to "🍺".repeat(100))
        val email = mapOf("utm_medium" to "email")
        expectTags(client, beers, beers, email, email, emptyMap())
    }

    private fun fullTagSetKeepsTheAppTags() {
        val appTags = (1..30).associate { "tag_$it" to "value" }
        val client = newClient(appTags)
        client.setVisitSource("https://shop.example/?utm_source=ads&utm_medium=cpc&utm_campaign=spring")
        log(client, "evt_log_full")

        expectTags(client, appTags)
    }

    private fun newClient(tags: Map<String, String>? = null): LogBrewClient =
        LogBrewClient.create(
            apiKey = "LOGBREW_API_KEY",
            sdkName = "logbrew-kotlin-visit-source-tests",
            sdkVersion = "0.1.0",
            context = tags?.let { TelemetryContext(tags = it) },
            includeAutomaticContext = false,
        )

    private fun log(
        client: LogBrewClient,
        id: String,
        context: TelemetryContext? = null,
    ) {
        client.log(id, TIMESTAMP, LogAttributes(message = "opened", level = "info", context = context))
    }

    private fun unescaped(value: String): String = escapedUnit.replace(value) { "${it.groupValues[1].toInt(16).toChar()}" }

    private fun expectTags(
        client: LogBrewClient,
        vararg expected: Map<String, String>,
    ) {
        val actual =
            client.previewJson().split(eventStart).drop(1).map { event ->
                val tags = tagSet.find(event)?.groupValues?.get(1) ?: ""
                tagEntry.findAll(tags).associate { it.groupValues[1] to unescaped(it.groupValues[2]) }
            }
        check(actual == expected.toList()) { "expected ${expected.toList()} but was $actual" }
    }
}
