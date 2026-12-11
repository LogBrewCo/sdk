import CryptoKit
import Foundation
@_spi(CrashReplay) import LogBrew

enum NativeHangIncidentState: String, Codable {
    case ongoing
    case recovered
}

enum NativeHangDuration {
    static let maxMilliseconds = 24 * 60 * 60 * 1000.0

    static func validated(_ milliseconds: Double) throws -> Double {
        guard milliseconds.isFinite,
              milliseconds >= 0,
              milliseconds <= maxMilliseconds
        else {
            throw NativeCrashError(.reportCorrupt)
        }
        return milliseconds
    }

    static func milliseconds(
        from monotonicStart: TimeInterval,
        through monotonicEnd: TimeInterval,
    ) -> Double? {
        guard monotonicStart.isFinite,
              monotonicEnd.isFinite,
              monotonicEnd >= monotonicStart
        else {
            return nil
        }
        return try? validated((monotonicEnd - monotonicStart) * 1000)
    }
}

struct NativeHangIncident: Codable, Equatable {
    private let version: Int
    let eventID: String
    let timestamp: String
    var state: NativeHangIncidentState
    let artifactIdentity: NativeArtifactIdentityValue
    let nativeStackFrames: [NativeStackFrame]
    var durationMs: Double?

    init(
        eventID: String,
        timestamp: String,
        state: NativeHangIncidentState,
        identity: NativeArtifactIdentity,
        nativeStackFrames: [NativeStackFrame],
        durationMs: Double? = nil,
    ) {
        version = 1
        self.eventID = eventID
        self.timestamp = timestamp
        self.state = state
        artifactIdentity = NativeArtifactIdentityValue(identity)
        self.nativeStackFrames = nativeStackFrames
        self.durationMs = durationMs
    }

    func validated() throws -> NativeHangIncident {
        guard version == 1,
              UUID(uuidString: eventID)?.uuidString.lowercased() == eventID,
              normalizedTimestamp(timestamp) == timestamp,
              (1 ... 32).contains(nativeStackFrames.count),
              nativeStackFrames.allSatisfy(validNativeFrame)
        else {
            throw NativeCrashError(.reportCorrupt)
        }
        do {
            _ = try artifactIdentity.validatedIdentity()
            if let durationMs {
                _ = try NativeHangDuration.validated(durationMs)
            }
        } catch {
            throw NativeCrashError(.reportCorrupt)
        }
        return self
    }

    func digest() throws -> Data {
        try Data(SHA256.hash(data: encoded()))
    }

    func makeRecord(ownerNonce: UUID) throws -> NativeCrashRecord {
        try NativeCrashRecord(
            eventID: eventID,
            timestamp: timestamp,
            mechanism: .deadlock,
            nativeStackFrames: nativeStackFrames,
            artifactIdentity: artifactIdentity.validatedIdentity(),
            context: nil,
            hangState: state,
            hangDurationMs: durationMs,
            source: .hang(eventID: eventID),
            digest: digest(),
            ownerNonce: ownerNonce,
        )
    }

    func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(self)
        guard data.count <= NativeHangIncidentFileStore.maxBytes else {
            throw NativeCrashError(.reportCorrupt)
        }
        return data
    }

    private func normalizedTimestamp(_ value: String) -> String? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        guard let date = formatter.date(from: value) else {
            return nil
        }
        return formatter.string(from: date)
    }
}

func validNativeFrame(_ frame: NativeStackFrame) -> Bool {
    UUID(uuidString: frame.imageUuid)?.uuidString.lowercased() == frame.imageUuid
        && frame.instructionOffset.utf8.count == 16
        && frame.instructionOffset.utf8.allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102)
        }
}

protocol HangIncidentStoring: AnyObject, Sendable {
    func read() throws -> NativeHangIncident?
    func write(_ incident: NativeHangIncident) throws
    func markRecovered(eventID: String, durationMs: Double) throws
    func delete(eventID: String) throws
    func purge() throws
}

final class NativeHangIncidentFileStore: HangIncidentStoring, @unchecked Sendable {
    static let recordName = "hang-v1.record"
    static let maxBytes = 16 * 1024

    private let file: NativeIncidentFile
    private let lock = NSLock()

    init(directory: URL) throws {
        file = try NativeIncidentFile(directory: directory, name: Self.recordName, maxBytes: Self.maxBytes)
    }

    func read() throws -> NativeHangIncident? {
        lock.lock()
        defer { lock.unlock() }
        return try readLocked()
    }

    func write(_ incident: NativeHangIncident) throws {
        lock.lock()
        defer { lock.unlock() }
        guard try readLocked() == nil else {
            throw NativeCrashError(.reportChanged)
        }
        try writeLocked(incident.validated())
    }

    func markRecovered(eventID: String, durationMs: Double) throws {
        lock.lock()
        defer { lock.unlock() }
        guard var incident = try readLocked(), incident.eventID == eventID else {
            throw NativeCrashError(.reportChanged)
        }
        let recoveredDuration = try NativeHangDuration.validated(durationMs)
        guard incident.durationMs.map({ recoveredDuration >= $0 }) ?? true else {
            throw NativeCrashError(.reportChanged)
        }
        incident.state = .recovered
        incident.durationMs = recoveredDuration
        try writeLocked(incident.validated())
    }

    func delete(eventID: String) throws {
        lock.lock()
        defer { lock.unlock() }
        guard let incident = try readLocked(), incident.eventID == eventID else {
            throw NativeCrashError(.reportChanged)
        }
        try file.delete()
    }

    func purge() throws {
        lock.lock()
        defer { lock.unlock() }
        try file.delete(ifPresent: true)
    }

    private func readLocked() throws -> NativeHangIncident? {
        guard let data = try file.read() else {
            return nil
        }
        do {
            return try JSONDecoder().decode(NativeHangIncident.self, from: data).validated()
        } catch {
            throw NativeCrashError(.reportCorrupt)
        }
    }

    private func writeLocked(_ incident: NativeHangIncident) throws {
        try file.write(incident.encoded())
    }
}
