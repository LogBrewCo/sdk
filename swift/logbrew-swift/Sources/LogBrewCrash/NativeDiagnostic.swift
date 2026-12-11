import CryptoKit
import Foundation
@_spi(CrashReplay) import LogBrew

extension NativeCrashRecordSource {
    var diagnosticKind: NativeDiagnosticKind? {
        guard case let .diagnostic(kind, _) = self else {
            return nil
        }
        return kind
    }
}

enum NativeDiagnosticKind: String, Codable {
    case foregroundTermination, suspectedMemory, watchdog, memory, crash, cpu, diskWrite, hang

    var source: String {
        switch self {
        case .foregroundTermination, .suspectedMemory: "foreground_marker"
        default: "metrickit"
        }
    }

    var mechanism: NativeCrashMechanism {
        switch self {
        case .foregroundTermination: .foregroundTermination
        case .watchdog: .watchdog
        case .memory, .suspectedMemory: .memoryTermination
        case .crash: .metricKitCrash
        case .cpu: .cpuException
        case .diskWrite: .diskWriteException
        case .hang: .deadlock
        }
    }

    var title: String {
        switch self {
        case .foregroundTermination: "Unexpected foreground termination"
        case .watchdog: "App terminated by the watchdog"
        case .memory: "App terminated for memory use"
        case .suspectedMemory: "Possible memory termination"
        case .cpu: "Excessive CPU use"
        case .diskWrite: "Excessive disk writes"
        case .crash: "Native application crash"
        case .hang: "Native application hang"
        }
    }

    var exceptionType: String {
        switch self {
        case .cpu: "AppleCPUException"
        case .diskWrite: "AppleDiskWriteException"
        case .hang: "AppleNativeHang"
        default: "AppleNativeCrash"
        }
    }

    var isFatal: Bool {
        switch self {
        case .cpu, .diskWrite, .hang: false
        default: true
        }
    }

    static func crash(reason: String?) -> Self {
        let reason = reason?.lowercased() ?? ""
        if reason.contains("0x8badf00d") || reason.contains("watchdog") {
            return .watchdog
        }
        let memoryReasons = ["jetsam", "memory high watermark", "per-process-limit", "memory limit"]
        if memoryReasons.contains(where: reason.contains) {
            return .memory
        }
        return .crash
    }
}

struct NativeDiagnostic: Encodable {
    let kind: NativeDiagnosticKind
    let interval: DateInterval
    let process: Int32?
    let build: String
    let frames: [NativeStackFrame]
    var durationMs: Double?
    var bytesWritten: UInt64?

    func record(id: UUID, identity: NativeArtifactIdentityValue?) -> NativeDiagnosticRecord {
        NativeDiagnosticRecord(
            id: id, date: interval.end, kind: kind, identity: identity,
            frames: frames, durationMs: durationMs, bytesWritten: bytesWritten,
        )
    }

    func fingerprint() throws -> Data {
        try diagnosticDigest(self)
    }
}

private func diagnosticDigest(_ value: some Encodable) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    return try Data(SHA256.hash(data: encoder.encode(value)))
}

struct NativeDiagnosticRecord: Codable {
    let id: UUID
    let date: Date
    let kind: NativeDiagnosticKind
    let identity: NativeArtifactIdentityValue?
    var frames: [NativeStackFrame] = []
    var durationMs: Double?
    var bytesWritten: UInt64?

    func digest() throws -> Data {
        try diagnosticDigest(self)
    }

    func makeRecord(ownerNonce: UUID) throws -> NativeCrashRecord {
        guard frames.count <= 32, frames.allSatisfy(validNativeFrame),
              date.timeIntervalSince1970 >= 0, date.timeIntervalSince1970 < 253_402_300_800
        else {
            throw NativeCrashError(.reportCorrupt)
        }
        let artifact = try identity?.validatedIdentity()
        return try NativeCrashRecord(
            eventID: id.uuidString.lowercased(),
            timestamp: date.ISO8601Format(.init(includingFractionalSeconds: true)),
            mechanism: kind.mechanism,
            nativeStackFrames: frames.isEmpty ? nil : frames,
            artifactIdentity: artifact,
            context: nativeCrashContext(system: nil, artifactIdentity: artifact),
            hangState: kind == .hang ? .recovered : nil,
            hangDurationMs: durationMs.map(NativeHangDuration.validated),
            source: .diagnostic(kind, bytesWritten: bytesWritten),
            digest: digest(),
            ownerNonce: ownerNonce,
        )
    }
}
