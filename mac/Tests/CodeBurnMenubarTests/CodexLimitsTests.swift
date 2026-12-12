import AppKit
import SwiftUI
import XCTest
@testable import CodeBurnMenubar

@MainActor
final class CodexLimitsTests: XCTestCase {
    private var directory: URL!
    private var logPath: String!

    override func setUp() async throws {
        try await super.setUp()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("codex-limits-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        logPath = directory.appendingPathComponent(CodexLimitReadingLog.filename).path
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
        try await super.tearDown()
    }

    private func makeUsage(
        plan: CodexUsage.PlanType = .plus,
        primary: CodexUsage.Window? = nil,
        secondary: CodexUsage.Window? = nil,
        creditsUnlimited: Bool = false,
        creditLimit: CodexUsage.CreditLimit? = nil,
        accountId: String? = "acc-codex-1"
    ) -> CodexUsage {
        CodexUsage(
            plan: plan,
            primary: primary,
            secondary: secondary,
            additionalLimits: [],
            creditsBalance: nil,
            hasCredits: false,
            creditsUnlimited: creditsUnlimited,
            creditLimit: creditLimit,
            resetCredits: nil,
            fetchedAt: Date(),
            accountId: accountId
        )
    }

    private func readLines() throws -> [[String: Any]] {
        let text = try String(contentsOfFile: logPath, encoding: .utf8)
        XCTAssertTrue(text.hasSuffix("\n"))
        return try text.split(separator: "\n").map {
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])
        }
    }

    func testLogsFiveHourAndWeeklyByWindowDurationAndTagsAccount() async throws {
        let fiveResets = ISO8601DateFormatter().date(from: "2026-12-12T16:38:31Z")
        let weekResets = ISO8601DateFormatter().date(from: "2026-12-19T11:38:31Z")
        let usage = makeUsage(
            plan: .plus,
            primary: .init(usedPercent: 98, resetsAt: fiveResets, limitWindowSeconds: 18_000),
            secondary: .init(usedPercent: 15, resetsAt: weekResets, limitWindowSeconds: 604_800),
            accountId: "a5187c3d-f32d-445e-99ab-c0191bf7dc31"
        )
        let log = ClaudeLimitReadingLog(path: logPath)
        let at = Date(timeIntervalSince1970: 1_797_093_000)
        await CodexLimitReadingLog.record(usage, at: at, log: log)

        let rows = try readLines()
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0]["ok"] as? Bool, true)
        XCTAssertEqual(rows[0]["plan"] as? String, "Plus")
        XCTAssertEqual(rows[0]["account"] as? String, "a5187c3d-f32d-445e-99ab-c0191bf7dc31")
        let five = try XCTUnwrap(rows[0]["five_hour"] as? [String: Any])
        XCTAssertEqual(five["pct"] as? Double, 98)
        XCTAssertEqual(five["resetsAt"] as? String, "2026-12-12T16:38:31.000Z")
        let week = try XCTUnwrap(rows[0]["seven_day"] as? [String: Any])
        XCTAssertEqual(week["pct"] as? Double, 15)
        XCTAssertEqual(week["resetsAt"] as? String, "2026-12-19T11:38:31.000Z")
    }

    func testMapsWeeklyPrimaryWindowIntoSevenDayBucket() async throws {
        let weekResets = ISO8601DateFormatter().date(from: "2026-12-19T11:38:31Z")
        let usage = makeUsage(
            plan: .pro,
            primary: .init(usedPercent: 40, resetsAt: weekResets, limitWindowSeconds: 604_800),
            secondary: nil
        )
        let log = ClaudeLimitReadingLog(path: logPath)
        await CodexLimitReadingLog.record(usage, at: Date(timeIntervalSince1970: 1_797_093_000), log: log)

        let rows = try readLines()
        XCTAssertEqual(rows.count, 1)
        XCTAssertNil(rows[0]["five_hour"])
        let week = try XCTUnwrap(rows[0]["seven_day"] as? [String: Any])
        XCTAssertEqual(week["pct"] as? Double, 40)
    }

    func testSkipsCreditMeteredAndMonthlyPlansButLogsTrulyEmptyAsNoWindows() async throws {
        let log = ClaudeLimitReadingLog(path: logPath)
        let at = Date(timeIntervalSince1970: 1_797_093_000)

        let creditMetered = makeUsage(
            plan: .enterprise,
            primary: nil,
            secondary: nil,
            creditLimit: .init(used: 500, limit: 1000, usedPercent: 50, resetsAt: nil, windowSeconds: nil, reached: false)
        )
        let freeMonthly = makeUsage(
            plan: .free,
            primary: .init(usedPercent: 10, resetsAt: at.addingTimeInterval(30 * 86_400), limitWindowSeconds: 2_592_000),
            secondary: nil
        )
        let empty = makeUsage(plan: .plus, primary: nil, secondary: nil)

        await CodexLimitReadingLog.record(creditMetered, at: at, log: log)
        await CodexLimitReadingLog.record(freeMonthly, at: at.addingTimeInterval(10), log: log)
        await CodexLimitReadingLog.record(empty, at: at.addingTimeInterval(20), log: log)

        let rows = try readLines()
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0]["ok"] as? Bool, false)
        XCTAssertEqual(rows[0]["reason"] as? String, "no_windows")
        XCTAssertEqual(rows[0]["account"] as? String, "acc-codex-1")
    }

    func testFailureReasonsMapCorrectlyAndSkipNonGaps() async throws {
        let at = Date(timeIntervalSince1970: 1_797_093_000)
        let log = ClaudeLimitReadingLog(path: logPath)

        // Non-gaps: not connected, API-key mode, and cancellations are not logged.
        await CodexLimitReadingLog.recordFailure(CodexSubscriptionService.FetchError.notBootstrapped, at: at, log: log)
        await CodexLimitReadingLog.recordFailure(CodexSubscriptionService.FetchError.bootstrapFailed(.bootstrapNoSource), at: at, log: log)
        await CodexLimitReadingLog.recordFailure(CodexSubscriptionService.FetchError.bootstrapFailed(.bootstrapNotChatGPT), at: at, log: log)
        await CodexLimitReadingLog.recordFailure(CancellationError(), at: at, log: log)

        // Real gaps.
        await CodexLimitReadingLog.recordFailure(
            CodexSubscriptionService.FetchError.rateLimited(retryAt: at.addingTimeInterval(240)),
            accountId: "acc-1",
            at: at,
            log: log
        )
        await CodexLimitReadingLog.recordFailure(CodexSubscriptionService.FetchError.usageDecodeFailed, at: at.addingTimeInterval(10), log: log)
        await CodexLimitReadingLog.recordFailure(CodexSubscriptionService.FetchError.usageHTTPError(401, nil), at: at.addingTimeInterval(20), log: log)
        await CodexLimitReadingLog.recordFailure(URLError(.notConnectedToInternet), at: at.addingTimeInterval(30), log: log)

        let rows = try readLines()
        XCTAssertEqual(rows.count, 4)
        XCTAssertEqual(rows[0]["reason"] as? String, "rate_limited")
        XCTAssertEqual(rows[0]["retryAfter"] as? Int, 240)
        XCTAssertEqual(rows[0]["account"] as? String, "acc-1")
        XCTAssertEqual(rows[1]["reason"] as? String, "decode")
        XCTAssertEqual(rows[2]["reason"] as? String, "auth")
        XCTAssertEqual(rows[3]["reason"] as? String, "network")
    }

    func testWindowHelpersDetectFiveHourWeeklyAndIdle() {
        let now = Date(timeIntervalSince1970: 1_797_093_000)
        let fiveHour = CodexUsage.Window(usedPercent: 25, resetsAt: now.addingTimeInterval(3600), limitWindowSeconds: 18_000)
        let weekly = CodexUsage.Window(usedPercent: 15, resetsAt: now.addingTimeInterval(86_400), limitWindowSeconds: 604_800)
        let monthly = CodexUsage.Window(usedPercent: 10, resetsAt: now.addingTimeInterval(86_400), limitWindowSeconds: 2_592_000)
        let idleSliding = CodexUsage.Window(usedPercent: 0, resetsAt: now.addingTimeInterval(18_000), limitWindowSeconds: 18_000)
        let idleNilReset = CodexUsage.Window(usedPercent: 0, resetsAt: nil, limitWindowSeconds: 18_000)
        let startedZero = CodexUsage.Window(usedPercent: 0, resetsAt: now.addingTimeInterval(15_000), limitWindowSeconds: 18_000)

        XCTAssertTrue(fiveHour.isFiveHour)
        XCTAssertFalse(fiveHour.isWeekly)
        XCTAssertFalse(fiveHour.isIdle(now: now))

        XCTAssertTrue(weekly.isWeekly)
        XCTAssertFalse(weekly.isFiveHour)

        XCTAssertFalse(monthly.isFiveHour)
        XCTAssertFalse(monthly.isWeekly)

        XCTAssertTrue(idleSliding.isIdle(now: now))
        XCTAssertTrue(idleNilReset.isIdle(now: now))
        XCTAssertFalse(startedZero.isIdle(now: now))
    }

    func testLiveReadingPreferenceDefaultsOn() {
        let (defaults, suite) = TestDefaults.make("codeburn.tests.codex-live-reading")
        defer { TestDefaults.forget(suite) }
        XCTAssertTrue(CodexLiveReadingPreference.isEnabled(defaults: defaults))
        defaults.set(false, forKey: CodexLiveReadingPreference.defaultsKey)
        XCTAssertFalse(CodexLiveReadingPreference.isEnabled(defaults: defaults))
    }

    func testWatchedDirectoriesHonorCodexHomeAndFallbackToHome() throws {
        let customHome = directory.appendingPathComponent("custom-codex")
        let customSessions = customHome.appendingPathComponent("sessions")
        let fakeUserHome = directory.appendingPathComponent("home")
        let defaultCodex = fakeUserHome.appendingPathComponent(".codex")
        try FileManager.default.createDirectory(at: customSessions, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: defaultCodex, withIntermediateDirectories: true)

        let dirs = CodexActivity.watchedDirectories(
            environment: ["CODEX_HOME": customHome.path],
            homeDirectory: fakeUserHome.path
        )
        XCTAssertEqual(dirs, [customSessions.path, defaultCodex.path])
        XCTAssertEqual(CodexActivity.monitor.suffixes, [".jsonl"])
    }

    func testCodexLimitsSubcommandRoutesThroughServe() {
        XCTAssertTrue(ServeConnection.isEligible(DataClient.codexLimitsSubcommand))
        XCTAssertEqual(DataClient.codexLimitsSubcommand, ["limits", "--format", "json", "--provider", "codex"])
    }

    func testGapReasonUsesCodexCopy() {
        XCTAssertEqual(ClaudeSessionFormat.gapReason("rate_limited", provider: .codex), L("ChatGPT asked CodeBurn to slow down"))
        XCTAssertEqual(ClaudeSessionFormat.gapReason("auth", provider: .codex), L("Codex needed to be reconnected"))
        XCTAssertEqual(ClaudeSessionFormat.gapReason("decode", provider: .codex), L("ChatGPT's answer could not be read"))
        XCTAssertEqual(ClaudeSessionFormat.gapReason("no_windows", provider: .codex), L("ChatGPT reported no limit windows"))
        XCTAssertEqual(ClaudeSessionFormat.gapReason("network", provider: .codex), L("the network was unavailable"))
    }

    func testAppStoreRefreshCodexLimitsCachesAndBacksOffAndClearsOnUnbootstrapped() async throws {
        let fixture = try ClaudeLimitsReport.decode(Data(ClaudeLimitsFixture.json.utf8))
        let store = AppStore()
        store.suppressRefreshesForTesting()

        final class Counter: @unchecked Sendable {
            var count = 0
        }
        let counter = Counter()

        store.codexQuotaBootstrapChecker = { false }
        store.codexLimits = fixture
        await store.refreshCodexLimits(force: true)
        XCTAssertNil(store.codexLimits, "Unbootstrapped Codex clears stale limits report")

        store.codexQuotaBootstrapChecker = { true }
        store.codexLimitsFetcher = {
            counter.count += 1
            return fixture
        }
        await store.refreshCodexLimits(force: true)
        XCTAssertEqual(counter.count, 1)
        XCTAssertEqual(store.codexLimits?.current.session?.fiveHourPct, 61)

        // Second non-forced call within minAge hits the cache.
        await store.refreshCodexLimits(force: false, minAge: 60)
        XCTAssertEqual(counter.count, 1)

        // Non-zero exit backs off for 10 minutes while keeping the last good report.
        store.codexLimitsFetcher = {
            counter.count += 1
            throw DataClientError.nonZeroExit(code: 1, stderr: "unknown provider")
        }
        await store.refreshCodexLimits(force: true)
        XCTAssertEqual(counter.count, 2)
        XCTAssertNotNil(store.codexLimits)

        await store.refreshCodexLimits(force: true)
        XCTAssertEqual(counter.count, 2, "10-minute backoff prevents re-spawning older CLI")
    }

    func testCodexSessionsSectionRendersAtPopoverWidth() throws {
        let report = try ClaudeLimitsReport.decode(Data(ClaudeLimitsFixture.json.utf8))
        let store = AppStore()
        store.suppressRefreshesForTesting()
        let width: CGFloat = 360 - 28
        let renderer = ImageRenderer(
            content: ClaudeSessionsPlanSection(report: report, weekPace: 18)
                .environment(store)
                .environment(\.limitsProvider, .codex)
                .environment(\.colorScheme, .dark)
                .frame(width: width)
                .padding(14)
                .background(Color(white: 0.12))
        )
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(CGFloat(image.width) / 2, width + 28)
    }
}
