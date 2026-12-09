import Foundation

/// Live quota snapshot for Antigravity. The local language server reports
/// per-group quota buckets (summary payload) or flat per-model rows (legacy
/// GetUserStatus payload) as fractions REMAINING; windows render percent
/// USED, so `usedPercent` is the inverted value. `details` is sorted
/// most-constrained first so `primary` is the window that throttles soonest.
struct AntigravityUsage: Sendable, Equatable {
    struct Window: Sendable, Equatable {
        /// "Group · Bucket" (summary) or model name (legacy status payload).
        let label: String
        let usedPercent: Double   // 0.0 ... 100.0
        /// Only the legacy status payload carries reset times.
        let resetsAt: Date?
    }

    /// Per-group/per-model windows, most-constrained first.
    let details: [Window]
    var primary: Window? { details.first }
    /// Plan label from GetUserStatus or loadCodeAssist (local summary
    /// payloads carry none).
    let plan: String?
    let fetchedAt: Date
    /// The summary payload's groups, with their raw 5-hour and weekly
    /// buckets; the window warmer reads these. Empty for legacy payloads.
    var groups: [Group] = []
    var source: Source = .local
    /// Signed-in Google email reported by local GetUserStatus or the Keychain grant.
    var accountEmail: String? = nil
    /// Canonical `acc_<16-hex>` account identifier derived from `accountEmail`.
    var accountId: String? = nil

    enum Source: Sendable, Equatable {
        /// The running app's or CLI's language server on 127.0.0.1.
        case local
        /// Google's quota endpoint with the keychain sign-in, while nothing
        /// runs locally (AntigravityRemoteQuota).
        case remote
    }

    /// One quota group ("Gemini Models", "Claude and GPT models"): its models
    /// share a 5-hour and a weekly limit.
    struct Group: Sendable, Equatable {
        struct Bucket: Sendable, Equatable {
            let remainingFraction: Double
            let resetsAt: Date?
            var usedPercent: Double { min(100, max(0, (1 - remainingFraction) * 100)) }
        }

        /// The bucket id prefix: "gemini" for gemini-5h, "3p" for 3p-weekly.
        let id: String
        let name: String
        /// Display names from the group description ("Models within this
        /// group: A, B").
        let models: [String]
        let fiveHour: Bucket?
        let weekly: Bucket?

        /// An unused group reads full, with no reset time or one that keeps
        /// sliding to now + 5 h; the window only starts on first use.
        func isFiveHourIdle(now: Date) -> Bool {
            guard let fiveHour else { return false }
            guard fiveHour.remainingFraction >= 0.999 else { return false }
            guard let resets = fiveHour.resetsAt else { return true }
            return resets.timeIntervalSince(now) >= 5 * 3600 - 180
        }

        var isWeeklyFull: Bool { (weekly?.remainingFraction ?? 1) <= 0.001 }
    }
}

/// Live Antigravity quota from LOCAL surfaces only — the Antigravity app's own
/// language server or a signed-in `agy` CLI's embedded server, derived from
/// observed Antigravity client traffic. This protocol is internal
/// and experimental). When no local server answers, quota is read from
/// Google with the keychain sign-in instead (AntigravityRemoteQuota), so it
/// keeps working while Antigravity is closed; only with no sign-in at all
/// does the provider report disconnected.
///
/// Endpoints (loopback only, Connect-RPC JSON):
/// - POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary
///     (preferred windows; the tier and fallback windows come from)
/// - POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/GetUserStatus
///
/// Discovery uses `ps` to find candidate processes (app language
/// servers need their `--csrf_token`; the `agy` CLI needs none), then `lsof`
/// lists each pid's listening TCP ports. Local HTTPS uses a self-signed cert,
/// so TLS verification is relaxed ONLY for the 127.0.0.1 loopback probes —
/// see LoopbackTrustDelegate.
enum AntigravitySubscriptionService {
    private static let summaryPath = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary"
    private static let statusPath = "/exa.language_server_pb.LanguageServerService/GetUserStatus"
    private static let localTimeoutSeconds: TimeInterval = 3
    /// Clock-skew grace when checking whether a probed snapshot's reset times
    /// have already expired. Reset timestamps earlier than
    /// `now - staleResetGraceSeconds` mark the snapshot as stale.
    static let staleResetGraceSeconds: TimeInterval = 60

