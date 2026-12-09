// Claude 5-hour sessions and weekly windows, priced at API list prices.
//
// Everything here is pure: the readings the menubar logs from Anthropic's
// usage endpoint, the refused requests Claude Code writes to its transcripts,
// and the locally priced calls go in, and every number the Plan view shows
// comes out. Nothing is assumed about a limit's dollar value or about window
// alignment; see docs/design/claude-session-usage.md for the contract.

export const MINUTE_MS = 60 * 1000
export const HOUR_MS = 60 * MINUTE_MS
export const FIVE_HOURS_MS = 5 * HOUR_MS
export const DAY_MS = 24 * HOUR_MS
export const WEEK_MS = 7 * DAY_MS
const TEN_MINUTES_MS = 10 * MINUTE_MS

/// How long the Sessions list looks back.
export const SESSION_LIST_MS = WEEK_MS
/// The Weeks table: the current week and the three before it.
export const WEEK_LIST_COUNT = 4
/// Below these, whole-percent readings are too coarse to divide by.
const MIN_FIVE_HOUR_PCT_FOR_VALUE = 20
const MIN_WEEK_PCT_FOR_VALUE = 5
/// The rate: sessions that used at least this much of their 5-hour limit,
/// at most RATE_MAX_SESSIONS of them, shown once RATE_MIN_SESSIONS qualify.
const RATE_MIN_FIVE_HOUR_PCT = 30
const RATE_MAX_SESSIONS = 10
const RATE_MIN_SESSIONS = 5
/// A session whose 5-hour percent rose while this Mac (and every paired
/// device) spent less than this.
const OUTSIDE_THIS_MAC_USD = 0.5
/// A paired device whose data stops this long before a window's end (or now)
/// is missing spend there. Covers the two-minute fetch cadence.
const DEVICE_STALE_MS = 10 * MINUTE_MS
/// The prompts a chat row carries for one session; the rest are only counted.
const MAX_PROMPTS_PER_CHAT = 12
/// Same-schedule early reset: usage must drop sharply from the week's peak and
/// land near empty. Smaller dips (rounding, wobbles, cap increases) stay in the
/// same week. A single stale reading that rebounds near the peak shortly after
/// is ignored rather than splitting the week.
const EARLY_RESET_MIN_DROP = 15
const EARLY_RESET_MAX_AFTER_PCT = 10
const STALE_BLIP_REBOUND_MS = 15 * MINUTE_MS
const STALE_BLIP_REBOUND_MARGIN = 5
/// Grace when a moved weekly schedule's nominal start (`resetsAt - 7d`) falls
/// slightly before the old week's last reading: cached local quota snapshots
/// and Antigravity's 1-minute reset lead shift can keep reporting the old
/// window for several minutes after the new week actually started.
const MOVED_NOMINAL_SLACK_MS = 15 * MINUTE_MS

export type LimitName = 'five_hour' | 'seven_day'
export type Quality = 'exact' | 'measured' | 'lowerBound' | 'estimated' | 'unknown'
export type CheckFailureReason = 'rate_limited' | 'auth' | 'network' | 'decode' | 'no_windows'

export type WindowReading = { pct: number; resetsAt: number }

/// One successful check of the usage endpoint. `imported` rows came from the
/// old snapshot store, which only kept rises, so they never prove "unchanged".
export type LimitReading = {
  at: number
  plan?: string
  fiveHour?: WindowReading
  sevenDay?: WindowReading
  imported?: boolean
}

export type FailedCheck = { at: number; reason: string; retryAfter?: number }

/// The first refused request of a window is the moment that limit hit 100%.
export type LimitEvent = { limit: LimitName; at: number; resetsAt: number }

export type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type LimitCall = {
  at: number
  costUSD: number
  tokens: TokenCounts
  model: string
  /// Display name ("Opus 5"); the raw id when the caller has none.
  modelName?: string
  unpriced: boolean
  chatId: string
  chatTitle: string
  /// The chat's project folder name, and its path for `claude --resume`.
  chatProject?: string
  chatPath?: string
  /// Set on spend a paired device sent; such calls carry no chat detail.
  device?: { id: string; name: string }
}

/// One prompt the user typed, cleaned of what tools wrapped around it.
export type LimitPrompt = { at: number; chatId: string; text: string }

/// A paired device's Claude spend in one 10-minute slot (UTC) and model,
/// with the times of the slot's first and last call.
export type LimitSlot = {
  at: number
  firstAt: number
  lastAt: number
  model: string
  modelName?: string
  costUSD: number
  unpriced: boolean
  tokens: TokenCounts
}

/// `ok`: synced. `unreachable`: the last fetch failed (cached data is kept).
/// `unsupported`: it runs a CodeBurn without this data. `unauthorized`: it no
/// longer accepts this Mac's token. `other_account`: it is signed in to
/// another Claude account. `not_synced`: never fetched.
export type DeviceStatus = 'ok' | 'unreachable' | 'unsupported' | 'unauthorized' | 'other_account' | 'not_synced'

export type PeerLimitData = {
  id: string
  name: string
  /// When the device was paired: notes about missing data start here.
  addedAt: number
  status: DeviceStatus
  /// The time the device's data covers, its newest call, and the last fetch
  /// that succeeded.
  through: number | null
  lastCallAt: number | null
  lastSyncedAt: number | null
  slots: LimitSlot[]
  events: LimitEvent[]
}

export type LimitsInput = {
  now: number
  readings: LimitReading[]
  failures: FailedCheck[]
  events: LimitEvent[]
  calls: LimitCall[]
  /// Sorted by time; optional so callers without prompts need not pass any.
  prompts?: LimitPrompt[]
  /// Paired devices on the same Claude account, and this device's name.
  peers?: PeerLimitData[]
  localName?: string
  /// The mark window identities and inferred starts are rounded to. Claude
  /// windows start on 10-minute marks (the default); Antigravity's start on
  /// the first message, to the second, so it passes one minute.
  windowStepMs?: number
}

export type Gap = { from: string; to: string; reason: string }

export type ChatShare = {
  sessionId: string
  title: string
  spentUSD: number
  project?: string
  path?: string
  /// The chat's first and last call inside the window.
  firstAt: string
  lastAt: string
  /// Prompts typed inside the window: all of them counted, the first
  /// MAX_PROMPTS_PER_CHAT kept.
  promptCount: number
  prompts: Array<{ at: string; text: string }>
  /// A paired device's spend, as one line with no chat detail.
  device?: { id: string; name: string }
}

/// `peerSpentUSD`: the part paired devices spent, when they spent any.
export type ModelShare = { model: string; spentUSD: number; tokens: number; peerSpentUSD?: number }

/// One hour of a session, from its start. `fiveHourPct` is the highest
/// reading taken by the end of the hour, null when no reading fell inside it.
export type HourOut = { start: string; end: string; spentUSD: number; tokens: number; fiveHourPct: number | null; peerSpentUSD?: number }

/// One 24-hour slice of a week, from the week's reset. `usedPct` follows the
/// same rule as an hour's `fiveHourPct`.
export type DayOut = { start: string; end: string; spentUSD: number; tokens: number; usedPct: number | null; peerSpentUSD?: number }

/// A window's spend by device, this device first; sent only when a paired
/// device spent in it.
export type DeviceSpend = { id: string; name: string; local: boolean; spentUSD: number }

/// Why a window's spend leaves a paired device out. `stale`: its data stops
/// at `through`. `unreachable`: it was never synced. `unsupported`,
/// `unauthorized`, `other_account`: as in DeviceStatus.
export type DeviceNote = {
  id: string
  name: string
  kind: 'stale' | 'unreachable' | 'unsupported' | 'unauthorized' | 'other_account'
  through?: string
}

