import Foundation
@_spi(CrashReplay) import LogBrew
@testable import LogBrewCrash
import Testing

@Suite("iOS diagnostic replay")
struct NativeDiagnosticTests {
    @Test("only an active, unclosed run of the same app and OS produces a fallback")
    func foregroundExit() throws {
        for phase in [NativeAppPhase.inactive, .cleanExit, .foreground] {
            let fixture = DiagnosticFixture()
            defer { fixture.remove() }
            let first = try fixture.launch()
            try first.recordPhase(.foreground)
            try first.recordPhase(phase)
            let next = try fixture.launch(after: 60)
            let records = try next.pendingReports()
            if phase == .foreground {
                #expect(records.map(\.mechanism) == [.foregroundTermination])
                let retained = try next.replayPendingReports { _ in false }
                #expect(retained.pending == 1)
                let third = try fixture.launch(after: 90)
                #expect(try third.pendingReports().map(\.eventID) == records.map(\.eventID))
                #expect(try third.replayPendingReports { _ in true }.acknowledged == 1)
                #expect(try third.status().pending == 0)
            } else {
                #expect(records.isEmpty)
            }
        }
    }

    @Test("a clean shutdown outweighs the marker, while critical memory is an inference")
    func exitEvidence() throws {
        let fixture = DiagnosticFixture()
        defer { fixture.remove() }
        try fixture.launch().recordPhase(.foreground)
        let clean = try fixture.launch(after: 60, exit: .expected)
        #expect(try clean.pendingReports().isEmpty)
        try clean.recordPhase(.foreground)
        let next = try fixture.launch(after: 90, exit: .memoryPressure)
        let records = try next.pendingReports()
        #expect(records.map(\.mechanism) == [.memoryTermination])
        let client = try fixture.client()
        try #require(records.first).enqueue(in: client)
        #expect(try client.previewJSON().contains("foreground_marker"))
    }

    @Test("an upgrade invalidates the previous foreground marker")
    func upgrade() throws {
        let fixture = DiagnosticFixture()
        defer { fixture.remove() }
        try fixture.launch().recordPhase(.foreground)
        let updated = try fixture.launch(after: 60, build: "2")
        #expect(try updated.pendingReports().isEmpty)
        try updated.recordPhase(.foreground)
        let upgraded = try fixture.launch(after: 120, build: "2", system: "18")
        #expect(try upgraded.pendingReports().isEmpty)
    }

    @Test("watchdog and memory diagnostics replace the marker with one symbolication-ready crash")
    func merge() async throws {
        let tree = Data("""
        {"callStacks":[
          {"threadAttributed":false,"callStackRootFrames":[]},
          {"threadAttributed":true,"callStackRootFrames":[{
            "binaryName":"private-value","binaryUUID":"AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
            "offsetIntoBinaryTextSegment":42,"address":123456789,"subFrames":[
              {"binaryUUID":"11111111-2222-3333-4444-555555555555","offsetIntoBinaryTextSegment":12,"sampleCount":2},
              {"binaryUUID":"11111111-2222-3333-4444-555555555555","offsetIntoBinaryTextSegment":99,"sampleCount":1}
            ]
          }]}
        ]}
        """.utf8)
        let frames = MetricKitFrames.legacy(tree, architecture: "arm64")
        for (reason, mechanism) in [
            ("RUNNINGBOARD 0x8BADF00D private-value", NativeCrashMechanism.watchdog),
            ("Jetsam per-process-limit private-value", .memoryTermination),
        ] {
            let fixture = DiagnosticFixture()
            defer { fixture.remove() }
            try fixture.launch().recordPhase(.foreground)
            let capture = try fixture.launch(after: 60)
            let value = fixture.diagnostic(.crash(reason: reason), frames: frames)
            try capture.recordDiagnostics([value, value])
            try await capture.waitForPendingDiagnostics()
            let records = try capture.pendingReports()
            #expect(records.map(\.mechanism) == [mechanism])
            let client = try fixture.client()
            try #require(records.first).enqueue(in: client)
            let data = try client.previewJSON()
            #expect(data.contains("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"))
            #expect(data.contains("000000000000002a"))
            #expect(data.contains("000000000000000c"))
            #expect(!data.contains("private-value"))
            #expect(!data.contains("123456789"))
            #expect(data.contains(#""level" : "critical""#))
            #expect(try capture.replayPendingReports { _ in true }.acknowledged == 1)
            try capture.recordDiagnostics([value])
            #expect(try capture.status().pending == 0)
        }
    }

    @Test("a late diagnostic cannot change a timed-out foreground termination")
    func timeout() throws {
        let fixture = DiagnosticFixture()
        defer { fixture.remove() }
        try fixture.launch().recordPhase(.foreground)
        let capture = try fixture.launch(after: 60)
        try capture.recordDiagnostics([fixture.diagnostic(.memory)], now: .now() + .seconds(31))
        #expect(try capture.pendingReports().map(\.mechanism) == [.foregroundTermination])
    }