    enum FetchError: Error, LocalizedError {
        /// No running language server answered any port probe. This is the
        /// routine "app not running" state, not an error — the UI shows the
        /// Connect affordance.
        case disconnected
        /// Unexpected discovery failure (e.g. `ps` blew up). Transient: the
        /// next cadence tick retries.
        case network(Error)
        /// The keychain sign-in exists but Google no longer accepts it.
        case signedOut
        /// The remote quota read failed (HTTP or network). Transient.
        case remote(String)

        var errorDescription: String? {
            switch self {
            case .disconnected:
                return L("Antigravity isn't running and no Antigravity sign-in was found. Sign in to Antigravity once, then click Reconnect.")
            case let .network(err):
                return "Local probe failed: \(err.localizedDescription)"
            case .signedOut:
                return L("Antigravity is signed out. Open Antigravity and sign in, then click Reconnect.")
            case let .remote(message):
                return L("Couldn't read Antigravity quota from Google: %@", message)
            }
        }
    }

    enum StoredGrantState: Sendable, Equatable {
        /// Could not verify stored grant presence (e.g. unit-test default or Keychain read error).
        case unchecked
        /// Confirmed no Antigravity sign-in exists in Keychain, standalone token files, or env.
        case absent
        /// A stored grant exists; `email` is the grant's email when known.
        case present(email: String?)
    }

    /// Checks Keychain (`gemini`/`antigravity`, and `gemini`/`antigravity-unified`
    /// when `~/.gemini/antigravity-unified-session` exists), `JETSKI_OAUTH_TOKEN`,
    /// and `~/.gemini/jetski-standalone-oauth-token*` so sign-out cannot be masked
    /// by a lingering local language server.
    static func resolveLiveStoredGrantState(
        homeDirectory: String = NSHomeDirectory(),
        environment: [String: String] = ProcessInfo.processInfo.environment,
        readKeychain: @Sendable (_ account: String) async -> AntigravityRemoteQuota.KeychainReadOutcome = { account in
            await AntigravityRemoteQuota.readKeychainOutcome(account: account)
        }
    ) async -> StoredGrantState {
        var keychainUnavailable = false

        switch await readKeychain(AntigravityRemoteQuota.keychainAccount) {
        case let .found(raw):
            return .present(email: AntigravityRemoteQuota.parseGrant(raw)?.email)
        case .notFound:
            break
        case .unavailable:
            keychainUnavailable = true
        }

        let geminiDir = (homeDirectory as NSString).appendingPathComponent(".gemini")
        let unifiedMarker = (geminiDir as NSString).appendingPathComponent("antigravity-unified-session")
        if FileManager.default.fileExists(atPath: unifiedMarker) {
            switch await readKeychain(AntigravityRemoteQuota.unifiedKeychainAccount) {
            case let .found(raw):
                return .present(email: AntigravityRemoteQuota.parseGrant(raw)?.email)
            case .notFound:
                break
            case .unavailable:
                keychainUnavailable = true
            }
        }

        if let envToken = environment["JETSKI_OAUTH_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envToken.isEmpty {
            return .present(email: AntigravityRemoteQuota.parseGrant(envToken)?.email)
        }

        let standaloneFiles = [
            "jetski-standalone-oauth-token",
            "jetski-standalone-oauth-token-unified",
        ]
        for filename in standaloneFiles {
            let path = (geminiDir as NSString).appendingPathComponent(filename)
            guard FileManager.default.fileExists(atPath: path),
                  let data = try? SafeFile.read(from: path, maxBytes: 1024 * 1024),
                  let text = String(data: data, encoding: .utf8)?
                      .trimmingCharacters(in: .whitespacesAndNewlines),
                  !text.isEmpty else { continue }
            return .present(email: AntigravityRemoteQuota.parseGrant(text)?.email)
        }

        return keychainUnavailable ? .unchecked : .absent
    }

    // MARK: - Injectable seams (tests drive fixtures through these)

