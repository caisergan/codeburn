import Darwin
import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("AntigravityAccountStore")
struct AntigravityAccountStoreTests {

    private static let t0 = Date(timeIntervalSince1970: 1_796_810_400) // 2026-12-09T10:00:00.000Z
    private static let t1 = Date(timeIntervalSince1970: 1_796_825_700) // 2026-12-09T14:15:00.000Z
    private static let t2 = Date(timeIntervalSince1970: 1_796_826_000) // 2026-12-09T14:20:00.000Z

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("codeburn-ag-accounts-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func posixMode(of path: String) throws -> mode_t {
        var info = stat()
        #expect(lstat(path, &info) == 0)
        return info.st_mode & 0o777
    }

    private func sampleUsage(
        email: String,
        plan: String? = "Google AI Ultra",
        source: AntigravityUsage.Source = .local,
        fetchedAt: Date = t1,
        fiveHourRemaining: Double = 0.97,
        weeklyRemaining: Double = 0.99
    ) -> AntigravityUsage {
        let fiveHourReset = fetchedAt.addingTimeInterval(4 * 3600 + 24 * 60)
        let weeklyReset = fetchedAt.addingTimeInterval(5 * 86_400)
        return AntigravityUsage(
            details: [
                AntigravityUsage.Window(
                    label: "Gemini Models · 5-hour",
                    usedPercent: (1 - fiveHourRemaining) * 100,
                    resetsAt: fiveHourReset
                ),
            ],
            plan: plan,
            fetchedAt: fetchedAt,
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.1 Pro (High)"],
                    fiveHour: .init(remainingFraction: fiveHourRemaining, resetsAt: fiveHourReset),
                    weekly: .init(remainingFraction: weeklyRemaining, resetsAt: weeklyReset)
                ),
            ],
            source: source,
            accountEmail: email,
            accountId: AntigravityAccountIdentity.accountId(forEmail: email)
        )
    }

    // MARK: - Canonical Identity

    @Test("canonical SHA-256 vector matches shared contract and normalizes case/whitespace")
    func canonicalAccountIdVectorAndNormalization() {
        // SHA-256("codeburn-antigravity-account|alice@example.com") = 24df17f4f3d9904d...
        let expected = "acc_24df17f4f3d9904d"
        let canonical = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        #expect(canonical == expected)
        #expect(canonical.count == 20)
        #expect(canonical.hasPrefix("acc_"))

        #expect(AntigravityAccountIdentity.accountId(forEmail: "  ALICE@Example.COM \n\t ") == expected)
        #expect(AntigravityAccountIdentity.accountId(forEmail: "bob@example.com") != expected)
        #expect(AntigravityAccountIdentity.legacyAccountId == "legacy")
    }

    @Test("cleanEmail validates @ and preserves display casing")
    func cleanEmailValidation() {
        #expect(AntigravityAccountIdentity.cleanEmail("  Alice@Example.com \n") == "Alice@Example.com")
        #expect(AntigravityAccountIdentity.cleanEmail("not-an-email") == nil)
        #expect(AntigravityAccountIdentity.cleanEmail("   ") == nil)
        #expect(AntigravityAccountIdentity.cleanEmail("") == nil)
        #expect(AntigravityAccountIdentity.cleanEmail(123) == nil)
        #expect(AntigravityAccountIdentity.cleanEmail(nil) == nil)
    }

    // MARK: - Registry persistence & round-trip

    @Test("recordUsage persists 0600 registry, round-trips cachedUsage, preserves firstSeenAt & label")
    func recordUsagePersistsAndRoundTrips() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AntigravityAccountStore(cacheDir: dir.path)
        let aliceUsage = sampleUsage(email: "alice@example.com", plan: "Google AI Ultra", source: .local, fetchedAt: Self.t0)
        let aliceId = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")

        let firstRecord = await store.recordUsage(aliceUsage, at: Self.t0)
        #expect(firstRecord?.id == aliceId)
        #expect(firstRecord?.email == "alice@example.com")
        #expect(firstRecord?.plan == "Google AI Ultra")
        #expect(firstRecord?.firstSeenAt == Self.t0)
        #expect(firstRecord?.lastSeenAt == Self.t0)

        // File permissions must be 0600.
        #expect(try posixMode(of: store.registryPath) == 0o600)
        #expect(try posixMode(of: store.timelinePath) == 0o600)

        // Verify raw JSON structure matches the shared contract.
        let rawData = try Data(contentsOf: URL(fileURLWithPath: store.registryPath))
        let rawText = try #require(String(data: rawData, encoding: .utf8))
        #expect(rawText.contains(#""version" : 1"#))
        #expect(rawText.contains(#""activeAccountId" : "acc_24df17f4f3d9904d""#))
        #expect(rawText.contains("2026-12-09T10:00:00.000Z"))

        // Rename Alice, then record a later usage snapshot without a plan — label, firstSeenAt, and plan must survive.
        await store.renameAccount(id: aliceId, label: "  Work Ultra  ")
        let secondAliceUsage = sampleUsage(
            email: "alice@example.com",
            plan: nil,
            source: .remote,
            fetchedAt: Self.t1,
            fiveHourRemaining: 0.72,
            weeklyRemaining: 0.88
        )
        let secondRecord = await store.recordUsage(secondAliceUsage, at: Self.t1)
        #expect(secondRecord?.firstSeenAt == Self.t0)
        #expect(secondRecord?.lastSeenAt == Self.t1)
        #expect(secondRecord?.label == "Work Ultra")
        #expect(secondRecord?.plan == "Google AI Ultra")

        // Round-trip cachedUsage from a fresh store instance (disk persistence).
        let reloadedStore = AntigravityAccountStore(cacheDir: dir.path)
        let cached = try #require(await reloadedStore.cachedUsage(for: aliceId))
        #expect(cached.accountEmail == "alice@example.com")
        #expect(cached.accountId == aliceId)
        #expect(cached.source == .remote)
        #expect(cached.plan == "Google AI Ultra")
        #expect(cached.fetchedAt == Self.t1)
        #expect(cached.details.count == 1)
        #expect(abs((cached.details.first?.usedPercent ?? 0) - 28.0) < 0.001)
        #expect(cached.groups.count == 1)
        #expect(cached.groups[0].id == "gemini")
        #expect(cached.groups[0].models == ["Gemini 3.1 Pro (High)"])
        #expect(abs((cached.groups[0].fiveHour?.remainingFraction ?? 0) - 0.72) < 0.001)
        #expect(abs((cached.groups[0].weekly?.remainingFraction ?? 0) - 0.88) < 0.001)

        // Switching to Bob updates activeAccountId while keeping Alice's cached quota.
        let bobUsage = sampleUsage(email: "bob@example.com", plan: "Google AI Pro", source: .local, fetchedAt: Self.t2)
        let bobId = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")
        _ = await reloadedStore.recordUsage(bobUsage, at: Self.t2)

        let snap = await reloadedStore.snapshot()
        #expect(snap.activeAccountId == bobId)
        #expect(snap.accounts.count == 2)
        #expect(await reloadedStore.cachedUsage(for: aliceId)?.accountEmail == "alice@example.com")
        #expect(await reloadedStore.cachedUsage(for: bobId)?.plan == "Google AI Pro")
    }

    @Test("recordUsage returns nil and writes nothing when usage has no accountEmail")
    func recordUsageIgnoresMissingEmail() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AntigravityAccountStore(cacheDir: dir.path)
        let anonymous = AntigravityUsage(details: [], plan: "Google AI Pro", fetchedAt: Self.t0, groups: [], source: .local)
        let result = await store.recordUsage(anonymous, at: Self.t0)
        #expect(result == nil)
        #expect(!FileManager.default.fileExists(atPath: store.registryPath))
        #expect(!FileManager.default.fileExists(atPath: store.timelinePath))
    }

    // MARK: - Attribution timeline deduping

    @Test("timeline dedupes repeated polls on same account, appends on switch and new cascadeId")
    func timelineDedupAndSwitchBehavior() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AntigravityAccountStore(cacheDir: dir.path)
        let aliceId = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        let bobId = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")

        // Repeated polls for Alice -> single timeline entry.
        _ = await store.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t0), at: Self.t0)
        _ = await store.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t0.addingTimeInterval(60)), at: Self.t0.addingTimeInterval(60))
        _ = await store.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t0.addingTimeInterval(120)), at: Self.t0.addingTimeInterval(120))

        // Activity observation on same account with a new cascadeId -> appends once, then dedupes WAL flushes.
        _ = await store.recordActivityObservation(email: "alice@example.com", source: "keychain", cascadeId: "uuid-1", at: Self.t0.addingTimeInterval(180))
        _ = await store.recordActivityObservation(email: "alice@example.com", source: "keychain", cascadeId: "uuid-1", at: Self.t0.addingTimeInterval(185))
        _ = await store.recordActivityObservation(email: "alice@example.com", source: "keychain", cascadeId: "uuid-2", at: Self.t0.addingTimeInterval(190))

        // Account switch to Bob -> appends.
        _ = await store.recordUsage(sampleUsage(email: "bob@example.com", fetchedAt: Self.t1), at: Self.t1)
        // Repeated poll for Bob -> deduped.
        _ = await store.recordUsage(sampleUsage(email: "bob@example.com", fetchedAt: Self.t1.addingTimeInterval(60)), at: Self.t1.addingTimeInterval(60))

        // Switch back to Alice -> appends.
        _ = await store.recordActivityObservation(email: "alice@example.com", source: "activity", cascadeId: nil, at: Self.t2)

        // Fresh store instance hydrates from disk: same account + same cascadeId must NOT duplicate!
        let restartedStore = AntigravityAccountStore(cacheDir: dir.path)
        let appendedDupAccount = await restartedStore.appendTimelineIfNeeded(accountId: aliceId, source: "local", cascadeId: nil, at: Self.t2.addingTimeInterval(10))
        let appendedDupCascade = await restartedStore.appendTimelineIfNeeded(accountId: aliceId, source: "activity", cascadeId: "uuid-1", at: Self.t2.addingTimeInterval(20))
        let appendedNewCascade = await restartedStore.appendTimelineIfNeeded(accountId: aliceId, source: "activity", cascadeId: "uuid-3", at: Self.t2.addingTimeInterval(30))
        #expect(!appendedDupAccount)
        #expect(!appendedDupCascade)
        #expect(appendedNewCascade)

        let text = try String(contentsOfFile: store.timelinePath, encoding: .utf8)
        let lines = text.split(separator: "\n", omittingEmptySubsequences: true)
        #expect(lines.count == 6)

        let decoder = AntigravityAccountStore.makeDecoder()
        let entries = try lines.map { try decoder.decode(AntigravityAccountStore.TimelineEntry.self, from: Data($0.utf8)) }
        #expect(entries[0].account == aliceId)
        #expect(entries[0].source == "local")
        #expect(entries[0].cascadeId == nil)
        #expect(!String(lines[0]).contains("cascadeId"))

        #expect(entries[1].account == aliceId)
        #expect(entries[1].source == "keychain")
        #expect(entries[1].cascadeId == "uuid-1")

        #expect(entries[2].account == aliceId)
        #expect(entries[2].cascadeId == "uuid-2")

        #expect(entries[3].account == bobId)
        #expect(entries[3].source == "local")
        #expect(entries[3].cascadeId == nil)

        #expect(entries[4].account == aliceId)
        #expect(entries[4].source == "activity")

        #expect(entries[5].account == aliceId)
        #expect(entries[5].cascadeId == "uuid-3")
    }

    @Test("recordActivityObservation preserves existing plan, label, and lastQuota")
    func activityObservationPreservesAccountMetadata() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AntigravityAccountStore(cacheDir: dir.path)
        let aliceId = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        _ = await store.recordUsage(sampleUsage(email: "alice@example.com", plan: "Google AI Ultra", fetchedAt: Self.t0), at: Self.t0)
        await store.renameAccount(id: aliceId, label: "Primary")

        let observedId = await store.recordActivityObservation(
            email: "alice@example.com",
            source: "keychain",
            cascadeId: "conv-42",
            at: Self.t1
        )
        #expect(observedId == aliceId)

        let snap = await store.snapshot()
        let record = try #require(snap.accounts[aliceId])
        #expect(record.label == "Primary")
        #expect(record.plan == "Google AI Ultra")
        #expect(record.firstSeenAt == Self.t0)
        #expect(record.lastSeenAt == Self.t1)
        #expect(record.lastQuota != nil)
    }

    // MARK: - Rename & remove

    @Test("renameAccount sets and clears custom labels; removeAccount cleans up activeAccountId")
    func renameAndRemoveAccount() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AntigravityAccountStore(cacheDir: dir.path)
        let aliceId = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        let bobId = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")

        _ = await store.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t0), at: Self.t0)
        _ = await store.recordUsage(sampleUsage(email: "bob@example.com", fetchedAt: Self.t1), at: Self.t1)

        await store.renameAccount(id: aliceId, label: "Personal")
        #expect((await store.snapshot()).accounts[aliceId]?.label == "Personal")

        // Blank string clears the alias.
        await store.renameAccount(id: aliceId, label: "   ")
        #expect((await store.snapshot()).accounts[aliceId]?.label == nil)

        // Removing inactive account leaves activeAccountId untouched.
        await store.removeAccount(id: aliceId)
        var snap = await store.snapshot()
        #expect(snap.accounts[aliceId] == nil)
        #expect(snap.activeAccountId == bobId)

        // Removing active account clears activeAccountId.
        await store.removeAccount(id: bobId)
        snap = await store.snapshot()
        #expect(snap.accounts.isEmpty)
        #expect(snap.activeAccountId == nil)
        #expect(snap.removedAccountIds == [aliceId, bobId])

        // Re-removing Alice does not duplicate the tombstone, and "legacy" is never tombstoned.
        await store.removeAccount(id: aliceId)
        await store.removeAccount(id: AntigravityAccountIdentity.legacyAccountId)
        let reloaded = AntigravityAccountStore(cacheDir: dir.path)
        snap = await reloaded.snapshot()
        #expect(snap.removedAccountIds == [aliceId, bobId])

        // Signing back into Alice via recordUsage automatically clears Alice's tombstone.
        _ = await reloaded.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t2), at: Self.t2)
        snap = await reloaded.snapshot()
        #expect(snap.accounts[aliceId] != nil)
        #expect(snap.removedAccountIds == [bobId])

        // Observing Bob via recordActivityObservation automatically clears Bob's tombstone.
        _ = await reloaded.recordActivityObservation(email: "bob@example.com", source: "auth", at: Self.t2)
        snap = await reloaded.snapshot()
        #expect(snap.accounts[bobId] != nil)
        #expect(snap.removedAccountIds == nil)
    }

    @Test("decodes exact shared JSON contract with and without fractional seconds")
    func decodesSharedContractFixture() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let contractJSON = """
        {
          "version": 1,
          "activeAccountId": "acc_7f3a9c1204b81e2d",
          "accounts": {
            "acc_7f3a9c1204b81e2d": {
              "id": "acc_7f3a9c1204b81e2d",
              "email": "alice@gmail.com",
              "label": "Work Ultra",
              "plan": "Google AI Ultra",
              "firstSeenAt": "2026-12-09T10:00:00Z",
              "lastSeenAt": "2026-12-09T14:15:00.000Z",
              "lastQuota": {
                "fetchedAt": "2026-12-09T14:15:00.000Z",
                "plan": "Google AI Ultra",
                "source": "local",
                "details": [
                  { "label": "Gemini Models · 5-hour", "usedPercent": 3.0, "resetsAt": "2026-12-09T18:39:00.000Z" }
                ],
                "groups": [
                  {
                    "id": "gemini",
                    "name": "Gemini Models",
                    "models": ["Gemini 3.1 Pro (High)"],
                    "fiveHour": { "remainingFraction": 0.97, "resetsAt": "2026-12-09T18:39:00.000Z" },
                    "weekly": { "remainingFraction": 0.99, "resetsAt": "2026-12-15T04:00:00Z" }
                  }
                ]
              }
            }
          }
        }
        """

        let store = AntigravityAccountStore(cacheDir: dir.path)
        try SafeFile.write(Data(contractJSON.utf8), to: store.registryPath, mode: 0o600)

        let registry = await store.loadRegistry()
        #expect(registry.version == 1)
        #expect(registry.activeAccountId == "acc_7f3a9c1204b81e2d")
        let account = try #require(registry.accounts["acc_7f3a9c1204b81e2d"])
        #expect(account.email == "alice@gmail.com")
        #expect(account.label == "Work Ultra")
        #expect(account.plan == "Google AI Ultra")

        let cached = try #require(await store.cachedUsage(for: "acc_7f3a9c1204b81e2d"))
        #expect(cached.accountId == "acc_7f3a9c1204b81e2d")
        #expect(cached.accountEmail == "alice@gmail.com")
        #expect(cached.source == .local)
        #expect(cached.details.first?.label == "Gemini Models · 5-hour")
        #expect(cached.details.first?.usedPercent == 3.0)
        #expect(cached.groups.first?.id == "gemini")
        #expect(cached.groups.first?.fiveHour?.remainingFraction == 0.97)
        #expect(cached.groups.first?.weekly?.remainingFraction == 0.99)
    }

    // MARK: - Security

    @Test("never serializes OAuth tokens or secrets into registry or timeline")
    func neverSerializesTokens() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AntigravityAccountStore(cacheDir: dir.path)
        _ = await store.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t0), at: Self.t0)

        let registryText = try String(contentsOfFile: store.registryPath, encoding: .utf8)
        let timelineText = try String(contentsOfFile: store.timelinePath, encoding: .utf8)
        for forbidden in ["access_token", "refresh_token", "ya29.", "Bearer ", "GOCSPX-", "id_token"] {
            #expect(!registryText.contains(forbidden))
            #expect(!timelineText.contains(forbidden))
        }
    }

    @Test("refuses to follow symlinks at registry or timeline paths")
    func refusesSymlinks() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let sentinel = dir.appendingPathComponent("sentinel.txt")
        let sentinelBody = "untouched-secret-target"
        try sentinelBody.write(to: sentinel, atomically: true, encoding: .utf8)

        let store = AntigravityAccountStore(cacheDir: dir.path)
        try FileManager.default.createSymbolicLink(atPath: store.registryPath, withDestinationPath: sentinel.path)
        try FileManager.default.createSymbolicLink(atPath: store.timelinePath, withDestinationPath: sentinel.path)

        let recorded = await store.recordUsage(sampleUsage(email: "alice@example.com", fetchedAt: Self.t0), at: Self.t0)
        #expect(recorded == nil)

        let appended = await store.appendTimelineIfNeeded(
            accountId: AntigravityAccountIdentity.accountId(forEmail: "alice@example.com"),
            source: "local",
            at: Self.t0
        )
        #expect(!appended)

        // Direct saveRegistry must also throw symlinkDetected.
        do {
            try await store.saveRegistry(.empty)
            Issue.record("expected SafeFile.Error.symlinkDetected")
        } catch SafeFile.Error.symlinkDetected {
            // expected
        }

        // Sentinel target must be completely untouched.
        #expect(try String(contentsOf: sentinel, encoding: .utf8) == sentinelBody)
    }
}
