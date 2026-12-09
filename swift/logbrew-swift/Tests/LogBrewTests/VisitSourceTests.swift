import Foundation
import LogBrew
import Testing

@Suite("Swift visit source")
struct VisitSourceTests {
    @Test("every event carries the campaign and referring host of the link that opened the app")
    func linkSourceOnEveryEvent() throws {
        let client = try richClient()
        let link = try url(
            "https://shop.example/products/42?utm_source=newsletter&utm_medium=email"
                + "&utm_campaign=spring+sale%21&utm_term=boots&email=ada%40example.com",
        )
        client.setVisitSource(from: link, referrer: URL(string: "https://News.Example.org/story/9?ref=1"))
        let trace = try fixedTraceContext()
        try log(client, "evt_log_open")
        try client.issue("evt_issue_open", timestamp: "2026-12-09T10:00:01Z", attributes: IssueAttributes(
            title: "Checkout failed",
            level: .error,
        ))
        try client.span("evt_span_open", timestamp: "2026-12-09T10:00:02Z", attributes: SpanAttributes(
            name: "GET /products/:id",
            traceId: trace.traceId,
            spanId: trace.spanId,
            status: .ok,
        ))

        let events = try richParsedEvents(client)
        #expect(events.count == 3)
        for event in events {
            #expect(try tags(event) == [
                "utm_source": "newsletter",
                "utm_medium": "email",
                "utm_campaign": "spring sale!",
                "referrer_domain": "news.example.org",
            ])
        }
    }

    @Test("tags the app sets win, and the next link replaces the source")
    func appTagsWinAndNextLinkReplaces() throws {
        let client = try taggedClient(["utm_source": "partner"])
        try client.setVisitSource(from: url("checkout://cart?utm_source=ads&utm_medium=cpc"))
        try log(client, "evt_log_campaign")
        try client.setVisitSource(from: url("checkout://orders"))
        try log(client, "evt_log_direct")

        let events = try richParsedEvents(client)
        #expect(try tags(events[0]) == ["utm_source": "partner", "utm_medium": "cpc"])
        #expect(try tags(events[1]) == ["utm_source": "partner"])
    }

    @Test("long, blank, and control values, and same-site or non-web referrers are skipped")
    func boundedValues() throws {
        let client = try richClient()
        let tooLong = String(repeating: "a", count: 101)
        let longest = String(repeating: "%F0%9F%8D%BA", count: 100)
        let link = try url(
            "https://shop.example/?utm_source=\(tooLong)&utm_source=second"
                + "&utm_medium=\(longest)&utm_campaign=%20%0A",
        )
        client.setVisitSource(from: link, referrer: URL(string: "https://SHOP.example/home"))
        try log(client, "evt_log_same_site")
        client.setVisitSource(from: link, referrer: URL(string: "android-app://com.example.reader"))
        try log(client, "evt_log_app_referrer")

        for event in try richParsedEvents(client) {
            #expect(try tags(event) == ["utm_medium": String(repeating: "🍺", count: 100)])
        }
    }

    @Test("a full tag set keeps the app tags and still sends the event")
    func fullTagSet() throws {
        let appTags = Dictionary(uniqueKeysWithValues: (1 ... 30).map { ("tag_\($0)", "value") })
        let client = try taggedClient(appTags)
        try client.setVisitSource(from: url("https://shop.example/?utm_source=ads&utm_medium=cpc&utm_campaign=spring"))
        try log(client, "evt_log_full")

        #expect(try tags(#require(richParsedEvents(client).first)) == appTags)
    }

    #if canImport(Darwin)
        @Test("a universal link records its web page and referrer, and other activities change nothing")
        func universalLinkActivity() throws {
            let client = try richClient()
            let activity = NSUserActivity(activityType: NSUserActivityTypeBrowsingWeb)
            activity.webpageURL = try url("https://shop.example/launch?utm_source=podcast&utm_campaign=winter")
            activity.referrerURL = try url("https://search.example/results")
            client.setVisitSource(from: activity)
            client.setVisitSource(from: NSUserActivity(activityType: "co.logbrew.checkout.handoff"))
            try log(client, "evt_log_universal")

            #expect(try tags(#require(richParsedEvents(client).first)) == [
                "utm_source": "podcast",
                "utm_campaign": "winter",
                "referrer_domain": "search.example",
            ])
        }
    #endif

    private func taggedClient(_ tags: [String: String]) throws -> LogBrewClient {
        try LogBrewClient.create(
            apiKey: "LOGBREW_API_KEY",
            sdkName: "test",
            sdkVersion: "0.1.0",
            context: TelemetryContext(tags: tags),
            includeAutomaticContext: false,
        )
    }

    private func url(_ text: String) throws -> URL {
        try #require(URL(string: text))
    }

    private func log(_ client: LogBrewClient, _ id: String) throws {
        let attributes = LogAttributes(message: "opened", level: .info)
        try client.log(id, timestamp: "2026-12-09T10:00:00Z", attributes: attributes)
    }

    private func tags(_ event: [String: Any]) throws -> [String: String] {
        let attributes = try #require(event["attributes"] as? [String: Any])
        let context = attributes["context"] as? [String: Any]
        return context?["tags"] as? [String: String] ?? [:]
    }
}
