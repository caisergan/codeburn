import CryptoKit
import Darwin
import Foundation

/// Canonical account identity for Antigravity multi-account attribution.
///
/// The account id is `"acc_" + first 16 lowercase hex chars of SHA-256("codeburn-antigravity-account|" + normalizedEmail)`
/// (20 characters total), matching the TypeScript CLI layer byte-for-byte.
enum AntigravityAccountIdentity {
    static let legacyAccountId = "legacy"
    private static let hashPrefix = "codeburn-antigravity-account|"

    /// Trims whitespace/newlines and validates that the value contains `"@"`.
    /// Preserves original casing for display; hashing always lowercases.
    static func cleanEmail(_ raw: Any?) -> String? {
        guard let string = raw as? String else { return nil }
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.contains("@") else { return nil }
        return trimmed
    }

    static func accountId(forEmail email: String) -> String {
        let normalized = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let digest = SHA256.hash(data: Data((hashPrefix + normalized).utf8))
        let hex = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
        return "acc_\(hex)"
    }

    static func optionalAccountId(forEmail email: String?) -> String? {
        cleanEmail(email).map(accountId(forEmail:))
    }
}

/// Persistent local store for observed Antigravity accounts and their attribution
/// timeline, shared with the TypeScript CLI inside `CodeBurnCacheDirectory`:
///
/// - `antigravity-accounts.json` (mode `0600`, atomic via `SafeFile.write`):
///   account metadata + cached `lastQuota` snapshot per account. Never stores
///   OAuth tokens or secrets.
/// - `antigravity-account-timeline.jsonl` (mode `0600`, `O_APPEND | O_NOFOLLOW`):
///   append-only attribution ledger recording account switches and newly seen
///   `(account, cascadeId)` pairs without spamming repeated polls/WAL flushes.
actor AntigravityAccountStore {
    static let shared = AntigravityAccountStore()

    static let registryFilename = "antigravity-accounts.json"
    static let timelineFilename = "antigravity-account-timeline.jsonl"
    static let currentVersion = 1

    private static let maxSeenCascadePairs = 4096

    // MARK: - Models (shared JSON contract with the CLI)

    struct AccountsRegistry: Codable, Equatable, Sendable {
        var version: Int
        var activeAccountId: String?
        var accounts: [String: AccountRecord]
        /// Tombstones for accounts the user explicitly removed from CodeBurn,
        /// preventing historical logs or older CLI payloads from resurrecting
        /// them as raw `"acc_..."` hashes until the user signs back in.
        var removedAccountIds: [String]?

        static let empty = AccountsRegistry(
            version: AntigravityAccountStore.currentVersion,
            activeAccountId: nil,
            accounts: [:],
            removedAccountIds: nil
        )

        init(
            version: Int = AntigravityAccountStore.currentVersion,
            activeAccountId: String? = nil,
            accounts: [String: AccountRecord] = [:],
            removedAccountIds: [String]? = nil
        ) {
            self.version = version
            self.activeAccountId = activeAccountId
            self.accounts = accounts
            self.removedAccountIds = removedAccountIds
        }

        private enum CodingKeys: String, CodingKey {
            case version, activeAccountId, accounts, removedAccountIds
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            version = try c.decodeIfPresent(Int.self, forKey: .version) ?? AntigravityAccountStore.currentVersion
            activeAccountId = try c.decodeIfPresent(String.self, forKey: .activeAccountId)
            accounts = try c.decodeIfPresent([String: AccountRecord].self, forKey: .accounts) ?? [:]
            removedAccountIds = try c.decodeIfPresent([String].self, forKey: .removedAccountIds)
        }
    }

    struct AccountRecord: Codable, Equatable, Sendable, Identifiable {
        let id: String
        var email: String
        var label: String?
        var plan: String?
        let firstSeenAt: Date
        var lastSeenAt: Date
        var lastQuota: QuotaSnapshot?

        init(
            id: String,
            email: String,
            label: String? = nil,
            plan: String? = nil,
            firstSeenAt: Date,
            lastSeenAt: Date,
            lastQuota: QuotaSnapshot? = nil
        ) {
            self.id = id
            self.email = email
            self.label = label
            self.plan = plan
            self.firstSeenAt = firstSeenAt
            self.lastSeenAt = lastSeenAt
            self.lastQuota = lastQuota
        }
    }

    struct QuotaSnapshot: Codable, Equatable, Sendable {
        struct WindowSnapshot: Codable, Equatable, Sendable {
            let label: String
            let usedPercent: Double
            let resetsAt: Date?
        }

        struct BucketSnapshot: Codable, Equatable, Sendable {
            let remainingFraction: Double
            let resetsAt: Date?
        }

        struct GroupSnapshot: Codable, Equatable, Sendable {
            let id: String
            let name: String
            let models: [String]
            let fiveHour: BucketSnapshot?
            let weekly: BucketSnapshot?

            init(
                id: String,
                name: String,
                models: [String],
                fiveHour: BucketSnapshot?,
                weekly: BucketSnapshot?
            ) {
                self.id = id
                self.name = name
                self.models = models
                self.fiveHour = fiveHour
                self.weekly = weekly
            }

            private enum CodingKeys: String, CodingKey {
                case id, name, models, fiveHour, weekly
            }

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                id = try c.decode(String.self, forKey: .id)
                name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
                models = try c.decodeIfPresent([String].self, forKey: .models) ?? []
                fiveHour = try c.decodeIfPresent(BucketSnapshot.self, forKey: .fiveHour)
                weekly = try c.decodeIfPresent(BucketSnapshot.self, forKey: .weekly)
            }
        }

        let fetchedAt: Date
        let plan: String?
        let source: String
        let details: [WindowSnapshot]
        let groups: [GroupSnapshot]

        private enum CodingKeys: String, CodingKey {
            case fetchedAt, plan, source, details, groups
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            fetchedAt = try c.decode(Date.self, forKey: .fetchedAt)
            plan = try c.decodeIfPresent(String.self, forKey: .plan)
            source = try c.decodeIfPresent(String.self, forKey: .source) ?? "local"
            details = try c.decodeIfPresent([WindowSnapshot].self, forKey: .details) ?? []
            groups = try c.decodeIfPresent([GroupSnapshot].self, forKey: .groups) ?? []
        }

        init(
            fetchedAt: Date,
            plan: String?,
            source: String,
            details: [WindowSnapshot],
            groups: [GroupSnapshot]
        ) {
            self.fetchedAt = fetchedAt
            self.plan = plan
            self.source = source
            self.details = details
            self.groups = groups
        }

        init(usage: AntigravityUsage) {
            self.fetchedAt = usage.fetchedAt
            self.plan = usage.plan
            self.source = usage.source == .remote ? "remote" : "local"
            self.details = usage.details.map {
                WindowSnapshot(
                    label: $0.label,
                    usedPercent: $0.usedPercent.isFinite ? $0.usedPercent : 0,
                    resetsAt: $0.resetsAt
                )
            }
            self.groups = usage.groups.map { group in
                GroupSnapshot(
                    id: group.id,
                    name: group.name,
                    models: group.models,
                    fiveHour: group.fiveHour.map {
                        BucketSnapshot(
                            remainingFraction: $0.remainingFraction.isFinite ? $0.remainingFraction : 0,
                            resetsAt: $0.resetsAt
                        )
                    },
                    weekly: group.weekly.map {
                        BucketSnapshot(
                            remainingFraction: $0.remainingFraction.isFinite ? $0.remainingFraction : 0,
                            resetsAt: $0.resetsAt
                        )
                    }
                )
            }
        }

        func toUsage(
            accountEmail: String?,
            accountId: String?,
            fallbackPlan: String? = nil
        ) -> AntigravityUsage {
            AntigravityUsage(
                details: details.map {
                    AntigravityUsage.Window(
                        label: $0.label,
                        usedPercent: $0.usedPercent,
                        resetsAt: $0.resetsAt
                    )
                },
                plan: plan ?? fallbackPlan,
                fetchedAt: fetchedAt,
                groups: groups.map { group in
                    AntigravityUsage.Group(
                        id: group.id,
                        name: group.name,
                        models: group.models,
                        fiveHour: group.fiveHour.map {
                            AntigravityUsage.Group.Bucket(
                                remainingFraction: $0.remainingFraction,
                                resetsAt: $0.resetsAt
                            )
                        },
                        weekly: group.weekly.map {
                            AntigravityUsage.Group.Bucket(
                                remainingFraction: $0.remainingFraction,
                                resetsAt: $0.resetsAt
                            )
                        }
                    )
                },
                source: source == "remote" ? .remote : .local,
                accountEmail: accountEmail,
                accountId: accountId
            )
        }
    }

    struct TimelineEntry: Codable, Equatable, Sendable {
        let at: Date
        let account: String
        let source: String
        let cascadeId: String?

        init(at: Date, account: String, source: String, cascadeId: String? = nil) {
            self.at = at
            self.account = account
            self.source = source
            self.cascadeId = cascadeId
        }
    }

    // MARK: - State

    private struct CascadeAccountKey: Hashable {
        let accountId: String
        let cascadeId: String
    }

    let cacheDir: String
    nonisolated var registryPath: String {
        (cacheDir as NSString).appendingPathComponent(Self.registryFilename)
    }
    nonisolated var timelinePath: String {
        (cacheDir as NSString).appendingPathComponent(Self.timelineFilename)
    }

    private var cachedRegistry: AccountsRegistry?
    private var timelineHydrated = false
    private var lastTimelineAccountId: String?
    private var seenCascadePairs: Set<CascadeAccountKey> = []
    private var seenCascadeOrder: [CascadeAccountKey] = []

    init(cacheDir: String = CodeBurnCacheDirectory.resolve()) {
        self.cacheDir = cacheDir
    }

    // MARK: - JSON codecs

    // ISO8601DateFormatter is documented thread-safe once configured.
    nonisolated(unsafe) private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    nonisolated static func makeEncoder(prettyPrinted: Bool) -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = prettyPrinted
            ? [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            : [.sortedKeys, .withoutEscapingSlashes]
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(isoFormatter.string(from: date))
        }
        return encoder
    }

    nonisolated static func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let raw = try decoder.singleValueContainer().decode(String.self)
            if let date = ClaudeLimitsReport.parseDate(raw) ?? AntigravityRemoteQuota.parseDate(raw) {
                return date
            }
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "bad date \(raw)")
            )
        }
        return decoder
    }

    // MARK: - Safe file operations

    /// Reads `antigravity-accounts.json` using symlink-safe I/O. Missing or
    /// unreadable files yield an empty registry without crashing.
    func loadRegistry() -> AccountsRegistry {
        switch readRegistryFromDisk() {
        case let .loaded(registry):
            cachedRegistry = registry
            return registry
        case .missing:
            let empty = AccountsRegistry.empty
            cachedRegistry = empty
            return empty
        case .symlink, .corrupt:
            return cachedRegistry ?? .empty
        }
    }

    /// Writes `antigravity-accounts.json` atomically at mode `0600` via `SafeFile.write`.
    func saveRegistry(_ registry: AccountsRegistry) throws {
        var normalized = registry
        normalized.version = Self.currentVersion
        let data = try Self.makeEncoder(prettyPrinted: true).encode(normalized)
        try SafeFile.write(data, to: registryPath, mode: 0o600)
        cachedRegistry = normalized
    }

    /// Appends one line to `antigravity-account-timeline.jsonl` (`0600`,
    /// `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC`) ONLY when the
    /// active account changed compared to the last recorded timeline entry (or
    /// the timeline is empty) OR `(accountId, cascadeId)` has not yet been recorded.
    @discardableResult
    func appendTimelineIfNeeded(
        accountId: String,
        source: String,
        cascadeId: String? = nil,
        at now: Date = Date()
    ) -> Bool {
        let trimmedAccount = accountId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSource = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedAccount.isEmpty, !trimmedSource.isEmpty else { return false }

        let trimmedCascade = cascadeId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanCascadeId = (trimmedCascade?.isEmpty == false) ? trimmedCascade : nil

        hydrateTimelineIfNeeded()

        let accountChanged = lastTimelineAccountId != trimmedAccount
        let cascadeKey = cleanCascadeId.map { CascadeAccountKey(accountId: trimmedAccount, cascadeId: $0) }
        let isNewCascade = cascadeKey.map { !seenCascadePairs.contains($0) } ?? false
        guard accountChanged || isNewCascade else { return false }

        let entry = TimelineEntry(
            at: now,
            account: trimmedAccount,
            source: trimmedSource,
            cascadeId: cleanCascadeId
        )
        guard var payload = try? Self.makeEncoder(prettyPrinted: false).encode(entry) else {
            return false
        }
        payload.append(0x0A)

        guard appendTimelineBytes(payload) else { return false }

        lastTimelineAccountId = trimmedAccount
        if let cascadeKey {
            rememberCascadePair(cascadeKey)
        }
        return true
    }

    // MARK: - High-level mutations & queries

    /// Records a live quota observation, updating `activeAccountId`, upserting
    /// the account record (preserving `firstSeenAt` and custom `label`),
    /// persisting `antigravity-accounts.json`, and appending to the timeline if
    /// the active account changed.
    @discardableResult
    func recordUsage(_ usage: AntigravityUsage, at now: Date = Date()) -> AccountRecord? {
        guard let email = AntigravityAccountIdentity.cleanEmail(usage.accountEmail) else {
            return nil
        }
        let id = usage.accountId.flatMap { $0.isEmpty ? nil : $0 }
            ?? AntigravityAccountIdentity.accountId(forEmail: email)

        guard var registry = loadRegistryForMutation() else { return nil }

        let existing = registry.accounts[id]
        let nonEmptyPlan = usage.plan?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedPlan = (nonEmptyPlan?.isEmpty == false) ? nonEmptyPlan : existing?.plan
        let firstSeenAt = existing.map { min($0.firstSeenAt, now) } ?? now
        let lastSeenAt = existing.map { max($0.lastSeenAt, now) } ?? now
        let record = AccountRecord(
            id: id,
            email: email,
            label: existing?.label,
            plan: resolvedPlan,
            firstSeenAt: firstSeenAt,
            lastSeenAt: lastSeenAt,
            lastQuota: QuotaSnapshot(usage: usage)
        )
        registry.activeAccountId = id
        registry.accounts[id] = record
        Self.clearRemovedTombstone(id, in: &registry)

        do {
            try saveRegistry(registry)
        } catch {
            NSLog("CodeBurn: failed to save Antigravity accounts registry: %@", String(describing: error))
            return nil
        }

        let source = usage.source == .remote ? "remote" : "local"
        _ = appendTimelineIfNeeded(accountId: id, source: source, cascadeId: nil, at: now)
        return record
    }

    /// Records an FSEvents / activity-triggered account observation without
    /// hitting any remote quota API. Preserves existing `plan`, `label`, and
    /// `lastQuota`, updates `activeAccountId`, and appends to the timeline if
    /// the account changed or `(accountId, cascadeId)` is new.
    @discardableResult
    func recordActivityObservation(
        email: String,
        source: String = "activity",
        cascadeId: String? = nil,
        at now: Date = Date()
    ) -> String? {
        guard let cleanEmail = AntigravityAccountIdentity.cleanEmail(email) else {
            return nil
        }
        let id = AntigravityAccountIdentity.accountId(forEmail: cleanEmail)

        guard var registry = loadRegistryForMutation() else { return nil }

        if var existing = registry.accounts[id] {
            existing.email = cleanEmail
            existing.lastSeenAt = max(existing.lastSeenAt, now)
            registry.accounts[id] = existing
        } else {
            registry.accounts[id] = AccountRecord(
                id: id,
                email: cleanEmail,
                label: nil,
                plan: nil,
                firstSeenAt: now,
                lastSeenAt: now,
                lastQuota: nil
            )
        }
        registry.activeAccountId = id
        Self.clearRemovedTombstone(id, in: &registry)

        do {
            try saveRegistry(registry)
        } catch {
            NSLog("CodeBurn: failed to save Antigravity accounts registry: %@", String(describing: error))
            return nil
        }

        _ = appendTimelineIfNeeded(accountId: id, source: source, cascadeId: cascadeId, at: now)
        return id
    }

    private static func clearRemovedTombstone(_ id: String, in registry: inout AccountsRegistry) {
        guard var tombstones = registry.removedAccountIds else { return }
        tombstones.removeAll { $0 == id }
        registry.removedAccountIds = tombstones.isEmpty ? nil : tombstones
    }

    /// Updates the user-defined alias for `id`. Passing `nil` or a blank string
    /// clears the custom alias.
    func renameAccount(id: String, label: String?) {
        guard var registry = loadRegistryForMutation(),
              var record = registry.accounts[id] else { return }
        let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines)
        record.label = (trimmed?.isEmpty == false) ? trimmed : nil
        registry.accounts[id] = record
        do {
            try saveRegistry(registry)
        } catch {
            NSLog("CodeBurn: failed to save renamed Antigravity account: %@", String(describing: error))
        }
    }

    /// Removes `id` from the registry, clearing `activeAccountId` if it matched,
    /// and records a deduped tombstone in `removedAccountIds` so historical logs
    /// never resurrect it as a raw `"acc_..."` hash until the user signs back in.
    func removeAccount(id: String) {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty, var registry = loadRegistryForMutation() else { return }
        let removed = registry.accounts.removeValue(forKey: trimmedId)
        let activeCleared = registry.activeAccountId == trimmedId
        if activeCleared {
            registry.activeAccountId = nil
        }
        var tombstones = registry.removedAccountIds ?? []
        let tombstoneAdded: Bool
        if trimmedId != AntigravityAccountIdentity.legacyAccountId, !tombstones.contains(trimmedId) {
            tombstones.append(trimmedId)
            registry.removedAccountIds = tombstones
            tombstoneAdded = true
        } else {
            tombstoneAdded = false
        }
        guard removed != nil || activeCleared || tombstoneAdded else { return }
        do {
            try saveRegistry(registry)
        } catch {
            NSLog("CodeBurn: failed to save after removing Antigravity account: %@", String(describing: error))
        }
    }

    /// Reconstructs an `AntigravityUsage` from the account's cached `lastQuota`,
    /// allowing the Plan tab to render cached 5-hour and weekly bars for
    /// inactive accounts.
    func cachedUsage(for accountId: String) -> AntigravityUsage? {
        let registry = loadRegistry()
        guard let record = registry.accounts[accountId],
              let quota = record.lastQuota else { return nil }
        return quota.toUsage(
            accountEmail: record.email,
            accountId: record.id,
            fallbackPlan: record.plan
        )
    }

    /// Returns the latest registry snapshot for UI consumers.
    func snapshot() -> AccountsRegistry {
        loadRegistry()
    }

    // MARK: - Private helpers

    private enum RegistryReadOutcome {
        case loaded(AccountsRegistry)
        case missing
        case symlink
        case corrupt
    }

    private func readRegistryFromDisk() -> RegistryReadOutcome {
        do {
            let data = try SafeFile.read(from: registryPath)
            let decoded = try Self.makeDecoder().decode(AccountsRegistry.self, from: data)
            return .loaded(decoded)
        } catch SafeFile.Error.readFailed(_, ENOENT) {
            return .missing
        } catch SafeFile.Error.symlinkDetected {
            NSLog("CodeBurn: refusing to follow symlink at Antigravity accounts registry")
            return .symlink
        } catch {
            NSLog("CodeBurn: failed to decode Antigravity accounts registry: %@", String(describing: error))
            return .corrupt
        }
    }

    /// Loads the registry prior to mutating. Refuses to proceed if the registry
    /// path is a symlink so callers never clobber a symlink target.
    private func loadRegistryForMutation() -> AccountsRegistry? {
        switch readRegistryFromDisk() {
        case let .loaded(registry):
            return registry
        case .missing, .corrupt:
            return .empty
        case .symlink:
            return nil
        }
    }

    private func hydrateTimelineIfNeeded() {
        guard !timelineHydrated else { return }
        timelineHydrated = true

        let data: Data
        do {
            data = try SafeFile.read(from: timelinePath, maxBytes: 16 * 1024 * 1024)
        } catch SafeFile.Error.readFailed(_, ENOENT) {
            return
        } catch SafeFile.Error.symlinkDetected {
            NSLog("CodeBurn: refusing to read Antigravity account timeline through symlink")
            return
        } catch {
            return
        }

        guard let text = String(data: data, encoding: .utf8) else { return }
        let decoder = Self.makeDecoder()
        for line in text.split(separator: "\n", omittingEmptySubsequences: true) {
            guard let lineData = line.data(using: .utf8),
                  let entry = try? decoder.decode(TimelineEntry.self, from: lineData) else {
                continue
            }
            lastTimelineAccountId = entry.account
            if let cascadeId = entry.cascadeId, !cascadeId.isEmpty {
                rememberCascadePair(CascadeAccountKey(accountId: entry.account, cascadeId: cascadeId))
            }
        }
    }

    private func rememberCascadePair(_ key: CascadeAccountKey) {
        if seenCascadePairs.contains(key) { return }
        seenCascadePairs.insert(key)
        seenCascadeOrder.append(key)
        if seenCascadeOrder.count > Self.maxSeenCascadePairs {
            let evicted = seenCascadeOrder.removeFirst()
            seenCascadePairs.remove(evicted)
        }
    }

    private func appendTimelineBytes(_ data: Data) -> Bool {
        guard !data.isEmpty else { return false }
        try? FileManager.default.createDirectory(
            atPath: cacheDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: NSNumber(value: 0o700)]
        )
        let fd = Darwin.open(timelinePath, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else {
            NSLog("CodeBurn: Antigravity account timeline open failed: errno %d", errno)
            return false
        }
        defer { Darwin.close(fd) }

        let totalWritten = data.withUnsafeBytes { rawBuffer -> Int in
            guard let base = rawBuffer.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return 0 }
            var offset = 0
            while offset < rawBuffer.count {
                let n = Darwin.write(fd, base + offset, rawBuffer.count - offset)
                if n > 0 {
                    offset += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return offset
                }
            }
            return offset
        }
        if totalWritten != data.count {
            NSLog("CodeBurn: Antigravity account timeline short write (%d of %d)", totalWritten, data.count)
            return false
        }
        return true
    }
}
