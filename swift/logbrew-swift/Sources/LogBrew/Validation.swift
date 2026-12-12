import Foundation

func currentTelemetryTimestamp() -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: Date())
}

func validateRelease(_ attributes: ReleaseAttributes) throws -> ReleaseAttributes {
    try requireNonEmpty("release version", attributes.version)
    if let commit = attributes.commit {
        try requireNonEmpty("release commit", commit)
    }
    try validateMetadata(attributes.metadata, label: "release metadata")
    return try ReleaseAttributes(
        version: attributes.version,
        commit: attributes.commit,
        notes: attributes.notes,
        metadata: attributes.metadata,
        context: attributes.context.map { try validateTelemetryContext($0) },
    )
}

func validateEnvironment(_ attributes: EnvironmentAttributes) throws -> EnvironmentAttributes {
    try requireNonEmpty("environment name", attributes.name)
    try validateMetadata(attributes.metadata, label: "environment metadata")
    return try EnvironmentAttributes(
        name: attributes.name,
        region: attributes.region,
        metadata: attributes.metadata,
        context: attributes.context.map { try validateTelemetryContext($0) },
    )
}

func validateIssue(_ attributes: IssueAttributes) throws -> IssueAttributes {
    try requireNonEmpty("issue title", attributes.title)
    if let frames = attributes.nativeStackFrames {
        guard (1 ... 32).contains(frames.count), frames.allSatisfy(isValidNativeStackFrame) else {
            throw SdkError(code: "validation_error", message: "issue nativeStackFrames must be canonical")
        }
    }
    return try normalizeIssueAttributes(attributes)
}

private func isValidNativeStackFrame(_ frame: NativeStackFrame) -> Bool {
    UUID(uuidString: frame.imageUuid)?.uuidString.lowercased() == frame.imageUuid
        && frame.instructionOffset.count == 16
        && frame.instructionOffset.allSatisfy { ("0" ... "9").contains($0) || ("a" ... "f").contains($0) }
}

func validateLog(_ attributes: LogAttributes) throws -> LogAttributes {
    try requireNonEmpty("log message", attributes.message)
    try validateMetadata(attributes.metadata, label: "log metadata")
    return try LogAttributes(
        message: attributes.message,
        level: attributes.level,
        logger: attributes.logger,
        metadata: attributes.metadata,
        context: attributes.context.map { try validateTelemetryContext($0) },
    )
}

func validateSpan(_ attributes: SpanAttributes) throws -> SpanAttributes {
    try requireNonEmpty("span name", attributes.name)
    try requireNonEmpty("span traceId", attributes.traceId)
    try requireNonEmpty("span spanId", attributes.spanId)
    if let parentSpanId = attributes.parentSpanId {
        try requireNonEmpty("span parentSpanId", parentSpanId)
    }
    if let durationMs = attributes.durationMs, durationMs < 0 {
        throw SdkError(code: "validation_error", message: "span durationMs must be non-negative")
    }
    try validateMetadata(attributes.metadata, label: "span metadata")
    return try SpanAttributes(
        name: attributes.name,
        traceId: attributes.traceId,
        spanId: attributes.spanId,
        parentSpanId: attributes.parentSpanId,
        status: attributes.status,
        durationMs: attributes.durationMs,
        events: validateSpanEvents(attributes.events),
        links: validateSpanLinks(attributes.links),
        metadata: attributes.metadata,
        context: attributes.context.map { try validateTelemetryContext($0) },
    )
}

func validateAction(_ attributes: ActionAttributes) throws -> ActionAttributes {
    try requireNonEmpty("action name", attributes.name)
    try validateMetadata(attributes.metadata, label: "action metadata")
    return try ActionAttributes(
        name: attributes.name,
        status: attributes.status,
        metadata: attributes.metadata,
        context: attributes.context.map { try validateTelemetryContext($0) },
    )
}