    @Test("MetricKit replays a missed crash and distinct nonfatal diagnostics once across launches")
    func standalone() throws {
        let fixture = DiagnosticFixture()
        defer { fixture.remove() }
        _ = try fixture.launch()
        let next = try fixture.launch(after: 60)
        var cpu = fixture.diagnostic(.cpu)
        cpu.durationMs = 1250
        var writes = fixture.diagnostic(.diskWrite)
        writes.bytesWritten = 4096
        var hang = fixture.diagnostic(.hang)
        hang.durationMs = 3200
        let payload = [fixture.diagnostic(.crash), cpu, writes, hang]
        try next.recordDiagnostics(payload)
        let client = try fixture.client()
        let records = try next.pendingReports()
        #expect(records.map(\.mechanism) == [.metricKitCrash, .cpuException, .diskWriteException, .deadlock])
        for record in records {
            try record.enqueue(in: client)
        }
        let data = try Data(client.previewJSON().utf8)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let events = try #require(object["events"] as? [[String: Any]])
        let attributes = events.compactMap { $0["attributes"] as? [String: Any] }
        #expect(attributes.compactMap { $0["level"] as? String } == ["critical", "error", "error", "error"])
        let metadata = attributes.compactMap { $0["metadata"] as? [String: Any] }
        #expect(metadata.compactMap { $0["durationMs"] as? Double } == [1250, 3200])
        #expect(metadata.compactMap { $0["bytesWritten"] as? Double } == [4096])
        #expect(try next.replayPendingReports { _ in true }.acknowledged == 4)
        let third = try fixture.launch(after: 120)
        try third.recordDiagnostics(payload)
        #expect(try third.pendingReports().isEmpty)
    }

    @Test("a stale KSCrash report does not suppress a new failure, and a different process cannot claim it")
    func unrelatedReports() throws {
        let fixture = DiagnosticFixture()
        defer { fixture.remove() }
        try fixture.launch(after: 20).recordPhase(.foreground)
        let capture = try fixture.launch(after: 60, reports: [1: sampleRawReport()])
        let other = NativeDiagnostic(
            kind: .memory, interval: DateInterval(start: fixture.start.addingTimeInterval(40), duration: 1),
            process: 999, build: "1", frames: [],
        )
        try capture.recordDiagnostics([other])
        #expect(try capture.pendingReports().map(\.mechanism) == [.signal, .foregroundTermination])
        try capture.purge()
        #expect(try fixture.launch(after: 90).pendingReports().isEmpty)
    }

    @Test("the KSCrash report wins even when MetricKit arrives after acknowledgement")
    func engineDeduplication() throws {
        let fixture = DiagnosticFixture()
        defer { fixture.remove() }
        try fixture.launch().recordPhase(.foreground)
        let next = try fixture.launch(after: 60, reports: [1: sampleRawReport()])
        #expect(try next.pendingReports().map(\.mechanism) == [.signal])
        #expect(try next.replayPendingReports { _ in true }.acknowledged == 1)
        let third = try fixture.launch(after: 120)
        try third.recordDiagnostics([fixture.diagnostic(.crash)])
        #expect(try third.pendingReports().isEmpty)
    }
}

private struct DiagnosticFixture {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let start = Date(timeIntervalSince1970: 1_784_279_400)

    func launch(
        after seconds: Int = 0,
        build: String = "1",
        system: String = "17",
        reports: [Int64: [String: Any]] = [:],
        exit: PreviousExit = .unexplained,
    ) throws -> NativeCrashCapture {
        let launch = NativeDiagnosticLaunch(
            date: start.addingTimeInterval(Double(seconds)),
            process: Int32(100 + seconds),
            version: "1.0",
            build: build,
            system: system,
        )
        let store = FakeCrashReportStore(reports: reports)
        store.previousExit = exit
        let capture = try NativeCrashCapture(
            configuration: NativeCrashConfiguration(storageDirectory: directory),
            driver: FakeCrashEngineDriver(store: store),
            ownership: ProcessCrashCaptureOwnership(),
            diagnosticLaunch: launch,
        )
        try capture.install()
        return capture
    }

    func client() throws -> LogBrewClient {
        try LogBrewClient.create(
            apiKey: "LOGBREW_API_KEY",
            sdkName: "ios-diagnostics",
            sdkVersion: "0.1.0",
            includeAppStartMetric: false,
        )
    }

    func diagnostic(_ kind: NativeDiagnosticKind, frames: [NativeStackFrame] = []) -> NativeDiagnostic {
        NativeDiagnostic(
            kind: kind,
            interval: DateInterval(start: start.addingTimeInterval(11), duration: 0),
            process: 100,
            build: "1",
            frames: frames,
        )
    }

    func remove() {
        try? FileManager.default.removeItem(at: directory)
    }
}
