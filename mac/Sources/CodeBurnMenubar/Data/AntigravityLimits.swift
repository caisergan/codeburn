import Foundation

/// `codeburn limits --provider antigravity --format json`: Antigravity 5-hour
/// sessions and weeks at API prices, one report per quota group. Each group's
/// report has the shape of Claude's, so the Sessions | Weeks views render it
/// unchanged. See docs/design/antigravity-session-usage.md.
struct AntigravityLimitsReport: Decodable, Equatable, Sendable {
    struct Group: Decodable, Equatable, Sendable, Identifiable {
        /// The bucket id prefix: "gemini", "3p".
        let id: String
        /// "Gemini Models", "Claude and GPT models".
        let name: String
        let models: [String]
        let report: ClaudeLimitsReport

        /// The name without its trailing "Models", for the group switch.
        var shortName: String {
            let trimmed = name.replacingOccurrences(of: #"\s+models?$"#, with: "", options: [.regularExpression, .caseInsensitive])
            return trimmed.isEmpty ? name : trimmed
        }

        /// Whether the group has anything to show: a session, or a week with
        /// spend or use.
        var hasActivity: Bool {
            !report.sessions.isEmpty || report.weeks.contains { $0.spentUSD > 0 || ($0.usedPct ?? 0) >= 1 }
        }

        /// When the group was last used, for picking the group shown first.
        var lastActiveAt: Date? {
            report.sessions.map { $0.running ? Date.distantFuture : $0.end }.max()
        }
    }

    struct AccountSummary: Decodable, Equatable, Sendable, Identifiable {
        let id: String
        let email: String?
        let label: String?
        let plan: String?
        let lastSeenAt: Date?
        let active: Bool
        let isLegacy: Bool?
        let hasReadings: Bool
        let hasCalls: Bool

        private enum CodingKeys: String, CodingKey {
            case id, email, label, plan, lastSeenAt, active, isLegacy, hasReadings, hasCalls
        }

        init(
            id: String,
            email: String? = nil,
            label: String? = nil,
            plan: String? = nil,
            lastSeenAt: Date? = nil,
            active: Bool = false,
            isLegacy: Bool? = nil,
            hasReadings: Bool = false,
            hasCalls: Bool = false
        ) {
            self.id = id
            self.email = email
            self.label = label
            self.plan = plan
            self.lastSeenAt = lastSeenAt
            self.active = active
            self.isLegacy = isLegacy
            self.hasReadings = hasReadings
            self.hasCalls = hasCalls
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            email = try c.decodeIfPresent(String.self, forKey: .email)
            label = try c.decodeIfPresent(String.self, forKey: .label)
            plan = try c.decodeIfPresent(String.self, forKey: .plan)
            lastSeenAt = try c.decodeIfPresent(Date.self, forKey: .lastSeenAt)
            active = try c.decodeIfPresent(Bool.self, forKey: .active) ?? false
            isLegacy = try c.decodeIfPresent(Bool.self, forKey: .isLegacy)
            hasReadings = try c.decodeIfPresent(Bool.self, forKey: .hasReadings) ?? false
            hasCalls = try c.decodeIfPresent(Bool.self, forKey: .hasCalls) ?? false
        }
    }

    let generatedAt: Date
    let plan: String?
    let readingsThrough: Date?
    let groups: [Group]
    let accountId: String?
    let activeAccountId: String?
    let accounts: [AccountSummary]?

    /// The groups worth a switch: those with activity, else the first one.
    var shownGroups: [Group] {
        let active = groups.filter(\.hasActivity)
        if !active.isEmpty { return active }
        return groups.first.map { [$0] } ?? []
    }

    /// The group with a running session, else the one used last.
    var defaultGroupID: String? {
        shownGroups.max { ($0.lastActiveAt ?? .distantPast) < ($1.lastActiveAt ?? .distantPast) }?.id
    }

    static func decode(_ data: Data) throws -> AntigravityLimitsReport {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let raw = try decoder.singleValueContainer().decode(String.self)
            if let date = ClaudeLimitsReport.parseDate(raw) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "bad date \(raw)"))
        }
        return try decoder.decode(AntigravityLimitsReport.self, from: data)
    }
}

/// Every Antigravity quota check, appended to
/// `antigravity-limit-readings.jsonl` in the CodeBurn cache directory with the
/// same file rules as Claude's log (0600, one `O_APPEND` write per line, 35-day
/// pruning). Each line holds every group's 5-hour and weekly bucket as percent
/// used; the CLI drops idle buckets, whose reset keeps sliding.
enum AntigravityLimitReadingLog {
    static let filename = "antigravity-limit-readings.jsonl"

    static let shared = ClaudeLimitReadingLog(
        path: (CodeBurnCacheDirectory.resolve() as NSString).appendingPathComponent(filename)
    )