export type DeviceOut = {
  id: string
  name: string
  status: DeviceStatus
  through: string | null
  lastCallAt: string | null
  lastSyncedAt: string | null
}

/// A session as one block of a week: its share of that week.
export type WeekSession = {
  id: string
  start: string
  end: string
  running: boolean
  spentUSD: number
  weekPct: number | null
  weekQuality: Quality
}

export type SessionOut = {
  id: string
  start: string
  end: string
  startInferred: boolean
  running: boolean
  spentUSD: number
  tokens: TokenCounts
  fiveHourPct: number | null
  fiveHourQuality: Quality
  weekPct: number | null
  weekQuality: Quality
  weekSplit?: { thisWeek: number | null; lastWeek: number | null; resetAt: string }
  weekFrom?: number
  weekTo?: number
  fullSessionUSD?: number
  fullSessionQuality: Quality
  /// `approximate`: a paired device's 10-minute slot straddles the refusal,
  /// so its spend up to the second is not known.
  ranOut?: { limit: LimitName; at: string; spentUSD: number; approximate?: boolean }
  outsideThisMac: boolean
  unpricedModels: string[]
  chats: ChatShare[]
  models: ModelShare[]
  hours: HourOut[]
  /// The local midnight inside the session, once it has passed, and what the
  /// session spent after it: the menubar lists a session under the day it
  /// started, so this part belongs to the next day's total.
  afterMidnight?: { at: string; spentUSD: number }
  gap?: Gap
  devices?: DeviceSpend[]
  deviceNotes?: DeviceNote[]
  /// A paired device's spend is missing, so `spentUSD` is a lower bound.
  spentLowerBound?: boolean
}

export type WeekEndReason = 'reset' | 'early_reset' | 'moved' | 'inferred' | 'running'

export type WeekOut = {
  start: string
  end: string
  endReason: WeekEndReason
  startInferred: boolean
  running: boolean
  spentUSD: number
  tokens: TokenCounts
  usedPct: number | null
  usedQuality: Quality
  fullWeekUSD?: number
  fullWeekQuality: Quality
  ranOutAt?: string
  unpricedModels: string[]
  models: ModelShare[]
  days: DayOut[]
  /// The week's sessions, oldest first.
  sessions: WeekSession[]
  /// The running week only: the previous week at the same time into it.
  previousAtSamePoint?: { at: string; spentUSD: number; usedPct: number | null; usedQuality: Quality; devices?: DeviceSpend[] }
  devices?: DeviceSpend[]
  deviceNotes?: DeviceNote[]
  spentLowerBound?: boolean
}

export type LimitsOutput = {
  generatedAt: string
  plan: string | null
  readingsThrough: string | null
  current: { session: SessionOut | null; week: WeekOut | null }
  rate: { weekPerSessionPoint: number | null; basis: number; restartedAt: string | null }
  sessionsLeft: number | null
  runsOutFirstAtSessionPct: number | null
  /// The mean full-week value of the listed past weeks that have one.
  fullWeekAverage: { usd: number | null; basis: number }
  sessions: SessionOut[]
  weeks: WeekOut[]
  gaps: Gap[]
  /// Paired devices and how current their data is; empty with none.
  devices: DeviceOut[]
}

/// A window's identity. Raw reset times jitter by up to a second
/// (07:59:59.6 against 08:00:00.0), which would split one window in two.
export function windowKey(resetsAt: number, step = TEN_MINUTES_MS): number {
  return Math.round(resetsAt / step) * step
}

function floorToStep(ms: number, step = TEN_MINUTES_MS): number {
  return Math.floor(ms / step) * step
}

const iso = (ms: number): string => new Date(ms).toISOString()

function zeroTokens(): TokenCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

