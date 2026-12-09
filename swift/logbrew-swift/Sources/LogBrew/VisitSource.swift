import Foundation

private let campaignQueryKeys = ["utm_source", "utm_medium", "utm_campaign"]
private let maximumVisitSourceLength = 100
private let maximumContextTags = 32

public extension LogBrewClient {
    /// Records where the app was opened from, so every later event carries it as the `utm_source`,
    /// `utm_medium`, `utm_campaign`, and `referrer_domain` tags. Call it with the URL that opened the
    /// app, from `onOpenURL` or `application(_:open:options:)`. It reads only those 3 query values and
    /// the host of an outside web `referrer`, and skips values over 100 characters. Each call replaces
    /// the source of the previous link. Tags the app sets win.
    func setVisitSource(from url: URL, referrer: URL? = nil) {
        visitSource.replace(with: visitSourceTags(url: url, referrer: referrer))
    }

    #if canImport(Darwin)
        /// Records the source of a universal link: the activity's web page and its referrer. Call it
        /// from `onContinueUserActivity(NSUserActivityTypeBrowsingWeb)` or
        /// `application(_:continue:restorationHandler:)`. Other activities change nothing.
        func setVisitSource(from userActivity: NSUserActivity) {
            guard userActivity.activityType == NSUserActivityTypeBrowsingWeb, let url = userActivity.webpageURL else {
                return
            }
            setVisitSource(from: url, referrer: userActivity.referrerURL)
        }
    #endif
}

final class VisitSourceStore: @unchecked Sendable {
    private let lock = NSLock()
    private var tags: [String: String] = [:]

    func replace(with tags: [String: String]) {
        lock.lock()
        self.tags = tags
        lock.unlock()
    }

    /// Adds the source under the context's own tags, unless the result would exceed the tag limit.
    func adding(to context: TelemetryContext?) -> TelemetryContext? {
        lock.lock()
        let source = tags
        lock.unlock()
        guard !source.isEmpty else {
            return context
        }
        let merged = source.merging(context?.tags ?? [:]) { _, app in app }
        guard merged.count <= maximumContextTags else {
            return context
        }
        return TelemetryContext(
            resource: context?.resource,
            trace: context?.trace,
            session: context?.session,
            subject: context?.subject,
            tags: merged,
        )
    }
}

func visitSourceTags(url: URL, referrer: URL?) -> [String: String] {
    var tags: [String: String] = [:]
    let page = URLComponents(url: url, resolvingAgainstBaseURL: false)
    let query = (page?.percentEncodedQueryItems ?? []).map { item in
        (name: decodedQueryText(item.name), value: item.value.flatMap(decodedQueryText))
    }
    for key in campaignQueryKeys {
        if let value = visitSourceValue(query.first(where: { $0.name == key })?.value) {
            tags[key] = value
        }
    }
    let outside = referrer.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
    let isWeb = ["https", "http"].contains(outside?.scheme?.lowercased())
    let domain = visitSourceValue(outside?.host?.lowercased())
    if isWeb, let domain, domain != page?.host?.lowercased() {
        tags["referrer_domain"] = domain
    }
    return tags
}

/// Decodes a query name or value the way a browser's URLSearchParams does: `+` is a space.
private func decodedQueryText(_ text: String) -> String? {
    text.replacingOccurrences(of: "+", with: " ").removingPercentEncoding
}

private func visitSourceValue(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty,
          trimmed.unicodeScalars.count <= maximumVisitSourceLength,
          !containsForbiddenControl(trimmed)
    else {
        return nil
    }
    return trimmed
}
