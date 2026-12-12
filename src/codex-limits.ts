// `codeburn limits --provider codex`: 5-hour sessions and 7-day weeks for
// Codex (ChatGPT-mode plans), priced at OpenAI API rates.
//
// Two complementary reading sources feed the same Claude window math
// (`computeClaudeLimits`, keyed to the minute because Codex starts a window on
// the first message, to the second):
//   1. `codex-limit-readings.jsonl` written by the macOS menu bar on every
//      `/wham/usage` check (including failures and idle checks, plus usage from
//      Codex Desktop / Web / other devices).
//   2. `rate_limits` blocks embedded in local Codex rollout transcripts
//      (`event_msg/token_count`) plus `usage_limit_exceeded` refusals on
//      `task_complete`, giving immediate historical backfill and per-call
//      precision even when the menu bar was closed.
//
// No network calls. See docs/design/codex-session-usage.md.

import { mkdir, readFile, readdir, stat } from 'fs/promises'
import { basename, join } from 'path'
import { homedir } from 'os'

import { getCodeburnCacheDir } from './cache-dir.js'
import {
  computeClaudeLimits,
  FIVE_HOURS_MS,
  MINUTE_MS,
  WEEK_LIST_COUNT,
  WEEK_MS,
  type FailedCheck,
  type LimitCall,
  type LimitEvent,
  type LimitName,
  type LimitPrompt,
  type LimitReading,
  type LimitsOutput,
  type WindowReading,
} from './claude-limits.js'
import { collectLimitCalls, collectLimitPrompts, writeFileAtomic } from './claude-limit-sources.js'
import { applyCodexSessionNames } from './codex-session-index.js'
import { createTextReadStream, FS_SCAN_CONCURRENCY, mapWithConcurrency, zstdSupported } from './fs-utils.js'
import { isRolloutFileName, rolloutFileSessionId, rolloutStem } from './launcher-homes.js'
import { readMonocodeTitles } from './monocode-titles.js'
import { parseAllSessions } from './parser.js'
import { codex } from './providers/codex.js'
import { planLabel } from './quota/codex.js'
import { readSecureFile } from './quota/security.js'

export const CODEX_READING_LOG_FILE = 'codex-limit-readings.jsonl'
export const CODEX_ROLLOUT_CACHE_FILE = 'codex-limit-rollouts-cache.json'
const ROLLOUT_CACHE_VERSION = 1

/// Enough history for the current week, the three before it, and the week
/// before those (the per-session estimates fall back to it).
export const CODEX_LOOKBACK_MS = (WEEK_LIST_COUNT + 1) * WEEK_MS + 24 * 60 * 60 * 1000

/// Codex starts a window on the first message, to the second, and stamps
/// `resets_at` 0–3 s after `task_started` (measured 2026-12-12: `started_at`
/// 11:38:28, `primary.resets_at` 16:38:31, `secondary.resets_at` +7d 11:38:31).
/// Keying to the minute and shifting one minute earlier ensures the opening
/// call always lands inside its window instead of opening an inferred one.
const STEP_MS = MINUTE_MS
const RESET_LEAD_MS = MINUTE_MS
const RESET_JITTER_MS = 30 * 1000

/// An idle 5-hour or weekly bucket reports 0% with a reset sliding to "now +
/// window" (or null); dropping it avoids phantom 0% running sessions.
const IDLE_PCT = 0.01
const IDLE_SLIDE_SLACK_MS = 2 * MINUTE_MS

/// Accepted window durations in minutes when decoding rollout `rate_limits`.
/// Free plans carry a 30-day (`43200`-minute) primary window; filtering by
/// duration ensures only true 5-hour and 7-day buckets enter session math.
const FIVE_HOUR_MIN_RANGE: readonly [number, number] = [240, 360]
const SEVEN_DAY_MIN_RANGE: readonly [number, number] = [9360, 10800]

/// Reject stale rollout `resets_at` (e.g. a forked session replaying parent
/// history with fresh timestamps) and wildly out-of-range future resets.
const STALE_RESET_TOLERANCE_MS = 5 * MINUTE_MS
const FUTURE_RESET_SLACK_MS = 15 * MINUTE_MS