func validateMetric(_ attributes: MetricAttributes) throws -> MetricAttributes {
    try requireNonEmpty("metric name", attributes.name)
    try requireNonEmpty("metric unit", attributes.unit)
    guard attributes.value.isFinite else {
        throw SdkError(code: "validation_error", message: "metric value must be finite")
    }
    switch attributes.kind {
    case .counter, .histogram:
        if attributes.value < 0 {
            throw SdkError(
                code: "validation_error",
                message: "\(attributes.kind.rawValue) metric value must be non-negative",
            )
        }
        guard attributes.temporality == .delta || attributes.temporality == .cumulative else {
            throw SdkError(
                code: "validation_error",
                message: "\(attributes.kind.rawValue) metric temporality must be cumulative or delta",
            )
        }
    case .gauge:
        guard attributes.temporality == .instant else {
            throw SdkError(
                code: "validation_error",
                message: "gauge metric temporality must be instant",
            )
        }
    }
    try validateMetadata(attributes.metadata, label: "metric metadata")
    let description = try attributes.description.map(normalizeMetricDescription)
    return try MetricAttributes(
        name: attributes.name,
        kind: attributes.kind,
        value: attributes.value,
        unit: attributes.unit,
        temporality: attributes.temporality,
        metadata: attributes.metadata,
        context: attributes.context.map { try validateTelemetryContext($0) },
        description: description,
    )
}

private func normalizeMetricDescription(_ value: String) throws -> String {
    let normalized = value.trimmingCharacters(in: .whitespacesAndNewlines)
    let invalidCharacter = normalized.unicodeScalars.contains { scalar in
        scalar.value <= 0x1F
            || (0x7F ... 0x9F).contains(scalar.value)
            || scalar.value == 0x2028
            || scalar.value == 0x2029
    }
    guard !normalized.isEmpty, normalized.unicodeScalars.count <= 1024, !invalidCharacter else {
        throw SdkError(
            code: "validation_error",
            message: "metric description must be a non-blank string of at most 1024 non-control characters",
        )
    }
    return normalized
}

let serverAPIKeyVariable = "LOGBREW_SERVER_API_KEY"

/// Returns the trimmed explicit key. Server platforms then read `LOGBREW_SERVER_API_KEY`; mobile apps never do.
func resolveServerAPIKey(_ apiKey: String?) throws -> String {
    let explicitKey = apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !explicitKey.isEmpty {
        return explicitKey
    }
    #if os(macOS) || os(Linux) || os(Windows)
        let environmentKey = ProcessInfo.processInfo.environment[serverAPIKeyVariable]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !environmentKey.isEmpty {
            return environmentKey
        }
        throw SdkError(code: "configuration_error", message: "set \(serverAPIKeyVariable) or pass apiKey")
    #else
        throw SdkError(code: "validation_error", message: "api_key must be non-empty")
    #endif
}

func requireNonEmpty(_ label: String, _ value: String) throws {
    if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        throw SdkError(code: "validation_error", message: "\(label) must be non-empty")
    }
}

func requireTimestamp(_ timestamp: String) throws {
    try requireNonEmpty("timestamp", timestamp)
    let timePart = timestamp.split(separator: "T", maxSplits: 1).dropFirst().first
    let hasZuluSuffix = timestamp.hasSuffix("Z")
    let hasPositiveOffset = timePart?.contains("+") == true
    let hasNegativeOffset = timePart?.dropFirst().contains("-") == true
    let hasTimeZone = hasZuluSuffix || hasPositiveOffset || hasNegativeOffset
    guard hasTimeZone else {
        throw SdkError(
            code: "validation_error",
            message: "timestamp must include a timezone offset: \(timestamp)",
        )
    }

    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    if formatter.date(from: timestamp) != nil {
        return
    }

    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if formatter.date(from: timestamp) == nil {
        throw SdkError(code: "validation_error", message: "invalid timestamp: \(timestamp)")
    }
}