function addTokens(into: TokenCounts, add: TokenCounts): void {
  into.input += add.input
  into.output += add.output
  into.cacheRead += add.cacheRead
  into.cacheWrite += add.cacheWrite
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

type SessionWindow = { key: number; start: number; end: number; inferred: boolean }

/// Every 5-hour window the data proves or implies, oldest first. Readings and
/// refused requests name windows by their reset time; calls outside every named
/// window open an inferred one at the 10-minute mark at or before them.
function isSortedByTime(calls: LimitCall[]): boolean {
  for (let i = 1; i < calls.length; i++) if (calls[i]!.at < calls[i - 1]!.at) return false
  return true
}

export function buildSessionWindows(readings: LimitReading[], events: LimitEvent[], calls: LimitCall[], step = TEN_MINUTES_MS): SessionWindow[] {
  const keys = new Set<number>()
  for (const r of readings) if (r.fiveHour) keys.add(windowKey(r.fiveHour.resetsAt, step))
  for (const e of events) if (e.limit === 'five_hour') keys.add(windowKey(e.resetsAt, step))

  const known: SessionWindow[] = [...keys].sort((a, b) => a - b)
    .map(key => ({ key, start: key - FIVE_HOURS_MS, end: key, inferred: false }))
  // An early reset opens the next window before the previous one would have
  // ended; the previous one ends where the next begins.
  for (let i = 0; i + 1 < known.length; i++) {
    if (known[i]!.end > known[i + 1]!.start) known[i]!.end = known[i + 1]!.start
  }

  const windows: SessionWindow[] = []
  let k = 0
  let prevEnd = Number.NEGATIVE_INFINITY
  const sortedCalls = isSortedByTime(calls) ? calls : [...calls].sort((a, b) => a.at - b.at)
  for (const call of sortedCalls) {
    while (k < known.length && known[k]!.end <= call.at) {
      windows.push(known[k]!)
      prevEnd = Math.max(prevEnd, known[k]!.end)
      k++
    }
    const last = windows[windows.length - 1]
    if (k < known.length && known[k]!.start <= call.at) continue
    if (last && last.inferred && call.at < last.end) continue
    const start = Math.max(prevEnd, floorToStep(call.at, step))
    let end = start + FIVE_HOURS_MS
    if (k < known.length && known[k]!.start < end) end = known[k]!.start
    windows.push({ key: end, start, end, inferred: true })
    prevEnd = end
  }
  while (k < known.length) windows.push(known[k++]!)
  return windows
}

type WeekWindow = {
  key: number
  start: number
  end: number
  endReason: WeekEndReason
  startInferred: boolean
  /// True when the window's start was clipped to an observed reading rather
  /// than its nominal `key - WEEK_MS` start (same-schedule early reset or a
  /// moved schedule whose nominal start fell before the old week ended).
  startTruncated?: boolean
}

/// Weekly windows from the `seven_day` reset times in readings, oldest first.
/// A reading whose reset time moved, or whose percent dropped before the reset,
/// ends the previous week at that reading. Weeks before the first reading are
/// stepped back seven days at a time and flagged as inferred.
export function buildWeekWindows(readings: LimitReading[], events: LimitEvent[], now: number, count = WEEK_LIST_COUNT, step = TEN_MINUTES_MS): WeekWindow[] {
  type Obs = { at: number; key: number; pct: number | null }
  const obs: Obs[] = []
  for (const r of readings) if (r.sevenDay) obs.push({ at: r.at, key: windowKey(r.sevenDay.resetsAt, step), pct: r.sevenDay.pct })
  for (const e of events) if (e.limit === 'seven_day') obs.push({ at: e.at, key: windowKey(e.resetsAt, step), pct: null })
  obs.sort((a, b) => a.at - b.at)

  const weeks: WeekWindow[] = []
  let peakPct: number | null = null
  let firstAt = Number.POSITIVE_INFINITY
  let lastAt = Number.NEGATIVE_INFINITY
  for (let i = 0; i < obs.length; i++) {
    const o = obs[i]!
    const current = weeks[weeks.length - 1]
    if (!current) {
      weeks.push({ key: o.key, start: o.key - WEEK_MS, end: o.key, endReason: 'reset', startInferred: false })
      peakPct = o.pct
      firstAt = o.at
      lastAt = o.at
      continue
    }
    if (o.key === current.key) {
      // Same reset time, but usage dropped sharply from the week's peak and
      // landed near empty: an early reset that kept the schedule.
      if (
        o.pct !== null
        && peakPct !== null
        && o.at < current.end
        && peakPct - o.pct >= EARLY_RESET_MIN_DROP
        && o.pct <= EARLY_RESET_MAX_AFTER_PCT
      ) {
        let staleBlip = false
        for (let j = i + 1; j < obs.length; j++) {
          const next = obs[j]!
          if (next.key === o.key && next.pct !== null) {
            if (next.at - o.at <= STALE_BLIP_REBOUND_MS && next.pct >= peakPct - STALE_BLIP_REBOUND_MARGIN) {
              staleBlip = true
            }
            break
          }
        }
        if (staleBlip) continue
        current.end = o.at
        current.endReason = 'early_reset'
        weeks.push({ key: o.key, start: o.at, end: o.key, endReason: 'reset', startInferred: false, startTruncated: true })
        peakPct = o.pct
        firstAt = o.at
        lastAt = o.at
        continue
      }
      if (o.pct !== null && (peakPct === null || o.pct > peakPct)) peakPct = o.pct
      lastAt = o.at
      continue
    }
    if (o.key < current.key) continue // a stale reading for an older window
    if (o.at < current.end) {
      // The schedule moved while the week was still running. The new week
      // began at its own nominal start when that falls after the old week's
      // last reading — or only slightly before it when stale readings from
      // the old window lingered briefly after the reset; otherwise all that
      // is known is this reading.
      const nominal = o.key - WEEK_MS
      const nominalAfterOld = nominal > lastAt || (firstAt < nominal && lastAt - nominal <= MOVED_NOMINAL_SLACK_MS)
      const useNominal = nominalAfterOld && nominal <= o.at && nominal > current.start
      const cut = useNominal ? nominal : o.at
      current.end = cut
      current.endReason = 'moved'
      weeks.push({
        key: o.key,
        start: cut,
        end: o.key,
        endReason: 'reset',
        startInferred: false,
        ...(useNominal ? {} : { startTruncated: true }),
      })
    } else {
      // A gap of whole weeks with no readings: step back seven days at a time.
      let start = o.key - WEEK_MS
      const filler: WeekWindow[] = []
      while (start - current.end >= WEEK_MS) {
        filler.unshift({ key: start, start: start - WEEK_MS, end: start, endReason: 'inferred', startInferred: true })
        start -= WEEK_MS
      }
      if (start > current.end) {
        // A part-week between the previous reset and this week's start: the
        // schedule moved while nothing was reading it.
        filler.unshift({ key: start, start: current.end, end: start, endReason: 'moved', startInferred: true })
      } else if (start < current.end) {
        start = current.end
      }
      weeks.push(...filler)
      weeks.push({ key: o.key, start: Math.max(o.key - WEEK_MS, current.end), end: o.key, endReason: 'reset', startInferred: false })
    }
    peakPct = o.pct
    firstAt = o.at
    lastAt = o.at
  }

  if (weeks.length === 0) return []
  // Weeks the readings never saw end: keep stepping forward until now.
  let last = weeks[weeks.length - 1]!
  while (last.end <= now) {
    const next: WeekWindow = { key: last.end + WEEK_MS, start: last.end, end: last.end + WEEK_MS, endReason: 'reset', startInferred: true }
    weeks.push(next)
    last = next
  }
  // And back before the first reading, so the table has its four weeks.
  while (weeks.length < count + 1 && weeks[0]!.start > now - (count + 1) * WEEK_MS) {
    const first = weeks[0]!
    weeks.unshift({ key: first.start, start: first.start - WEEK_MS, end: first.start, endReason: 'inferred', startInferred: true })
  }
  return weeks
}

function weekAt(weeks: WeekWindow[], ms: number): WeekWindow | undefined {
  return weeks.find(w => w.start <= ms && ms < w.end)
}

// ---------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------

type Spend = {
  spentUSD: number
  tokens: TokenCounts
  unpriced: Set<string>
  first: number | null
  last: number | null
  /// This device's part of `spentUSD`, and paired devices' in total and by
  /// device id.
  localSpentUSD: number
  peerSpentUSD: number
  byDevice: Map<string, { name: string; spentUSD: number }>
}

/// Index of the first call at or after `at`. `calls` is sorted by time.
function lowerBound(calls: LimitCall[], at: number): number {
  let lo = 0
  let hi = calls.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (calls[mid]!.at < at) lo = mid + 1
    else hi = mid
  }
  return lo
}

function spendIn(calls: LimitCall[], from: number, to: number): Spend {
  const out: Spend = { spentUSD: 0, tokens: zeroTokens(), unpriced: new Set(), first: null, last: null, localSpentUSD: 0, peerSpentUSD: 0, byDevice: new Map() }
  for (let i = lowerBound(calls, from); i < calls.length; i++) {
    const call = calls[i]!
    if (call.at >= to) break
    out.spentUSD += call.costUSD
    if (call.device) {
      out.peerSpentUSD += call.costUSD
      const row = out.byDevice.get(call.device.id) ?? { name: call.device.name, spentUSD: 0 }
      row.spentUSD += call.costUSD
      out.byDevice.set(call.device.id, row)
    } else {
      out.localSpentUSD += call.costUSD
    }
    addTokens(out.tokens, call.tokens)
    if (call.unpriced) out.unpriced.add(call.model)
    if (out.first === null || call.at < out.first) out.first = call.at
    if (out.last === null || call.at > out.last) out.last = call.at
  }
  return out
}

function chatsIn(calls: LimitCall[], prompts: LimitPrompt[], from: number, to: number): ChatShare[] {
  type Row = { share: ChatShare; first: number; last: number }
  const byChat = new Map<string, Row>()
  for (let i = lowerBound(calls, from); i < calls.length; i++) {
    const call = calls[i]!
    if (call.at >= to) break
    let row = byChat.get(call.chatId)
    if (!row) {
      row = {
        share: {
          sessionId: call.chatId,
          title: call.chatTitle,
          spentUSD: 0,
          ...(call.chatProject ? { project: call.chatProject } : {}),
          ...(call.chatPath ? { path: call.chatPath } : {}),
          ...(call.device ? { device: call.device } : {}),
          firstAt: '',
          lastAt: '',
          promptCount: 0,
          prompts: [],
        },
        first: call.at,
        last: call.at,
      }
      byChat.set(call.chatId, row)
    }
    row.share.spentUSD += call.costUSD
    row.first = Math.min(row.first, call.at)
    row.last = Math.max(row.last, call.at)
  }
  // A prompt counts for a chat that spent in this window; one typed in a
  // chat that did not is waiting on an answer that lands elsewhere.
  for (let i = lowerBoundPrompts(prompts, from); i < prompts.length; i++) {
    const prompt = prompts[i]!
    if (prompt.at >= to) break
    const row = byChat.get(prompt.chatId)
    if (!row) continue
    row.share.promptCount++
    if (row.share.prompts.length < MAX_PROMPTS_PER_CHAT) row.share.prompts.push({ at: iso(prompt.at), text: prompt.text })
  }
  return [...byChat.values()]
    .map(row => ({ ...row.share, firstAt: iso(row.first), lastAt: iso(row.last) }))
    .sort((a, b) => b.spentUSD - a.spentUSD || a.sessionId.localeCompare(b.sessionId))
}

