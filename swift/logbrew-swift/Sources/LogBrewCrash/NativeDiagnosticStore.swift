import Foundation

enum NativeAppPhase: String, Codable {
    case inactive, foreground, cleanExit
}

struct NativeDiagnosticLaunch: Codable {
    let date: Date
    let process: Int32
    let version: String
    let build: String
    let system: String

    func matches(_ other: Self) -> Bool {
        version == other.version && build == other.build && system == other.system
    }
}

/// All reads and updates run under the capture lock, including callbacks from MetricKit.
final class NativeDiagnosticStore {
    private struct Run: Codable {
        let launch: NativeDiagnosticLaunch
        let identity: NativeArtifactIdentityValue?
        var phase: NativeAppPhase = .inactive
        var end: Date?
        var fatalID: UUID?

        func contains(_ timestamp: String) -> Bool {
            guard let end, let time = NativeCrashTimestamp(timestamp),
                  let start = NativeCrashTimestamp(launch.date.ISO8601Format()),
                  let finish = NativeCrashTimestamp(end.ISO8601Format(.init(includingFractionalSeconds: true)))
            else {
                return false
            }
            return start <= time && time <= finish
        }

        func matches(_ diagnostic: NativeDiagnostic) -> Bool {
            guard launch.build == diagnostic.build, diagnostic.interval.end >= launch.date,
                  end.map({ diagnostic.interval.start < $0 }) ?? true
            else {
                return false
            }
            return diagnostic.process == nil || diagnostic.process == launch.process
        }
    }

    private struct Journal: Codable {
        var current: Run
        var history: [Run] = []
        var pending: [NativeDiagnosticRecord] = []
        var seen: [Data] = []

        mutating func resolve(
            _ diagnostic: NativeDiagnostic, run index: Int, limit: Int, mergeable: inout UUID?,
        ) -> Bool {
            let run = history[index]
            if let id = run.fatalID {
                guard id == mergeable, let position = pending.firstIndex(where: { $0.id == id }) else {
                    return false
                }
                pending[position] = diagnostic.record(id: id, identity: run.identity)
                mergeable = nil
            } else {
                let id = UUID()
                history[index].fatalID = id
                appendFatal(diagnostic.record(id: id, identity: run.identity), limit: limit)
            }
            return true
        }

        mutating func appendFatal(_ record: NativeDiagnosticRecord, limit: Int) {
            if pending.count >= limit {
                pending.remove(at: pending.firstIndex(where: { !$0.kind.isFatal }) ?? 0)
            }
            pending.append(record)
        }
    }

    private let current: Run
    private let file: NativeIncidentFile
    private let limit: Int
    private var mergeableID: UUID?
    private let deadline = DispatchTime.now() + .seconds(30)

    var waiting: Bool {
        mergeableID != nil && DispatchTime.now() < deadline
    }

    init(
        configuration: NativeCrashConfiguration,
        launch: NativeDiagnosticLaunch,
        reports: any CrashReportStoring,
        hang: NativeHangIncident?,
    ) throws {
        limit = configuration.maxStoredReports
        file = try NativeIncidentFile(
            directory: configuration.storageDirectory,
            name: "diagnostics-v1.record",
            maxBytes: 512 * 1024,
        )
        current = Run(launch: launch, identity: configuration.artifactIdentity.map(NativeArtifactIdentityValue.init))
        var journal: Journal
        do {
            journal = try read() ?? Journal(current: current)
        } catch let error as NativeCrashError where error.code == .reportCorrupt {
            journal = Journal(current: current)
        }
        if journal.current.launch.date < launch.date {
            var previous = journal.current
            previous.end = launch.date
            previous.fatalID = fatalID(in: previous, reports: reports, hang: hang)
            let active = previous.phase == .foreground && previous.launch.matches(launch)
            if active, previous.fatalID == nil, reports.previousExit != .expected {
                let kind: NativeDiagnosticKind = reports.previousExit == .memoryPressure
                    ? .suspectedMemory : .foregroundTermination
                let id = UUID()
                previous.fatalID = id
                mergeableID = id
                journal.appendFatal(NativeDiagnosticRecord(
                    id: id, date: launch.date, kind: kind, identity: previous.identity,
                ), limit: limit)
            }
            journal.history.append(previous)
            journal.history = Array(journal.history.suffix(32))
        }
        journal.current = current
        try write(journal)
    }

