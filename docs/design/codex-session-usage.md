# Codex session and week usage

Status: implemented.

The same 5-hour session and 7-day week accounting that Claude and Antigravity have (`docs/design/claude-session-usage.md`, `docs/design/antigravity-session-usage.md`), for ChatGPT-mode Codex plans (Plus, Pro, Team, Business, Edu, Enterprise).

## Two complementary reading sources

Codex exposes rate-limit snapshots in two places, and `codeburn limits --provider codex` merges both:

1. **Menu bar reading log (`codex-limit-readings.jsonl`)** — written in CodeBurn's cache directory (`~/.cache/codeburn/codex-limit-readings.jsonl`, mode `0600`, pruned at 35 days) on every `CodexSubscriptionService` check against `chatgpt.com/backend-api/wham/usage`:
   ```json
   {"at":"2026-12-12T14:35:00.000Z","ok":true,"plan":"Plus","account":"a5187c3d-...","five_hour":{"pct":98,"resetsAt":"2026-12-12T16:38:31.000Z"},"seven_day":{"pct":15,"resetsAt":"2026-12-19T11:38:31.000Z"}}
   ```
   Failures land in the same log (`ok: false`, `reason` in `rate_limited | auth | network | decode | no_windows`, optional `retryAfter` and `account`). Credit-metered workspaces (`rate_limit: null` with a monthly `spend_control`) and non-5h/7d plans (such as Free's 30-day window) are skipped rather than logged as `no_windows` gaps.

2. **Rollout-embedded `rate_limits` and refusals** — every Codex rollout (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, `archived_sessions/`, `$CODEX_HOME`, and `.jsonl.zst` archives) carries `payload.rate_limits` on `event_msg/token_count` lines and `error.codex_error_info: "usage_limit_exceeded"` on `event_msg/task_complete`. An incremental offset scanner (`codex-limit-rollouts-cache.json`) extracts:
   - `limit_id == null || limit_id === "codex"` only (ignoring `"premium"` or per-model Spark limits).
   - Windows classified by `window_minutes` (`240–360` -> `five_hour`, `9360–10800` -> `seven_day`), ignoring monthly buckets.
   - `plan_type` normalized via the same display label map as the menu bar (`plus` -> `Plus`).
   - Exact ran-out events from `rate_limit_reached_type` or `usage_limit_exceeded` paired with the rollout's active 100% window.
   - `creator_account_id` from `session_meta` so switching ChatGPT accounts never mixes readings or calls across accounts.

## Window alignment and math

Like Antigravity, Codex opens a 5-hour or 7-day window on the first message, to the second, stamping `resets_at` 0–3 seconds after `task_started`. `computeCodexLimits` feeds `computeClaudeLimits` with `windowStepMs = 60_000`, snaps reset timestamps within 30 seconds of the window's anchor, and shifts both reading and limit-event resets one minute earlier (`RESET_LEAD_MS = 60_000`) so the opening call always falls inside its window. Idle buckets (`pct <= 0.01` with `resets_at` sliding near `at + window`) are dropped.

When `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) has a ChatGPT `tokens.account_id`, readings, failures, events, and rollout calls explicitly tagged with another `creator_account_id` are excluded. Chat titles follow `monocode.db` (`harness = 'codex'`) -> Codex `session_index.jsonl` (`thread_name`) -> cleaned first user prompt -> project folder name.

## Live reading schedule and menu bar UI

- `CodexActivity.monitor` watches `$CODEX_HOME` and `~/.codex` (`sessions/` and `archived_sessions/`) via FSEvents for `.jsonl` writes.
- While Codex wrote a rollout in the last 10 minutes, `runCodexLiveReadingIfDue()` reads `/wham/usage` every 2 minutes (5 minutes in Low Power Mode), ahead of the display-sleep gate, whatever the usage refresh cadence. Controlled by `codeburn.codexSessions.liveWhileActive` (default on) in **Settings › Codex › Session numbers**.
- **Codex › Plan** renders the spend lines under the 5-hour and weekly bars (`ClaudeSessionSpendLine`, `ClaudeWeekSpendLine`), the idle row (`ClaudeNoSessionRow`), and the **Sessions | Weeks** section (`ClaudeSessionsPlanSection`) with `.environment(\.limitsProvider, .codex)` (Codex empty state, ChatGPT gap reasons, and `cd '<path>' && codex resume <id>`). **Trend › Hours** shades today's Codex 5-hour sessions.
- `codeburn limits --provider codex [--format table|json]` produces the same `LimitsOutput` shape as Claude with no network calls.