    struct Deps: Sendable {
        /// Runs a local discovery tool and returns stdout. Live: `ps`/`lsof`
        /// via Process.
        var exec: @Sendable (_ executable: String, _ arguments: [String]) async throws -> String
        /// POSTs the Connect-RPC probe to 127.0.0.1:<port>. Nil means
        /// timeout / transport error — the probe simply moves on.
        var request: @Sendable (_ port: Int, _ tls: Bool, _ path: String, _ body: String, _ csrf: String?) async -> (status: Int, text: String)?
        var now: @Sendable () -> Date
        /// Log sink for sanitized diagnostics; tests capture it.
        var log: @Sendable (String) -> Void
        /// Read when no local server answers. Tests default to "no sign-in".
        var remote: @Sendable () async throws -> AntigravityUsage = { throw AntigravityRemoteQuota.FetchError.noGrant }
        /// Lightweight local Keychain email lookup (zero network calls). Tests default to nil.
        var keychainEmail: @Sendable () async -> String? = { nil }
        /// Authoritative stored-grant check (Keychain + standalone token files + env).
        /// Defaults to `.unchecked` so tests that only stub `keychainEmail` stay compatible.
        var storedGrantState: @Sendable () async -> StoredGrantState = { .unchecked }

        static let live = Deps(
            exec: { executable, arguments in
                let process = Process()
                process.executableURL = URL(fileURLWithPath: executable)
                process.arguments = arguments
                let result = try await DataClient.runProcess(
                    process,
                    timeoutSeconds: 10,
                    label: "antigravity \(executable.components(separatedBy: "/").last ?? executable)"
                )
                return String(decoding: result.stdout, as: UTF8.self)
            },
            request: { port, tls, path, body, csrf in
                guard let url = URL(string: "\(tls ? "https" : "http")://127.0.0.1:\(port)\(path)") else { return nil }
                var request = URLRequest(url: url)
                request.httpMethod = "POST"
                request.timeoutInterval = localTimeoutSeconds
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue("1", forHTTPHeaderField: "Connect-Protocol-Version")
                if let csrf {
                    request.setValue(csrf, forHTTPHeaderField: "X-Codeium-Csrf-Token")
                }
                request.httpBody = Data(body.utf8)
                do {
                    let (data, response) = try await AntigravitySubscriptionService.loopbackSession.data(for: request)
                    guard let http = response as? HTTPURLResponse else { return nil }
                    return (http.statusCode, String(decoding: data, as: UTF8.self))
                } catch {
                    return nil
                }
            },
            now: { Date() },
            log: { NSLog("%@", $0) },
            remote: { try await AntigravityRemoteQuota.fetch() },
            keychainEmail: { await AntigravityRemoteQuota.readActiveAccountEmail() },
            storedGrantState: { await AntigravitySubscriptionService.resolveLiveStoredGrantState() }
        )
    }

