#if os(iOS) && canImport(MetricKit)
    import Darwin
    import Foundation
    @_spi(CrashReplay) import LogBrew
    import MetricKit
    import UIKit

    final class NativeDiagnosticObserver: NSObject, MXMetricManagerSubscriber, @unchecked Sendable {
        private weak var capture: NativeCrashCapture?
        private var observers: [NSObjectProtocol] = []
        private var reports: Task<Void, Never>?

        static func launch() -> NativeDiagnosticLaunch? {
            let bundle = Bundle.main
            guard bundle.bundleURL.pathExtension == "app",
                  let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
                  let build = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String
            else {
                return nil
            }
            return NativeDiagnosticLaunch(
                date: Date(), process: getpid(), version: version, build: build,
                system: ProcessInfo.processInfo.operatingSystemVersionString,
            )
        }

        init(capture: NativeCrashCapture) {
            self.capture = capture
            super.init()
            observe(UIApplication.didBecomeActiveNotification, .foreground)
            observe(UIApplication.willResignActiveNotification, .inactive)
            observe(UIApplication.didEnterBackgroundNotification, .inactive)
            observe(UIApplication.willTerminateNotification, .cleanExit)
            atexit_b { [weak capture] in
                try? capture?.recordPhase(.cleanExit)
            }
            DispatchQueue.main.async { [weak self] in
                if UIApplication.shared.applicationState == .active {
                    self?.update(.foreground)
                }
            }
            #if compiler(>=6.4) && !targetEnvironment(macCatalyst)
                if #available(iOS 27, *) {
                    reports = Task.detached(priority: .utility) { [weak capture] in
                        let manager = MetricManager()
                        for await report in manager.diagnosticReports {
                            guard !Task.isCancelled, let capture else {
                                break
                            }
                            if let value = NativeDiagnostic(report) {
                                try? capture.recordDiagnostics([value])
                            }
                        }
                    }
                    return
                }
            #endif
            MXMetricManager.shared.add(self)
        }

        deinit {
            observers.forEach(NotificationCenter.default.removeObserver)
            if let reports {
                reports.cancel()
            } else {
                MXMetricManager.shared.remove(self)
            }
        }

        private func observe(_ name: Notification.Name, _ phase: NativeAppPhase) {
            observers.append(NotificationCenter.default.addObserver(
                forName: name, object: nil, queue: .main,
            ) { [weak self] _ in
                self?.update(phase)
            })
        }

        private func update(_ phase: NativeAppPhase) {
            let debugged = phase == .foreground && NativeHangSafetyPolicy().isDebuggerAttached()
            try? capture?.recordPhase(debugged ? .inactive : phase)
        }

        func didReceive(_ payloads: [MXDiagnosticPayload]) {
            for payload in payloads.prefix(32) {
                try? capture?.recordDiagnostics(payload.diagnostics)
            }
        }
    }

    private extension MXDiagnosticPayload {
        var diagnostics: [NativeDiagnostic] {
            guard timeStampEnd >= timeStampBegin else {
                return []
            }
            let interval = DateInterval(start: timeStampBegin, end: timeStampEnd)
            func diagnostic(
                _ source: MXDiagnostic, _ tree: MXCallStackTree, kind: NativeDiagnosticKind,
                duration: Measurement<UnitDuration>? = nil, writes: Measurement<UnitInformationStorage>? = nil,
            ) -> NativeDiagnostic {
                let metadata = source.metaData
                var process: Int32?
                if #available(iOS 17, *), metadata.pid > 0 {
                    process = metadata.pid
                }
                return NativeDiagnostic(
                    kind: kind, interval: interval, process: process, build: metadata.applicationBuildVersion,
                    frames: MetricKitFrames.legacy(
                        tree.jsonRepresentation(),
                        architecture: metadata.platformArchitecture,
                    ),
                    durationMs: duration
                        .flatMap { try? NativeHangDuration.validated($0.converted(to: .milliseconds).value) },
                    bytesWritten: writes.flatMap { UInt64(exactly: $0.converted(to: .bytes).value) },
                )
            }

            var values = (crashDiagnostics ?? []).prefix(32).map {
                diagnostic($0, $0.callStackTree, kind: .crash(reason: $0.terminationReason))
            }
            values += (cpuExceptionDiagnostics ?? []).prefix(32).map {
                diagnostic($0, $0.callStackTree, kind: .cpu, duration: $0.totalCPUTime)
            }
            values += (diskWriteExceptionDiagnostics ?? []).prefix(32).map {
                diagnostic($0, $0.callStackTree, kind: .diskWrite, writes: $0.totalWritesCaused)
            }
            values += (hangDiagnostics ?? []).prefix(32).map {
                diagnostic($0, $0.callStackTree, kind: .hang, duration: $0.hangDuration)
            }
            return values
        }
    }

    #if compiler(>=6.4) && !targetEnvironment(macCatalyst)
        @available(iOS 27, *)
        private extension NativeDiagnostic {
            init?(_ report: DiagnosticReport) {
                let tree: CallStackTree
                let kind: NativeDiagnosticKind
                var duration: Measurement<UnitDuration>?
                var writes: Measurement<UnitInformationStorage>?
                switch report.result {
                case let .crash(crash):
                    tree = crash.callStackTree
                    kind = crash
                        .terminationCategory == .watchdog ? .watchdog :
                        .crash(reason: crash.terminationReason?.rawValue)
                case let .memoryException(memory):
                    tree = memory.callStackTree
                    kind = .memory
                case let .cpuException(cpu):
                    tree = cpu.callStackTree
                    duration = cpu.totalCPUTime
                    kind = .cpu
                case let .diskWriteException(disk):
                    tree = disk.callStackTree
                    writes = disk.totalBytesWritten
                    kind = .diskWrite
                case let .hang(hang):
                    tree = hang.callStackTree
                    duration = hang.hangDuration
                    kind = .hang
                default:
                    return nil
                }
                let environment = report.environment
                let threads = tree.callStackThreads
                let thread = threads.first(where: { $0.threadAttributed == true }) ?? threads.first
                let frames = MetricKitFrames.path(
                    thread?.rootFrames ?? [], architecture: environment.platformArchitecture,
                    samples: \.sampleCount, children: \.subFrames,
                ) { ($0.binaryUUID, $0.offsetIntoBinaryTextSegment) }
                self.init(
                    kind: kind, interval: report.timeRange, process: environment.pid,
                    build: environment.applicationBuildVersion, frames: frames,
                    durationMs: duration
                        .flatMap { try? NativeHangDuration.validated($0.converted(to: .milliseconds).value) },
                    bytesWritten: writes.flatMap { UInt64(exactly: $0.converted(to: .bytes).value) },
                )
            }
        }
    #endif
#endif
