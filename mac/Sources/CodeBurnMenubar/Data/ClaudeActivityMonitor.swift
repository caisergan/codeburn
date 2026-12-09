import CoreServices
import Foundation

/// "Keep Claude session numbers live while Claude is working". On by default;
/// off restores the old behaviour, where limits are read only when the popover
/// opens, a window resets, or the quota cadence says so.
enum ClaudeLiveReadingPreference {
    static let defaultsKey = "codeburn.claudeSessions.liveWhileActive"

    static func isEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: defaultsKey) as? Bool ?? true
    }
}

/// Knows when Claude Code last wrote a transcript, from FSEvents on the default
/// Claude config directory's `projects/` tree. No polling: the stream wakes the
/// app only when a transcript is written, and the refresh loop asks
/// `lastWriteAt` on its own ticks.
///
/// Antigravity's conversations use one too (`AntigravityActivity.monitor`),
/// with its own file suffixes and several directories.
final class ClaudeActivityMonitor: @unchecked Sendable {
    static let shared = ClaudeActivityMonitor()

    private let lock = NSLock()
    private var _lastWriteAt: Date?
    private var _lastWrittenPath: String?
    private var _onFileWrite: (@Sendable (_ path: String, _ at: Date) -> Void)?
    private var stream: FSEventStreamRef?
    private var watchedPaths: [String] = []
    private let queue: DispatchQueue
    /// The file names that count as a write.
    let suffixes: [String]

    init(
        label: String = "org.agentseal.codeburn.claude-activity",
        suffixes: [String] = [".jsonl"],
        onFileWrite: (@Sendable (_ path: String, _ at: Date) -> Void)? = nil
    ) {
        self.queue = DispatchQueue(label: label, qos: .utility)
        self.suffixes = suffixes
        self._onFileWrite = onFileWrite
    }

    var lastWriteAt: Date? {
        lock.lock()
        defer { lock.unlock() }
        return _lastWriteAt
    }

    var lastWrittenPath: String? {
        lock.lock()
        defer { lock.unlock() }
        return _lastWrittenPath
    }

    /// Optional lightweight callback fired off-lock whenever a watched file with
    /// a matching suffix is created or modified.
    var onFileWrite: (@Sendable (_ path: String, _ at: Date) -> Void)? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _onFileWrite
        }
        set {
            lock.lock()
            _onFileWrite = newValue
            lock.unlock()
        }
    }

    /// Test seam and FSEvents callback target.
    func noteWrite(at date: Date = Date(), path: String? = nil) {
        lock.lock()
        if _lastWriteAt.map({ date > $0 }) ?? true {
            _lastWriteAt = date
            if let path { _lastWrittenPath = path }
        } else if let path, _lastWrittenPath == nil {
            _lastWrittenPath = path
        }
        let callback = _onFileWrite
        lock.unlock()
        if let path, let callback {
            callback(path, date)
        }
    }

    /// The directory V1 follows: the default account's transcripts. Readings
    /// come from the default account, so another account's activity would not
    /// move the numbers they feed.
    static func defaultProjectsDirectory(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: String = NSHomeDirectory()
    ) -> String? {
        UsageDataChangeGuard.claudeConfigDirectories(environment: environment, homeDirectory: homeDirectory)
            .first
            .map { ($0 as NSString).appendingPathComponent("projects") }
    }

    /// Starts (or re-targets) the stream. Idempotent for the same path.
    func start(path: String? = ClaudeActivityMonitor.defaultProjectsDirectory()) {
        guard let path else { return }
        start(paths: [path])
    }

    /// Watches every existing directory in `paths`. Idempotent for the same
    /// set.
    func start(paths: [String]) {
        lock.lock()
        defer { lock.unlock() }
        let existing = paths.filter { FileManager.default.fileExists(atPath: $0) }
        guard !existing.isEmpty, existing != watchedPaths || stream == nil else { return }
        stopLocked()

        var context = FSEventStreamContext(
            version: 0,
            info: Unmanaged.passUnretained(self).toOpaque(),
            retain: nil,
            release: nil,
            copyDescription: nil
        )
        let callback: FSEventStreamCallback = { _, info, count, paths, flags, _ in
            guard let info else { return }
            let monitor = Unmanaged<ClaudeActivityMonitor>.fromOpaque(info).takeUnretainedValue()
            let names = Unmanaged<CFArray>.fromOpaque(paths).takeUnretainedValue() as? [String] ?? []
            var seen = Set<String>()
            let now = Date()
            for index in 0..<count {
                let flag = Int(flags[index])
                let isFile = flag & kFSEventStreamEventFlagItemIsFile != 0
                let written = flag & (kFSEventStreamEventFlagItemModified | kFSEventStreamEventFlagItemCreated) != 0
                let name = index < names.count ? names[index] : ""
                if isFile, written, !name.isEmpty,
                   monitor.suffixes.contains(where: { name.hasSuffix($0) }),
                   seen.insert(name).inserted {
                    monitor.noteWrite(at: now, path: name)
                }
            }
        }
        let flags = FSEventStreamCreateFlags(
            kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagUseCFTypes | kFSEventStreamCreateFlagIgnoreSelf
        )
        guard let created = FSEventStreamCreate(
            kCFAllocatorDefault,
            callback,
            &context,
            existing as CFArray,
            FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
            5.0,
            flags
        ) else { return }
        FSEventStreamSetDispatchQueue(created, queue)
        guard FSEventStreamStart(created) else {
            FSEventStreamInvalidate(created)
            FSEventStreamRelease(created)
            return
        }
        stream = created
        watchedPaths = existing
    }

    func stop() {
        lock.lock()
        defer { lock.unlock() }
        stopLocked()
    }

    private func stopLocked() {
        guard let stream else { return }
        FSEventStreamStop(stream)
        FSEventStreamInvalidate(stream)
        FSEventStreamRelease(stream)
        self.stream = nil
        watchedPaths = []
    }
}