function lowerBoundPrompts(prompts: LimitPrompt[], at: number): number {
  let lo = 0
  let hi = prompts.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (prompts[mid]!.at < at) lo = mid + 1
    else hi = mid
  }
  return lo
}

function modelsIn(calls: LimitCall[], from: number, to: number): ModelShare[] {
  const byModel = new Map<string, ModelShare>()
  for (let i = lowerBound(calls, from); i < calls.length; i++) {
    const call = calls[i]!
    if (call.at >= to) break
    const name = call.modelName ?? call.model
    const row = byModel.get(name) ?? { model: name, spentUSD: 0, tokens: 0 }
    row.spentUSD += call.costUSD
    row.tokens += totalTokens(call.tokens)
    if (call.device && call.costUSD > 0) row.peerSpentUSD = (row.peerSpentUSD ?? 0) + call.costUSD
    byModel.set(name, row)
  }
  return [...byModel.values()].sort((a, b) => b.spentUSD - a.spentUSD || b.tokens - a.tokens || a.model.localeCompare(b.model))
}

function totalTokens(t: TokenCounts): number {
  return t.input + t.output + t.cacheRead + t.cacheWrite
}

type Slice = { start: number; end: number; spentUSD: number; tokens: number; pct: number | null; peerSpentUSD: number }

/// `from`..`to` cut into `size` slices, up to `now`, each with its spend and
/// the highest of `readings` (time, percent) taken by its end. A slice with no
/// reading inside it has no percent; from `fullAt` on, the limit is at 100%.
function slices(
  calls: LimitCall[],
  readings: Array<{ at: number; pct: number }>,
  from: number,
  to: number,
  size: number,
  now: number,
  fullAt: number | null,
): Slice[] {
  const out: Slice[] = []
  let highest: number | null = null
  let r = 0
  for (let start = from; start < to && start <= now; start += size) {
    const end = Math.min(start + size, to)
    const spend = spendIn(calls, start, end)
    let inside = false
    while (r < readings.length && readings[r]!.at < end) {
      if (readings[r]!.at >= start) inside = true
      highest = Math.max(highest ?? 0, readings[r]!.pct)
      r++
    }
    let pct = inside ? highest : null
    if (fullAt !== null && fullAt < end) pct = 100
    out.push({ start, end, spentUSD: spend.spentUSD, tokens: totalTokens(spend.tokens), pct, peerSpentUSD: spend.peerSpentUSD })
  }
  return out
}

// ---------------------------------------------------------------------------
// The computation
// ---------------------------------------------------------------------------

type SevenDayObs = { at: number; pct: number; key: number }

type SessionCalc = {
  out: SessionOut
  window: SessionWindow
  plan: string | undefined
  /// Whether this session's week share came from two bracketing readings.
  weekBracketed: boolean
  firstCallAt: number | null
  /// Quality of `weekSplit.lastWeek` when it differs from `out.weekQuality`.
  splitLastWeekQuality?: Quality
}

/// What the per-window numbers need to know about paired devices.
type PeerContext = {
  peers: PeerLimitData[]
  /// Slots with spend from devices that count, for the ran-out check.
  slots: LimitSlot[]
  localName: string
  now: number
  /// The mark windows are rounded to (see LimitsInput.windowStepMs).
  step: number
}

