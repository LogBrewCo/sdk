import Foundation
@_spi(CrashReplay) import LogBrew

enum MetricKitFrames {
    static func legacy(_ data: Data, architecture: String) -> [NativeStackFrame] {
        guard data.count <= 4 * 1024 * 1024,
              let tree = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let stacks = tree["callStacks"] as? [[String: Any]],
              let stack = stacks.first(where: { $0["threadAttributed"] as? Bool == true }) ?? stacks.first,
              let roots = stack["callStackRootFrames"] as? [[String: Any]]
        else {
            return []
        }
        return path(roots, architecture: architecture, samples: { $0["sampleCount"] as? Int }, children: {
            $0["subFrames"] as? [[String: Any]] ?? []
        }, address: { frame in
            let uuid = (frame["binaryUUID"] as? String).flatMap(UUID.init(uuidString:))
            return (uuid, frame["offsetIntoBinaryTextSegment"] as? UInt64)
        })
    }

    static func path<Frames: Collection>(
        _ roots: Frames,
        architecture: String,
        samples: (Frames.Element) -> Int?,
        children: (Frames.Element) -> Frames,
        address: (Frames.Element) -> (UUID?, UInt64?),
    ) -> [NativeStackFrame] {
        guard let architecture = NativeStackArchitecture(rawValue: architecture.lowercased()) else {
            return []
        }
        var frames: [NativeStackFrame] = []
        var level = roots
        for _ in 0 ..< 32 {
            guard let frame = level.max(by: { (samples($0) ?? 0) < (samples($1) ?? 0) }) else {
                break
            }
            let (uuid, offset) = address(frame)
            if let uuid, let offset {
                frames.append(NativeStackFrame(
                    imageUuid: uuid.uuidString.lowercased(),
                    architecture: architecture,
                    instructionOffset: String(format: "%016llx", offset),
                ))
            }
            level = children(frame)
        }
        return frames
    }
}