/// Thin consecutive identical rollout `token_count` snapshots while still
/// keeping every percentage/reset change and at least one reading per minute.
const ROLLOUT_THIN_INTERVAL_MS = 60 * 1000

/// In-process memo for resident `codeburn serve` requests, matching Claude's
/// `collectLimitEvents`.
const SIGNALS_MEMO_MS = 60 * 1000

export type CodexLimitReading = LimitReading & {
  account?: string
}

export type CodexFailedCheck = FailedCheck & {
  account?: string
}

export type CodexLimitEvent = LimitEvent & {
  account?: string
}

export type CodexRolloutSignals = {
  readings: CodexLimitReading[]
  events: CodexLimitEvent[]
  /// Rollout session id (and filename stem) → `creator_account_id`.
  sessionAccounts: Record<string, string>
}

export type CodexLimitsInput = {
  now: number
  readings: CodexLimitReading[]
  failures: CodexFailedCheck[]
  events: CodexLimitEvent[]
  calls: LimitCall[]
  prompts?: LimitPrompt[]
  /// Active ChatGPT account id (`tokens.account_id` in `~/.codex/auth.json`).
  /// When known, readings/events/calls explicitly tagged with another account
  /// are excluded so switching accounts never mixes two quotas.
  activeAccountId?: string | null
  sessionAccounts?: Record<string, string>
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function time(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function normalizePlan(value: unknown): string | undefined {
  const raw = str(value)
  if (!raw) return undefined
  return planLabel(raw) ?? raw
}

function isIdleWindow(pct: number, resetsAt: number, at: number, windowMs: number): boolean {
  return pct <= IDLE_PCT && Math.abs(resetsAt - (at + windowMs)) <= IDLE_SLIDE_SLACK_MS
}

function windowReading(value: unknown, at: number, windowMs: number): WindowReading | undefined {
  if (!value || typeof value !== 'object') return undefined
  const row = value as Record<string, unknown>
  const pct = num(row['pct'])
  const resetsAt = time(row['resetsAt'])
  if (pct === undefined || resetsAt === undefined) return undefined
  if (pct < 0 || pct > 100) return undefined
  if (isIdleWindow(pct, resetsAt, at, windowMs)) return undefined
  return { pct, resetsAt }
}

// ---------------------------------------------------------------------------
// Menubar reading log (`codex-limit-readings.jsonl`)
// ---------------------------------------------------------------------------

/// One log line, or null for anything malformed (a torn final line included).
export function parseCodexReadingLine(
  line: string,
): { reading?: CodexLimitReading; failure?: CodexFailedCheck } | null {
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return null
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const r = row as Record<string, unknown>
  const at = time(r['at'])
  if (at === undefined) return null
  const account = str(r['account'])
  if (r['ok'] === false) {
    const reason = str(r['reason']) ?? 'network'
    const retryAfter = num(r['retryAfter'])
    return {
      failure: {
        at,
        reason,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
        ...(account ? { account } : {}),
      },
    }
  }
  if (r['ok'] !== true) return null
  const plan = normalizePlan(r['plan'])
  const fiveHour = windowReading(r['five_hour'], at, FIVE_HOURS_MS)
  const sevenDay = windowReading(r['seven_day'], at, WEEK_MS)
  return {
    reading: {
      at,
      ...(plan ? { plan } : {}),
      ...(account ? { account } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
      ...(r['imported'] === true ? { imported: true } : {}),
    },
  }
}

export async function readCodexReadingLog(
  path = join(getCodeburnCacheDir(), CODEX_READING_LOG_FILE),
): Promise<{ readings: CodexLimitReading[]; failures: CodexFailedCheck[] }> {
  let text: string
  try {
    text = await readFile(path, 'utf-8')
  } catch {
    return { readings: [], failures: [] }
  }
  const readings: CodexLimitReading[] = []
  const failures: CodexFailedCheck[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const parsed = parseCodexReadingLine(line)
    if (parsed?.reading) readings.push(parsed.reading)
    if (parsed?.failure) failures.push(parsed.failure)
  }
  return { readings, failures }
}

// ---------------------------------------------------------------------------
// Active Codex account id (`~/.codex/auth.json` or `$CODEX_HOME/auth.json`)
// ---------------------------------------------------------------------------

export async function readActiveCodexAccountId(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<string | null> {
  const candidates: string[] = []
  const codexHome = env['CODEX_HOME']?.trim()
  if (codexHome) candidates.push(join(codexHome, 'auth.json'))
  candidates.push(join(home, '.codex', 'auth.json'))
  for (const authPath of new Set(candidates)) {
    try {
      const raw = await readSecureFile(authPath, 64 * 1024)
      if (!raw) continue
      const parsed = JSON.parse(raw) as { auth_mode?: unknown; tokens?: { account_id?: unknown } }
      if (parsed?.auth_mode === 'api_key') continue
      const accountId = str(parsed?.tokens?.account_id)
      if (accountId) return accountId
    } catch {
      // Missing or malformed auth.json is non-fatal.
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Rollout-embedded `rate_limits` & `usage_limit_exceeded` scanner
// ---------------------------------------------------------------------------

type RolloutWindowSlot = {
  kind: LimitName
  reading: WindowReading
}

function parseRolloutWindow(value: unknown, at: number): RolloutWindowSlot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const w = value as Record<string, unknown>
  const pct = num(w['used_percent'])
  const resetsAt = time(w['resets_at'] ?? w['reset_at'])
  const minutes = num(w['window_minutes'])
    ?? (num(w['limit_window_seconds']) !== undefined ? num(w['limit_window_seconds'])! / 60 : undefined)
  if (pct === undefined || resetsAt === undefined || minutes === undefined) return null
  if (pct < 0 || pct > 100) return null

  let kind: LimitName | null = null
  let windowMs = 0
  if (minutes >= FIVE_HOUR_MIN_RANGE[0] && minutes <= FIVE_HOUR_MIN_RANGE[1]) {
    kind = 'five_hour'
    windowMs = FIVE_HOURS_MS
  } else if (minutes >= SEVEN_DAY_MIN_RANGE[0] && minutes <= SEVEN_DAY_MIN_RANGE[1]) {
    kind = 'seven_day'
    windowMs = WEEK_MS
  }
  if (!kind) return null

  if (resetsAt < at - STALE_RESET_TOLERANCE_MS || resetsAt > at + windowMs + FUTURE_RESET_SLACK_MS) {
    return null
  }
  if (isIdleWindow(pct, resetsAt, at, windowMs)) return null
  return { kind, reading: { pct, resetsAt } }
}

export type ParsedRolloutRateLimits = {
  reading: CodexLimitReading
  reachedLimit?: LimitName
}

/// Extract a 5-hour / 7-day reading from a Codex rollout `event_msg/token_count`
/// line, ignoring non-codex `limit_id`s (e.g. `"premium"`, Spark) and non-5h/7d
/// windows (e.g. Free plan's 30-day bucket).
export function parseCodexRolloutRateLimitLine(
  line: string,
  account?: string,
): ParsedRolloutRateLimits | null {
  if (!line.includes('"rate_limits"')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const entry = parsed as Record<string, unknown>
  if (entry['type'] !== 'event_msg') return null
  const payload = entry['payload']
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>
  if (p['type'] !== 'token_count') return null

  const at = time(entry['timestamp'])
  if (at === undefined) return null

  const rl = p['rate_limits']
  if (!rl || typeof rl !== 'object' || Array.isArray(rl)) return null
  const limits = rl as Record<string, unknown>

  const limitId = limits['limit_id']
  if (limitId !== undefined && limitId !== null && limitId !== 'codex') return null

  let fiveHour: WindowReading | undefined
  let sevenDay: WindowReading | undefined
  for (const rawWindow of [limits['primary'], limits['secondary']]) {
    const slot = parseRolloutWindow(rawWindow, at)
    if (!slot) continue
    if (slot.kind === 'five_hour' && !fiveHour) fiveHour = slot.reading
    if (slot.kind === 'seven_day' && !sevenDay) sevenDay = slot.reading
  }
  if (!fiveHour && !sevenDay) return null

  const plan = normalizePlan(limits['plan_type'])
  const reachedRaw = str(limits['rate_limit_reached_type'])?.toLowerCase()
  let reachedLimit: LimitName | undefined
  if (reachedRaw) {
    if ((reachedRaw === 'primary' || reachedRaw === 'five_hour') && fiveHour) reachedLimit = 'five_hour'
    else if ((reachedRaw === 'secondary' || reachedRaw === 'seven_day') && sevenDay) reachedLimit = 'seven_day'
  }

  return {
    reading: {
      at,
      ...(plan ? { plan } : {}),
      ...(account ? { account } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
    },
    ...(reachedLimit ? { reachedLimit } : {}),
  }
}

/// Extract the timestamp of an explicit `usage_limit_exceeded` error event in
/// a Codex rollout (`task_complete` or `error` event_msg).
export function parseCodexRolloutLimitErrorLine(line: string): number | null {
  if (!line.includes('usage_limit_exceeded')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const entry = parsed as Record<string, unknown>
  if (entry['type'] !== 'event_msg') return null
  const payload = entry['payload']
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>
  const errObj = p['error']
  const code = (errObj && typeof errObj === 'object' && !Array.isArray(errObj)
    ? (errObj as Record<string, unknown>)['codex_error_info']
    : undefined) ?? p['codex_error_info']
  if (code !== 'usage_limit_exceeded') return null
  return time(entry['timestamp']) ?? null
}

function parseSessionMetaLine(line: string): { sessionId?: string; account?: string } | null {
  if (!line.includes('"session_meta"')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const entry = parsed as Record<string, unknown>
  if (entry['type'] !== 'session_meta') return null
  const payload = entry['payload']
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>
  const sessionId = str(p['session_id']) ?? str(p['id'])
  const account = str(p['creator_account_id'])
  return { ...(sessionId ? { sessionId } : {}), ...(account ? { account } : {}) }
}

type RolloutCacheEntry = {
  offset: number
  size: number
  mtimeMs: number
  sessionId?: string
  account?: string
  lastFiveHour?: WindowReading
  lastSevenDay?: WindowReading
  lastKeptKey?: string
  lastKeptAt?: number
  readings: CodexLimitReading[]
  events: CodexLimitEvent[]
}

type RolloutCache = {
  version: number
  files: Record<string, RolloutCacheEntry>
}

async function loadRolloutCache(path: string): Promise<RolloutCache> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as RolloutCache
    if (parsed && parsed.version === ROLLOUT_CACHE_VERSION && parsed.files && typeof parsed.files === 'object') {
      return parsed
    }
  } catch {}
  return { version: ROLLOUT_CACHE_VERSION, files: {} }
}

async function listRolloutFiles(
  roots: Array<{ path: string; label?: string }>,
  sinceMs: number,
): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
  const candidates: Array<{ file: string; path: string }> = []

  const datedRoots = roots.filter(r => r.label !== 'archived')
  const archivedRoots = roots.filter(r => r.label === 'archived')

  for (const root of datedRoots) {
    const years = (await readdir(root.path).catch(() => [] as string[])).filter(y => /^\d{4}$/.test(y))
    const monthDirs = (await mapWithConcurrency(years, FS_SCAN_CONCURRENCY, async year => {
      const yearDir = join(root.path, year)
      return (await readdir(yearDir).catch(() => [] as string[]))
        .filter(m => /^\d{2}$/.test(m))
        .map(m => join(yearDir, m))
    })).flat()
    const dayDirs = (await mapWithConcurrency(monthDirs, FS_SCAN_CONCURRENCY, async monthDir =>
      (await readdir(monthDir).catch(() => [] as string[]))
        .filter(d => /^\d{2}$/.test(d))
        .map(d => join(monthDir, d)),
    )).flat()
    const files = (await mapWithConcurrency(dayDirs, FS_SCAN_CONCURRENCY, async dayDir =>
      (await readdir(dayDir).catch(() => [] as string[]))
        .filter(isRolloutFileName)
        .map(file => ({ file, path: join(dayDir, file) })),
    )).flat()
    candidates.push(...files)
  }

  for (const root of archivedRoots) {
    const files = (await readdir(root.path).catch(() => [] as string[]))
      .filter(isRolloutFileName)
      .map(file => ({ file, path: join(root.path, file) }))
    candidates.push(...files)
  }

  // Same dedup precedence as `src/providers/codex.ts`: dated ahead of archived,
  // plain `.jsonl` ahead of `.jsonl.zst` while Codex is compressing.
  const seenBasenames = new Set<string>()
  const plain = new Set(candidates.filter(c => !c.file.endsWith('.zst')).map(c => c.file))
  const unique: Array<{ file: string; path: string }> = []
  for (const entry of candidates) {
    if (seenBasenames.has(entry.file)) continue
    if (entry.file.endsWith('.zst') && plain.has(entry.file.slice(0, -'.zst'.length))) continue
    if (entry.file.endsWith('.zst') && !zstdSupported) continue
    seenBasenames.add(entry.file)
    unique.push(entry)
  }

  const statResults = await mapWithConcurrency(unique, FS_SCAN_CONCURRENCY, async entry => {
    try {
      const info = await stat(entry.path)
      if (!info.isFile() || info.mtimeMs < sinceMs) return null
      return { path: entry.path, size: info.size, mtimeMs: info.mtimeMs }
    } catch {
      return null
    }
  })

  return statResults.filter((x): x is { path: string; size: number; mtimeMs: number } => x !== null)
}

function readingSignature(r: CodexLimitReading): string {
  return `${r.plan ?? ''}|${r.fiveHour?.pct ?? ''}|${r.fiveHour?.resetsAt ?? ''}|${r.sevenDay?.pct ?? ''}|${r.sevenDay?.resetsAt ?? ''}`
}

const NEEDLE_META = Buffer.from('"session_meta"')
const NEEDLE_EVENT_MSG = Buffer.from('"event_msg"')
const NEEDLE_TOKEN_COUNT = Buffer.from('"token_count"')
const NEEDLE_RATE_LIMITS = Buffer.from('"rate_limits"')
const NEEDLE_LIMIT_EXCEEDED = Buffer.from('usage_limit_exceeded')
/// Real `token_count` and `task_complete` lines are a few KB at most; capping
/// prevents parsing multi-MB tool outputs that happen to quote `"rate_limits"`.
const MAX_SIGNAL_LINE_BYTES = 512 * 1024

async function scanRolloutFile(
  path: string,
  prior: RolloutCacheEntry | undefined,
  fileSize: number,
  fileMtimeMs: number,
): Promise<RolloutCacheEntry> {
  const isCompressed = path.endsWith('.zst')
  const canResume = !isCompressed && prior !== undefined && fileSize >= prior.offset
  const startOffset = canResume ? prior.offset : 0

  let sessionId = canResume ? prior.sessionId : undefined
  let account = canResume ? prior.account : undefined
  let lastFiveHour = canResume ? prior.lastFiveHour : undefined
  let lastSevenDay = canResume ? prior.lastSevenDay : undefined
  let lastKeptKey = canResume ? prior.lastKeptKey : undefined
  let lastKeptAt = canResume ? prior.lastKeptAt : undefined
  const readings: CodexLimitReading[] = canResume ? [...prior.readings] : []
  const events: CodexLimitEvent[] = canResume ? [...prior.events] : []

  let consumed = startOffset
  let carry: Buffer = Buffer.alloc(0)

  const stream = createTextReadStream(path, startOffset > 0 ? { start: startOffset } : undefined)
  const processLine = (lineBuf: Buffer): void => {
    if (!sessionId && lineBuf.length <= MAX_SIGNAL_LINE_BYTES && lineBuf.indexOf(NEEDLE_META) !== -1) {
      const meta = parseSessionMetaLine(lineBuf.toString('utf-8'))
      if (meta?.sessionId) sessionId = meta.sessionId
      if (meta?.account) account = meta.account
      return
    }
    if (lineBuf.length > MAX_SIGNAL_LINE_BYTES || lineBuf.indexOf(NEEDLE_EVENT_MSG) === -1) return
    if (lineBuf.indexOf(NEEDLE_TOKEN_COUNT) !== -1 && lineBuf.indexOf(NEEDLE_RATE_LIMITS) !== -1) {
      const parsed = parseCodexRolloutRateLimitLine(lineBuf.toString('utf-8'), account)
      if (!parsed) return
      const { reading, reachedLimit } = parsed
      if (reading.fiveHour) lastFiveHour = reading.fiveHour
      if (reading.sevenDay) lastSevenDay = reading.sevenDay

      const sig = readingSignature(reading)
      if (
        sig !== lastKeptKey
        || lastKeptAt === undefined
        || reading.at - lastKeptAt >= ROLLOUT_THIN_INTERVAL_MS
      ) {
        readings.push(reading)
        lastKeptKey = sig
        lastKeptAt = reading.at
      }

      if (reachedLimit === 'five_hour' && reading.fiveHour) {
        events.push({
          limit: 'five_hour',
          at: reading.at,
          resetsAt: reading.fiveHour.resetsAt,
          ...(account ? { account } : {}),
        })
      } else if (reachedLimit === 'seven_day' && reading.sevenDay) {
        events.push({
          limit: 'seven_day',
          at: reading.at,
          resetsAt: reading.sevenDay.resetsAt,
          ...(account ? { account } : {}),
        })
      }
      return
    }
    if (lineBuf.indexOf(NEEDLE_LIMIT_EXCEEDED) !== -1) {
      const at = parseCodexRolloutLimitErrorLine(lineBuf.toString('utf-8'))
      if (at === null) return
      // Attribute the refusal to whichever active window reached 100%.
      if (lastSevenDay && lastSevenDay.pct >= 100 && lastSevenDay.resetsAt > at - STALE_RESET_TOLERANCE_MS) {
        events.push({
          limit: 'seven_day',
          at,
          resetsAt: lastSevenDay.resetsAt,
          ...(account ? { account } : {}),
        })
      } else if (lastFiveHour && lastFiveHour.pct >= 100 && lastFiveHour.resetsAt > at - STALE_RESET_TOLERANCE_MS) {
        events.push({
          limit: 'five_hour',
          at,
          resetsAt: lastFiveHour.resetsAt,
          ...(account ? { account } : {}),
        })
      }
    }
  }

  for await (const chunk of stream) {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, 'utf-8')
    const buf: Buffer = carry.length > 0 ? Buffer.concat([carry, chunkBuf]) : chunkBuf
    let lineStart = 0
    for (let nl = buf.indexOf(0x0a, lineStart); nl !== -1; nl = buf.indexOf(0x0a, lineStart)) {
      processLine(buf.subarray(lineStart, nl))
      consumed += nl + 1 - lineStart
      lineStart = nl + 1
    }
    carry = Buffer.from(buf.subarray(lineStart))
  }
  // Compressed rollouts are complete archives; process a final non-LF-terminated line if any.
  if (isCompressed && carry.length > 0) processLine(carry)

  if (!sessionId) {
    sessionId = rolloutFileSessionId(path) ?? rolloutStem(basename(path))
  }

  return {
    offset: isCompressed ? fileSize : consumed,
    size: fileSize,
    mtimeMs: fileMtimeMs,
    ...(sessionId ? { sessionId } : {}),
    ...(account ? { account } : {}),
    ...(lastFiveHour ? { lastFiveHour } : {}),
    ...(lastSevenDay ? { lastSevenDay } : {}),
    ...(lastKeptKey ? { lastKeptKey } : {}),
    ...(lastKeptAt !== undefined ? { lastKeptAt } : {}),
    readings,
    events,
  }
}

let signalsMemo: { key: string; at: number; signals: CodexRolloutSignals } | null = null

/// Test seam: forget the in-process rollout-signals memo.
export function clearCodexRolloutSignalsMemo(): void {
  signalsMemo = null
}

/// Scan local Codex rollouts incrementally for embedded `rate_limits` readings,
/// `usage_limit_exceeded` refusals, and per-session `creator_account_id` tags.
export async function collectCodexRolloutSignals(
  roots: Array<{ path: string; label?: string }>,
  sinceMs: number,
  cacheDir = getCodeburnCacheDir(),
  now = Date.now(),
): Promise<CodexRolloutSignals> {
  const key = `${roots.map(r => `${r.label ?? ''}:${r.path}`).join('\0')}\0${cacheDir}`
  if (signalsMemo && signalsMemo.key === key && now - signalsMemo.at < SIGNALS_MEMO_MS) {
    return {
      readings: signalsMemo.signals.readings.filter(r => r.at >= sinceMs),
      events: signalsMemo.signals.events.filter(e => e.at >= sinceMs),
      sessionAccounts: signalsMemo.signals.sessionAccounts,
    }
  }

  const cachePath = join(cacheDir, CODEX_ROLLOUT_CACHE_FILE)
  const cache = await loadRolloutCache(cachePath)
  const next: RolloutCache = { version: ROLLOUT_CACHE_VERSION, files: {} }
  let changed = false

  const files = await listRolloutFiles(roots, sinceMs)
  const scannedEntries = await mapWithConcurrency(files, FS_SCAN_CONCURRENCY, async file => {
    const prior = cache.files[file.path]
    if (prior && prior.size === file.size && prior.mtimeMs === file.mtimeMs) {
      return { path: file.path, entry: prior, dirty: false }
    }
    try {
      const entry = await scanRolloutFile(file.path, prior, file.size, file.mtimeMs)
      return { path: file.path, entry, dirty: true }
    } catch {
      return null
    }
  })

  const readings: CodexLimitReading[] = []
  const events: CodexLimitEvent[] = []
  const sessionAccounts: Record<string, string> = {}

  for (const item of scannedEntries) {
    if (!item) continue
    if (item.dirty) changed = true
    next.files[item.path] = item.entry
    readings.push(...item.entry.readings)
    events.push(...item.entry.events)
    if (item.entry.account) {
      if (item.entry.sessionId) sessionAccounts[item.entry.sessionId] = item.entry.account
      const stem = rolloutStem(basename(item.path))
      if (stem) sessionAccounts[stem] = item.entry.account
      const uuid = rolloutFileSessionId(item.path)
      if (uuid) sessionAccounts[uuid] = item.entry.account
    }
  }

  if (changed || Object.keys(cache.files).length !== Object.keys(next.files).length) {
    try {
      await mkdir(cacheDir, { recursive: true })
      await writeFileAtomic(cachePath, JSON.stringify(next))
    } catch {}
  }

  const full: CodexRolloutSignals = { readings, events, sessionAccounts }
  signalsMemo = { key, at: now, signals: full }
  return {
    readings: readings.filter(r => r.at >= sinceMs),
    events: events.filter(e => e.at >= sinceMs),
    sessionAccounts,
  }
}

// ---------------------------------------------------------------------------
// Stabilization & Computation
// ---------------------------------------------------------------------------

function stabilizeReset(resetsAt: number, anchors: number[]): number {
  const match = anchors.find(a => Math.abs(resetsAt - a) <= RESET_JITTER_MS)
  const stable = match ?? resetsAt
  if (match === undefined) anchors.push(stable)
  return stable - RESET_LEAD_MS
}

function stabilizeWindow(
  reading: WindowReading | undefined,
  anchors: number[],
): WindowReading | undefined {
  if (!reading) return undefined
  return { pct: reading.pct, resetsAt: stabilizeReset(reading.resetsAt, anchors) }
}

function sessionAccountFor(chatId: string, sessionAccounts: Record<string, string>): string | undefined {
  const direct = sessionAccounts[chatId]
  if (direct) return direct
  const uuid = chatId.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1]
  return uuid ? sessionAccounts[uuid] : undefined
}

/// Pure Codex session/week limits computation, testable without disk I/O.
export function computeCodexLimits(input: CodexLimitsInput): LimitsOutput {
  const sortedRaw = [...input.readings].sort((a, b) => a.at - b.at)
  const latestTaggedAccount = [...sortedRaw].reverse().find(r => r.account)?.account ?? null
  const accountId = input.activeAccountId ?? latestTaggedAccount

  const matchesAccount = (account: string | undefined): boolean =>
    !accountId || !account || account === accountId

  const filteredReadings = sortedRaw.filter(r => matchesAccount(r.account))
  const filteredFailures: FailedCheck[] = input.failures
    .filter(f => matchesAccount(f.account))
    .map(({ at, reason, retryAfter }) => ({ at, reason, ...(retryAfter !== undefined ? { retryAfter } : {}) }))
  const filteredEvents = [...input.events]
    .filter(e => matchesAccount(e.account))
    .sort((a, b) => a.at - b.at)

  const sessionAccounts = input.sessionAccounts ?? {}
  const chatIncluded = (chatId: string): boolean => {
    if (!accountId) return true
    const owner = sessionAccountFor(chatId, sessionAccounts)
    return !owner || owner === accountId
  }
  const calls = input.calls.filter(c => chatIncluded(c.chatId))
  const prompts = (input.prompts ?? []).filter(p => chatIncluded(p.chatId))

  const fiveHourAnchors: number[] = []
  const sevenDayAnchors: number[] = []

  const readings: LimitReading[] = filteredReadings.map(r => {
    const fiveHour = stabilizeWindow(r.fiveHour, fiveHourAnchors)
    const sevenDay = stabilizeWindow(r.sevenDay, sevenDayAnchors)
    return {
      at: r.at,
      ...(r.plan ? { plan: r.plan } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
      ...(r.imported ? { imported: true } : {}),
    }
  })

  // Stabilize event `resetsAt` through the SAME anchors as readings so every
  // `LimitEvent` maps to the exact `windowKey` of its session or week.
  const events: LimitEvent[] = filteredEvents.map(e => ({
    limit: e.limit,
    at: e.at,
    resetsAt: stabilizeReset(e.resetsAt, e.limit === 'five_hour' ? fiveHourAnchors : sevenDayAnchors),
  }))

  return computeClaudeLimits({
    now: input.now,
    readings,
    failures: filteredFailures,
    events,
    calls,
    prompts,
    windowStepMs: STEP_MS,
  })
}

export async function buildCodexLimitsReport(now = new Date()): Promise<LimitsOutput> {
  // Whole local days so `parseAllSessions` memoizes across consecutive requests
  // in resident `codeburn serve` mode, matching Claude and Antigravity.
  const lookbackStart = new Date(now.getTime() - CODEX_LOOKBACK_MS)
  const start = new Date(lookbackStart.getFullYear(), lookbackStart.getMonth(), lookbackStart.getDate())
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
  const since = start.getTime()

  const roots = await codex.probeRoots!()
  const [log, rolloutSignals, rawProjects, activeAccountId] = await Promise.all([
    readCodexReadingLog(),
    collectCodexRolloutSignals(roots, since, getCodeburnCacheDir(), now.getTime()),
    parseAllSessions({ start, end }, 'codex'),
    readActiveCodexAccountId(),
  ])

  const projects = await applyCodexSessionNames(rawProjects)
  const titles = readMonocodeTitles(undefined, 'codex')
  const calls = collectLimitCalls(projects, undefined, titles)
  const prompts = collectLimitPrompts(projects, undefined, titles)

  return computeCodexLimits({
    now: now.getTime(),
    readings: [
      ...log.readings.filter(r => r.at >= since),
      ...rolloutSignals.readings.filter(r => r.at >= since),
    ],
    failures: log.failures.filter(f => f.at >= since),
    events: rolloutSignals.events.filter(e => e.at >= since),
    calls,
    prompts,
    activeAccountId,
    sessionAccounts: rolloutSignals.sessionAccounts,
  })
}