export function computeClaudeLimits(input: LimitsInput): LimitsOutput {
  const now = input.now
  const peers = input.peers ?? []
  // A device on another Claude account spent against other limits.
  const counted = peers.filter(p => p.status !== 'other_account')
  const step = input.windowStepMs ?? TEN_MINUTES_MS
  const ctx: PeerContext = {
    step,
    peers,
    slots: counted.flatMap(p => p.slots.map(clampSlot).filter(slot => slot.costUSD > 0)),
    localName: input.localName ?? 'This device',
    now,
  }
  const readings = [...input.readings].sort((a, b) => a.at - b.at)
  const calls = [...input.calls, ...counted.flatMap(peerCalls)].sort((a, b) => a.at - b.at)
  const prompts = [...(input.prompts ?? [])].sort((a, b) => a.at - b.at)
  const events = firstEventPerWindow([...input.events, ...counted.flatMap(p => p.events)], step)

  const sessionWindows = buildSessionWindows(readings, events, calls, step)
  const weeks = buildWeekWindows(readings, events, now, WEEK_LIST_COUNT, step)

  const sevenDay: SevenDayObs[] = readings
    .filter(r => r.sevenDay)
    .map(r => ({ at: r.at, pct: r.sevenDay!.pct, key: windowKey(r.sevenDay!.resetsAt, step) }))
    .filter(o => {
      const w = weekAt(weeks, o.at)
      return w === undefined || w.key === o.key
    })
  const callTimes = calls.map(c => c.at)
  const gaps = buildGaps(input.failures, readings)
  const readingsByFiveHourKey = new Map<number, LimitReading[]>()
  for (const r of readings) {
    if (!r.fiveHour) continue
    const key = windowKey(r.fiveHour.resetsAt, step)
    const list = readingsByFiveHourKey.get(key) ?? []
    list.push(r)
    readingsByFiveHourKey.set(key, list)
  }

  // Weeks first: the per-session estimates fall back to the week's ratio.
  const weekOuts = weeks.map(w => computeWeek(w, readings, events, calls, ctx))
  // Week points per dollar, from the week's highest reading and the spend up
  // to that reading (spend after the reading has not shown up in it yet).
  const weekRatios = weeks.map((w, i) => {
    const out = weekOuts[i]!
    if (out.usedPct === null || out.usedPct < 1) return null
    const inWeek = readings.filter(r => r.sevenDay && windowKey(r.sevenDay.resetsAt, step) === w.key && r.at >= w.start && r.at < w.end)
    if (out.ranOutAt) {
      const ranOutAt = Date.parse(out.ranOutAt)
      const first = inWeek[0]
      if (w.startTruncated && first && first.at === w.start && first.sevenDay!.pct > 0) {
        const deltaPct = 100 - first.sevenDay!.pct
        const spent = spendIn(calls, Math.min(first.at + 1, ranOutAt + 1), Math.min(ranOutAt + 1, w.end)).spentUSD
        return deltaPct >= 1 && spent > 0 ? deltaPct / spent : null
      }
      const spent = spendIn(calls, w.start, Math.min(ranOutAt + 1, w.end)).spentUSD
      return spent > 0 ? out.usedPct / spent : null
    }
    const sample = weekMeasuredSample(w, inWeek, calls, Math.min(w.end, now))
    return sample && sample.pct >= 1 && sample.spentUSD > 0 ? sample.pct / sample.spentUSD : null
  })
  const ratioForWeek = (w: WeekWindow | undefined): number | null => {
    if (!w) return null
    const i = weeks.indexOf(w)
    return weekRatios[i] ?? weekRatios[i - 1] ?? null
  }

  const calcs: SessionCalc[] = []
  for (let i = 0; i < sessionWindows.length; i++) {
    const window = sessionWindows[i]!
    const spend = spendIn(calls, window.start, window.end)
    const running = window.start <= now && now < window.end
    // A window named only by a reading but never used locally and not running
    // is noise for this view (an idle reading names a window nobody used).
    const sessionReadings = window.inferred ? [] : readingsByFiveHourKey.get(window.key) ?? []
    if (spend.first === null && !running && sessionReadings.every(r => (r.fiveHour?.pct ?? 0) < 1)) continue

    const ranOutEvent = window.inferred ? undefined : events.find(e => e.limit === 'five_hour' && windowKey(e.resetsAt, step) === window.key)
    const weekRanOut = events.find(e => e.limit === 'seven_day' && e.at >= window.start && e.at < window.end)

    // 5-hour use.
    let fiveHourPct: number | null = null
    let fiveHourQuality: Quality = 'unknown'
    let peakFiveAt: number | null = null
    if (ranOutEvent) {
      fiveHourPct = 100
      fiveHourQuality = 'exact'
    } else if (sessionReadings.length > 0) {
      let peak = sessionReadings[0]!
      for (const r of sessionReadings) {
        if (r.fiveHour!.pct >= peak.fiveHour!.pct) peak = r
      }
      fiveHourPct = peak.fiveHour!.pct
      peakFiveAt = peak.at
      const lastReadingAt = sessionReadings[sessionReadings.length - 1]!.at
      fiveHourQuality = spend.last === null || lastReadingAt >= spend.last ? 'measured' : 'lowerBound'
    }

    // Week use.
    const week = weekAt(weeks, spend.first ?? window.start)
    const nextCallAfter = spend.last === null ? null : nextAfter(callTimes, window.end - 1)
    const prevCallBefore = spend.first === null ? null : prevBefore(callTimes, window.start)
    let weekPct: number | null = null
    let weekQuality: Quality = 'unknown'
    let weekSplit: SessionOut['weekSplit']
    let splitLastWeekQuality: Quality | undefined
    let weekFrom: number | undefined
    let weekTo: number | undefined
    let weekBracketed = false
    if (spend.first !== null && spend.last !== null) {
      const before = lastReadingAtOrBefore(sevenDay, spend.first)
      const after = firstReadingAtOrAfter(sevenDay, spend.last)
      const beforeOk = Boolean(before && (prevCallBefore === null || before.at >= prevCallBefore))
      const afterOk = Boolean(after && (nextCallAfter === null || after.at <= nextCallAfter))
      if (beforeOk && afterOk && before && after) {
        const resetAt = weekBoundaryBetween(weeks, before.at, after.at)
        if (before.key === after.key && resetAt === null) {
          weekPct = Math.max(0, after.pct - before.pct)
          weekQuality = 'measured'
          weekFrom = before.pct
          weekTo = after.pct
          weekBracketed = true
        } else {
          // The week reset inside the session. After the reset the week
          // starts from 0; before it, the old week's last reading closes it.
          const cutoff = resetAt ?? after.at
          const thisWeek = after.pct
          const oldLast = lastReadingAtOrBefore(sevenDay.filter(o => o.key === before.key && o.at < cutoff), cutoff)
          const callsBeforeReset = resetAt === null ? null : prevBefore(callTimes, resetAt)
          const lastWeek = oldLast && (callsBeforeReset === null || oldLast.at >= callsBeforeReset)
            ? Math.max(0, oldLast.pct - before.pct)
            : null
          weekPct = thisWeek
          weekQuality = 'measured'
          splitLastWeekQuality = lastWeek === null ? 'unknown' : 'measured'
          weekFrom = 0
          weekTo = after.pct
          weekSplit = { thisWeek, lastWeek, resetAt: iso(cutoff) }
        }
      } else {
        const resetAt = lastWeekBoundaryBetween(weeks, spend.first, spend.last)
        const newWeek = resetAt === null ? undefined : weekAt(weeks, resetAt)
        if (resetAt !== null && newWeek) {
          // A session that straddles a week reset without readings bracketing
          // both ends still belongs to both weeks: measure whichever half is
          // bracketed, and estimate the other from its own week's ratio.
          const spendBefore = spendIn(calls, window.start, resetAt)
          const spendAfter = spendIn(calls, resetAt, window.end)
          let thisWeek: number | null = null
          if (afterOk && after && after.key === newWeek.key && after.at >= resetAt) {
            thisWeek = after.pct
            weekQuality = 'measured'
            weekFrom = 0
            weekTo = after.pct
          } else {
            const newRatio = ratioForWeek(newWeek)
            if (newRatio !== null) {
              thisWeek = round1(spendAfter.spentUSD * newRatio)
              weekQuality = 'estimated'
            }
          }
          let lastWeek: number | null = null
          const oldLast = beforeOk && before && week && before.key === week.key
            ? lastReadingAtOrBefore(sevenDay.filter(o => o.key === before.key && o.at < resetAt), resetAt)
            : undefined
          if (beforeOk && before && oldLast && (spendBefore.last === null || oldLast.at >= spendBefore.last)) {
            lastWeek = Math.max(0, oldLast.pct - before.pct)
            splitLastWeekQuality = 'measured'
          } else {
            const oldRatio = ratioForWeek(week)
            if (oldRatio !== null) {
              lastWeek = round1(spendBefore.spentUSD * oldRatio)
              splitLastWeekQuality = 'estimated'
            }
          }
          weekPct = thisWeek
          if (thisWeek !== null || lastWeek !== null) {
            weekSplit = { thisWeek, lastWeek, resetAt: iso(resetAt) }
          }
        } else {
          const ratio = ratioForWeek(week)
          if (ratio !== null) {
            weekPct = spend.spentUSD * ratio
            weekQuality = 'estimated'
          }
        }
      }
    }

    // Full session value.
    let fullSessionUSD: number | undefined
    let fullSessionQuality: Quality = 'unknown'
    let ranOut: SessionOut['ranOut']
    if (ranOutEvent) {
      const toHit = spendIn(calls, window.start, ranOutEvent.at + 1).spentUSD
      const approximate = slotStraddles(ctx.slots, ranOutEvent.at)
      ranOut = { limit: 'five_hour', at: iso(ranOutEvent.at), spentUSD: toHit, ...(approximate ? { approximate } : {}) }
      fullSessionUSD = toHit
      fullSessionQuality = approximate ? 'estimated' : 'exact'
    } else {
      if (weekRanOut) {
        const approximate = slotStraddles(ctx.slots, weekRanOut.at)
        ranOut = { limit: 'seven_day', at: iso(weekRanOut.at), spentUSD: spendIn(calls, window.start, weekRanOut.at + 1).spentUSD, ...(approximate ? { approximate } : {}) }
      }
      if (fiveHourPct !== null && fiveHourPct >= MIN_FIVE_HOUR_PCT_FOR_VALUE && peakFiveAt !== null) {
        const measuredSpent = spendIn(calls, window.start, Math.min(peakFiveAt + 1, Math.min(window.end, now))).spentUSD
        if (measuredSpent > 0) {
          fullSessionUSD = measuredSpent / fiveHourPct * 100
          fullSessionQuality = 'estimated'
        }
      }
    }
    const deviceNotes = notesFor(ctx, window.start, window.end, running)
    const spentLowerBound = deviceNotes.some(n => n.kind !== 'other_account')
    // Missing spend makes every value divided from it too low.
    if (spentLowerBound && fullSessionUSD !== undefined) fullSessionQuality = 'lowerBound'
    const devices = deviceSplit(spend, ctx.localName)

    const outsideThisMac = fiveHourPct !== null && fiveHourPct >= 1 && spend.spentUSD < OUTSIDE_THIS_MAC_USD
    const hours = slices(
      calls,
      sessionReadings.map(r => ({ at: r.at, pct: r.fiveHour!.pct })),
      window.start,
      window.end,
      HOUR_MS,
      now,
      ranOutEvent?.at ?? null,
    ).map(h => ({ start: iso(h.start), end: iso(h.end), spentUSD: h.spentUSD, tokens: h.tokens, fiveHourPct: h.pct, ...peerPart(h.peerSpentUSD) }))
    const midnight = nextLocalMidnight(window.start)
    const afterMidnight = midnight < window.end && midnight <= now
      ? { at: iso(midnight), spentUSD: spendIn(calls, midnight, window.end).spentUSD }
      : undefined

    const out: SessionOut = {
      id: iso(window.key),
      start: iso(window.start),
      end: iso(window.end),
      startInferred: window.inferred,
      running,
      spentUSD: spend.spentUSD,
      tokens: spend.tokens,
      fiveHourPct,
      fiveHourQuality,
      weekPct: weekPct === null ? null : round1(weekPct),
      weekQuality,
      ...(weekSplit ? { weekSplit } : {}),
      ...(weekFrom !== undefined ? { weekFrom, weekTo } : {}),
      ...(fullSessionUSD !== undefined ? { fullSessionUSD } : {}),
      fullSessionQuality,
      ...(ranOut ? { ranOut } : {}),
      outsideThisMac,
      unpricedModels: [...spend.unpriced].sort(),
      chats: chatsIn(calls, prompts, window.start, window.end),
      models: modelsIn(calls, window.start, window.end),
      hours,
      ...(afterMidnight ? { afterMidnight } : {}),
      ...(devices ? { devices } : {}),
      ...(deviceNotes.length > 0 ? { deviceNotes } : {}),
      ...(spentLowerBound ? { spentLowerBound } : {}),
    }
    const gap = gapFor(gaps, window, sessionReadings.length > 0, fiveHourQuality, weekQuality)
    if (gap) out.gap = gap
    const plan = planAt(readings, window.end)
    calcs.push({ out, window, plan, weekBracketed, firstCallAt: spend.first, ...(splitLastWeekQuality ? { splitLastWeekQuality } : {}) })
  }

  // The rate: week points per 5-hour point over recent, well-measured
  // sessions in the current or previous week, restarting on a plan change.
  const currentWeekIndex = weeks.findIndex(w => w.start <= now && now < w.end)
  const eligibleWeeks = new Set(currentWeekIndex >= 0 ? [currentWeekIndex, currentWeekIndex - 1] : [])
  const currentPlan = readings.length > 0 ? readings[readings.length - 1]!.plan : undefined
  const restartedAt = planRestart(readings)
  const qualifying = calcs
    .filter(c => !c.out.running)
    .filter(c => c.weekBracketed)
    .filter(c => c.out.fiveHourPct !== null && c.out.fiveHourPct >= RATE_MIN_FIVE_HOUR_PCT)
    .filter(c => c.out.fiveHourQuality === 'measured' || c.out.fiveHourQuality === 'exact')
    .filter(c => {
      const w = weekAt(weeks, c.window.start)
      return w !== undefined && eligibleWeeks.has(weeks.indexOf(w))
    })
    .filter(c => restartedAt === null || (c.firstCallAt ?? c.window.start) >= restartedAt)
    .filter(c => currentPlan === undefined || c.plan === undefined || c.plan === currentPlan)
    .sort((a, b) => b.window.end - a.window.end)
    .slice(0, RATE_MAX_SESSIONS)
  const basis = qualifying.length
  const sumWeek = qualifying.reduce((s, c) => s + (c.out.weekPct ?? 0), 0)
  const sumFive = qualifying.reduce((s, c) => s + (c.out.fiveHourPct ?? 0), 0)
  const rate = basis >= RATE_MIN_SESSIONS && sumFive > 0 && sumWeek > 0 ? sumWeek / sumFive : null

  const currentSession = calcs.find(c => c.out.running)?.out ?? null
  const currentWeek = currentWeekIndex >= 0 ? weekOuts[currentWeekIndex]! : null
  const weekUsed = currentWeek?.usedPct ?? null

  let sessionsLeft: number | null = null
  if (rate !== null && weekUsed !== null) sessionsLeft = Math.max(0, Math.floor((100 - weekUsed) / (100 * rate)))

  let runsOutFirstAtSessionPct: number | null = null
  if (rate !== null && weekUsed !== null && currentSession && currentSession.fiveHourPct !== null) {
    const at = currentSession.fiveHourPct + (100 - weekUsed) / rate
    if (at < 100) runsOutFirstAtSessionPct = Math.max(currentSession.fiveHourPct, Math.round(at))
  }

  // Each week's sessions, as blocks of that week. A session the week reset
  // inside belongs to both weeks, with its part of each.
  weeks.forEach((w, i) => {
    weekOuts[i]!.sessions = calcs.flatMap((c): WeekSession[] => {
      if (c.window.end <= w.start || c.window.start >= w.end) return []
      const split = c.out.weekSplit
      let pct: number | null
      let quality: Quality
      if (split) {
        const afterReset = w.start >= Date.parse(split.resetAt)
        pct = afterReset ? split.thisWeek : split.lastWeek
        quality = pct === null ? 'unknown' : (afterReset ? c.out.weekQuality : (c.splitLastWeekQuality ?? c.out.weekQuality))
      } else {
        if (weekAt(weeks, c.firstCallAt ?? c.window.start) !== w) return []
        pct = c.out.weekPct
        quality = pct === null ? 'unknown' : c.out.weekQuality
      }
      return [{
        id: c.out.id,
        start: c.out.start,
        end: c.out.end,
        running: c.out.running,
        spentUSD: c.out.spentUSD,
        weekPct: pct,
        weekQuality: quality,
      }]
    })
  })
  if (currentWeekIndex > 0) {
    const same = previousAtSamePoint(weeks[currentWeekIndex]!, weeks[currentWeekIndex - 1]!, readings, events, calls, callTimes, ctx)
    if (same) weekOuts[currentWeekIndex]!.previousAtSamePoint = same
  }

  const listFrom = now - SESSION_LIST_MS
  const sessions = calcs
    .filter(c => c.out.running || (c.window.end > listFrom && c.window.start <= now))
    .map(c => c.out)
    .reverse()

  const weekEntries: Array<{ w: WeekWindow; out: WeekOut }> = []
  for (let i = currentWeekIndex >= 0 ? currentWeekIndex : weeks.length - 1; i >= 0 && weekEntries.length < WEEK_LIST_COUNT; i--) {
    const w = weeks[i]!
    if (w.start > now) continue
    weekEntries.push({ w, out: weekOuts[i]! })
  }
  const weekList = weekEntries.map(e => e.out)

  const weekPlan = (w: WeekWindow): string | undefined => {
    let plan: string | undefined
    for (const r of readings) {
      if (r.at >= w.end) break
      if (r.at >= w.start && r.sevenDay && windowKey(r.sevenDay.resetsAt, step) === w.key && r.plan) {
        plan = r.plan
      }
    }
    return plan
  }

  const fullWeeks = weekEntries
    .filter(e => !e.out.running && e.out.fullWeekUSD !== undefined)
    .filter(e => restartedAt === null || e.w.end > restartedAt)
    .filter(e => {
      if (currentPlan === undefined) return true
      const plan = weekPlan(e.w)
      return plan === undefined || plan === currentPlan
    })
    .map(e => e.out)
  const fullWeekAverage = {
    usd: fullWeeks.length > 0 ? fullWeeks.reduce((s, w) => s + w.fullWeekUSD!, 0) / fullWeeks.length : null,
    basis: fullWeeks.length,
  }

  const lastReading = readings.filter(r => !r.imported).at(-1) ?? readings.at(-1)
  return {
    generatedAt: iso(now),
    plan: currentPlan ?? null,
    readingsThrough: lastReading ? iso(lastReading.at) : null,
    current: { session: currentSession, week: currentWeek },
    rate: {
      weekPerSessionPoint: rate === null ? null : Math.round(rate * 10000) / 10000,
      basis,
      restartedAt: restartedAt === null ? null : iso(restartedAt),
    },
    sessionsLeft,
    runsOutFirstAtSessionPct,
    fullWeekAverage,
    sessions,
    weeks: weekList,
    gaps: gaps.filter(g => Date.parse(g.to) >= now - (WEEK_LIST_COUNT + 1) * WEEK_MS),
    devices: peers.map(p => ({
      id: p.id,
      name: p.name,
      status: p.status,
      through: p.through === null ? null : iso(p.through),
      lastCallAt: p.lastCallAt === null ? null : iso(p.lastCallAt),
      lastSyncedAt: p.lastSyncedAt === null ? null : iso(p.lastSyncedAt),
    })),
  }
}

