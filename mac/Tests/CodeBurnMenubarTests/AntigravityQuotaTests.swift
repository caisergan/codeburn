import XCTest
@testable import CodeBurnMenubar

/// Fixture-driven tests for the Antigravity local-server quota flow, mirroring
/// app/electron/quota/antigravity.test.ts: process classification, summary /
/// legacy-status payload decoding, the ps → lsof → loopback-probe sequence
/// (TLS then HTTP, CSRF header only for app servers, GetUserStatus fallback
/// with planName), disconnected when nothing answers, and sanitized
/// diagnostics on unexpected discovery failure. All process and network
/// access goes through the injected Deps seams; nothing spawns real
/// processes or touches the network.
final class AntigravityQuotaTests: XCTestCase {

    private static let summaryPath = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary"
    private static let statusPath = "/exa.language_server_pb.LanguageServerService/GetUserStatus"

    private static let appLine = "1234 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm --app_data_dir antigravity --csrf_token tok-123 --extension_server_port 54321"
    private static let ideLine = "1235 /Applications/Antigravity IDE.app/.../extensions/antigravity/bin/language_server --app_data_dir antigravity-ide --csrf_token ide-tok"
    private static let tokenlessAppLine = "1236 /usr/local/lib/language_server_macos --app_data_dir antigravity"
    private static let cliLine = "1237 /opt/homebrew/bin/agy serve"

    private static let now = Date(timeIntervalSince1970: 1_786_000_000)

    /// Records every loopback probe the service makes, in order.
    private final class CallRecorder: @unchecked Sendable {
        struct Call: Equatable {
            let port: Int
            let tls: Bool
            let path: String
            let csrf: String?
        }
        private(set) var calls: [Call] = []
        func record(port: Int, tls: Bool, path: String, csrf: String?) {
            calls.append(Call(port: port, tls: tls, path: path, csrf: csrf))
        }
    }

    private final class LogRecorder: @unchecked Sendable {
        private(set) var lines: [String] = []
        func record(_ line: String) { lines.append(line) }
    }

    private static func makeDeps(
        ps: String,
        lsof: String = "",
        lsofByPid: [String: String] = [:],
        psError: Error? = nil,
        keychainEmail: String? = nil,
        storedGrantState: AntigravitySubscriptionService.StoredGrantState = .unchecked,
        recorder: CallRecorder,
        log: LogRecorder = LogRecorder(),
        respond: @escaping @Sendable (Int, Bool, String) -> (status: Int, text: String)?
    ) -> AntigravitySubscriptionService.Deps {
        AntigravitySubscriptionService.Deps(
            exec: { _, arguments in
                if arguments.first == "-ax" {
                    if let psError { throw psError }
                    return ps
                }
                if let pid = arguments.last, let scoped = lsofByPid[pid] {
                    return scoped
                }
                return lsof
            },
            request: { port, tls, path, _, csrf in
                recorder.record(port: port, tls: tls, path: path, csrf: csrf)
                return respond(port, tls, path)
            },
            now: { Self.now },
            log: { log.record($0) },
            keychainEmail: { keychainEmail },
            storedGrantState: { storedGrantState }
        )
    }