    // ISO8601DateFormatter is documented thread-safe once configured.
    nonisolated(unsafe) private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static func bucket(_ bucket: AntigravityUsage.Group.Bucket?) -> [String: Any]? {
        guard let bucket, bucket.remainingFraction.isFinite else { return nil }
        // Two decimals: Google reports fractions such as 0.99, and 1 − 0.99
        // would otherwise log as 1.0000000000000009.
        let used = (bucket.usedPercent * 100).rounded() / 100
        return ["pct": used, "resetsAt": bucket.resetsAt.map(isoFormatter.string(from:)) ?? NSNull()]
    }

    /// The line for one successful read, or nil when the payload had no
    /// groups (the legacy per-model status payload).
    static func successLine(_ usage: AntigravityUsage, at now: Date) -> [String: Any]? {
        guard !usage.groups.isEmpty else { return nil }
        var line: [String: Any] = ["at": isoFormatter.string(from: now), "ok": true, "source": usage.source == .local ? "local" : "remote"]
        if let accountId = usage.accountId, !accountId.isEmpty { line["account"] = accountId }
        if let plan = usage.plan, !plan.isEmpty { line["plan"] = plan }
        line["groups"] = usage.groups.map { group -> [String: Any] in
            var row: [String: Any] = ["id": group.id, "name": group.name, "models": group.models]
            if let five = bucket(group.fiveHour) { row["five_hour"] = five }
            if let week = bucket(group.weekly) { row["seven_day"] = week }
            return row
        }
        return line
    }

    static func failureLine(
        _ reason: ClaudeLimitReadingLog.FailureReason,
        accountId: String? = nil,
        at now: Date
    ) -> [String: Any] {
        var line = ClaudeLimitReadingLog.failureLine(reason, retryAfter: nil, at: now)
        if let accountId, !accountId.isEmpty {
            line["account"] = accountId
        }
        return line
    }

    static func record(_ usage: AntigravityUsage, at now: Date = Date(), log: ClaudeLimitReadingLog = shared) async {
        if let line = successLine(usage, at: now) {
            await log.recordLine(line, at: now)
        } else if let accountId = usage.accountId, !accountId.isEmpty {
            await log.recordLine(failureLine(.noWindows, accountId: accountId, at: now), at: now)
        } else {
            await log.recordFailure(.noWindows, retryAfter: nil, at: now)
        }
    }

    /// No sign-in at all is the routine "not connected" state, not a gap in
    /// readings, so it is not logged.
    static func failureReason(_ error: Error) -> ClaudeLimitReadingLog.FailureReason? {
        guard let fetch = error as? AntigravitySubscriptionService.FetchError else { return .network }
        switch fetch {
        case .disconnected: return nil
        case .signedOut: return .auth
        case .network, .remote: return .network
        }
    }

    static func recordFailure(
        _ error: Error,
        accountId: String? = nil,
        at now: Date = Date(),
        log: ClaudeLimitReadingLog = shared
    ) async {
        guard !(error is CancellationError), let reason = failureReason(error) else { return }
        if let accountId, !accountId.isEmpty {
            await log.recordLine(failureLine(reason, accountId: accountId, at: now), at: now)
        } else {
            await log.recordFailure(reason, retryAfter: nil, at: now)
        }
    }
}

/// "Keep Antigravity session numbers live while Antigravity is working". On
/// by default, like Claude's: quota is read every 2 minutes (5 in Low Power
/// Mode) while a conversation was written in the last 10 minutes, and for 10
/// minutes after.
enum AntigravityLiveReadingPreference {
    static let defaultsKey = "codeburn.antigravitySessions.liveWhileActive"

    static func isEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: defaultsKey) as? Bool ?? true
    }
}

/// Where Antigravity writes its conversations: the app, `agy` and the IDE.
enum AntigravityActivity {
    static let monitor = ClaudeActivityMonitor(
        label: "org.agentseal.codeburn.antigravity-activity",
        suffixes: [".db", ".db-wal", ".pb"]
    )

    static func watchedDirectories(homeDirectory: String = NSHomeDirectory()) -> [String] {
        let gemini = (homeDirectory as NSString).appendingPathComponent(".gemini")
        return ["antigravity", "antigravity-cli", "antigravity-ide"]
            .map { (gemini as NSString).appendingPathComponent($0) }
            .filter { FileManager.default.fileExists(atPath: $0) }
    }

    /// Extracts the cascade/conversation id from a watched Antigravity file path
    /// (e.g. `.../conversations/<uuid>.db-wal` -> `<uuid>`). Returns nil for files
    /// outside `conversations/` or `implicit/`, or without a known conversation suffix.
    static func cascadeId(fromPath path: String) -> String? {
        let url = URL(fileURLWithPath: path)
        let parent = url.deletingLastPathComponent().lastPathComponent.lowercased()
        guard parent == "conversations" || parent == "implicit" else { return nil }
        let filename = url.lastPathComponent
        let lower = filename.lowercased()
        let stem: String
        if lower.hasSuffix(".db-wal") {
            stem = String(filename.dropLast(".db-wal".count))
        } else if lower.hasSuffix(".db") {
            stem = String(filename.dropLast(".db".count))
        } else if lower.hasSuffix(".pb") {
            stem = String(filename.dropLast(".pb".count))
        } else {
            return nil
        }
        let trimmed = stem.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