// ---------------------------------------------------------------------------
// Paired devices
// ---------------------------------------------------------------------------

/// A slot's call times kept inside the slot, whatever the device sent.
function clampSlot(slot: LimitSlot): LimitSlot {
  const start = floorToStep(slot.at)
  const last = start + TEN_MINUTES_MS - 1
  const firstAt = Math.min(Math.max(slot.firstAt, start), last)
  const lastAt = Math.min(Math.max(slot.lastAt, firstAt), last)
  return { ...slot, at: start, firstAt, lastAt }
}

/// A device's slots as calls: the slot's spend at its first call, and a
/// call with no spend at its last, so the window math sees when the device
/// started and stopped. Windows start on 10-minute marks, so both stay in
/// the slot's session and week.
function peerCalls(peer: PeerLimitData): LimitCall[] {
  const device = { id: peer.id, name: peer.name }
  const chatId = `device:${peer.id}`
  return peer.slots.map(clampSlot).flatMap(slot => {
    const base = { model: slot.model, modelName: slot.modelName ?? slot.model, chatId, chatTitle: peer.name, device }
    const first: LimitCall = { ...base, at: slot.firstAt, costUSD: Math.max(0, slot.costUSD), tokens: slot.tokens, unpriced: slot.unpriced }
    if (slot.lastAt <= slot.firstAt) return [first]
    return [first, { ...base, at: slot.lastAt, costUSD: 0, tokens: zeroTokens(), unpriced: false }]
  })
}

