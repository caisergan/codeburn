import AppKit
import Foundation
import SwiftUI
import Testing
@testable import CodeBurnMenubar

@Suite("Antigravity multi-account AppStore")
struct AntigravityMultiAccountAppStoreTests {

    private static let t0 = Date(timeIntervalSince1970: 1_796_810_400)
    private static let t1 = Date(timeIntervalSince1970: 1_796_825_700)
    private static let t2 = Date(timeIntervalSince1970: 1_796_826_000)

    private static let aliceEmail = "alice@example.com"
    private static let bobEmail = "bob@example.com"
    private static let carolEmail = "carol@example.com"
    private static let aliceId = AntigravityAccountIdentity.accountId(forEmail: aliceEmail)
    private static let bobId = AntigravityAccountIdentity.accountId(forEmail: bobEmail)
    private static let carolId = AntigravityAccountIdentity.accountId(forEmail: carolEmail)

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("codeburn-ag-store-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @MainActor
    private func makeIsolatedStore(dir: URL) -> AppStore {
        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.antigravityAccountStore = AntigravityAccountStore(cacheDir: dir.path)
        store.antigravityLimitReadingLog = ClaudeLimitReadingLog(
            path: dir.appendingPathComponent("antigravity-limit-readings.jsonl").path
        )
        return store
    }

    private func sampleUsage(
        email: String,
        plan: String? = "Google AI Ultra",
        fetchedAt: Date = t1,
        fiveHourRemaining: Double = 0.85,
        weeklyRemaining: Double = 0.92
    ) -> AntigravityUsage {
        let id = AntigravityAccountIdentity.accountId(forEmail: email)
        let fiveHourReset = fetchedAt.addingTimeInterval(4 * 3600)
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
            source: .local,
            accountEmail: email,
            accountId: id
        )
    }