    private static func isoTimestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: date)
    }

    private static func summaryJSON(
        fiveHourRemaining: Double,
        fiveHourReset: Date,
        weeklyRemaining: Double,
        weeklyReset: Date
    ) -> String {
        """
        {"response":{"groups":[{"displayName":"Gemini Models","buckets":[\
        {"bucketId":"gemini-5h","window":"5h","displayName":"Five Hour Limit Remaining","remainingFraction":\(fiveHourRemaining),"resetTime":"\(isoTimestamp(fiveHourReset))"},\
        {"bucketId":"gemini-weekly","window":"weekly","displayName":"Weekly Limit Remaining","remainingFraction":\(weeklyRemaining),"resetTime":"\(isoTimestamp(weeklyReset))"}\
        ]}]}}
        """
    }

    // MARK: - Process classification

    func testClassifiesAppLanguageServerWithCsrfAndFallbackPort() {
        let candidate = AntigravitySubscriptionService.classifyProcessLine(Self.appLine)
        XCTAssertEqual(candidate, AntigravitySubscriptionService.Candidate(pid: "1234", cli: false, csrf: "tok-123", extPort: 54321))
    }

    func testSkipsTokenlessAndIdeServersAcceptsTokenlessCli() {
        XCTAssertNil(AntigravitySubscriptionService.classifyProcessLine(Self.tokenlessAppLine))
        XCTAssertNil(AntigravitySubscriptionService.classifyProcessLine(Self.ideLine))
        let candidate = AntigravitySubscriptionService.classifyProcessLine(Self.cliLine)
        XCTAssertEqual(candidate?.pid, "1237")
        XCTAssertEqual(candidate?.cli, true)
        XCTAssertNil(candidate?.csrf)
    }

    func testIgnoresUnrelatedLanguageServersAndNonMatchingLines() {
        XCTAssertNil(AntigravitySubscriptionService.classifyProcessLine("999 /usr/bin/codeium_language_server --csrf_token x"))
        XCTAssertNil(AntigravitySubscriptionService.classifyProcessLine("998 vim /tmp/agy-notes.md"))
        XCTAssertNil(AntigravitySubscriptionService.classifyProcessLine("garbage line"))
    }

    // MARK: - Payload decoding

    func testDecodeSummaryJoinsGroupsIntoWindows() {
        let body: [String: Any] = [
            "groups": [
                [
                    "displayName": "Gemini Models",
                    "buckets": [
                        ["displayName": "Weekly limit", "remaining": ["remainingFraction": 0.8]] as [String: Any],
                        ["displayName": "Five hour limit", "remaining": ["remainingFraction": 0.25]] as [String: Any],
                        ["displayName": "No fraction row"] as [String: Any],
                    ],
                ] as [String: Any],
                ["displayName": "Claude and GPT models", "buckets": [["bucketId": "claude_weekly", "remaining": ["remainingFraction": 1]] as [String: Any]]] as [String: Any],
            ],
        ]
        let windows = AntigravitySubscriptionService.decodeSummary(body)
        XCTAssertEqual(windows.map(\.label), ["Gemini Models · Weekly limit", "Gemini Models · Five hour limit", "Claude and GPT models · claude_weekly"])
        XCTAssertEqual(windows[1].usedPercent, 75, accuracy: 0.001)
        XCTAssertEqual(windows[2].usedPercent, 0, accuracy: 0.001)
    }

    func testDecodeSummaryRewritesRemainingQuotaCopyToUsedPercent() {
        let body: [String: Any] = [
            "groups": [
                [
                    "displayName": "Gemini Models",
                    "buckets": [
                        [
                            "displayName": "Weekly quota remaining",
                            "remaining": ["remainingFraction": 1],
                        ] as [String: Any],
                    ],
                ] as [String: Any],
            ],
        ]

        let windows = AntigravitySubscriptionService.decodeSummary(body)

        XCTAssertEqual(windows.map(\.label), ["Gemini Models · Weekly quota used"])
        XCTAssertEqual(windows.first?.usedPercent ?? -1, 0, accuracy: 0.001)
    }

    func testDecodeSummaryAcceptsCurrentConnectResponseShape() {
        let body: [String: Any] = [
            "response": [
                "groups": [
                    [
                        "displayName": "Gemini Models",
                        "buckets": [
                            [
                                "bucketId": "gemini-weekly",
                                "displayName": "Weekly Limit",
                                "remainingFraction": 0.958,
                                "resetTime": "2026-09-04T12:05:10Z",
                            ] as [String: Any],
                        ],
                    ] as [String: Any],
                ],
            ] as [String: Any],
        ]

        let windows = AntigravitySubscriptionService.decodeSummary(body)

        XCTAssertEqual(windows.map(\.label), ["Gemini Models · Weekly Limit"])
        XCTAssertEqual(windows.first?.usedPercent ?? -1, 4.2, accuracy: 0.001)
        XCTAssertNotNil(windows.first?.resetsAt)
    }

    func testDecodeStatusReadsLegacyRowsWithResetTimes() {
        let body: [String: Any] = [
            "userStatus": [
                "cascadeModelConfigData": [
                    "clientModelConfigs": [
                        ["modelName": "gemini-2.5-pro", "quotaInfo": ["remainingFraction": 0.5, "resetTime": 1_800_000_000] as [String: Any]] as [String: Any],
                        ["modelName": "claude-sonnet-4", "quotaInfo": ["remainingFraction": 0.9, "resetTime": "2026-07-12T00:00:00Z"] as [String: Any]] as [String: Any],
                        ["modelName": "no-quota-model"] as [String: Any],
                    ],
                ] as [String: Any],
            ] as [String: Any],
        ]
        let windows = AntigravitySubscriptionService.decodeStatus(body)
        XCTAssertEqual(windows.map(\.label), ["gemini-2.5-pro", "claude-sonnet-4"])
        XCTAssertEqual(windows[0].usedPercent, 50, accuracy: 0.001)
        XCTAssertEqual(windows[0].resetsAt, Date(timeIntervalSince1970: 1_800_000_000))
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        XCTAssertEqual(windows[1].resetsAt, iso.date(from: "2026-07-12T00:00:00Z"))
    }

    func testDecodeStatusAcceptsCurrentModelAndPlanShape() {
        let body: [String: Any] = [
            "userStatus": [
                "userTier": ["name": "Google AI Pro"],
                "cascadeModelConfigData": [
                    "clientModelConfigs": [
                        [
                            "label": "Gemini 3.6 Flash (Medium)",
                            "modelId": "gemini-3.6-flash-medium",
                            "modelOrAlias": ["model": "gemini-3.6-flash"],
                            "quotaInfo": [
                                "remainingFraction": 0.76,
                                "resetTime": "2026-09-04T12:05:10Z",
                            ] as [String: Any],
                        ] as [String: Any],
                    ],
                ] as [String: Any],
            ] as [String: Any],
        ]

        let windows = AntigravitySubscriptionService.decodeStatus(body)

        XCTAssertEqual(windows.map(\.label), ["Gemini 3.6 Flash (Medium)"])
        XCTAssertEqual(windows.first?.usedPercent ?? -1, 24, accuracy: 0.001)
        XCTAssertEqual(AntigravitySubscriptionService.planFromStatus(body), "Google AI Pro")
    }

    func testDecodeGarbagePayloadsYieldsNoWindows() {
        XCTAssertEqual(AntigravitySubscriptionService.decodeSummary(nil), [])
        XCTAssertEqual(AntigravitySubscriptionService.decodeStatus(["userStatus": [:]]), [])
    }

    // MARK: - Local probe

    func testProbesAppServerOverLoopbackTlsFirstAndRendersMostConstrainedFirst() async throws {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: [Self.appLine, Self.cliLine].joined(separator: "\n"),
            lsof: "python 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            recorder: recorder
        ) { _, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                return (200, #"{"groups":[{"displayName":"Gemini Models","buckets":[{"displayName":"Weekly limit","remaining":{"remainingFraction":0.7}}]}]}"#)
            }
            return (200, "{}")
        }
        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.primary?.usedPercent ?? -1, 30, accuracy: 0.001)
        XCTAssertEqual(usage.primary?.label, "Gemini Models · Weekly limit")
        XCTAssertEqual(usage.fetchedAt, Self.now)
        XCTAssertTrue(recorder.calls.allSatisfy { $0.port == 60123 })
        XCTAssertEqual(
            recorder.calls.first,
            CallRecorder.Call(port: 60123, tls: true, path: Self.summaryPath, csrf: "tok-123")
        )
    }

    func testSendsNoCsrfHeaderForTheAgyCli() async throws {
        let recorder = CallRecorder()
        final class Counter: @unchecked Sendable { var value = 0 }
        let counter = Counter()
        let deps = Self.makeDeps(
            ps: Self.cliLine,
            lsof: "agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n",
            recorder: recorder
        ) { _, _, _ in
            counter.value += 1
            return counter.value <= 2
                ? nil
                : (200, #"{"groups":[{"displayName":"Claude + GPT","buckets":[{"bucketId":"weekly","remaining":{"remainingFraction":0.1}}]}]}"#)
        }
        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.primary?.usedPercent ?? -1, 90, accuracy: 0.001)
        XCTAssertNil(usage.plan)
        XCTAssertNil(recorder.calls.first?.csrf)
    }

    func testLabelsSummaryWindowsWithUserTierNotPlanInfo() async throws {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.cliLine,
            lsof: "agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n",
            recorder: recorder
        ) { _, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                return (200, #"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-weekly","remainingFraction":0.4}]}]}}"#)
            }
            return (200, #"{"userStatus":{"userTier":{"id":"free-tier","name":"Antigravity Starter Quota"},"planStatus":{"planInfo":{"planName":"Pro"}}}}"#)
        }
        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.plan, "Antigravity Starter Quota")
        XCTAssertEqual(usage.primary?.usedPercent ?? -1, 60, accuracy: 0.001)
    }

    func testFallsBackToGetUserStatusAndLiftsPlanNameWhenSummaryHasNoWindows() async throws {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.cliLine,
            lsof: "agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n",
            recorder: recorder
        ) { _, tls, path in
            guard tls, path.contains("GetUserStatus") else { return nil }
            return (200, #"{"userStatus":{"planName":"AI Pro","cascadeModelConfigData":{"clientModelConfigs":[{"modelName":"gemini-2.5-pro","quotaInfo":{"remainingFraction":0.4}}]}}}"#)
        }
        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.plan, "AI Pro")
        XCTAssertEqual(usage.details.map(\.label), ["gemini-2.5-pro"])
    }

    func testDisconnectedWhenNothingLocalIsListening() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(ps: "", recorder: recorder) { _, _, _ in
            (200, "{}")
        }
        do {
            _ = try await AntigravitySubscriptionService.refresh(deps: deps)
            XCTFail("expected disconnected")
        } catch let error as AntigravitySubscriptionService.FetchError {
            guard case .disconnected = error else {
                return XCTFail("expected disconnected, got \(error)")
            }
        } catch {
            XCTFail("unexpected error: \(error)")
        }
        XCTAssertTrue(recorder.calls.isEmpty)
    }

    func testDisconnectedWhenEveryPortProbeFails() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.cliLine,
            lsof: "agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n",
            recorder: recorder
        ) { _, _, _ in nil }
        do {
            _ = try await AntigravitySubscriptionService.refresh(deps: deps)
            XCTFail("expected disconnected")
        } catch let error as AntigravitySubscriptionService.FetchError {
            guard case .disconnected = error else {
                return XCTFail("expected disconnected, got \(error)")
            }
        } catch {
            XCTFail("unexpected error: \(error)")
        }
    }

    func testServerErrorStatusIsNotAnAnswerAndFallsThroughToDisconnected() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.cliLine,
            lsof: "agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n",
            recorder: recorder
        ) { _, _, _ in (500, #"{"error":"boom"}"#) }
        do {
            _ = try await AntigravitySubscriptionService.refresh(deps: deps)
            XCTFail("expected disconnected")
        } catch let error as AntigravitySubscriptionService.FetchError {
            guard case .disconnected = error else {
                return XCTFail("expected disconnected, got \(error)")
            }
        } catch {
            XCTFail("unexpected error: \(error)")
        }
        // Both endpoints, TLS then plain HTTP, all on the discovered port.
        XCTAssertEqual(recorder.calls.count, 4)
        XCTAssertTrue(recorder.calls.allSatisfy { $0.port == 60555 })
    }

    func testUnexpectedPsFailureIsTransientWithSanitizedDiagnostics() async {
        let log = LogRecorder()
        let psError = NSError(
            domain: "test",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "ps exploded Bearer sk-secret eyJabc.def\u{0}tail"]
        )
        let recorder = CallRecorder()
        let deps = Self.makeDeps(ps: "", psError: psError, recorder: recorder, log: log) { _, _, _ in nil }
        do {
            _ = try await AntigravitySubscriptionService.refresh(deps: deps)
            XCTFail("expected network error")
        } catch let error as AntigravitySubscriptionService.FetchError {
            guard case .network = error else {
                return XCTFail("expected network, got \(error)")
            }
        } catch {
            XCTFail("unexpected error: \(error)")
        }
        let logged = log.lines.joined(separator: " ")
        XCTAssertTrue(logged.contains("[REDACTED]"))
        XCTAssertFalse(logged.contains("sk-secret"))
        XCTAssertFalse(logged.contains("eyJabc"))
        XCTAssertFalse(logged.contains("\u{0}"))
    }

    // MARK: - Stale snapshot preference

    func testIsStaleSnapshotChecksGraceWindowAcrossWindowsAndGroups() {
        let now = Self.now
        let grace = AntigravitySubscriptionService.staleResetGraceSeconds
        // No reset timestamps -> fresh.
        XCTAssertFalse(AntigravitySubscriptionService.isStaleSnapshot(
            windows: [AntigravityUsage.Window(label: "w", usedPercent: 10, resetsAt: nil)],
            groups: [AntigravityUsage.Group(
                id: "gemini", name: "Gemini", models: [],
                fiveHour: .init(remainingFraction: 0.9, resetsAt: nil),
                weekly: .init(remainingFraction: 0.8, resetsAt: nil)
            )],
            now: now
        ))
        // Exact boundary (now - 60s) -> fresh.
        XCTAssertFalse(AntigravitySubscriptionService.isStaleSnapshot(
            windows: [AntigravityUsage.Window(label: "w", usedPercent: 10, resetsAt: now.addingTimeInterval(-grace))],
            groups: [],
            now: now
        ))
        // 1 second past grace -> stale (window).
        XCTAssertTrue(AntigravitySubscriptionService.isStaleSnapshot(
            windows: [AntigravityUsage.Window(label: "w", usedPercent: 10, resetsAt: now.addingTimeInterval(-(grace + 1)))],
            groups: [],
            now: now
        ))
        // Stale fiveHour bucket on group even when windows carry no resetTime.
        XCTAssertTrue(AntigravitySubscriptionService.isStaleSnapshot(
            windows: [AntigravityUsage.Window(label: "w", usedPercent: 10, resetsAt: nil)],
            groups: [AntigravityUsage.Group(
                id: "gemini", name: "Gemini", models: [],
                fiveHour: .init(remainingFraction: 0.5, resetsAt: now.addingTimeInterval(-120)),
                weekly: .init(remainingFraction: 0.8, resetsAt: now.addingTimeInterval(5 * 86_400))
            )],
            now: now
        ))
        // Stale weekly bucket on group.
        XCTAssertTrue(AntigravitySubscriptionService.isStaleSnapshot(
            windows: [],
            groups: [AntigravityUsage.Group(
                id: "gemini", name: "Gemini", models: [],
                fiveHour: .init(remainingFraction: 0.5, resetsAt: now.addingTimeInterval(3600)),
                weekly: .init(remainingFraction: 0.8, resetsAt: now.addingTimeInterval(-120))
            )],
            now: now
        ))
    }

    func testSkipsStaleLocalCandidateAndReturnsFreshSecondCandidate() async throws {
        let recorder = CallRecorder()
        let secondCliLine = "1238 /opt/homebrew/bin/agy serve"
        let staleSummary = Self.summaryJSON(
            fiveHourRemaining: 0.2,
            fiveHourReset: Self.now.addingTimeInterval(-20 * 60),
            weeklyRemaining: 0.85,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let freshSummary = Self.summaryJSON(
            fiveHourRemaining: 0.9,
            fiveHourReset: Self.now.addingTimeInterval(4 * 3600),
            weeklyRemaining: 0.55,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let deps = Self.makeDeps(
            ps: [Self.cliLine, secondCliLine].joined(separator: "\n"),
            lsofByPid: [
                "1237": "agy 1237 user 5u IPv4 0x1 0t0 TCP 127.0.0.1:60555 (LISTEN)\n",
                "1238": "agy 1238 user 5u IPv4 0x2 0t0 TCP 127.0.0.1:60556 (LISTEN)\n",
            ],
            recorder: recorder
        ) { port, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                if port == 60555 { return (200, staleSummary) }
                if port == 60556 { return (200, freshSummary) }
            }
            return (200, "{}")
        }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)

        XCTAssertEqual(usage.fetchedAt, Self.now)
        XCTAssertEqual(usage.groups.first?.weekly?.usedPercent ?? -1, 45, accuracy: 0.001)
        XCTAssertEqual(usage.groups.first?.fiveHour?.usedPercent ?? -1, 10, accuracy: 0.001)
        XCTAssertEqual(usage.groups.first?.fiveHour?.resetsAt, Self.now.addingTimeInterval(4 * 3600))
        XCTAssertTrue(recorder.calls.contains { $0.port == 60555 })
        XCTAssertTrue(recorder.calls.contains { $0.port == 60556 })
    }

    func testSingleStaleLocalCandidateFallsBackToStaleSnapshotInsteadOfDisconnected() async throws {
        let recorder = CallRecorder()
        let staleSummary = Self.summaryJSON(
            fiveHourRemaining: 0.3,
            fiveHourReset: Self.now.addingTimeInterval(-3 * 60),
            weeklyRemaining: 0.72,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let deps = Self.makeDeps(
            ps: Self.cliLine,
            lsofByPid: [
                "1237": "agy 1237 user 5u IPv4 0x1 0t0 TCP 127.0.0.1:60555 (LISTEN)\n",
            ],
            recorder: recorder
        ) { _, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                return (200, staleSummary)
            }
            return (200, "{}")
        }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)

        XCTAssertEqual(usage.source, .local)
        XCTAssertEqual(usage.fetchedAt, Self.now)
        XCTAssertEqual(usage.groups.first?.fiveHour?.usedPercent ?? -1, 70, accuracy: 0.001)
        XCTAssertEqual(usage.groups.first?.weekly?.usedPercent ?? -1, 28, accuracy: 0.001)
        XCTAssertTrue(recorder.calls.allSatisfy { $0.port == 60555 })
    }

    func testResetWithinClockSkewGraceIsFreshAndDoesNotProbeSecondCandidate() async throws {
        let recorder = CallRecorder()
        let secondCliLine = "1238 /opt/homebrew/bin/agy serve"
        let withinGraceSummary = Self.summaryJSON(
            fiveHourRemaining: 0.4,
            fiveHourReset: Self.now.addingTimeInterval(-30),
            weeklyRemaining: 0.8,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let secondSummary = Self.summaryJSON(
            fiveHourRemaining: 0.95,
            fiveHourReset: Self.now.addingTimeInterval(4 * 3600),
            weeklyRemaining: 0.5,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let deps = Self.makeDeps(
            ps: [Self.cliLine, secondCliLine].joined(separator: "\n"),
            lsofByPid: [
                "1237": "agy 1237 user 5u IPv4 0x1 0t0 TCP 127.0.0.1:60555 (LISTEN)\n",
                "1238": "agy 1238 user 5u IPv4 0x2 0t0 TCP 127.0.0.1:60556 (LISTEN)\n",
            ],
            recorder: recorder
        ) { port, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                if port == 60555 { return (200, withinGraceSummary) }
                if port == 60556 { return (200, secondSummary) }
            }
            return (200, "{}")
        }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)

        XCTAssertEqual(usage.groups.first?.fiveHour?.usedPercent ?? -1, 60, accuracy: 0.001)
        XCTAssertEqual(usage.groups.first?.weekly?.usedPercent ?? -1, 20, accuracy: 0.001)
        XCTAssertTrue(recorder.calls.allSatisfy { $0.port == 60555 })
        XCTAssertFalse(recorder.calls.contains { $0.port == 60556 })
    }

    func testMultipleStaleLocalCandidatesReturnsSnapshotWithNewerResetTime() async throws {
        let recorder = CallRecorder()
        let secondCliLine = "1238 /opt/homebrew/bin/agy serve"
        let thirdCliLine = "1239 /opt/homebrew/bin/agy serve"
        let oldestStale = Self.summaryJSON(
            fiveHourRemaining: 0.1,
            fiveHourReset: Self.now.addingTimeInterval(-30 * 60),
            weeklyRemaining: 0.85,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let newestStale = Self.summaryJSON(
            fiveHourRemaining: 0.5,
            fiveHourReset: Self.now.addingTimeInterval(-5 * 60),
            weeklyRemaining: 0.65,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let middleStale = Self.summaryJSON(
            fiveHourRemaining: 0.25,
            fiveHourReset: Self.now.addingTimeInterval(-15 * 60),
            weeklyRemaining: 0.75,
            weeklyReset: Self.now.addingTimeInterval(5 * 86_400)
        )
        let deps = Self.makeDeps(
            ps: [Self.cliLine, secondCliLine, thirdCliLine].joined(separator: "\n"),
            lsofByPid: [
                "1237": "agy 1237 user 5u IPv4 0x1 0t0 TCP 127.0.0.1:60555 (LISTEN)\n",
                "1238": "agy 1238 user 5u IPv4 0x2 0t0 TCP 127.0.0.1:60556 (LISTEN)\n",
                "1239": "agy 1239 user 5u IPv4 0x3 0t0 TCP 127.0.0.1:60557 (LISTEN)\n",
            ],
            recorder: recorder
        ) { port, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                if port == 60555 { return (200, oldestStale) }
                if port == 60556 { return (200, newestStale) }
                if port == 60557 { return (200, middleStale) }
            }
            return (200, "{}")
        }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)

        XCTAssertEqual(usage.groups.first?.fiveHour?.usedPercent ?? -1, 50, accuracy: 0.001)
        XCTAssertEqual(usage.groups.first?.weekly?.usedPercent ?? -1, 35, accuracy: 0.001)
        XCTAssertEqual(usage.groups.first?.fiveHour?.resetsAt, Self.now.addingTimeInterval(-5 * 60))
        XCTAssertTrue(recorder.calls.contains { $0.port == 60555 })
        XCTAssertTrue(recorder.calls.contains { $0.port == 60556 })
        XCTAssertTrue(recorder.calls.contains { $0.port == 60557 })
    }

    // MARK: - Account identity extraction

    func testEmailFromStatusReadsTopLevelAndResponseWrappedUserStatus() {
        XCTAssertEqual(
            AntigravitySubscriptionService.emailFromStatus(["userStatus": ["email": "  Alice@Example.com \n"]]),
            "Alice@Example.com"
        )
        XCTAssertEqual(
            AntigravitySubscriptionService.emailFromStatus(["response": ["userStatus": ["email": "bob@gmail.com"]]]),
            "bob@gmail.com"
        )
        XCTAssertNil(AntigravitySubscriptionService.emailFromStatus(["userStatus": ["email": "not-an-email"]]))
        XCTAssertNil(AntigravitySubscriptionService.emailFromStatus(["userStatus": ["email": "   "]]))
        XCTAssertNil(AntigravitySubscriptionService.emailFromStatus(["userStatus": [:]]))
        XCTAssertNil(AntigravitySubscriptionService.emailFromStatus(nil))
    }

    func testRefreshPopulatesAccountEmailAndIdFromGetUserStatusWhenKeychainMatchesOrIsNil() async throws {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.appLine,
            lsof: "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            keychainEmail: "alice@example.com",
            recorder: recorder
        ) { _, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                return (200, #"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-5h","remainingFraction":0.8}]}]}}"#)
            }
            return (200, #"{"userStatus":{"email":"  Alice@Example.com ","userTier":{"name":"Google AI Ultra"}}}"#)
        }
        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.accountEmail, "Alice@Example.com")
        XCTAssertEqual(usage.accountId, "acc_24df17f4f3d9904d")
        XCTAssertEqual(usage.plan, "Google AI Ultra")
    }

    func testRefreshSkipsStaleLingeringLocalServerFromPreviousAccountAndPicksMatchingLocalServer() async throws {
        let recorder = CallRecorder()
        let secondCliLine = "1238 /opt/homebrew/bin/agy serve"
        let deps = Self.makeDeps(
            ps: [Self.appLine, secondCliLine].joined(separator: "\n"),
            lsofByPid: [
                "1234": "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
                "1238": "agy 1238 user 5u IPv4 0x2 0t0 TCP 127.0.0.1:60556 (LISTEN)\n",
            ],
            keychainEmail: "bob@example.com",
            recorder: recorder
        ) { port, tls, path in
            guard tls else { return nil }
            if port == 60123 {
                if path.contains("RetrieveUserQuotaSummary") {
                    return (200, #"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-5h","remainingFraction":0.25}]}]}}"#)
                }
                return (200, #"{"userStatus":{"email":"alice@example.com","userTier":{"name":"Google AI Ultra"}}}"#)
            }
            if port == 60556 {
                if path.contains("RetrieveUserQuotaSummary") {
                    return (200, #"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-5h","remainingFraction":0.95}]}]}}"#)
                }
                return (200, #"{"userStatus":{"email":"Bob@Example.com","userTier":{"name":"Google AI Pro"}}}"#)
            }
            return nil
        }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.source, .local)
        XCTAssertEqual(usage.accountEmail, "Bob@Example.com")
        XCTAssertEqual(usage.accountId, AntigravityAccountIdentity.accountId(forEmail: "bob@example.com"))
        XCTAssertEqual(usage.plan, "Google AI Pro")
        XCTAssertEqual(usage.primary?.usedPercent ?? -1, 5, accuracy: 0.001)
        XCTAssertTrue(recorder.calls.contains { $0.port == 60123 })
        XCTAssertTrue(recorder.calls.contains { $0.port == 60556 })
    }

    func testRefreshSkipsStaleLingeringLocalServerAndFallsThroughToRemoteKeychainAccount() async throws {
        let recorder = CallRecorder()
        let bobId = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")
        let remoteUsage = AntigravityUsage(
            details: [AntigravityUsage.Window(label: "Gemini Models · 5h", usedPercent: 0, resetsAt: nil)],
            plan: "Google AI Pro",
            fetchedAt: Self.now,
            groups: [],
            source: .remote,
            accountEmail: "bob@example.com",
            accountId: bobId
        )
        var deps = Self.makeDeps(
            ps: Self.appLine,
            lsof: "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            keychainEmail: "bob@example.com",
            recorder: recorder
        ) { _, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                return (200, #"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-5h","remainingFraction":0.2}]}]}}"#)
            }
            return (200, #"{"userStatus":{"email":"alice@example.com","userTier":{"name":"Google AI Ultra"}}}"#)
        }
        deps.remote = { remoteUsage }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.source, .remote)
        XCTAssertEqual(usage.accountEmail, "bob@example.com")
        XCTAssertEqual(usage.accountId, bobId)
        XCTAssertEqual(usage.plan, "Google AI Pro")
    }

    func testRefreshSkipsUnverifiedLocalServerOmittingEmailAndFallsThroughToRemote() async throws {
        let recorder = CallRecorder()
        let bobId = AntigravityAccountIdentity.accountId(forEmail: "bob@example.com")
        let remoteBob = AntigravityUsage(
            details: [AntigravityUsage.Window(label: "Gemini Models · 5h", usedPercent: 5, resetsAt: nil)],
            plan: "Google AI Pro",
            fetchedAt: Self.now,
            groups: [],
            source: .remote,
            accountEmail: "bob@example.com",
            accountId: bobId
        )
        var deps = Self.makeDeps(
            ps: Self.cliLine,
            lsof: "agy 1237 user 5u IPv4 0x1 0t0 TCP 127.0.0.1:60555 (LISTEN)\n",
            storedGrantState: .present(email: "bob@example.com"),
            recorder: recorder
        ) { _, tls, path in
            guard tls else { return nil }
            if path.contains("RetrieveUserQuotaSummary") {
                return (200, #"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-5h","remainingFraction":0.2}]}]}}"#)
            }
            // Local server omits email — must NOT be stamped with Bob's email!
            return (200, #"{"userStatus":{"userTier":{"name":"Google AI Ultra"}}}"#)
        }
        deps.remote = { remoteBob }

        let usage = try await AntigravitySubscriptionService.refresh(deps: deps)
        XCTAssertEqual(usage.source, .remote)
        XCTAssertEqual(usage.accountEmail, "bob@example.com")
        XCTAssertEqual(usage.accountId, bobId)
        XCTAssertEqual(usage.plan, "Google AI Pro")
        XCTAssertEqual(usage.primary?.usedPercent ?? -1, 5, accuracy: 0.001)
    }

    func testRefreshThrowsDisconnectedAndNeverProbesLocalServerWhenStoredGrantIsAbsent() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.appLine,
            lsof: "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            storedGrantState: .absent,
            recorder: recorder
        ) { _, _, _ in
            XCTFail("lingering local servers must not be probed when stored grant is absent")
            return (200, #"{"userStatus":{"email":"alice@example.com"}}"#)
        }
        do {
            _ = try await AntigravitySubscriptionService.refresh(deps: deps)
            XCTFail("expected disconnected")
        } catch let error as AntigravitySubscriptionService.FetchError {
            guard case .disconnected = error else {
                return XCTFail("expected disconnected, got \(error)")
            }
        } catch {
            XCTFail("unexpected error: \(error)")
        }
        XCTAssertTrue(recorder.calls.isEmpty)
    }

    func testDetectActiveAccountEmailReturnsNilWhenStoredGrantIsAbsent() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.appLine,
            lsof: "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            storedGrantState: .absent,
            recorder: recorder
        ) { _, _, _ in
            XCTFail("lingering local servers must not mask sign-out")
            return (200, #"{"userStatus":{"email":"alice@example.com"}}"#)
        }
        let detected = await AntigravitySubscriptionService.detectActiveAccountEmail(deps: deps)
        XCTAssertNil(detected)
        XCTAssertTrue(recorder.calls.isEmpty)
    }

    func testResolveLiveStoredGrantStateCoversKeychainUnifiedStandaloneEnvAndAbsent() async throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent("codeburn-grant-state-\(UUID().uuidString)", isDirectory: true)
        let geminiDir = home.appendingPathComponent(".gemini", isDirectory: true)
        try FileManager.default.createDirectory(at: geminiDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }

        let aliceGrant = #"{"token":{"access_token":"ya29.test"},"id_token_email":"alice@example.com"}"#
        let bobGrant = #"{"token":{"access_token":"ya29.bob"},"id_token_email":"bob@example.com"}"#

        // 1. Primary keychain present -> .present(email:)
        let primaryState = await AntigravitySubscriptionService.resolveLiveStoredGrantState(
            homeDirectory: home.path,
            environment: [:],
            readKeychain: { account in
                account == AntigravityRemoteQuota.keychainAccount ? .found(aliceGrant) : .notFound
            }
        )
        XCTAssertEqual(primaryState, .present(email: "alice@example.com"))

        // 2. Absent everywhere -> .absent
        let absentState = await AntigravitySubscriptionService.resolveLiveStoredGrantState(
            homeDirectory: home.path,
            environment: [:],
            readKeychain: { _ in .notFound }
        )
        XCTAssertEqual(absentState, .absent)

        // 3. Keychain unavailable with no fallback -> .unchecked
        let unavailableState = await AntigravitySubscriptionService.resolveLiveStoredGrantState(
            homeDirectory: home.path,
            environment: [:],
            readKeychain: { _ in .unavailable }
        )
        XCTAssertEqual(unavailableState, .unchecked)

        // 4. Unified session marker + unified keychain item -> .present(email:)
        let unifiedMarker = geminiDir.appendingPathComponent("antigravity-unified-session")
        try Data("1".utf8).write(to: unifiedMarker)
        let unifiedState = await AntigravitySubscriptionService.resolveLiveStoredGrantState(
            homeDirectory: home.path,
            environment: [:],
            readKeychain: { account in
                account == AntigravityRemoteQuota.unifiedKeychainAccount ? .found(bobGrant) : .notFound
            }
        )
        XCTAssertEqual(unifiedState, .present(email: "bob@example.com"))
        try? FileManager.default.removeItem(at: unifiedMarker)

        // 5. JETSKI_OAUTH_TOKEN env -> .present
        let envState = await AntigravitySubscriptionService.resolveLiveStoredGrantState(
            homeDirectory: home.path,
            environment: ["JETSKI_OAUTH_TOKEN": "raw-token"],
            readKeychain: { _ in .notFound }
        )
        XCTAssertEqual(envState, .present(email: nil))

        // 6. Standalone token file -> .present
        let standaloneFile = geminiDir.appendingPathComponent("jetski-standalone-oauth-token")
        try Data(aliceGrant.utf8).write(to: standaloneFile)
        let fileState = await AntigravitySubscriptionService.resolveLiveStoredGrantState(
            homeDirectory: home.path,
            environment: [:],
            readKeychain: { _ in .notFound }
        )
        XCTAssertEqual(fileState, .present(email: "alice@example.com"))
    }

    func testDetectActiveAccountEmailPrefersKeychainWithoutProbingServers() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.appLine,
            lsof: "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            keychainEmail: "  Alice@Example.com ",
            recorder: recorder
        ) { _, _, _ in
            XCTFail("should not probe loopback servers when keychain returns an email")
            return nil
        }
        let detected = await AntigravitySubscriptionService.detectActiveAccountEmail(deps: deps)
        XCTAssertEqual(detected?.email, "Alice@Example.com")
        XCTAssertEqual(detected?.source, "keychain")
        XCTAssertTrue(recorder.calls.isEmpty)
    }

    func testDetectActiveAccountEmailFallsBackToLocalGetUserStatusOnly() async {
        let recorder = CallRecorder()
        let deps = Self.makeDeps(
            ps: Self.appLine,
            lsof: "language_server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n",
            keychainEmail: nil,
            recorder: recorder
        ) { _, tls, path in
            guard tls, path.contains("GetUserStatus") else { return nil }
            return (200, #"{"response":{"userStatus":{"email":"alice@example.com"}}}"#)
        }
        let detected = await AntigravitySubscriptionService.detectActiveAccountEmail(deps: deps)
        XCTAssertEqual(detected?.email, "alice@example.com")
        XCTAssertEqual(detected?.source, "local")
        XCTAssertEqual(recorder.calls.map(\.path), [Self.statusPath])
    }
}