/// Whether a device's slot spent both before and after `at`: its spend up to
/// that second is then not known.
function slotStraddles(slots: LimitSlot[], at: number): boolean {
  return slots.some(slot => slot.firstAt <= at && slot.lastAt > at)
}

function deviceSplit(spend: Spend, localName: string): DeviceSpend[] | undefined {
  const peers = [...spend.byDevice.entries()].filter(([, d]) => d.spentUSD > 0)
  if (peers.length === 0) return undefined
  return [
    { id: 'local', name: localName, local: true, spentUSD: spend.localSpentUSD },
    ...peers
      .map(([id, d]) => ({ id, name: d.name, local: false, spentUSD: d.spentUSD }))
      .sort((a, b) => b.spentUSD - a.spentUSD || a.name.localeCompare(b.name)),
  ]
}

/// The paired devices whose spend in [start, end) is missing, from the day
/// they were paired. A device on another account is named on the running
/// window only: nothing is missing, it just is not counted.
function notesFor(ctx: PeerContext, start: number, end: number, running: boolean): DeviceNote[] {
  const notes: DeviceNote[] = []
  for (const p of ctx.peers) {
    if (end <= p.addedAt || start > ctx.now) continue
    if (p.status === 'other_account') {
      if (running) notes.push({ id: p.id, name: p.name, kind: 'other_account' })
      continue
    }
    const due = Math.min(end, ctx.now) - DEVICE_STALE_MS
    if (p.through !== null && p.through >= due) continue
    const kind: DeviceNote['kind'] = p.status === 'unsupported' || p.status === 'unauthorized'
      ? p.status
      : p.through === null ? 'unreachable' : 'stale'
    notes.push({ id: p.id, name: p.name, kind, ...(p.through !== null ? { through: iso(p.through) } : {}) })
  }
  return notes
}

function peerPart(peerSpentUSD: number): { peerSpentUSD?: number } {
  return peerSpentUSD > 0 ? { peerSpentUSD } : {}
}

/// Pair a week's measured percent with the spend that actually produced it,
/// excluding unmeasured calls after the reading and (when a window's start was
/// clipped to a non-empty first reading) any baseline usage present at start.
function weekMeasuredSample(
  w: WeekWindow,
  inWeek: LimitReading[],
  calls: LimitCall[],
  to: number,
): { peak: LimitReading; spentUSD: number; pct: number } | null {
  if (inWeek.length === 0) return null
  // Latest reading at the week's highest percent: immune to trailing downward
  // blips while avoiding downward rounding-bin bias on whole-percent plateaus.
  let peak = inWeek[0]!
  for (const r of inWeek) {
    if (r.sevenDay!.pct >= peak.sevenDay!.pct) peak = r
  }
  const peakCutoff = Math.min(peak.at + 1, to)
  const first = inWeek[0]!
  if (w.startTruncated && first.at === w.start && first.sevenDay!.pct > 0) {
    const deltaPct = peak.sevenDay!.pct - first.sevenDay!.pct
    const deltaStart = Math.min(first.at + 1, peakCutoff)
    const spentUSD = spendIn(calls, deltaStart, peakCutoff).spentUSD
    return { peak, spentUSD, pct: deltaPct }
  }
  const spentUSD = spendIn(calls, w.start, peakCutoff).spentUSD
  return { peak, spentUSD, pct: peak.sevenDay!.pct }
}