    private func sampleLimitsReport(
        accountId: String?,
        activeAccountId: String? = nil,
        plan: String = "Google AI Ultra",
        includeLegacy: Bool = false
    ) throws -> AntigravityLimitsReport {
        var root = try #require(
            JSONSerialization.jsonObject(with: AntigravityLimitsFixture.json()) as? [String: Any]
        )
        root["plan"] = plan
        if let accountId { root["accountId"] = accountId }
        if let activeAccountId { root["activeAccountId"] = activeAccountId }
        var accounts: [[String: Any]] = []
        if let accountId, accountId != AntigravityAccountIdentity.legacyAccountId {
            accounts.append([
                "id": accountId,
                "active": accountId == activeAccountId,
                "isLegacy": false,
                "hasReadings": true,
                "hasCalls": true,
            ])
        }
        if includeLegacy {
            accounts.append([
                "id": "legacy",
                "active": false,
                "isLegacy": true,
                "hasReadings": true,
                "hasCalls": true,
            ])
        }
        if !accounts.isEmpty { root["accounts"] = accounts }
        let data = try JSONSerialization.data(withJSONObject: root)
        return try AntigravityLimitsReport.decode(data)
    }

    private func samplePayload(
        cost: Double,
        calls: Int = 0,
        providers: [String: Double] = [:],
        providerDetails: [ProviderDetail] = [],
        antigravityAccounts: AntigravityAccountSelector? = nil
    ) -> MenubarPayload {
        MenubarPayload(
            generated: "2026-12-09T14:15:00.000Z",
            current: CurrentBlock(
                label: "Today",
                cost: cost,
                calls: calls,
                sessions: calls > 0 ? 1 : 0,
                oneShotRate: nil,
                inputTokens: 0,
                outputTokens: 0,
                cacheHitPercent: 0,
                codexCredits: nil,
                topActivities: [],
                topModels: [],
                localModelSavings: LocalModelSavings(totalUSD: 0, calls: 0, byModel: [], byProvider: []),
                providers: providers,
                providerDetails: providerDetails,
                topProjects: [],
                modelEfficiency: [],
                topSessions: [],
                retryTax: RetryTax(totalUSD: 0, retries: 0, editTurns: 0, byModel: []),
                routingWaste: RoutingWaste(totalSavingsUSD: 0, baselineModel: "", baselineCostPerEdit: 0, byModel: []),
                tools: [],
                skills: [],
                subagents: [],
                mcpServers: []
            ),
            optimize: OptimizeBlock(findingCount: 0, savingsUSD: 0, topFindings: []),
            history: HistoryBlock(daily: []),
            combined: nil,
            antigravityAccounts: antigravityAccounts
        )
    }

    // MARK: - Recording & reading log

    @MainActor
    @Test("refreshAntigravityReportingSuccess records account in store and writes account-scoped reading log")
    func refreshRecordsAccountAndScopedReadingLog() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, plan: "Google AI Ultra", fetchedAt: Self.t0)
        let aliceReport = try sampleLimitsReport(accountId: Self.aliceId, activeAccountId: Self.aliceId)

        store.antigravityUsageFetcher = { aliceUsage }
        store.antigravityLimitsFetcher = { accountId in
            #expect(accountId == Self.aliceId)
            return aliceReport
        }

        let ok = await store.refreshAntigravityReportingSuccess()
        #expect(ok)
        #expect(store.antigravityLoadState == .loaded)
        #expect(store.activeAntigravityAccountId == Self.aliceId)
        #expect(store.antigravityAccountsRegistry.activeAccountId == Self.aliceId)
        #expect(store.antigravityAccountsRegistry.accounts[Self.aliceId]?.email == Self.aliceEmail)
        #expect(store.antigravityAccountsRegistry.accounts[Self.aliceId]?.lastQuota != nil)

        // Verify failure logs carry last known activeAccountId without double logging.
        store.antigravityUsageFetcher = { throw AntigravitySubscriptionService.FetchError.remote("503") }
        let failed = await store.refreshAntigravityReportingSuccess()
        #expect(!failed)

        let logURL = dir.appendingPathComponent("antigravity-limit-readings.jsonl")
        let lines = try String(contentsOf: logURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        #expect(lines.count == 2)
        let firstRow = try #require(JSONSerialization.jsonObject(with: Data(lines[0].utf8)) as? [String: Any])
        let secondRow = try #require(JSONSerialization.jsonObject(with: Data(lines[1].utf8)) as? [String: Any])
        #expect(firstRow["ok"] as? Bool == true)
        #expect(firstRow["account"] as? String == Self.aliceId)
        #expect(secondRow["ok"] as? Bool == false)
        #expect(secondRow["account"] as? String == Self.aliceId)
    }

    // MARK: - Real sign-in switch A -> B

    @MainActor
    @Test("real sign-in switch auto-follows active account, clears A's limits immediately, and keeps manually pinned cached account")
    func realSignInSwitchAutoFollowAndPinning() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        store.selectedProvider = .antigravity

        let aliceUsage = sampleUsage(email: Self.aliceEmail, plan: "Google AI Ultra", fetchedAt: Self.t0, fiveHourRemaining: 0.40)
        let bobUsage = sampleUsage(email: Self.bobEmail, plan: "Google AI Pro", fetchedAt: Self.t1, fiveHourRemaining: 1.0)
        let carolUsage = sampleUsage(email: Self.carolEmail, plan: "Google AI Pro", fetchedAt: Self.t0.addingTimeInterval(-3600), fiveHourRemaining: 0.70)

        // Seed Carol as a previously observed cached account.
        _ = await store.antigravityAccountStore.recordUsage(carolUsage, at: Self.t0.addingTimeInterval(-3600))
        await store.loadAntigravityAccountsRegistry()

        let aliceReport = try sampleLimitsReport(accountId: Self.aliceId, activeAccountId: Self.aliceId, plan: "Google AI Ultra")
        let bobReport = try sampleLimitsReport(accountId: Self.bobId, activeAccountId: Self.bobId, plan: "Google AI Pro")

        final class FetchBox: @unchecked Sendable {
            var requestedAccountIds: [String?] = []
        }
        let limitsBox = FetchBox()
        store.antigravityUsageFetcher = { aliceUsage }
        store.antigravityLimitsFetcher = { accountId in
            limitsBox.requestedAccountIds.append(accountId)
            return accountId == Self.bobId ? bobReport : aliceReport
        }

        // 1. Load Alice as active account and populate Alice's limits.
        #expect(await store.refreshAntigravityReportingSuccess())
        await store.refreshAntigravityLimits(force: true)
        #expect(store.activeAntigravityAccountId == Self.aliceId)
        #expect(store.antigravityLimits?.accountId == Self.aliceId)

        // User explicitly selected Alice (currently active) in dropdown.
        store.switchTo(antigravityAccountId: Self.aliceId)
        #expect(store.selectedAntigravityAccountId == Self.aliceId)
        #expect(store.selectedAntigravityPlanAccountId == Self.aliceId)

        // 2. Real sign-in switch in Antigravity: Alice -> Bob!
        // Hold Bob's limits fetch so we can assert Alice's stale sessions are NEVER shown under Bob's bars.
        final class Gate: @unchecked Sendable {
            var continuation: CheckedContinuation<AntigravityLimitsReport, Never>?
        }
        let bobGate = Gate()
        store.antigravityUsageFetcher = { bobUsage }
        store.antigravityLimitsFetcher = { accountId in
            limitsBox.requestedAccountIds.append(accountId)
            if accountId == Self.bobId {
                return await withCheckedContinuation { cont in
                    bobGate.continuation = cont
                }
            }
            return aliceReport
        }

        #expect(await store.refreshAntigravityReportingSuccess())
        // Auto-followed to Bob immediately, AND Alice's limits are NOT flashed under Bob!
        #expect(store.activeAntigravityAccountId == Self.bobId)
        #expect(store.selectedAntigravityAccountId == Self.bobId)
        #expect(store.selectedAntigravityPlanAccountId == Self.bobId)
        #expect(!store.isViewingInactiveAntigravityAccount)
        #expect(store.displayedAntigravityUsage?.accountId == Self.bobId)
        #expect(store.antigravityLimits == nil)

        // Release Bob's limits report and verify it lands cleanly.
        for _ in 0..<20 where bobGate.continuation == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        bobGate.continuation?.resume(returning: bobReport)
        for _ in 0..<20 where store.antigravityLimits == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.antigravityLimits?.accountId == Self.bobId)

        // 3. Now user manually pins cached Account Carol to inspect her past logs.
        store.antigravityLimitsFetcher = { accountId in
            limitsBox.requestedAccountIds.append(accountId)
            return try self.sampleLimitsReport(accountId: accountId, activeAccountId: Self.aliceId)
        }
        store.switchTo(antigravityAccountId: Self.carolId)
        #expect(store.selectedAntigravityPlanAccountId == Self.carolId)
        #expect(store.isViewingInactiveAntigravityAccount)

        // Real sign-in switches again (Bob -> Alice): pinned Carol MUST stay pinned!
        store.antigravityUsageFetcher = { aliceUsage }
        #expect(await store.refreshAntigravityReportingSuccess())
        #expect(store.activeAntigravityAccountId == Self.aliceId)
        #expect(store.selectedAntigravityAccountId == Self.carolId)
        #expect(store.selectedAntigravityPlanAccountId == Self.carolId)
        #expect(store.isViewingInactiveAntigravityAccount)
        #expect(store.displayedAntigravityUsage?.accountId == Self.carolId)
    }

    // MARK: - Dropdown switching, All accounts, Return to Active, Legacy

    @MainActor
    @Test("switchTo(antigravityAccountId:), legacy mode, returnToActive, and All accounts behave cleanly")
    func dropdownSelectionAndReturnToActive() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        store.selectedProvider = .antigravity
        store.selectedScope = .combined

        let aliceUsage = sampleUsage(email: Self.aliceEmail, plan: "Google AI Ultra", fetchedAt: Self.t0, fiveHourRemaining: 0.90)
        let bobUsage = sampleUsage(email: Self.bobEmail, plan: "Google AI Pro", fetchedAt: Self.t1, fiveHourRemaining: 0.35)
        _ = await store.antigravityAccountStore.recordUsage(bobUsage, at: Self.t1)

        final class Capture: @unchecked Sendable {
            var accountIds: [String?] = []
        }
        let capture = Capture()
        store.antigravityUsageFetcher = { aliceUsage }
        store.antigravityLimitsFetcher = { accountId in
            capture.accountIds.append(accountId)
            return try self.sampleLimitsReport(accountId: accountId, activeAccountId: Self.aliceId, includeLegacy: true)
        }

        #expect(await store.refreshAntigravityReportingSuccess())
        await store.refreshAntigravityLimits(force: true)

        // Ordering: active first (Alice), then cached (Bob), then legacy LAST.
        let menuIds = store.antigravityAccountMenuOptions.map(\.id)
        #expect(menuIds == [Self.aliceId, Self.bobId, AntigravityAccountIdentity.legacyAccountId])

        // Pick cached Bob: resets combined scope to local, serves Bob's cached quota, marks inactive, fetches --account bob.
        store.switchTo(antigravityAccountId: Self.bobId)
        #expect(store.selectedScope == .local)
        #expect(store.selectedAntigravityAccountId == Self.bobId)
        #expect(store.selectedAntigravityPlanAccountId == Self.bobId)
        #expect(store.isViewingInactiveAntigravityAccount)
        #expect(store.displayedAntigravityUsage?.accountId == Self.bobId)
        #expect(abs((store.displayedAntigravityUsage?.groups.first?.fiveHour?.remainingFraction ?? 0) - 0.35) < 0.001)
        await store.refreshAntigravityLimits(force: true)
        #expect(capture.accountIds.contains(Self.bobId))

        // Pick legacy: displayedAntigravityUsage is nil (archive mode), inactive is true.
        store.switchTo(antigravityAccountId: AntigravityAccountIdentity.legacyAccountId)
        #expect(store.effectiveAntigravityPlanAccountId == AntigravityAccountIdentity.legacyAccountId)
        #expect(store.displayedAntigravityUsage == nil)
        #expect(store.isViewingInactiveAntigravityAccount)
        await store.refreshAntigravityLimits(force: true)
        #expect(capture.accountIds.contains(AntigravityAccountIdentity.legacyAccountId))

        // Return to active account restores Alice cleanly.
        store.returnToActiveAntigravityAccount()
        #expect(store.selectedAntigravityPlanAccountId == nil)
        #expect(store.selectedAntigravityAccountId == Self.aliceId)
        #expect(store.effectiveAntigravityPlanAccountId == Self.aliceId)
        #expect(!store.isViewingInactiveAntigravityAccount)
        #expect(store.displayedAntigravityUsage?.accountId == Self.aliceId)

        // All accounts (nil) clears both selections so Plan follows active.
        store.switchTo(antigravityAccountId: nil)
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedAntigravityPlanAccountId == nil)
        #expect(store.effectiveAntigravityPlanAccountId == Self.aliceId)
        #expect(!store.isViewingInactiveAntigravityAccount)
    }

    // MARK: - Rapid switch race guard & per-account cache

    @MainActor
    @Test("rapid switch A -> B -> A discards late out-of-order response and serves cached report instantaneously")
    func rapidSwitchRaceGuardAndPerAccountCache() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, fetchedAt: Self.t1)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(bobUsage, at: Self.t1)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = aliceUsage
        store.antigravityLoadState = .loaded

        let reportA = try sampleLimitsReport(accountId: Self.aliceId, activeAccountId: Self.aliceId, plan: "Alice Plan")
        let reportB = try sampleLimitsReport(accountId: Self.bobId, activeAccountId: Self.aliceId, plan: "Bob Plan")

        final class RaceGate: @unchecked Sendable {
            var slowAContinuation: CheckedContinuation<AntigravityLimitsReport, Never>?
        }
        let gate = RaceGate()

        store.antigravityLimitsFetcher = { accountId in
            if accountId == Self.aliceId {
                return await withCheckedContinuation { cont in
                    gate.slowAContinuation = cont
                }
            }
            return reportB
        }

        // Start slow fetch for Account A.
        store.selectedAntigravityPlanAccountId = Self.aliceId
        let slowTaskA = Task { await store.refreshAntigravityLimits(force: true) }
        for _ in 0..<20 where gate.slowAContinuation == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(gate.slowAContinuation != nil)

        // Rapidly switch to Account B and complete B's fetch while A is still suspended.
        store.selectedAntigravityPlanAccountId = Self.bobId
        await store.refreshAntigravityLimits(force: true)
        #expect(store.antigravityLimits?.accountId == Self.bobId)
        #expect(store.antigravityLimits?.plan == "Bob Plan")

        // Now A's stale response arrives late: MUST be discarded and never overwrite B!
        gate.slowAContinuation?.resume(returning: reportA)
        await slowTaskA.value
        #expect(store.antigravityLimits?.accountId == Self.bobId)
        #expect(store.antigravityLimits?.plan == "Bob Plan")

        // Populate A normally, then switch A -> B -> A and confirm instant per-account cache hits!
        store.antigravityLimitsFetcher = { accountId in
            accountId == Self.aliceId ? reportA : reportB
        }
        store.selectedAntigravityPlanAccountId = Self.aliceId
        await store.refreshAntigravityLimits(force: true)
        #expect(store.antigravityLimits?.accountId == Self.aliceId)

        // Switching back to B serves cached reportB synchronously (0ms, no fetch needed!).
        store.selectedAntigravityPlanAccountId = Self.bobId
        #expect(store.antigravityLimits?.accountId == Self.bobId)

        // Switching back to A serves cached reportA synchronously (0ms!).
        store.selectedAntigravityPlanAccountId = Self.aliceId
        #expect(store.antigravityLimits?.accountId == Self.aliceId)
    }

    // MARK: - Transient .noCredentials sign-out & auto-recovery

    @MainActor
    @Test("transient signed-out .noCredentials keeps cached accounts browsable and auto-recovers on sign-in to Account B")
    func transientSignedOutRecoveryToNewAccount() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, plan: "Google AI Ultra", fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, plan: "Google AI Pro", fetchedAt: Self.t1)
        let aliceReport = try sampleLimitsReport(accountId: Self.aliceId, activeAccountId: Self.aliceId)
        let bobReport = try sampleLimitsReport(accountId: Self.bobId, activeAccountId: Self.bobId)

        store.antigravityUsageFetcher = { aliceUsage }
        store.antigravityLimitsFetcher = { accountId in
            accountId == Self.bobId ? bobReport : aliceReport
        }

        // Start signed in as Alice.
        #expect(await store.refreshAntigravityReportingSuccess())
        #expect(store.activeAntigravityAccountId == Self.aliceId)

        // User signs out -> transient .noCredentials!
        store.antigravityUsageFetcher = { throw AntigravitySubscriptionService.FetchError.signedOut }
        #expect(!(await store.refreshAntigravityReportingSuccess()))
        #expect(store.antigravityLoadState == .noCredentials)
        #expect(store.antigravityUsage == nil)
        #expect(store.activeAntigravityAccountId == nil)
        // Cached Alice remains browsable in Plan!
        #expect(store.antigravityAccountMenuOptions.map(\.id) == [Self.aliceId])
        #expect(store.antigravityAccountMenuOptions.first?.isActive == false)
        #expect(store.effectiveAntigravityPlanAccountId == Self.aliceId)
        #expect(store.displayedAntigravityUsage?.accountId == Self.aliceId)

        // Now user signs into Account B: attributor detects Bob -> auto-recovers without manual Reconnect!
        let attributor = AntigravityActivityAttributor(
            minIntervalPerPath: 0,
            detectAccount: { (email: Self.bobEmail, source: "keychain") }
        )
        store.antigravityUsageFetcher = { bobUsage }

        let shouldRefresh = await attributor.reconcileActiveAccount(source: "auth", at: Self.t1, store: store)
        #expect(shouldRefresh)
        let recovered = await store.refreshAntigravityReportingSuccess()
        #expect(recovered)
        #expect(store.antigravityLoadState == .loaded)
        #expect(store.activeAntigravityAccountId == Self.bobId)
        #expect(store.displayedAntigravityUsage?.accountId == Self.bobId)
        #expect(store.antigravityAccountsRegistry.accounts.count == 2)
    }

    // MARK: - Provider/Scope clearing, PayloadCacheKey & contradictions

    @MainActor
    @Test("leaving Antigravity or switching to Combined clears selectedAntigravityAccountId and single-account $0 never triggers contradictsAll")
    func providerScopeClearingAndCachePartitioning() {
        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.selectedProvider = .antigravity
        store.selectedAntigravityAccountId = Self.bobId

        // Cache all-provider payload with $12 Antigravity usage (from Alice) and a $0 slice for Bob.
        let allPayload = samplePayload(
            cost: 12,
            calls: 5,
            providers: ["antigravity": 12],
            providerDetails: [ProviderDetail(id: "antigravity", label: "Antigravity", cost: 12, calls: 5, hasUsage: true)]
        )
        let bobPayload = samplePayload(cost: 0, calls: 0)
        store.setCachedPayloadForTesting(allPayload, scope: .local, period: .today, provider: .all, fetchedAt: Date())
        store.setCachedPayloadForTesting(
            bobPayload,
            scope: .local,
            period: .today,
            provider: .antigravity,
            antigravityAccountId: Self.bobId,
            fetchedAt: Date()
        )

        #expect(
            !store.providerPayloadContradictsAllForTesting(
                bobPayload,
                scope: .local,
                period: .today,
                provider: .antigravity,
                antigravityAccountId: Self.bobId
            )
        )
        #expect(store.payload.current.cost == 0)

        // Switching provider away from .antigravity clears selectedAntigravityAccountId.
        store.switchTo(provider: .claude)
        #expect(store.selectedAntigravityAccountId == nil)

        // Switching scope to .combined clears selectedAntigravityAccountId.
        store.selectedProvider = .antigravity
        store.selectedAntigravityAccountId = Self.bobId
        store.switchTo(scope: .combined)
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedScope == .combined)
    }

    // MARK: - Rename & Remove

    @MainActor
    @Test("renameAntigravityAccount and removeAntigravityAccount update registry, menu options, and selection")
    func renameAndRemoveAccount() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, fetchedAt: Self.t1)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(bobUsage, at: Self.t1)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = bobUsage
        store.antigravityLoadState = .loaded
        store.antigravityLimitsFetcher = { accountId in
            try self.sampleLimitsReport(accountId: accountId, activeAccountId: Self.bobId)
        }

        // Rename Alice and verify displayName/shortName immediately reflect custom label.
        await store.renameAntigravityAccount(id: Self.aliceId, label: "Work Ultra")
        let renamed = try #require(store.antigravityAccountMenuOptions.first(where: { $0.id == Self.aliceId }))
        #expect(renamed.displayName == "Work Ultra")
        #expect(renamed.shortName == "Work Ultra")

        // Clearing label reverts to email / local-part.
        await store.renameAntigravityAccount(id: Self.aliceId, label: "   ")
        let cleared = try #require(store.antigravityAccountMenuOptions.first(where: { $0.id == Self.aliceId }))
        #expect(cleared.displayName == Self.aliceEmail)
        #expect(cleared.shortName == "alice")

        // Select Alice, then remove Alice: selection clears cleanly.
        store.selectedAntigravityAccountId = Self.aliceId
        store.selectedAntigravityPlanAccountId = Self.aliceId
        await store.removeAntigravityAccount(id: Self.aliceId)
        #expect(store.antigravityAccountsRegistry.accounts[Self.aliceId] == nil)
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedAntigravityPlanAccountId == nil)
    }

    // MARK: - Auth monitor, FSEvents attributor, Warm button guard & 360pt layout

    @MainActor
    @Test("AntigravityAuthMonitor filters auth-state files and AntigravityActivityAttributor debounces WAL bursts")
    func authMonitorFilterAndActivityAttributorDebounce() async throws {
        #expect(AntigravityAuthMonitor.isAuthStatePath("/Users/alice/Library/Application Support/Antigravity/credential-user-scope"))
        #expect(AntigravityAuthMonitor.isAuthStatePath("/Users/alice/Library/Application Support/Antigravity/app_storage.json"))
        #expect(!AntigravityAuthMonitor.isAuthStatePath("/Users/alice/Library/Application Support/Antigravity/logs/main.log"))

        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        store.antigravityUsageFetcher = { self.sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0) }
        store.antigravityLimitsFetcher = { accountId in
            try self.sampleLimitsReport(accountId: accountId, activeAccountId: Self.aliceId)
        }

        final class Counter: @unchecked Sendable {
            var count = 0
        }
        let detectCount = Counter()
        let attributor = AntigravityActivityAttributor(
            minIntervalPerPath: 2.0,
            detectAccount: {
                detectCount.count += 1
                return (email: Self.aliceEmail, source: "keychain")
            }
        )

        let path = "/Users/alice/.gemini/antigravity/conversations/conv-abc.db-wal"
        await attributor.handleFileWrite(path: path, at: Self.t0, store: store)
        // Second write within 2s on same path is debounced (zero extra detectAccount call).
        await attributor.handleFileWrite(path: path, at: Self.t0.addingTimeInterval(0.5), store: store)
        #expect(detectCount.count == 1)

        // Write after 2s window executes again.
        await attributor.handleFileWrite(path: path, at: Self.t0.addingTimeInterval(3.0), store: store)
        #expect(detectCount.count == 2)
    }

    @MainActor
    @Test("AntigravityWarmButton disables warming and shows cached-account tooltip when viewing inactive account")
    func warmButtonDisabledForInactiveAccount() {
        #expect(!AntigravityWarmButton.canTriggerWarm(isActiveAccount: false, idleGroupCount: 2, isWarming: false))
        #expect(AntigravityWarmButton.canTriggerWarm(isActiveAccount: true, idleGroupCount: 1, isWarming: false))
        #expect(!AntigravityWarmButton.canTriggerWarm(isActiveAccount: true, idleGroupCount: 0, isWarming: false))
        #expect(!AntigravityWarmButton.canTriggerWarm(isActiveAccount: true, idleGroupCount: 1, isWarming: true))

        let inactiveTooltip = AntigravityWarmButton.tooltipText(
            isActiveAccount: false,
            isWarming: false,
            selectedGroupsEmpty: false,
            idleGroupNames: ["Gemini Models"]
        )
        #expect(inactiveTooltip == L("Viewing cached account — sign in to this account to warm"))
    }

    @MainActor
    @Test("AntigravitySessionsPlanSection renders boxed ACCOUNT dropdown cleanly at 360pt popover width")
    func sessionsSectionRendersBoxedAccountDropdownAtPopoverWidth() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let longUsage = sampleUsage(
            email: "very.long.corporate.email.address@subdomain.example.com",
            plan: "Google AI Ultra",
            fetchedAt: Self.t1
        )
        _ = await store.antigravityAccountStore.recordUsage(longUsage, at: Self.t1)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = longUsage
        store.antigravityLoadState = .loaded

        let report = try sampleLimitsReport(
            accountId: longUsage.accountId,
            activeAccountId: longUsage.accountId,
            includeLegacy: true
        )
        let width: CGFloat = 360 - 28
        for renderedReport in [report as AntigravityLimitsReport?, nil] {
            let renderer = ImageRenderer(
                content: AntigravitySessionsPlanSection(report: renderedReport)
                    .environment(store)
                    .environment(\.colorScheme, .dark)
                    .frame(width: width)
                    .padding(14)
                    .background(Color(white: 0.12))
            )
            renderer.scale = 2
            let image = try #require(renderer.cgImage)
            #expect(CGFloat(image.width) / 2 == width + 28)
        }
    }

    // MARK: - Adversarial verifier regression tests

    @MainActor
    @Test("refreshAntigravityLimits coalesces same-account cold switches and enforces older-CLI backoff without cached report")
    func limitsCoalescingAndOlderCLIBackoff() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, fetchedAt: Self.t1)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(bobUsage, at: Self.t1)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = aliceUsage
        store.antigravityLoadState = .loaded

        let bobReport = try sampleLimitsReport(accountId: Self.bobId, activeAccountId: Self.aliceId, plan: "Bob Plan")

        final class Gate: @unchecked Sendable {
            var calls = 0
            var continuation: CheckedContinuation<AntigravityLimitsReport, Never>?
        }
        let gate = Gate()
        store.antigravityLimitsFetcher = { accountId in
            gate.calls += 1
            #expect(accountId == Self.bobId)
            return await withCheckedContinuation { cont in
                gate.continuation = cont
            }
        }

        // Cold switch to Bob starts 1 limits fetch; simultaneous view `.task(minAge: 30)`
        // and explicit `force: true` for Bob MUST coalesce onto that single fetch!
        store.switchTo(antigravityAccountId: Self.bobId)
        for _ in 0..<20 where gate.continuation == nil {
            try await Task.sleep(for: .milliseconds(5))
        }
        let tView = Task { await store.refreshAntigravityLimits(minAge: 30) }
        let tForce = Task { await store.refreshAntigravityLimits(force: true) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(gate.calls == 1)

        gate.continuation?.resume(returning: bobReport)
        await tView.value
        await tForce.value
        #expect(gate.calls == 1)
        #expect(store.antigravityLimits?.accountId == Self.bobId)

        // Older CLI fails with nonZeroExit when no cached report exists for Carol:
        // 10-minute backoff MUST apply even when hasCachedReport == false!
        let carolUsage = sampleUsage(email: Self.carolEmail, fetchedAt: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(carolUsage, at: Self.t0)
        await store.loadAntigravityAccountsRegistry()
        store.selectedAntigravityPlanAccountId = Self.carolId

        final class FailCounter: @unchecked Sendable { var calls = 0 }
        let failCounter = FailCounter()
        store.antigravityLimitsFetcher = { _ in
            failCounter.calls += 1
            throw DataClientError.nonZeroExit(code: 1, stderr: "unknown option '--provider'")
        }
        await store.refreshAntigravityLimits(force: false)
        await store.refreshAntigravityLimits(force: false)
        await store.refreshAntigravityLimits(force: true)
        #expect(failCounter.calls == 1)
    }

    @MainActor
    @Test("concurrent live quota refreshes coalesce into a single fetch and single reading-log row")
    func concurrentLiveRefreshesSingleFlight() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t1)
        let aliceReport = try sampleLimitsReport(accountId: Self.aliceId, activeAccountId: Self.aliceId)

        final class Gate: @unchecked Sendable {
            var fetchCount = 0
            var continuation: CheckedContinuation<AntigravityUsage, Never>?
        }
        let gate = Gate()
        store.antigravityUsageFetcher = {
            gate.fetchCount += 1
            return await withCheckedContinuation { cont in
                gate.continuation = cont
            }
        }
        store.antigravityLimitsFetcher = { _ in aliceReport }

        // Simulate popoverDidShow + handleButtonClick + Plan.task overlapping from .dormant.
        let t1 = Task { await store.refreshAntigravityReportingSuccess() }
        let t2 = Task { await store.bootstrapAntigravity() }
        let t3 = Task { await store.refreshAntigravityReportingSuccess() }

        for _ in 0..<20 where gate.continuation == nil {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(gate.fetchCount == 1)
        gate.continuation?.resume(returning: aliceUsage)

        let r1 = await t1.value
        await t2.value
        let r3 = await t3.value
        #expect(r1)
        #expect(r3)
        #expect(gate.fetchCount == 1)

        let logURL = dir.appendingPathComponent("antigravity-limit-readings.jsonl")
        let lines = try String(contentsOf: logURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        #expect(lines.count == 1)
    }

    @MainActor
    @Test("reconcileActiveAccount coalesces concurrent auth events and detects sign-out from transientFailure/loading")
    func reconcileCoalescesConcurrentAuthAndDetectsTransientFailureSignOut() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = aliceUsage
        store.antigravityLoadState = .loaded

        // Hold Pass 1 ("view") returning Alice while an "auth" event arrives after switch to Bob.
        final class ReconcileGate: @unchecked Sendable {
            var calls = 0
            var pass1Continuation: CheckedContinuation<(email: String, source: String)?, Never>?
        }
        let gate = ReconcileGate()
        let attributor = AntigravityActivityAttributor(
            minIntervalPerPath: 0,
            detectAccount: {
                gate.calls += 1
                if gate.calls == 1 {
                    return await withCheckedContinuation { cont in
                        gate.pass1Continuation = cont
                    }
                }
                return (email: Self.bobEmail, source: "keychain")
            }
        )

        let viewTask = Task {
            await attributor.reconcileActiveAccount(source: "view", at: Self.t1, store: store)
        }
        for _ in 0..<20 where gate.pass1Continuation == nil {
            try await Task.sleep(for: .milliseconds(5))
        }
        let authTask = Task {
            await attributor.reconcileActiveAccount(source: "auth", at: Self.t2, store: store)
        }
        try await Task.sleep(for: .milliseconds(15))
        gate.pass1Continuation?.resume(returning: (email: Self.aliceEmail, source: "keychain"))

        let viewResult = await viewTask.value
        let authResult = await authTask.value
        #expect(gate.calls == 2)
        #expect(viewResult)
        #expect(authResult)
        #expect(store.activeAntigravityAccountId == Self.bobId)

        // Sign-out detection from .transientFailure and .loading (not only .loaded).
        let signedOutAttributor = AntigravityActivityAttributor(
            minIntervalPerPath: 0,
            detectAccount: { nil }
        )
        store.antigravityUsage = nil
        store.antigravityLoadState = .transientFailure(retryAt: nil)
        #expect(await signedOutAttributor.reconcileActiveAccount(source: "auth", at: Self.t2, store: store))

        store.antigravityLoadState = .loading
        #expect(await signedOutAttributor.reconcileActiveAccount(source: "auth", at: Self.t2, store: store))

        store.antigravityLoadState = .noCredentials
        #expect(!(await signedOutAttributor.reconcileActiveAccount(source: "auth", at: Self.t2, store: store)))
    }

    @MainActor
    @Test("viewing refresh decision bootstraps dormant Manual-cadence launch and switch check gates Manual/non-installed users")
    func viewingDecisionAndBackgroundSwitchCheckGates() {
        let now = Self.t2
        // Dormant without live usage MUST bootstrap on view (fixes Manual-cadence launch stall).
        #expect(
            AppDelegate.shouldRefreshAntigravityForViewing(
                accountChanged: false,
                loadState: .dormant,
                hasLiveUsage: false,
                lastRefreshAt: nil,
                now: now
            )
        )
        // Already bootstrapping / within 30s floor -> do not duplicate.
        #expect(
            !AppDelegate.shouldRefreshAntigravityForViewing(
                accountChanged: false,
                loadState: .bootstrapping,
                hasLiveUsage: false,
                lastRefreshAt: nil,
                now: now
            )
        )
        #expect(
            !AppDelegate.shouldRefreshAntigravityForViewing(
                accountChanged: false,
                loadState: .loaded,
                hasLiveUsage: true,
                lastRefreshAt: now.addingTimeInterval(-10),
                now: now
            )
        )
        #expect(
            AppDelegate.shouldRefreshAntigravityForViewing(
                accountChanged: false,
                loadState: .loaded,
                hasLiveUsage: true,
                lastRefreshAt: now.addingTimeInterval(-35),
                now: now
            )
        )

        // Background 60s switch check: skipped on Manual cadence.
        #expect(
            !AppDelegate.shouldRunAntigravityAccountSwitchCheck(
                cadence: .manual,
                loadState: .loaded,
                hasLiveUsage: true,
                hasObservedAccounts: true,
                hasInstalledAntigravity: true,
                lastCheckAt: nil,
                now: now
            )
        )
        // Skipped for non-Antigravity users (never observed and not installed), even in .noCredentials.
        #expect(
            !AppDelegate.shouldRunAntigravityAccountSwitchCheck(
                cadence: .twoMinutes,
                loadState: .noCredentials,
                hasLiveUsage: false,
                hasObservedAccounts: false,
                hasInstalledAntigravity: false,
                lastCheckAt: nil,
                now: now
            )
        )
        // Allowed for installed signed-out user after 60s.
        #expect(
            AppDelegate.shouldRunAntigravityAccountSwitchCheck(
                cadence: .twoMinutes,
                loadState: .noCredentials,
                hasLiveUsage: false,
                hasObservedAccounts: false,
                hasInstalledAntigravity: true,
                lastCheckAt: now.addingTimeInterval(-65),
                now: now
            )
        )
    }

    @MainActor
    @Test("removed account does not resurrect as raw hash from stale limits/payload and reappears on sign-in")
    func removedAccountNeverResurrectsUntilSignBackIn() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, fetchedAt: Self.t1)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(bobUsage, at: Self.t1)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = bobUsage
        store.antigravityLoadState = .loaded

        // Build a limits report and payload that BOTH still mention Alice (without email, like raw logs).
        var rawRoot = try #require(
            JSONSerialization.jsonObject(with: AntigravityLimitsFixture.json()) as? [String: Any]
        )
        rawRoot["accountId"] = Self.bobId
        rawRoot["activeAccountId"] = Self.bobId
        rawRoot["accounts"] = [
            ["id": Self.bobId, "email": Self.bobEmail, "active": true, "isLegacy": false, "hasReadings": true, "hasCalls": true],
            ["id": Self.aliceId, "active": false, "isLegacy": false, "hasReadings": true, "hasCalls": true],
        ]
        let reportWithAliceHash = try AntigravityLimitsReport.decode(JSONSerialization.data(withJSONObject: rawRoot))
        store.antigravityLimitsFetcher = { _ in reportWithAliceHash }
        await store.refreshAntigravityLimits(force: true)

        let payloadWithAlice = samplePayload(
            cost: 5,
            calls: 2,
            antigravityAccounts: AntigravityAccountSelector(
                selectedId: nil,
                activeId: Self.bobId,
                options: [
                    AntigravityAccountSelectorOption(id: Self.bobId, label: Self.bobEmail, email: Self.bobEmail, active: true),
                    AntigravityAccountSelectorOption(id: Self.aliceId, label: Self.aliceId, email: nil, active: false),
                ]
            )
        )
        store.setCachedPayloadForTesting(payloadWithAlice, scope: .local, period: .today, provider: .all, fetchedAt: Date())

        // Remove Alice: she MUST stay absent from menu options even though limits & payload mention her!
        await store.removeAntigravityAccount(id: Self.aliceId)
        #expect(store.antigravityAccountMenuOptions.map(\.id) == [Self.bobId])
        #expect(store.antigravityAccountsRegistry.removedAccountIds == [Self.aliceId])

        // Later, user signs back into Alice: tombstone clears and Alice reappears cleanly!
        store.antigravityUsageFetcher = { aliceUsage }
        #expect(await store.refreshAntigravityReportingSuccess())
        #expect(store.antigravityAccountsRegistry.removedAccountIds == nil)
        #expect(store.antigravityAccountMenuOptions.contains(where: { $0.id == Self.aliceId && $0.email == Self.aliceEmail }))
    }

    @MainActor
    @Test("tab/scope/config switches clear selectedAntigravityPlanAccountId and cleared alias stays authoritative")
    func dropdownSyncAndClearedAliasAuthority() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, fetchedAt: Self.t1)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(bobUsage, at: Self.t1)
        await store.renameAntigravityAccount(id: Self.aliceId, label: "Old Alias")
        store.antigravityUsage = bobUsage
        store.antigravityLoadState = .loaded

        // Seed stale limits report AND payload that still carry "Old Alias" for Alice.
        var rawRoot = try #require(
            JSONSerialization.jsonObject(with: AntigravityLimitsFixture.json()) as? [String: Any]
        )
        rawRoot["accountId"] = Self.bobId
        rawRoot["activeAccountId"] = Self.bobId
        rawRoot["accounts"] = [
            ["id": Self.bobId, "email": Self.bobEmail, "active": true, "isLegacy": false, "hasReadings": true, "hasCalls": true],
            ["id": Self.aliceId, "email": Self.aliceEmail, "label": "Old Alias", "active": false, "isLegacy": false, "hasReadings": true, "hasCalls": true],
        ]
        let staleReport = try AntigravityLimitsReport.decode(JSONSerialization.data(withJSONObject: rawRoot))
        store.antigravityLimitsFetcher = { _ in staleReport }
        await store.refreshAntigravityLimits(force: true)

        let stalePayload = samplePayload(
            cost: 3,
            calls: 1,
            antigravityAccounts: AntigravityAccountSelector(
                selectedId: nil,
                activeId: Self.bobId,
                options: [
                    AntigravityAccountSelectorOption(id: Self.aliceId, label: "Old Alias", email: Self.aliceEmail, active: false),
                ]
            )
        )
        store.setCachedPayloadForTesting(stalePayload, scope: .local, period: .today, provider: .all, fetchedAt: Date())

        // Clearing Alice's alias in registry MUST NOT let stale limits/payload resurrect "Old Alias".
        await store.renameAntigravityAccount(id: Self.aliceId, label: "   ")
        let aliceOption = try #require(store.antigravityAccountMenuOptions.first(where: { $0.id == Self.aliceId }))
        #expect(aliceOption.displayName == Self.aliceEmail)
        #expect(aliceOption.shortName == "alice")

        // Verify ALL 4 exit paths clear BOTH selectedAntigravityAccountId AND selectedAntigravityPlanAccountId.
        store.selectedProvider = .antigravity
        store.switchTo(antigravityAccountId: Self.aliceId)
        #expect(store.selectedAntigravityAccountId == Self.aliceId)
        #expect(store.selectedAntigravityPlanAccountId == Self.aliceId)

        store.switchTo(provider: .claude)
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedAntigravityPlanAccountId == nil)

        store.selectedProvider = .antigravity
        store.switchTo(antigravityAccountId: Self.aliceId)
        store.switchTo(scope: .combined)
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedAntigravityPlanAccountId == nil)

        store.selectedScope = .local
        store.selectedProvider = .antigravity
        store.switchTo(antigravityAccountId: Self.aliceId)
        store.setMenubarScope(.combined)
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedAntigravityPlanAccountId == nil)

        store.selectedScope = .local
        store.selectedProvider = .antigravity
        store.switchTo(antigravityAccountId: Self.aliceId)
        store.switchTo(claudeConfigSourceId: "claude-config:work")
        #expect(store.selectedAntigravityAccountId == nil)
        #expect(store.selectedAntigravityPlanAccountId == nil)
    }

    @MainActor
    @Test("AntigravityAccountSelectorOption decodes lastSeenAt and feeds menu recency ordering")
    func payloadSelectorDecodesLastSeenAt() throws {
        let json = Data("""
        {
          "selectedId": null,
          "activeId": null,
          "options": [
            { "id": "\(Self.aliceId)", "label": "\(Self.aliceEmail)", "email": "\(Self.aliceEmail)", "plan": "Pro", "lastSeenAt": "2026-12-09T10:00:00.000Z", "active": false, "isLegacy": false },
            { "id": "\(Self.bobId)", "label": "\(Self.bobEmail)", "email": "\(Self.bobEmail)", "plan": "Ultra", "lastSeenAt": "2026-12-09T14:15:00.000Z", "active": false, "isLegacy": false }
          ]
        }
        """.utf8)
        let selector = try JSONDecoder().decode(AntigravityAccountSelector.self, from: json)
        #expect(selector.options[0].lastSeenAt == "2026-12-09T10:00:00.000Z")
        #expect(selector.options[1].lastSeenAt == "2026-12-09T14:15:00.000Z")

        let store = AppStore()
        store.suppressRefreshesForTesting()
        let payload = samplePayload(cost: 1, calls: 1, antigravityAccounts: selector)
        store.setCachedPayloadForTesting(payload, scope: .local, period: .today, provider: .all, fetchedAt: Date())

        // Bob (14:15Z) sorts ahead of Alice (10:00Z) via decoded lastSeenAt!
        let options = store.antigravityAccountMenuOptions
        #expect(options.map(\.id) == [Self.bobId, Self.aliceId])
        #expect(options[0].lastSeenAt == ClaudeLimitsReport.parseDate("2026-12-09T14:15:00.000Z"))
        #expect(options[1].lastSeenAt == ClaudeLimitsReport.parseDate("2026-12-09T10:00:00.000Z"))
    }

    @Test("AntigravityAuthMonitor releases its FSEventStream retain cleanly on stop and deallocates without cycle")
    func authMonitorLifecycleReleasesCleanly() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        weak var weakMonitor: AntigravityAuthMonitor?
        do {
            let monitor = AntigravityAuthMonitor()
            weakMonitor = monitor
            monitor.start(paths: [dir.path])
            monitor.stop()
        }
        // FSEventStreamInvalidate runs its dispatch-queue cancel handler asynchronously
        // before invoking context.release(info).
        for _ in 0..<40 where weakMonitor != nil {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(weakMonitor == nil)
    }

    // MARK: - Single-flight invalidation & supersession regression tests

    private actor FetchGate<Value: Sendable> {
        private var arrived = false
        private var arrivalWaiters: [CheckedContinuation<Void, Never>] = []
        private var releaseResult: Result<Value, any Error>?
        private var releaseWaiter: CheckedContinuation<Value, any Error>?

        func suspend() async throws -> Value {
            arrived = true
            let waiters = arrivalWaiters
            arrivalWaiters.removeAll()
            for waiter in waiters {
                waiter.resume()
            }
            if let result = releaseResult {
                return try result.get()
            }
            return try await withCheckedThrowingContinuation { cont in
                releaseWaiter = cont
            }
        }

        func waitForArrival() async {
            if arrived { return }
            await withCheckedContinuation { cont in
                arrivalWaiters.append(cont)
            }
        }

        func release(_ result: Result<Value, any Error>) {
            releaseResult = result
            if let waiter = releaseWaiter {
                releaseWaiter = nil
                waiter.resume(with: result)
            }
        }
    }

    private actor CallCounter {
        private(set) var count = 0

        func next() -> Int {
            count += 1
            return count
        }
    }

    @MainActor
    @Test("in-flight Account A fetch interrupted by switch A -> B is superseded and never reverts store, registry, timeline, or reading log")
    func inFlightAccountAFetchSupersededBySwitchToB() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, plan: "Google AI Ultra", fetchedAt: Self.t0)
        let bobUsage = sampleUsage(email: Self.bobEmail, plan: "Google AI Pro", fetchedAt: Self.t1)
        let bobReport = try sampleLimitsReport(accountId: Self.bobId, activeAccountId: Self.bobId, plan: "Google AI Pro")

        // Seed Account A as initially active in registry and timeline.
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = aliceUsage
        store.antigravityLoadState = .loaded
        store.antigravityLimitsFetcher = { _ in bobReport }

        let gateA = FetchGate<AntigravityUsage>()
        let calls = CallCounter()
        store.antigravityUsageFetcher = {
            let call = await calls.next()
            if call == 1 {
                return try await gateA.suspend()
            }
            return bobUsage
        }

        // Start a slow in-flight quota probe for Account A.
        let staleTaskA = Task { await store.refreshAntigravityReportingSuccess() }
        await gateA.waitForArrival()

        // While Account A's probe is suspended, Account B becomes active via FSEvents/Keychain.
        let observedB = await store.antigravityAccountStore.recordActivityObservation(
            email: Self.bobEmail,
            source: "auth",
            cascadeId: nil,
            at: Self.t1
        )
        #expect(observedB == Self.bobId)
        await store.handleAntigravityActivityAccountChange(observedId: Self.bobId, previousActiveId: Self.aliceId)
        let switchedOk = await store.refreshAntigravityReportingSuccess(supersedeInFlight: true)
        #expect(switchedOk)

        // Release stale Account A's response AFTER Account B has already won.
        await gateA.release(.success(aliceUsage))
        let staleOk = await staleTaskA.value
        #expect(!staleOk)
        #expect(await calls.count == 2)

        // Store must still hold Account B.
        #expect(store.antigravityLoadState == .loaded)
        #expect(store.antigravityUsage?.accountId == Self.bobId)
        #expect(store.activeAntigravityAccountId == Self.bobId)

        // antigravity-accounts.json on disk must retain activeAccountId == B.
        let persistedRegistry = await AntigravityAccountStore(cacheDir: dir.path).loadRegistry()
        #expect(persistedRegistry.activeAccountId == Self.bobId)

        // antigravity-account-timeline.jsonl must NOT append a bogus A transition after B.
        let timelineURL = dir.appendingPathComponent(AntigravityAccountStore.timelineFilename)
        let timelineLines = try String(contentsOf: timelineURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        let timelineAccounts = try timelineLines.map { line -> String in
            let obj = try #require(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
            return try #require(obj["account"] as? String)
        }
        #expect(timelineAccounts == [Self.aliceId, Self.bobId])

        // antigravity-limit-readings.jsonl must have only Bob's post-switch reading and no stale A reading.
        let readingsURL = dir.appendingPathComponent("antigravity-limit-readings.jsonl")
        let readingLines = try String(contentsOf: readingsURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        #expect(readingLines.count == 1)
        let row = try #require(JSONSerialization.jsonObject(with: Data(readingLines[0].utf8)) as? [String: Any])
        #expect(row["ok"] as? Bool == true)
        #expect(row["account"] as? String == Self.bobId)
    }

    @MainActor
    @Test("in-flight Account A fetch interrupted by sign-out A -> nil stays .noCredentials with nil usage")
    func inFlightAccountAFetchSupersededBySignOut() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, plan: "Google AI Ultra", fetchedAt: Self.t0)
        _ = await store.antigravityAccountStore.recordUsage(aliceUsage, at: Self.t0)
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = aliceUsage
        store.antigravityLoadState = .loaded

        let gateA = FetchGate<AntigravityUsage>()
        let calls = CallCounter()
        store.antigravityUsageFetcher = {
            let call = await calls.next()
            if call == 1 {
                return try await gateA.suspend()
            }
            throw AntigravitySubscriptionService.FetchError.disconnected
        }

        let staleTaskA = Task { await store.refreshAntigravityReportingSuccess() }
        await gateA.waitForArrival()

        // Sign-out supersedes in-flight A probe and transitions cleanly to .noCredentials.
        let signOutOk = await store.refreshAntigravityReportingSuccess(supersedeInFlight: true)
        #expect(!signOutOk)
        #expect(store.antigravityLoadState == .noCredentials)
        #expect(store.antigravityUsage == nil)

        // Late Account A HTTP 200 lands after sign-out: must NOT revert store to .loaded.
        await gateA.release(.success(aliceUsage))
        let staleOk = await staleTaskA.value
        #expect(!staleOk)
        #expect(await calls.count == 2)
        #expect(store.antigravityLoadState == .noCredentials)
        #expect(store.antigravityUsage == nil)

        let readingsURL = dir.appendingPathComponent("antigravity-limit-readings.jsonl")
        #expect(!FileManager.default.fileExists(atPath: readingsURL.path))
    }

    @MainActor
    @Test("in-flight pre-sign-in .disconnected fetch interrupted by sign-in recovery nil -> B stays .loaded with no bogus failure")
    func inFlightDisconnectedFetchSupersededBySignInRecovery() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let bobUsage = sampleUsage(email: Self.bobEmail, plan: "Google AI Pro", fetchedAt: Self.t1)
        let bobReport = try sampleLimitsReport(accountId: Self.bobId, activeAccountId: Self.bobId, plan: "Google AI Pro")
        store.antigravityLoadState = .noCredentials
        store.antigravityUsage = nil
        store.antigravityLimitsFetcher = { _ in bobReport }

        let gatePreSignIn = FetchGate<AntigravityUsage>()
        let calls = CallCounter()
        store.antigravityUsageFetcher = {
            let call = await calls.next()
            if call == 1 {
                return try await gatePreSignIn.suspend()
            }
            return bobUsage
        }

        // Start a pre-sign-in probe that will fail with .disconnected.
        let stalePreSignIn = Task { await store.refreshAntigravityReportingSuccess() }
        await gatePreSignIn.waitForArrival()

        // User signs into Account B while the pre-sign-in probe is still in flight.
        let observedB = await store.antigravityAccountStore.recordActivityObservation(
            email: Self.bobEmail,
            source: "auth",
            cascadeId: nil,
            at: Self.t1
        )
        #expect(observedB == Self.bobId)
        await store.handleAntigravityActivityAccountChange(observedId: Self.bobId, previousActiveId: nil)
        let recoveredOk = await store.refreshAntigravityReportingSuccess(supersedeInFlight: true)
        #expect(recoveredOk)

        // Stale pre-sign-in probe throws .disconnected after recovery: must NOT reset state or log failure.
        await gatePreSignIn.release(.failure(AntigravitySubscriptionService.FetchError.disconnected))
        let staleOk = await stalePreSignIn.value
        #expect(!staleOk)
        #expect(await calls.count == 2)

        #expect(store.antigravityLoadState == .loaded)
        #expect(store.antigravityUsage?.accountId == Self.bobId)
        #expect(store.activeAntigravityAccountId == Self.bobId)
        #expect(store.antigravityError == nil)

        let readingsURL = dir.appendingPathComponent("antigravity-limit-readings.jsonl")
        let readingLines = try String(contentsOf: readingsURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        #expect(readingLines.count == 1)
        let row = try #require(JSONSerialization.jsonObject(with: Data(readingLines[0].utf8)) as? [String: Any])
        #expect(row["ok"] as? Bool == true)
        #expect(row["account"] as? String == Self.bobId)
    }

    @MainActor
    @Test("non-superseding concurrent callers still single-flight deduplicate and auth sign-out during bootstrap triggers supersession")
    func nonSupersedingCallersStillDeduplicateAndBootstrapAuthSignOut() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = makeIsolatedStore(dir: dir)
        let aliceUsage = sampleUsage(email: Self.aliceEmail, fetchedAt: Self.t1)
        let aliceReport = try sampleLimitsReport(accountId: Self.aliceId, activeAccountId: Self.aliceId)

        let gate = FetchGate<AntigravityUsage>()
        let calls = CallCounter()
        store.antigravityUsageFetcher = {
            _ = await calls.next()
            return try await gate.suspend()
        }
        store.antigravityLimitsFetcher = { _ in aliceReport }

        // First caller starts the single-flight bootstrap fetch from .dormant.
        let t1 = Task { @MainActor in
            await store.refreshAntigravityReportingSuccess(supersedeInFlight: false)
        }
        await gate.waitForArrival()
        #expect(store.antigravityLoadState == .bootstrapping)

        // While .bootstrapping with no detected account: "auth" sign-out returns true, "view" returns false.
        let signedOutAttributor = AntigravityActivityAttributor(
            minIntervalPerPath: 0,
            detectAccount: { nil }
        )
        #expect(!(await signedOutAttributor.reconcileActiveAccount(source: "view", at: Self.t1, store: store)))
        #expect(await signedOutAttributor.reconcileActiveAccount(source: "auth", at: Self.t1, store: store))

        // Concurrent non-superseding callers join the same in-flight task deterministically (no sleep).
        let (enteredStream, enteredContinuation) = AsyncStream<Void>.makeStream()
        let t2 = Task { @MainActor in
            enteredContinuation.yield()
            return await store.refreshAntigravityReportingSuccess(supersedeInFlight: false)
        }
        let t3 = Task { @MainActor in
            enteredContinuation.yield()
            await store.bootstrapAntigravity(supersedeInFlight: false)
        }
        var entered = 0
        for await _ in enteredStream {
            entered += 1
            if entered == 2 { break }
        }
        enteredContinuation.finish()
        #expect(await calls.count == 1)

        await gate.release(.success(aliceUsage))
        let r1 = await t1.value
        let r2 = await t2.value
        await t3.value
        #expect(r1)
        #expect(r2)
        #expect(await calls.count == 1)

        let readingsURL = dir.appendingPathComponent("antigravity-limit-readings.jsonl")
        let readingLines = try String(contentsOf: readingsURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        #expect(readingLines.count == 1)
    }
}