    /// TLS trust override scoped to the loopback probes ONLY: the Antigravity
    /// language server serves a self-signed cert, so a server-trust challenge
    /// from 127.0.0.1 is accepted as presented. Every other host (this
    /// session is never pointed at one) and every non-server-trust challenge
    /// gets default handling — TLS is never relaxed off-loopback.
    private final class LoopbackTrustDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
        func urlSession(
            _ session: URLSession,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            let space = challenge.protectionSpace
            guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  space.host == "127.0.0.1",
                  let trust = space.serverTrust else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            completionHandler(.useCredential, URLCredential(trust: trust))
        }
    }

    private static let loopbackSession = URLSession(
        configuration: .ephemeral,
        delegate: LoopbackTrustDelegate(),
        delegateQueue: nil
    )

    // MARK: - Process discovery

    /// Process kinds distinguish the app language server from standalone processes.
    /// server carries richer quota data than the IDE variant, so IDE matches
    /// are skipped; a CLI (`agy`) match is accepted because its tokenless
    /// server exposes the same summary payload.
    struct Candidate: Sendable, Equatable {
        let pid: String
        let cli: Bool
        let csrf: String?
        /// `--extension_server_port` fallback, probed when lsof misses it.
        let extPort: Int?
    }

    private static let languageServerPattern = #"language[_-]server(_macos)?(_arm)?"#
    private static let ideMarkerPattern = #"(?i)antigravity[-_]ide"#
    private static let cliMarkerPattern = #"(?i)antigravity[-_]cli"#
    private static let agyBinaryPattern = #"(^|/|\s)agy(\s|$)"#
    private static let appMarkerPattern = #"(?i)--app_data_dir[= ]"?antigravity(?![\w-])|/antigravity/"#

    private static func matches(_ pattern: String, in line: String) -> Bool {
        line.range(of: pattern, options: .regularExpression) != nil
    }

    private static func flagValue(line: String, flag: String) -> String? {
        let pattern = NSRegularExpression.escapedPattern(for: flag) + #"[= ](\S+)"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
              let range = Range(match.range(at: 1), in: line) else { return nil }
        return String(line[range])
    }

    static func classifyProcessLine(_ line: String) -> Candidate? {
        let isServer = matches(languageServerPattern, in: line)
        let isCli = !isServer && (matches(cliMarkerPattern, in: line) || matches(agyBinaryPattern, in: line))
        guard isServer || isCli else { return nil }
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard let pidRange = trimmed.range(of: #"^\d+"#, options: .regularExpression) else { return nil }
        let pid = String(trimmed[pidRange])
        // A tokenless desktop language-server match is skipped so a later,
        // valid server can be found; the CLI exposes no CSRF flag and needs
        // none. IDE language servers are excluded too — their payloads lack
        // the weekly groups.
        if !isCli && (!matches(appMarkerPattern, in: line) || matches(ideMarkerPattern, in: line)) { return nil }
        let csrf = flagValue(line: line, flag: "--csrf_token")
        if !isCli && csrf == nil { return nil }
        let extPort = flagValue(line: line, flag: "--extension_server_port").flatMap(Int.init)
        return Candidate(pid: pid, cli: isCli, csrf: csrf, extPort: extPort.flatMap { $0 > 0 ? $0 : nil })
    }

    private static func discoverCandidates(deps: Deps) async throws -> [Candidate] {
        let stdout = try await deps.exec("/bin/ps", ["-ax", "-o", "pid=,command="])
        var seen = Set<String>()
        var candidates: [Candidate] = []
        for line in stdout.split(separator: "\n") {
            guard let candidate = classifyProcessLine(String(line)), !seen.contains(candidate.pid) else { continue }
            seen.insert(candidate.pid)
            candidates.append(candidate)
        }
        // The app source ranks above the CLI: richer quota data beats
        // availability. Swift's sort is stable, so discovery order survives
        // within each group.
        return candidates.sorted { ($0.cli ? 1 : 0) < ($1.cli ? 1 : 0) }
    }

    private static func listeningPorts(deps: Deps, pid: String) async -> [Int] {
        guard let stdout = try? await deps.exec("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", pid]),
              let regex = try? NSRegularExpression(pattern: #":(\d+)\s"#) else { return [] }
        var seen = Set<Int>()
        var ports: [Int] = []
        let range = NSRange(stdout.startIndex..., in: stdout)
        for match in regex.matches(in: stdout, range: range) {
            guard let portRange = Range(match.range(at: 1), in: stdout),
                  let port = Int(stdout[portRange]), port > 0, !seen.contains(port) else { continue }
            seen.insert(port)
            ports.append(port)
        }
        return ports
    }

    // MARK: - Decode (internal so tests can drive fixtures)

    /// Preferred payload: two named quota groups of model buckets.
    static func decodeSummary(_ body: Any?) -> [AntigravityUsage.Window] {
        guard let root = body as? [String: Any] else { return [] }
        // Current Connect-RPC servers wrap the payload in `response`; older
        // app/CLI builds returned the fields at the top level.
        let data = root["response"] as? [String: Any] ?? root
        var windows: [AntigravityUsage.Window] = []
        for group in data["groups"] as? [Any] ?? [] {
            guard let group = group as? [String: Any] else { continue }
            let groupName = group["displayName"] as? String ?? ""
            for bucket in group["buckets"] as? [Any] ?? [] {
                guard let bucket = bucket as? [String: Any] else { continue }
                let bucketName = (bucket["displayName"] as? String) ?? (bucket["bucketId"] as? String) ?? ""
                let name = [groupName, bucketName].filter { !$0.isEmpty }.joined(separator: " · ")
                if name.isEmpty { continue }
                let remaining = bucket["remainingFraction"]
                    ?? (bucket["remaining"] as? [String: Any])?["remainingFraction"]
                if let window = makeWindow(
                    label: name,
                    remainingFraction: remaining,
                    resetTime: bucket["resetTime"])
                {
                    windows.append(window)
                }
            }
        }
        return windows
    }

    /// The summary payload's groups for the warmer, keyed by bucket-id
    /// prefix. A group without a recognizable 5h or weekly bucket keeps nil.
    static func decodeGroups(_ body: Any?) -> [AntigravityUsage.Group] {
        guard let root = body as? [String: Any] else { return [] }
        let data = root["response"] as? [String: Any] ?? root
        var groups: [AntigravityUsage.Group] = []
        for raw in data["groups"] as? [Any] ?? [] {
            guard let group = raw as? [String: Any] else { continue }
            let name = group["displayName"] as? String ?? ""
            var id: String?
            var fiveHour: AntigravityUsage.Group.Bucket?
            var weekly: AntigravityUsage.Group.Bucket?
            for rawBucket in group["buckets"] as? [Any] ?? [] {
                guard let bucket = rawBucket as? [String: Any] else { continue }
                let bucketId = bucket["bucketId"] as? String ?? ""
                let window = (bucket["window"] as? String)
                    ?? bucketId.split(separator: "-").last.map(String.init) ?? ""
                if id == nil, let dash = bucketId.lastIndex(of: "-") {
                    id = String(bucketId[..<dash])
                }
                guard let remaining = number(bucket["remainingFraction"]
                    ?? (bucket["remaining"] as? [String: Any])?["remainingFraction"]) else { continue }
                let parsed = AntigravityUsage.Group.Bucket(remainingFraction: remaining, resetsAt: resetDate(bucket["resetTime"]))
                switch window.lowercased() {
                case "5h": fiveHour = parsed
                case "weekly": weekly = parsed
                default: break
                }
            }
            let groupId = id ?? name.lowercased()
            if groupId.isEmpty { continue }
            groups.append(AntigravityUsage.Group(
                id: groupId, name: name, models: modelNames(group["description"] as? String),
                fiveHour: fiveHour, weekly: weekly))
        }
        return groups
    }

    /// "Models within this group: Claude Opus 5.5, GPT-OSS 120B" → names.
    static func modelNames(_ description: String?) -> [String] {
        guard let description, let colon = description.firstIndex(of: ":") else { return [] }
        return description[description.index(after: colon)...]
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "."))) }
            .filter { !$0.isEmpty }
    }

    /// Legacy payload: flat per-model quota rows under GetUserStatus.
    static func decodeStatus(_ body: Any?) -> [AntigravityUsage.Window] {
        guard let data = body as? [String: Any],
              let userStatus = data["userStatus"] as? [String: Any],
              let configData = userStatus["cascadeModelConfigData"] as? [String: Any] else { return [] }
        var windows: [AntigravityUsage.Window] = []
        for config in configData["clientModelConfigs"] as? [Any] ?? [] {
            guard let config = config as? [String: Any],
                  let name = firstNonBlankString([
                      config["label"],
                      config["modelName"],
                      config["modelId"],
                      (config["modelOrAlias"] as? [String: Any])?["model"],
                  ])
            else { continue }
            let quota = config["quotaInfo"] as? [String: Any]
            if let window = makeWindow(label: name, remainingFraction: quota?["remainingFraction"], resetTime: quota?["resetTime"]) {
                windows.append(window)
            }
        }
        return windows
    }

    /// userTier.name is the Google subscription; older servers put planName at
    /// the top level, under userStatus, or as account_plan. The first non-blank
    /// string wins. planStatus.planInfo is skipped: it says "Pro" even on the
    /// free tier.
    static func planFromStatus(_ body: Any?) -> String? {
        guard let data = body as? [String: Any] else { return nil }
        let response = data["response"] as? [String: Any]
        let userStatus = (data["userStatus"] as? [String: Any])
            ?? (response?["userStatus"] as? [String: Any])
        let userTier = userStatus?["userTier"] as? [String: Any]
        let candidates = [
            userTier?["name"],
            data["planName"],
            response?["planName"],
            userStatus?["planName"],
            data["account_plan"],
        ]
        return firstNonBlankString(candidates)
    }

    /// Extracts the signed-in account email from `GetUserStatus`, checking both
    /// top-level `userStatus.email` and `response.userStatus.email`. Trims
    /// whitespace while preserving original casing for display; requires `"@"`.
    static func emailFromStatus(_ body: Any?) -> String? {
        guard let data = body as? [String: Any] else { return nil }
        let response = data["response"] as? [String: Any]
        let userStatus = (data["userStatus"] as? [String: Any])
            ?? (response?["userStatus"] as? [String: Any])
        return AntigravityAccountIdentity.cleanEmail(userStatus?["email"])
    }

    private static func firstNonBlankString(_ values: [Any?]) -> String? {
        for value in values {
            guard let raw = value as? String else { continue }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return nil
    }

    private static func makeWindow(label: String, remainingFraction: Any?, resetTime: Any?) -> AntigravityUsage.Window? {
        guard let remaining = number(remainingFraction) else { return nil }
        let used = min(100, max(0, (1 - remaining) * 100))
        return AntigravityUsage.Window(
            label: presentationLabel(label),
            usedPercent: used,
            resetsAt: resetDate(resetTime)
        )
    }

    /// Windows always render percent USED. Raw Antigravity bucket names can
    /// still say remaining, so rewrite that copy to match the inverted value.
    private static func presentationLabel(_ label: String) -> String {
        let pattern = #"(?i)\bremaining\b"#
        return label.replacingOccurrences(
            of: pattern,
            with: "used",
            options: .regularExpression
        )
    }

    /// JSON numbers only — booleans bridge to NSNumber and must not parse.
    private static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }

    /// Reset times arrive as epoch seconds (epoch ms past 1e12) or ISO strings.
    private static func resetDate(_ value: Any?) -> Date? {
        if let epoch = number(value) {
            return Date(timeIntervalSince1970: epoch > 1e12 ? epoch / 1000 : epoch)
        }
        if let raw = value as? String {
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = fractional.date(from: raw) { return date }
            let plain = ISO8601DateFormatter()
            plain.formatOptions = [.withInternetDateTime]
            return plain.date(from: raw)
        }
        return nil
    }

    private static func parseJson(_ text: String) -> Any? {
        try? JSONSerialization.jsonObject(with: Data(text.utf8))
    }

    // MARK: - Probe + fetch

    private static func probePort(
        deps: Deps,
        port: Int,
        csrf: String?
    ) async -> (windows: [AntigravityUsage.Window], plan: String?, email: String?, groups: [AntigravityUsage.Group])? {
        let body = "{}"
        for tls in [true, false] {
            var summaryWindows: [AntigravityUsage.Window] = []
            var groups: [AntigravityUsage.Group] = []
            if let summary = await deps.request(port, tls, summaryPath, body, csrf), summary.status == 200 {
                let parsedSummary = parseJson(summary.text)
                summaryWindows = decodeSummary(parsedSummary)
                groups = decodeGroups(parsedSummary)
            }
            // The summary payload carries no tier, so GetUserStatus is asked either way.
            var parsed: Any?
            if let status = await deps.request(port, tls, statusPath, body, csrf), status.status == 200 {
                parsed = parseJson(status.text)
            }
            let windows = summaryWindows.isEmpty ? decodeStatus(parsed) : summaryWindows
            if !windows.isEmpty { return (windows, planFromStatus(parsed), emailFromStatus(parsed), groups) }
        }
        return nil
    }

    private static func resolveGrantState(deps: Deps) async -> StoredGrantState {
        let state = await deps.storedGrantState()
        if state != .unchecked {
            return state
        }
        if let email = await deps.keychainEmail().flatMap(AntigravityAccountIdentity.cleanEmail) {
            return .present(email: email)
        }
        return .unchecked
    }

    /// Lightweight, network-free lookup of the active Antigravity account email
    /// (for FSEvents activity attribution without calling Google's remote quota API).
    /// Tries the local Keychain grant first (fast, prompt-free, works whether
    /// Antigravity is running or closed), returning nil immediately when no
    /// stored grant exists so lingering local servers never mask sign-out.
    static func detectActiveAccountEmail(deps: Deps = .live) async -> (email: String, source: String)? {
        let grantState = await resolveGrantState(deps: deps)
        switch grantState {
        case .absent:
            return nil
        case let .present(rawEmail):
            if let email = AntigravityAccountIdentity.cleanEmail(rawEmail) {
                return (email: email, source: "keychain")
            }
        case .unchecked:
            break
        }
        guard let candidates = try? await discoverCandidates(deps: deps) else { return nil }
        for candidate in candidates {
            var ports = await listeningPorts(deps: deps, pid: candidate.pid)
            if let extPort = candidate.extPort, !ports.contains(extPort) {
                ports.append(extPort)
            }
            for port in ports {
                for tls in [true, false] {
                    guard let status = await deps.request(port, tls, statusPath, "{}", candidate.csrf),
                          status.status == 200,
                          let email = emailFromStatus(parseJson(status.text)) else { continue }
                    return (email: email, source: "local")
                }
            }
        }
        return nil
    }

    /// No local server answered: read quota from Google with the keychain
    /// sign-in, so it keeps working while Antigravity is closed.
    private static func remoteOrDisconnected(deps: Deps) async throws -> AntigravityUsage {
        do {
            return try await deps.remote()
        } catch let error as AntigravityRemoteQuota.FetchError {
            switch error {
            case .noGrant: throw FetchError.disconnected
            case .signedOut: throw FetchError.signedOut
            case .clientNotFound: throw FetchError.disconnected
            case let .http(code): throw FetchError.remote(L("Google answered HTTP %lld", code))
            case let .network(message): throw FetchError.remote(message)
            }
        }
    }

    private static func resetDates(
        windows: [AntigravityUsage.Window],
        groups: [AntigravityUsage.Group]
    ) -> [Date] {
        var dates: [Date] = []
        dates.reserveCapacity(windows.count + groups.count * 2)
        for window in windows {
            if let resetsAt = window.resetsAt { dates.append(resetsAt) }
        }
        for group in groups {
            if let resetsAt = group.fiveHour?.resetsAt { dates.append(resetsAt) }
            if let resetsAt = group.weekly?.resetsAt { dates.append(resetsAt) }
        }
        return dates
    }

    /// An older idle language server can answer HTTP 200 with a cached snapshot
    /// whose window already rolled over. Any reset time earlier than
    /// `now - staleResetGraceSeconds` marks the snapshot stale so `refresh`
    /// keeps probing other local servers for a fresh snapshot. Snapshots with
    /// no reset timestamps are treated as fresh.
    static func isStaleSnapshot(
        windows: [AntigravityUsage.Window],
        groups: [AntigravityUsage.Group],
        now: Date
    ) -> Bool {
        let cutoff = now.addingTimeInterval(-staleResetGraceSeconds)
        return resetDates(windows: windows, groups: groups).contains { $0 < cutoff }
    }

    /// Freshness rank for comparing multiple stale fallback snapshots when no
    /// fresh local server answers. Prefer the snapshot whose stalest reset is
    /// most recent (so two snapshots sharing a future weekly reset still pick
    /// the newer expired 5h window), breaking ties by latest reset.
    private static func staleFreshnessRank(
        windows: [AntigravityUsage.Window],
        groups: [AntigravityUsage.Group]
    ) -> (earliest: Date, latest: Date)? {
        let dates = resetDates(windows: windows, groups: groups)
        guard let earliest = dates.min(), let latest = dates.max() else { return nil }
        return (earliest: earliest, latest: latest)
    }

    private static func isFresherStaleRank(
        _ candidate: (earliest: Date, latest: Date),
        than current: (earliest: Date, latest: Date)
    ) -> Bool {
        if candidate.earliest != current.earliest {
            return candidate.earliest > current.earliest
        }
        return candidate.latest > current.latest
    }

    static func refresh(deps: Deps = .live) async throws -> AntigravityUsage {
        do {
            // Check stored grants up front (fast, prompt-free, network-free):
            // - `.absent` means genuinely signed out: never trust lingering
            //   loopback language servers from a prior session.
            // - `.present(email: expected)` requires any local server to report
            //   a verified matching email; unverified (email-less) or mismatched
            //   local servers are skipped so a new account's email is never
            //   stamped onto an older server's quota.
            let grantState = await resolveGrantState(deps: deps)
            if case .absent = grantState {
                return try await remoteOrDisconnected(deps: deps)
            }
            let expectedEmail: String? = {
                if case let .present(raw) = grantState {
                    return AntigravityAccountIdentity.cleanEmail(raw)
                }
                return nil
            }()
            let candidates = try await discoverCandidates(deps: deps)
            if candidates.isEmpty { return try await remoteOrDisconnected(deps: deps) }
            let now = deps.now()
            var staleFallback: (usage: AntigravityUsage, rank: (earliest: Date, latest: Date))?
            for candidate in candidates {
                var ports = await listeningPorts(deps: deps, pid: candidate.pid)
                if let extPort = candidate.extPort, !ports.contains(extPort) {
                    ports.append(extPort)
                }
                for port in ports {
                    guard let found = await probePort(deps: deps, port: port, csrf: candidate.csrf) else { continue }
                    if let expectedEmail {
                        guard let localEmail = found.email,
                              localEmail.caseInsensitiveCompare(expectedEmail) == .orderedSame else {
                            continue
                        }
                    }
                    let windows = found.windows.sorted { $0.usedPercent > $1.usedPercent }
                    let accountEmail = found.email
                    let accountId = accountEmail.map(AntigravityAccountIdentity.accountId(forEmail:))
                    let usage = AntigravityUsage(
                        details: windows,
                        plan: found.plan,
                        fetchedAt: now,
                        groups: found.groups,
                        source: .local,
                        accountEmail: accountEmail,
                        accountId: accountId
                    )
                    if !isStaleSnapshot(windows: windows, groups: found.groups, now: now) {
                        return usage
                    }
                    if let rank = staleFreshnessRank(windows: windows, groups: found.groups) {
                        if let existing = staleFallback {
                            if isFresherStaleRank(rank, than: existing.rank) {
                                staleFallback = (usage: usage, rank: rank)
                            }
                        } else {
                            staleFallback = (usage: usage, rank: rank)
                        }
                    } else if staleFallback == nil {
                        staleFallback = (usage: usage, rank: (.distantPast, .distantPast))
                    }
                }
            }
            if let staleFallback { return staleFallback.usage }
            return try await remoteOrDisconnected(deps: deps)
        } catch let error as FetchError {
            throw error
        } catch {
            deps.log("Antigravity quota unavailable: \(sanitizeForLog(error.localizedDescription))")
            throw FetchError.network(error)
        }
    }

    /// Strip control characters and any token-shaped substrings from error
    /// strings before they land in NSLog — a `ps` failure message can quote
    /// arbitrary command lines. Mirrors the Electron side's sanitizeError.
    static func sanitizeForLog(_ raw: String) -> String {
        var cleaned = raw.replacingOccurrences(of: "\u{0000}", with: "")
        let patterns = [
            #"(?i)Bearer\s+[^\s,;"']+"#,
            #"(?i)sk-ant-[A-Za-z0-9_-]+"#,
            #"(?i)sk-[A-Za-z0-9_-]+"#,
            // Google (ya29.) and GitHub (gho_/ghu_/ghp_) OAuth token shapes.
            #"ya29\.[A-Za-z0-9._-]+"#,
            #"gh[opusr]_[A-Za-z0-9_]+"#,
            #"eyJ[A-Za-z0-9._-]+"#,
        ]
        for pattern in patterns {
            cleaned = cleaned.replacingOccurrences(of: pattern, with: "[REDACTED]", options: .regularExpression)
        }
        if cleaned.count > 240 { cleaned = String(cleaned.prefix(240)) }
        return cleaned
    }
}