function computeWeek(w: WeekWindow, readings: LimitReading[], events: LimitEvent[], calls: LimitCall[], ctx: PeerContext): WeekOut {
  const now = ctx.now
  const running = w.start <= now && now < w.end
  const to = Math.min(w.end, now)
  const spend = spendIn(calls, w.start, to)
  const ranOut = events.find(e => e.limit === 'seven_day' && e.at >= w.start && e.at < w.end)
  const inWeek = readings.filter(r => r.sevenDay && windowKey(r.sevenDay.resetsAt, ctx.step) === w.key && r.at >= w.start && r.at < w.end)

  let usedPct: number | null = null
  let usedQuality: Quality = 'unknown'
  let fullWeekUSD: number | undefined
  let fullWeekQuality: Quality = 'unknown'
  if (ranOut) {
    usedPct = 100
    usedQuality = 'exact'
    const first = inWeek[0]
    if (w.startTruncated && first && first.at === w.start && first.sevenDay!.pct > 0) {
      const deltaPct = 100 - first.sevenDay!.pct
      const deltaSpend = spendIn(calls, Math.min(first.at + 1, ranOut.at + 1), ranOut.at + 1).spentUSD
      if (deltaPct >= MIN_WEEK_PCT_FOR_VALUE && deltaSpend > 0) {
        fullWeekUSD = deltaSpend / deltaPct * 100
        fullWeekQuality = 'estimated'
      }
    } else {
      fullWeekUSD = spendIn(calls, w.start, ranOut.at + 1).spentUSD
      fullWeekQuality = slotStraddles(ctx.slots, ranOut.at) ? 'estimated' : 'exact'
    }
  } else if (inWeek.length > 0) {
    const sample = weekMeasuredSample(w, inWeek, calls, to)!
    usedPct = sample.peak.sevenDay!.pct
    const last = inWeek[inWeek.length - 1]!
    usedQuality = spend.last === null || last.at >= spend.last ? 'measured' : 'lowerBound'
    if (sample.pct >= MIN_WEEK_PCT_FOR_VALUE && sample.spentUSD > 0) {
      fullWeekUSD = sample.spentUSD / sample.pct * 100
      fullWeekQuality = 'estimated'
    }
  }
  const days = slices(
    calls,
    inWeek.map(r => ({ at: r.at, pct: r.sevenDay!.pct })),
    w.start,
    w.end,
    DAY_MS,
    now,
    ranOut?.at ?? null,
  ).map(d => ({ start: iso(d.start), end: iso(d.end), spentUSD: d.spentUSD, tokens: d.tokens, usedPct: d.pct, ...peerPart(d.peerSpentUSD) }))
  const deviceNotes = notesFor(ctx, w.start, w.end, running)
  const spentLowerBound = deviceNotes.some(n => n.kind !== 'other_account')
  if (spentLowerBound && fullWeekUSD !== undefined) fullWeekQuality = 'lowerBound'
  const devices = deviceSplit(spend, ctx.localName)
  return {
    start: iso(w.start),
    end: iso(w.end),
    endReason: running ? 'running' : w.endReason,
    startInferred: w.startInferred,
    running,
    spentUSD: spend.spentUSD,
    tokens: spend.tokens,
    usedPct,
    usedQuality,
    ...(fullWeekUSD !== undefined ? { fullWeekUSD } : {}),
    fullWeekQuality,
    ...(ranOut ? { ranOutAt: iso(ranOut.at) } : {}),
    unpricedModels: [...spend.unpriced].sort(),
    models: modelsIn(calls, w.start, to),
    days,
    sessions: [],
    ...(devices ? { devices } : {}),
    ...(deviceNotes.length > 0 ? { deviceNotes } : {}),
    ...(spentLowerBound ? { spentLowerBound } : {}),
  }
}

/// The previous week as it stood the same time into it as `now` is into the
/// current one. Skipped when the previous week was cut short before that point.
function previousAtSamePoint(
  current: WeekWindow,
  previous: WeekWindow,
  readings: LimitReading[],
  events: LimitEvent[],
  calls: LimitCall[],
  callTimes: number[],
  ctx: PeerContext,
): WeekOut['previousAtSamePoint'] {
  const at = previous.start + (ctx.now - current.start)
  if (at >= previous.end) return undefined
  const spend = spendIn(calls, previous.start, at + 1)
  const spentUSD = spend.spentUSD
  const devices = deviceSplit(spend, ctx.localName)
  const split = devices ? { devices } : {}
  const ranOut = events.find(e => e.limit === 'seven_day' && e.at >= previous.start && e.at <= at)
  if (ranOut) return { at: iso(at), spentUSD, usedPct: 100, usedQuality: 'exact', ...split }
  const inWeek = readings.filter(r => r.sevenDay && windowKey(r.sevenDay.resetsAt, ctx.step) === previous.key && r.at >= previous.start && r.at <= at)
  if (inWeek.length === 0) return { at: iso(at), spentUSD, usedPct: null, usedQuality: 'unknown', ...split }
  const last = inWeek[inWeek.length - 1]!
  const lastCall = prevBefore(callTimes, at + 1)
  return {
    ...split,
    at: iso(at),
    spentUSD,
    usedPct: Math.max(...inWeek.map(r => r.sevenDay!.pct)),
    usedQuality: lastCall === null || lastCall < previous.start || last.at >= lastCall ? 'measured' : 'lowerBound',
  }
}

/// Later refusals in the same window are retries against a limit already hit.
export function firstEventPerWindow(events: LimitEvent[], step = TEN_MINUTES_MS): LimitEvent[] {
  const first = new Map<string, LimitEvent>()
  for (const e of events) {
    const key = `${e.limit}|${windowKey(e.resetsAt, step)}`
    const existing = first.get(key)
    if (!existing || e.at < existing.at) first.set(key, e)
  }
  return [...first.values()].sort((a, b) => a.at - b.at)
}

/// Consecutive failed checks with no success between them, as one range.
export function buildGaps(failures: FailedCheck[], readings: LimitReading[]): Gap[] {
  const successes = readings.filter(r => !r.imported).map(r => r.at).sort((a, b) => a - b)
  const sorted = [...failures].sort((a, b) => a.at - b.at)
  const gaps: Array<{ from: number; to: number; reasons: Map<string, number> }> = []
  for (const f of sorted) {
    const current = gaps[gaps.length - 1]
    const successBetween = current ? successes.some(s => s > current.to && s < f.at) : true
    if (!current || successBetween) {
      gaps.push({ from: f.at, to: f.at, reasons: new Map([[f.reason, 1]]) })
    } else {
      current.to = f.at
      current.reasons.set(f.reason, (current.reasons.get(f.reason) ?? 0) + 1)
    }
  }
  return gaps.map(g => ({
    from: iso(g.from),
    to: iso(g.to),
    reason: [...g.reasons.entries()].sort((a, b) => b[1] - a[1])[0]![0],
  }))
}

function gapFor(gaps: Gap[], window: SessionWindow, hasReadings: boolean, fiveHourQuality: Quality, weekQuality: Quality): Gap | undefined {
  if (hasReadings && fiveHourQuality === 'measured' && weekQuality === 'measured') return undefined
  return gaps.find(g => Date.parse(g.from) < window.end && Date.parse(g.to) >= window.start)
}

function planAt(readings: LimitReading[], at: number): string | undefined {
  let plan: string | undefined
  for (const r of readings) {
    if (r.at > at) break
    if (r.plan) plan = r.plan
  }
  return plan
}

/// The time of the most recent plan tier change, or null if none is recorded.
function planRestart(readings: LimitReading[]): number | null {
  let previous: string | undefined
  let restartedAt: number | null = null
  for (const r of readings) {
    if (!r.plan) continue
    if (previous !== undefined && r.plan !== previous) restartedAt = r.at
    previous = r.plan
  }
  return restartedAt
}

function lastReadingAtOrBefore(obs: SevenDayObs[], at: number): SevenDayObs | undefined {
  let found: SevenDayObs | undefined
  for (const o of obs) {
    if (o.at > at) break
    found = o
  }
  return found
}

function firstReadingAtOrAfter(obs: SevenDayObs[], at: number): SevenDayObs | undefined {
  return obs.find(o => o.at >= at)
}

/// First index whose value is greater than `at` (`strict`) or at least `at`.
function searchTimes(sorted: number[], at: number, strict: boolean): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (strict ? sorted[mid]! <= at : sorted[mid]! < at) lo = mid + 1
    else hi = mid
  }
  return lo
}

function nextAfter(sorted: number[], at: number): number | null {
  return sorted[searchTimes(sorted, at, true)] ?? null
}

function prevBefore(sorted: number[], at: number): number | null {
  const i = searchTimes(sorted, at, false)
  return i > 0 ? sorted[i - 1]! : null
}

function weekBoundaryBetween(weeks: WeekWindow[], from: number, to: number): number | null {
  for (const w of weeks) if (w.end > from && w.end <= to) return w.end
  return null
}

function lastWeekBoundaryBetween(weeks: WeekWindow[], from: number, to: number): number | null {
  let found: number | null = null
  for (const w of weeks) if (w.end > from && w.end <= to) found = w.end
  return found
}

/// The first local midnight after `ms`, in the process's time zone (which
/// `--timezone` sets).
function nextLocalMidnight(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}
