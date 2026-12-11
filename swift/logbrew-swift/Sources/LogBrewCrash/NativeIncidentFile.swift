import Darwin
import Foundation

struct NativeIncidentFile {
    private let maxBytes: Int
    private let recordURL: URL
    private let temporaryURL: URL
    private let lease: CrashStorageLease

    init(directory: URL, name: String, maxBytes: Int) throws {
        self.maxBytes = maxBytes
        let directory = CrashStorageDirectory.normalized(directory)
        lease = try CrashStorageDirectory.prepare(directory)
        recordURL = directory.appendingPathComponent(name, isDirectory: false)
        temporaryURL = directory.appendingPathComponent("\(name).tmp", isDirectory: false)
        try removeStaleTemporary()
    }

    func delete(ifPresent: Bool = false) throws {
        try lease.verify()
        if unlink(recordURL.path) != 0, !ifPresent || errno != ENOENT {
            throw NativeCrashError(.reportDeletionFailed)
        }
        try lease.synchronize()
        guard try read() == nil else {
            throw NativeCrashError(.reportDeletionFailed)
        }
    }

    func read() throws -> Data? {
        try lease.verify()
        let descriptor = open(recordURL.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        if descriptor < 0 {
            if errno == ENOENT {
                return nil
            }
            throw NativeCrashError(.storageUnsupported)
        }
        defer { close(descriptor) }

        var information = stat()
        guard fstat(descriptor, &information) == 0,
              information.st_mode & S_IFMT == S_IFREG,
              information.st_mode & 0o077 == 0,
              information.st_size > 0,
              information.st_size <= maxBytes
        else {
            throw NativeCrashError(.reportCorrupt)
        }
        var data = Data(count: Int(information.st_size))
        let count = data.withUnsafeMutableBytes { buffer -> Int in
            guard let base = buffer.baseAddress else {
                return -1
            }
            var consumed = 0
            while consumed < buffer.count {
                let result = Darwin.read(descriptor, base.advanced(by: consumed), buffer.count - consumed)
                if result <= 0 {
                    return -1
                }
                consumed += result
            }
            return consumed
        }
        guard count == data.count else {
            throw NativeCrashError(.reportCorrupt)
        }
        return data
    }

    func write(_ data: Data) throws {
        try lease.verify()
        guard data.count <= maxBytes else {
            throw NativeCrashError(.reportCorrupt)
        }
        try removeStaleTemporary()
        let descriptor = open(
            temporaryURL.path,
            O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
            S_IRUSR | S_IWUSR,
        )
        guard descriptor >= 0 else {
            throw NativeCrashError(.storageUnsupported)
        }

        var succeeded = false
        defer {
            close(descriptor)
            if !succeeded {
                unlink(temporaryURL.path)
            }
        }
        let written = data.withUnsafeBytes { buffer -> Bool in
            guard let base = buffer.baseAddress else {
                return false
            }
            var consumed = 0
            while consumed < buffer.count {
                let result = Darwin.write(descriptor, base.advanced(by: consumed), buffer.count - consumed)
                if result <= 0 {
                    return false
                }
                consumed += result
            }
            return true
        }
        guard written,
              fsync(descriptor) == 0,
              rename(temporaryURL.path, recordURL.path) == 0
        else {
            throw NativeCrashError(.storageUnsupported)
        }
        try lease.synchronize()
        succeeded = true
    }

    private func removeStaleTemporary() throws {
        var information = stat()
        if lstat(temporaryURL.path, &information) != 0 {
            if errno == ENOENT {
                return
            }
            throw NativeCrashError(.storageUnsupported)
        }
        guard information.st_mode & S_IFMT == S_IFREG,
              information.st_mode & 0o077 == 0,
              unlink(temporaryURL.path) == 0
        else {
            throw NativeCrashError(.storageUnsupported)
        }
        try lease.synchronize()
    }
}
