import Foundation

/// Appends every Codex `/wham/usage` reading (and failure) to
/// `codex-limit-readings.jsonl` in CodeBurn's cache directory. Reuses
/// `ClaudeLimitReadingLog` for 0600 permissions, atomic append and 35-day
/// pruning. See docs/design/codex-session-usage.md.
enum CodexLimitReadingLog {
    static let filename = "codex-limit-readings.jsonl"

    static let shared = ClaudeLimitReadingLog(
        path: (CodeBurnCacheDirectory.resolve() as NSString).appendingPathComponent(filename)
    )

    // ISO8601DateFormatter is documented thread-safe once configured.
    nonisolated(unsafe) private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static func windowPayload(_ window: CodexUsage.Window?) -> [String: Any]? {
        guard let window, window.usedPercent.isFinite else { return nil }
        let used = (window.usedPercent * 100).rounded() / 100
        return [
            "pct": used,
            "resetsAt": window.resetsAt.map(isoFormatter.string(from:)) ?? NSNull(),
        ]
    }

    private static func cleanAccount(_ accountId: String?) -> String? {
        guard let trimmed = accountId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else { return nil }
        return trimmed
    }

    /// One JSON object for a successful reading, or nil when the payload has
    /// neither a 5-hour nor a 7-day window.
    static func successLine(_ usage: CodexUsage, at now: Date = Date()) -> [String: Any]? {
        let fiveHour = windowPayload(usage.fiveHourWindow)
        let sevenDay = windowPayload(usage.weeklyWindow)
        guard fiveHour != nil || sevenDay != nil else { return nil }
        var line: [String: Any] = [
            "at": isoFormatter.string(from: now),
            "ok": true,
            "plan": usage.plan.displayName,
        ]
        if let account = cleanAccount(usage.accountId) { line["account"] = account }
        if let fiveHour { line["five_hour"] = fiveHour }
        if let sevenDay { line["seven_day"] = sevenDay }
        return line
    }

    static func failureLine(
        _ reason: ClaudeLimitReadingLog.FailureReason,
        retryAfter: Int? = nil,
        accountId: String? = nil,
        at now: Date = Date()
    ) -> [String: Any] {
        var line = ClaudeLimitReadingLog.failureLine(reason, retryAfter: retryAfter, at: now)
        if let account = cleanAccount(accountId) {
            line["account"] = account
        }
        return line
    }

    /// Records a successful Codex quota check. Credit-metered workspaces and
    /// plans with non-5h/7d windows (e.g. Free 30-day) carry no 5h/7d buckets
    /// on purpose, so they are skipped rather than logged as `no_windows` gaps.
    static func record(_ usage: CodexUsage, at now: Date = Date(), log: ClaudeLimitReadingLog = shared) async {
        if let line = successLine(usage, at: now) {
            await log.recordLine(line, at: now)
        } else if usage.isCreditMeteredOnly || usage.primary != nil || usage.secondary != nil {
            return
        } else {
            await log.recordLine(failureLine(.noWindows, accountId: usage.accountId, at: now), at: now)
        }
    }

    /// Maps a Codex fetch error to a reading-log failure reason. Not being
    /// connected (or being on API-key mode) is not a gap, so it returns nil.
    static func failureDetails(
        _ error: Error,
        now: Date = Date()
    ) -> (reason: ClaudeLimitReadingLog.FailureReason, retryAfter: Int?)? {
        if error is CancellationError { return nil }
        if let urlError = error as? URLError, urlError.code == .cancelled { return nil }
        guard let fetch = error as? CodexSubscriptionService.FetchError else {
            return (.network, nil)
        }
        switch fetch {
        case .notBootstrapped:
            return nil
        case let .bootstrapFailed(storeErr):
            return storeFailureDetails(storeErr)
        case let .credential(storeErr):
            return storeFailureDetails(storeErr)
        case let .rateLimited(retryAt):
            return (.rateLimited, max(0, Int(retryAt.timeIntervalSince(now).rounded())))
        case .usageDecodeFailed:
            return (.decode, nil)
        case let .usageHTTPError(code, _):
            if code == 401 || code == 403 { return (.auth, nil) }
            if code == 429 { return (.rateLimited, nil) }
            return (.network, nil)
        case let .network(underlying):
            if underlying is CancellationError { return nil }
            if let urlError = underlying as? URLError, urlError.code == .cancelled { return nil }
            return (.network, nil)
        }
    }

    private static func storeFailureDetails(
        _ err: CodexCredentialStore.StoreError
    ) -> (reason: ClaudeLimitReadingLog.FailureReason, retryAfter: Int?)? {
        switch err {
        case .bootstrapNoSource, .bootstrapNotChatGPT:
            return nil
        case .refreshNetworkError:
            return (.network, nil)
        case .refreshHTTPError(let code, _):
            if code == 429 { return (.rateLimited, nil) }
            if code == 401 || code == 403 { return (.auth, nil) }
            return (.network, nil)
        case .bootstrapDecodeFailed, .refreshDecodeFailed, .noRefreshToken, .fileWriteFailed:
            return (.auth, nil)
        }
    }

    static func recordFailure(
        _ error: Error,
        accountId: String? = nil,
        at now: Date = Date(),
        log: ClaudeLimitReadingLog = shared
    ) async {
        guard let details = failureDetails(error, now: now) else { return }
        await log.recordLine(
            failureLine(details.reason, retryAfter: details.retryAfter, accountId: accountId, at: now),
            at: now
        )
    }
}

/// "Keep Codex session numbers live while Codex is working". On by default,
/// like Claude and Antigravity: quota is read every 2 minutes (5 in Low Power
/// Mode) while a Codex rollout was written in the last 10 minutes, and for 10
/// minutes after.
enum CodexLiveReadingPreference {
    static let defaultsKey = "codeburn.codexSessions.liveWhileActive"

    static func isEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: defaultsKey) as? Bool ?? true
    }
}

/// Knows when Codex last wrote a rollout, from FSEvents on `$CODEX_HOME` and
/// `~/.codex` (`sessions/` and `archived_sessions/`).
enum CodexActivity {
    static let monitor = ClaudeActivityMonitor(
        label: "org.agentseal.codeburn.codex-activity",
        suffixes: [".jsonl"]
    )

    static func watchedDirectories(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: String = NSHomeDirectory()
    ) -> [String] {
        var homes: [String] = []
        if let custom = environment["CODEX_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !custom.isEmpty {
            homes.append((custom as NSString).expandingTildeInPath)
        }
        let defaultHome = (homeDirectory as NSString).appendingPathComponent(".codex")
        if !homes.contains(defaultHome) {
            homes.append(defaultHome)
        }

        let fm = FileManager.default
        var dirs: [String] = []
        for home in homes {
            let subdirs = ["sessions", "archived_sessions"]
                .map { (home as NSString).appendingPathComponent($0) }
                .filter { fm.fileExists(atPath: $0) }
            if !subdirs.isEmpty {
                for dir in subdirs where !dirs.contains(dir) { dirs.append(dir) }
            } else if fm.fileExists(atPath: home), !dirs.contains(home) {
                dirs.append(home)
            }
        }
        return dirs
    }
}
