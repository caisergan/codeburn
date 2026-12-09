import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("AntigravityWarmer multi-account")
struct AntigravityWarmerTests {

    private static var testCalendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    private func activeUsage(
        accountId: String?,
        email: String?,
        resetsAt: Date,
        remainingFraction: Double = 0.6,
        now: Date
    ) -> AntigravityUsage {
        AntigravityUsage(
            details: [],
            plan: "Google AI Ultra",
            fetchedAt: now,
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.8 Flash"],
                    fiveHour: .init(remainingFraction: remainingFraction, resetsAt: resetsAt),
                    weekly: .init(remainingFraction: 0.9, resetsAt: now.addingTimeInterval(5 * 86_400))
                ),
            ],
            source: .local,
            accountEmail: email,
            accountId: accountId
        )
    }

    @Test("windowKey and parseWindowKey scope per account and preserve bare legacy keys")
    func windowKeyFormattingAndParsing() {
        let scoped = AntigravityWarmRules.windowKey(groupId: "gemini", accountId: "acc_1111222233334444")
        #expect(scoped == "acc_1111222233334444:gemini")
        let parsedScoped = AntigravityWarmRules.parseWindowKey(scoped)
        #expect(parsedScoped.accountId == "acc_1111222233334444")
        #expect(parsedScoped.groupId == "gemini")

        let legacy = AntigravityWarmRules.windowKey(groupId: "gemini", accountId: nil)
        #expect(legacy == "gemini")
        let parsedLegacy = AntigravityWarmRules.parseWindowKey("gemini")
        #expect(parsedLegacy.accountId == nil)
        #expect(parsedLegacy.groupId == "gemini")
    }

    @Test("AntigravityWarmResult decodes legacy JSON without accountId and preserves accountId when present")
    func warmResultBackwardsCompatibleCodable() throws {
        let at = Date(timeIntervalSince1970: 1_795_000_000)
        let legacyJSON = Data("""
        {
          "at": \(at.timeIntervalSinceReferenceDate),
          "trigger": "auto",
          "group": "gemini",
          "groupName": "Gemini Models",
          "outcome": "started"
        }
        """.utf8)
        let decodedLegacy = try JSONDecoder().decode(AntigravityWarmResult.self, from: legacyJSON)
        #expect(decodedLegacy.accountId == nil)
        #expect(decodedLegacy.group == "gemini")
        #expect(decodedLegacy.outcome == "started")

        let scoped = AntigravityWarmResult(
            at: at,
            trigger: "auto",
            group: "gemini",
            groupName: "Gemini Models",
            outcome: "started",
            reason: nil,
            detail: nil,
            accountId: "acc_aaaaaaaaaaaaaaaa"
        )
        let encoded = try JSONEncoder().encode(scoped)
        let roundTripped = try JSONDecoder().decode(AntigravityWarmResult.self, from: encoded)
        #expect(roundTripped.accountId == "acc_aaaaaaaaaaaaaaaa")
    }

    @Test("startsToday and shouldAutoWarm scope daily cap per account")
    func dailyCapScopedPerAccount() {
        let calendar = Self.testCalendar
        let reset = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        let at = reset.addingTimeInterval(90)
        var prefs = AntigravityWarmPrefs()
        prefs.schedule.autoEnabled = true
        let window = AntigravityTrackedWindow(resetsAt: reset, maxPercent: 40)

        let accA = "acc_aaaaaaaaaaaaaaaa"
        let accB = "acc_bbbbbbbbbbbbbbbb"
        let historyA = (0..<WarmSchedulePrefs.autoDailyCap).map { index in
            AntigravityWarmResult(
                at: reset.addingTimeInterval(-Double(index + 1) * 1800),
                trigger: "auto",
                group: "gemini",
                groupName: "Gemini Models",
                outcome: "started",
                reason: nil,
                detail: nil,
                accountId: accA
            )
        }

        // Account A hit its daily cap, but Account B has 0 starts today.
        #expect(AntigravityWarmRules.startsToday(history: historyA, group: "gemini", accountId: accA, now: at, calendar: calendar) == WarmSchedulePrefs.autoDailyCap)
        #expect(AntigravityWarmRules.startsToday(history: historyA, group: "gemini", accountId: accB, now: at, calendar: calendar) == 0)
        #expect(!AntigravityWarmRules.shouldAutoWarm(prefs: prefs, group: "gemini", window: window, history: historyA, accountId: accA, now: at, calendar: calendar))
        #expect(AntigravityWarmRules.shouldAutoWarm(prefs: prefs, group: "gemini", window: window, history: historyA, accountId: accB, now: at, calendar: calendar))

        // autoWarmAt respects usage.accountId too.
        let nowBeforeReset = reset.addingTimeInterval(-3600)
        let usageA = activeUsage(accountId: accA, email: "a@example.com", resetsAt: reset, now: nowBeforeReset)
        let usageB = activeUsage(accountId: accB, email: "b@example.com", resetsAt: reset, now: nowBeforeReset)
        #expect(AntigravityWarmRules.autoWarmAt(prefs: prefs, usage: usageA, history: historyA, now: nowBeforeReset, calendar: calendar) == nil)
        #expect(AntigravityWarmRules.autoWarmAt(prefs: prefs, usage: usageB, history: historyA, now: nowBeforeReset, calendar: calendar) == reset)
    }

    @MainActor
    @Test("switching accounts isolates tracked windows and never auto-warms the wrong account")
    func trackedWindowsIsolatedAcrossAccountSwitches() async {
        let (defaults, suite) = TestDefaults.make("AntigravityWarmerTests.\(#function)")
        defer { TestDefaults.forget(suite) }

        let calendar = Calendar.current
        let resetA = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        let resetB = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 17, minute: 0))!
        let tBefore = resetA.addingTimeInterval(-1800)

        let accA = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        let accB = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")

        let warmer = AntigravityWarmer(defaults: defaults)
        warmer.update { prefs in
            prefs.schedule.autoEnabled = true
            prefs.groups = ["gemini"]
        }

        let store = AppStore()
        store.suppressRefreshesForTesting()
        warmer.store = store

        var triggered: [(groups: Set<String>, trigger: String, accountId: String?)] = []
        warmer.warmRunnerForTesting = { groups, trigger in
            triggered.append((groups, trigger, store.antigravityUsage?.accountId))
            return []
        }

        // Track Account A's running window.
        let usageA = activeUsage(accountId: accA, email: "alice@example.com", resetsAt: resetA, remainingFraction: 0.55, now: tBefore)
        store.antigravityUsage = usageA
        warmer.track(usageA, now: tBefore)

        // Switch to Account B and track Account B's running window.
        let usageB = activeUsage(accountId: accB, email: "bob@example.com", resetsAt: resetB, remainingFraction: 0.80, now: tBefore.addingTimeInterval(60))
        store.antigravityUsage = usageB
        warmer.track(usageB, now: tBefore.addingTimeInterval(60))

        // Both accounts' tracked windows coexist without overwriting each other.
        #expect(warmer.trackedWindows["\(accA):gemini"]?.resetsAt == resetA)
        #expect(abs((warmer.trackedWindows["\(accA):gemini"]?.maxPercent ?? 0) - 45) < 0.01)
        #expect(warmer.trackedWindows["\(accB):gemini"]?.resetsAt == resetB)
        #expect(abs((warmer.trackedWindows["\(accB):gemini"]?.maxPercent ?? 0) - 20) < 0.01)

        // Account A's window resets while signed into Account B: MUST NOT auto-warm Account B!
        await warmer.tick(now: resetA.addingTimeInterval(90))
        #expect(triggered.isEmpty)
        // Account A's window is still retained during the 10-minute grace window in case the user switches back.
        #expect(warmer.trackedWindows["\(accA):gemini"] != nil)

        // Switch back to Account A inside the 10-minute window: Account A DOES auto-warm!
        let idleA = AntigravityUsage(
            details: [],
            plan: "Google AI Ultra",
            fetchedAt: resetA.addingTimeInterval(120),
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.8 Flash"],
                    fiveHour: .init(remainingFraction: 1.0, resetsAt: nil),
                    weekly: .init(remainingFraction: 0.9, resetsAt: resetA.addingTimeInterval(5 * 86_400))
                ),
            ],
            source: .local,
            accountEmail: "alice@example.com",
            accountId: accA
        )
        store.antigravityUsage = idleA
        await warmer.tick(now: resetA.addingTimeInterval(120))
        #expect(triggered.count == 1)
        #expect(triggered.first?.groups == ["gemini"])
        #expect(triggered.first?.trigger == "auto")
        #expect(triggered.first?.accountId == accA)
        #expect(warmer.trackedWindows["\(accA):gemini"] == nil)
        #expect(warmer.trackedWindows["\(accB):gemini"]?.resetsAt == resetB)
    }

    @MainActor
    @Test("bare legacy window key is ignored when signed into a scoped account and pruned after expiry")
    func legacyBareKeyIgnoredForScopedAccount() async throws {
        let (defaults, suite) = TestDefaults.make("AntigravityWarmerTests.\(#function)")
        defer { TestDefaults.forget(suite) }

        let calendar = Calendar.current
        let legacyReset = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        let legacyWindows = ["gemini": AntigravityTrackedWindow(resetsAt: legacyReset, maxPercent: 50)]
        defaults.set(try JSONEncoder().encode(legacyWindows), forKey: "antigravityWindowWarmer.windows")

        let warmer = AntigravityWarmer(defaults: defaults)
        warmer.update { prefs in
            prefs.schedule.autoEnabled = true
            prefs.groups = ["gemini"]
        }

        let store = AppStore()
        store.suppressRefreshesForTesting()
        let accB = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")
        store.antigravityUsage = AntigravityUsage(
            details: [],
            plan: "Google AI Pro",
            fetchedAt: legacyReset.addingTimeInterval(90),
            groups: [],
            source: .local,
            accountEmail: "bob@example.com",
            accountId: accB
        )
        warmer.store = store

        var triggeredCount = 0
        warmer.warmRunnerForTesting = { _, _ in
            triggeredCount += 1
            return []
        }

        // Within 10m of legacy reset: must NOT trigger for scoped Account B.
        await warmer.tick(now: legacyReset.addingTimeInterval(90))
        #expect(triggeredCount == 0)

        // Past 10m of legacy reset: pruned cleanly without firing.
        await warmer.tick(now: legacyReset.addingTimeInterval(11 * 60))
        #expect(triggeredCount == 0)
        #expect(warmer.trackedWindows["gemini"] == nil)
    }

    @MainActor
    @Test("bare legacy window key never auto-warms while signed out (nil == nil guard) and still prunes after expiry")
    func legacyBareKeyNeverAutoWarmsWhenSignedOut() async throws {
        let (defaults, suite) = TestDefaults.make("AntigravityWarmerTests.\(#function)")
        defer { TestDefaults.forget(suite) }

        let calendar = Calendar.current
        let legacyReset = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        let legacyWindows = ["gemini": AntigravityTrackedWindow(resetsAt: legacyReset, maxPercent: 50)]
        defaults.set(try JSONEncoder().encode(legacyWindows), forKey: "antigravityWindowWarmer.windows")

        let warmer = AntigravityWarmer(defaults: defaults)
        warmer.update { prefs in
            prefs.schedule.autoEnabled = true
            prefs.groups = ["gemini"]
        }

        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.antigravityUsage = nil
        warmer.store = store

        var triggeredCount = 0
        warmer.warmRunnerForTesting = { _, _ in
            triggeredCount += 1
            return []
        }

        // Within 1-10m of legacy reset while signed out: MUST NOT match nil == nil.
        await warmer.tick(now: legacyReset.addingTimeInterval(90))
        #expect(triggeredCount == 0)
        #expect(warmer.trackedWindows["gemini"] != nil)

        // Past 10m of legacy reset: pruned cleanly without firing.
        await warmer.tick(now: legacyReset.addingTimeInterval(11 * 60))
        #expect(triggeredCount == 0)
        #expect(warmer.trackedWindows["gemini"] == nil)
    }

    @MainActor
    @Test("mid-tick account switch A -> B aborts auto-warm with account_changed and never warms B")
    func midTickAccountSwitchAbortsWarm() async throws {
        let (defaults, suite) = TestDefaults.make("AntigravityWarmerTests.\(#function)")
        defer { TestDefaults.forget(suite) }

        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("codeburn-ag-warmer-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let calendar = Calendar.current
        let resetA = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        let tickNow = resetA.addingTimeInterval(90)

        let accA = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        let accB = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")

        let warmer = AntigravityWarmer(defaults: defaults)
        warmer.update { prefs in
            prefs.schedule.autoEnabled = true
            prefs.groups = ["gemini"]
        }

        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.antigravityAccountStore = AntigravityAccountStore(cacheDir: dir.path)
        store.antigravityLimitReadingLog = ClaudeLimitReadingLog(
            path: dir.appendingPathComponent("antigravity-limit-readings.jsonl").path
        )
        store.antigravityLoadState = .loaded
        warmer.store = store

        // Track Account A's running window before reset.
        let runningA = activeUsage(
            accountId: accA,
            email: "alice@example.com",
            resetsAt: resetA,
            remainingFraction: 0.45,
            now: resetA.addingTimeInterval(-1800)
        )
        warmer.track(runningA, now: resetA.addingTimeInterval(-1800))

        // At tick time, store still holds Account A (idle), so tick schedules an auto-warm for A,
        // but during refreshAntigravity() the live fetcher returns Account B!
        let idleA = AntigravityUsage(
            details: [],
            plan: "Google AI Ultra",
            fetchedAt: tickNow,
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.8 Flash"],
                    fiveHour: .init(remainingFraction: 1.0, resetsAt: nil),
                    weekly: .init(remainingFraction: 0.9, resetsAt: tickNow.addingTimeInterval(5 * 86_400))
                ),
            ],
            source: .local,
            accountEmail: "alice@example.com",
            accountId: accA
        )
        let freshB = AntigravityUsage(
            details: [],
            plan: "Google AI Pro",
            fetchedAt: Date(),
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.8 Flash"],
                    fiveHour: .init(remainingFraction: 1.0, resetsAt: nil),
                    weekly: .init(remainingFraction: 0.9, resetsAt: Date().addingTimeInterval(5 * 86_400))
                ),
            ],
            source: .local,
            accountEmail: "bob@example.com",
            accountId: accB
        )
        store.antigravityUsage = idleA
        store.antigravityUsageFetcher = { freshB }

        // Run real tick -> warm(expectedAccountId: accA) without warmRunnerForTesting.
        await warmer.tick(now: tickNow)

        let entry = try #require(warmer.history.first)
        #expect(entry.trigger == "auto")
        #expect(entry.group == "gemini")
        #expect(entry.outcome == "skipped")
        #expect(entry.reason == "account_changed")
        #expect(entry.accountId == accB)
        #expect(
            AntigravityWarmer.reasonLabel(entry, withGroup: false)
                == L("The signed-in Antigravity account changed, so nothing was sent")
        )
    }

    private actor WarmFetchGate {
        private var arrived = false
        private var arrivalWaiters: [CheckedContinuation<Void, Never>] = []
        private var releaseResult: Result<AntigravityUsage, any Error>?
        private var releaseWaiter: CheckedContinuation<AntigravityUsage, any Error>?

        func suspend() async throws -> AntigravityUsage {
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

        func release(_ result: Result<AntigravityUsage, any Error>) {
            releaseResult = result
            if let waiter = releaseWaiter {
                releaseWaiter = nil
                waiter.resume(with: result)
            }
        }
    }

    private actor WarmCallCounter {
        private(set) var count = 0

        func next() -> Int {
            count += 1
            return count
        }
    }

    @MainActor
    @Test("warm supersedes stale in-flight Account A probe, observes switch to B, aborts with account_changed, and stale A does not corrupt store")
    func warmSupersedesStaleInFlightProbeAndAbortsOnAccountChange() async throws {
        let (defaults, suite) = TestDefaults.make("AntigravityWarmerTests.\(#function)")
        defer { TestDefaults.forget(suite) }

        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("codeburn-ag-warmer-supersede-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let now = Date()
        let accA = AntigravityAccountIdentity.accountId(forEmail: "alice@example.com")
        let accB = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")

        let idleA = AntigravityUsage(
            details: [],
            plan: "Google AI Ultra",
            fetchedAt: now,
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.8 Flash"],
                    fiveHour: .init(remainingFraction: 1.0, resetsAt: nil),
                    weekly: .init(remainingFraction: 0.9, resetsAt: now.addingTimeInterval(5 * 86_400))
                ),
            ],
            source: .local,
            accountEmail: "alice@example.com",
            accountId: accA
        )
        let freshB = AntigravityUsage(
            details: [],
            plan: "Google AI Pro",
            fetchedAt: now,
            groups: [
                AntigravityUsage.Group(
                    id: "gemini",
                    name: "Gemini Models",
                    models: ["Gemini 3.8 Flash"],
                    fiveHour: .init(remainingFraction: 1.0, resetsAt: nil),
                    weekly: .init(remainingFraction: 0.9, resetsAt: now.addingTimeInterval(5 * 86_400))
                ),
            ],
            source: .local,
            accountEmail: "bob@example.com",
            accountId: accB
        )

        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.antigravityAccountStore = AntigravityAccountStore(cacheDir: dir.path)
        store.antigravityLimitReadingLog = ClaudeLimitReadingLog(
            path: dir.appendingPathComponent("antigravity-limit-readings.jsonl").path
        )
        _ = await store.antigravityAccountStore.recordUsage(idleA, at: now.addingTimeInterval(-60))
        await store.loadAntigravityAccountsRegistry()
        store.antigravityUsage = idleA
        store.antigravityLoadState = .loaded

        let warmer = AntigravityWarmer(defaults: defaults)
        warmer.update { prefs in
            prefs.schedule.autoEnabled = true
            prefs.groups = ["gemini"]
        }
        warmer.store = store

        let gateA = WarmFetchGate()
        let calls = WarmCallCounter()
        store.antigravityUsageFetcher = {
            let call = await calls.next()
            if call == 1 {
                return try await gateA.suspend()
            }
            return freshB
        }

        // Start a stale in-flight Account A refresh before the signed-in account switches to B.
        let staleTaskA = Task { await store.refreshAntigravityReportingSuccess() }
        await gateA.waitForArrival()

        // Warmer runs for expectedAccountId == accA: MUST supersede stale A, read fresh B,
        // and abort with account_changed without ever invoking agy.
        let results = await warmer.warm(
            groups: ["gemini"],
            trigger: "auto",
            expectedAccountId: accA,
            now: { now }
        )

        let entry = try #require(results.first)
        #expect(results.count == 1)
        #expect(entry.trigger == "auto")
        #expect(entry.group == "gemini")
        #expect(entry.outcome == "skipped")
        #expect(entry.reason == "account_changed")
        #expect(entry.accountId == accB)
        #expect(await calls.count == 2)
        #expect(store.antigravityUsage?.accountId == accB)

        // Stale Account A probe completes afterward: MUST NOT corrupt store or persisted registry.
        await gateA.release(.success(idleA))
        let staleOk = await staleTaskA.value
        #expect(!staleOk)
        #expect(store.antigravityUsage?.accountId == accB)
        #expect(store.activeAntigravityAccountId == accB)
        let persistedRegistry = await AntigravityAccountStore(cacheDir: dir.path).loadRegistry()
        #expect(persistedRegistry.activeAccountId == accB)
    }
}