    func setPhase(_ phase: NativeAppPhase) throws {
        if phase != .foreground {
            mergeableID = nil
        }
        var journal = try read() ?? Journal(current: current)
        guard journal.current.phase != phase else {
            return
        }
        journal.current.phase = phase
        try write(journal)
    }

    func receive(_ diagnostics: [NativeDiagnostic], now: DispatchTime) throws {
        guard var journal = try read() else {
            return
        }
        var mergeable = now < deadline ? mergeableID : nil
        var changed = false
        for diagnostic in diagnostics.prefix(64) {
            let matches = journal.history.indices.filter { journal.history[$0].matches(diagnostic) }
            if diagnostic.kind.isFatal {
                guard matches.count == 1, let index = matches.first,
                      journal.resolve(diagnostic, run: index, limit: limit, mergeable: &mergeable)
                else {
                    continue
                }
            } else {
                let run = journal.current.matches(diagnostic) ? journal.current : matches.last
                    .map { journal.history[$0] }
                guard let run, journal.pending.count < limit else {
                    continue
                }
                let key = try diagnostic.fingerprint()
                guard !journal.seen.contains(key) else {
                    continue
                }
                journal.seen.append(key)
                journal.pending.append(diagnostic.record(id: UUID(), identity: run.identity))
            }
            changed = true
        }
        if changed {
            try write(journal)
            mergeableID = mergeable
        }
    }

    func records(ownerNonce: UUID) throws -> [NativeCrashRecord] {
        let records = try read()?.pending.map { try $0.makeRecord(ownerNonce: ownerNonce) } ?? []
        mergeableID = nil
        return records
    }

    func count() throws -> Int {
        try read()?.pending.count ?? 0
    }

    func acknowledge(_ record: NativeCrashRecord) throws {
        guard var journal = try read(),
              let index = journal.pending.firstIndex(where: { $0.id.uuidString.lowercased() == record.eventID }),
              try journal.pending[index].digest() == record.digest
        else {
            throw NativeCrashError(.reportChanged)
        }
        journal.pending.remove(at: index)
        try write(journal)
    }

    func purge() throws {
        try file.delete(ifPresent: true)
        mergeableID = nil
    }

    private func read() throws -> Journal? {
        guard let data = try file.read() else {
            return nil
        }
        guard let journal = try? JSONDecoder().decode(Journal.self, from: data),
              journal.history.count <= 32, journal.pending.count <= 32, journal.seen.count <= 64
        else {
            throw NativeCrashError(.reportCorrupt)
        }
        return journal
    }

    private func write(_ journal: Journal) throws {
        var journal = journal
        journal.pending = Array(journal.pending.suffix(limit))
        journal.seen = Array(journal.seen.suffix(64))
        try file.write(JSONEncoder().encode(journal))
    }

    private func fatalID(in run: Run, reports: any CrashReportStoring, hang: NativeHangIncident?) -> UUID? {
        for id in reports.reportIDs.prefix(32) {
            guard let raw = reports.report(for: id),
                  let header = raw["report"] as? [String: Any],
                  let uuid = header["id"] as? String, let eventID = UUID(uuidString: uuid),
                  let timestamp = header["timestamp"] as? String,
                  run.contains(timestamp)
            else {
                continue
            }
            return eventID
        }
        guard let hang, hang.state == .ongoing, run.contains(hang.timestamp) else {
            return nil
        }
        return UUID(uuidString: hang.eventID)
    }
}
