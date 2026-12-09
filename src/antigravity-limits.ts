// `codeburn limits --provider antigravity`: Antigravity 5-hour sessions and
// weeks at API prices, one report per quota group.
//
// Antigravity meters its models in groups ("Gemini Models", "Claude and GPT
// models"); the models of a group share a 5-hour and a weekly limit. The menu
// bar logs every quota check to `antigravity-limit-readings.jsonl`; this module
// turns those readings and the locally priced Antigravity calls into the same
// sessions-and-weeks report `codeburn limits` gives for Claude, once per group.
// No network calls. See docs/design/antigravity-session-usage.md.

import { readFile } from 'fs/promises'
import { join } from 'path'

import {
  ANTIGRAVITY_LEGACY_ACCOUNT_ID,
  buildAntigravityAttributionIndex,
  emptyAntigravityAccountsFile,
  hasTrackedAntigravityAccounts,
  readAntigravityAccounts,
  readAntigravityTimeline,
  resolveAntigravityAccountRoster,
  type AntigravityAccountsFile,
  type AntigravityTimelineEntry,
} from './antigravity-accounts.js'
import { getCodeburnCacheDir } from './cache-dir.js'
import { collectLimitCalls, collectLimitPrompts } from './claude-limit-sources.js'
import {
  computeClaudeLimits,
  FIVE_HOURS_MS,
  MINUTE_MS,
  WEEK_LIST_COUNT,
  WEEK_MS,
  type FailedCheck,
  type LimitCall,
  type LimitPrompt,
  type LimitReading,
  type LimitsOutput,
  type WindowReading,
} from './claude-limits.js'
import { parseAllSessions } from './parser.js'
import type { ProjectSummary } from './types.js'

export const ANTIGRAVITY_READING_LOG_FILE = 'antigravity-limit-readings.jsonl'

/// Enough history for the current week, the three before it, and the week
/// before those (the per-session estimates fall back to it).
export const ANTIGRAVITY_LOOKBACK_MS = (WEEK_LIST_COUNT + 1) * WEEK_MS + 24 * 60 * 60 * 1000

/// Antigravity starts a window on the first message, to the second, and
/// reports its reset 0–2 s after that message's timestamp (measured
/// 2026-11-27: a weekly reset at 15:04:49 for a first call at 15:04:48.97, a
/// 5-hour reset at 02:02:39 for one at 21:02:37.6). Windows are keyed to the
/// minute and moved one minute earlier, so the call that opened a window
/// always falls inside it.
const STEP_MS = MINUTE_MS
const RESET_LEAD_MS = MINUTE_MS
/// Antigravity's server occasionally jitters a live window's reset timestamp
/// by a few seconds (measured 2026-12-01..03: 2–3 s). With 1-minute keys, a
/// nudge across `:30` would split one window in two; snap readings within this
/// tolerance to the first reset seen for that window.
const RESET_JITTER_MS = 30 * 1000

/// An unused bucket reads full with a reset that keeps sliding to "now + the
/// window"; such a reading names a window nobody started.
const IDLE_PCT = 0.5
const IDLE_SLIDE_SLACK_MS = 3 * MINUTE_MS

export type GroupReading = {
  id: string
  name: string
  models: string[]
  fiveHour?: WindowReading
  sevenDay?: WindowReading
}

export type AntigravityReading = {
  at: number
  plan?: string
  account?: string
  groups: GroupReading[]
}

export type AntigravityFailedCheck = FailedCheck & {
  account?: string
}

export type AntigravityGroupOut = {
  id: string
  name: string
  /// Display names of the group's models, from the latest reading.
  models: string[]
  report: LimitsOutput
}

export type AntigravityAccountSummary = {
  id: string
  email?: string
  label?: string
  plan: string | null
  lastSeenAt: string | null
  active: boolean
  isLegacy?: boolean
  hasReadings: boolean
  hasCalls: boolean
}

export type AntigravityLimitsOutput = {
  generatedAt: string
  plan: string | null
  readingsThrough: string | null
  groups: AntigravityGroupOut[]
  accountId?: string | null
  activeAccountId?: string | null
  accounts?: AntigravityAccountSummary[]
}

// ---------------------------------------------------------------------------
// Reading log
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

/// A bucket reading, or undefined when it has no reset time or reads idle.
function bucket(value: unknown, at: number, windowMs: number): WindowReading | undefined {
  if (!value || typeof value !== 'object') return undefined
  const row = value as Record<string, unknown>
  const pct = num(row['pct'])
  const resetsAt = time(row['resetsAt'])
  if (pct === undefined || resetsAt === undefined) return undefined
  if (pct < IDLE_PCT && resetsAt - at >= windowMs - IDLE_SLIDE_SLACK_MS) return undefined
  return { pct, resetsAt }
}

/// One log line, or null for anything malformed (a torn final line included).
export function parseAntigravityReadingLine(line: string): { reading?: AntigravityReading; failure?: AntigravityFailedCheck } | null {
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return null
  }
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const at = time(r['at'])
  if (at === undefined) return null
  const rawAccount = typeof r['account'] === 'string' ? r['account'].trim() : ''
  const account = rawAccount && rawAccount !== ANTIGRAVITY_LEGACY_ACCOUNT_ID ? rawAccount : undefined
  if (r['ok'] === false) {
    const reason = typeof r['reason'] === 'string' ? r['reason'] : 'network'
    return { failure: { at, reason, ...(account ? { account } : {}) } }
  }
  if (r['ok'] !== true || !Array.isArray(r['groups'])) return null
  const groups: GroupReading[] = []
  for (const raw of r['groups'] as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const g = raw as Record<string, unknown>
    const id = typeof g['id'] === 'string' && g['id'] ? g['id'] : undefined
    if (!id) continue
    const fiveHour = bucket(g['five_hour'], at, FIVE_HOURS_MS)
    const sevenDay = bucket(g['seven_day'], at, WEEK_MS)
    groups.push({
      id,
      name: typeof g['name'] === 'string' && g['name'] ? g['name'] : id,
      models: Array.isArray(g['models']) ? (g['models'] as unknown[]).filter((m): m is string => typeof m === 'string') : [],
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
    })
  }
  return {
    reading: {
      at,
      ...(typeof r['plan'] === 'string' && r['plan'] ? { plan: r['plan'] } : {}),
      ...(account ? { account } : {}),
      groups,
    },
  }
}

export async function readAntigravityReadingLog(
  path = join(getCodeburnCacheDir(), ANTIGRAVITY_READING_LOG_FILE),
): Promise<{ readings: AntigravityReading[]; failures: AntigravityFailedCheck[] }> {
  let text: string
  try {
    text = await readFile(path, 'utf-8')
  } catch {
    return { readings: [], failures: [] }
  }
  const readings: AntigravityReading[] = []
  const failures: AntigravityFailedCheck[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const parsed = parseAntigravityReadingLine(line)
    if (parsed?.reading) readings.push(parsed.reading)
    if (parsed?.failure) failures.push(parsed.failure)
  }
  return { readings, failures }
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

type Family = 'gemini' | 'claude' | 'gpt' | 'other'

export function modelFamily(model: string): Family {
  const m = model.toLowerCase()
  if (m.includes('gemini')) return 'gemini'
  if (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) return 'claude'
  if (m.includes('gpt')) return 'gpt'
  return 'other'
}

type GroupInfo = { id: string; name: string; models: string[] }

/// The families a group meters: from its model list, else from its id/name.
function groupFamilies(group: GroupInfo): Set<Family> {
  const families = new Set<Family>(group.models.map(modelFamily).filter(f => f !== 'other'))
  if (families.size === 0) {
    const label = `${group.id} ${group.name}`.toLowerCase()
    for (const f of ['gemini', 'claude', 'gpt'] as const) if (label.includes(f)) families.add(f)
  }
  return families
}

/// The group whose limits a model spends: the one that lists its family;
/// failing that, a model that is not Gemini goes to the group that is not
/// Gemini's ("Claude and GPT models", id `3p`).
export function groupForModel(model: string, groups: GroupInfo[]): string | undefined {
  const family = modelFamily(model)
  const listed = groups.find(g => groupFamilies(g).has(family))
  if (listed) return listed.id
  if (family === 'gemini') return groups.find(g => g.id === 'gemini')?.id
  return groups.find(g => !groupFamilies(g).has('gemini'))?.id
}

/// The groups as the newest reading names them. Before any reading, the two
/// groups Antigravity has today, so spend still shows per inferred session.
function knownGroups(readings: AntigravityReading[]): GroupInfo[] {
  const byId = new Map<string, GroupInfo>()
  for (const r of readings) {
    for (const g of r.groups) byId.set(g.id, { id: g.id, name: g.name, models: g.models.length > 0 ? g.models : byId.get(g.id)?.models ?? [] })
  }
  if (byId.size > 0) return [...byId.values()]
  return [
    { id: 'gemini', name: 'Gemini Models', models: [] },
    { id: '3p', name: 'Claude and GPT models', models: [] },
  ]
}

function stabilizeAndShift(reading: WindowReading | undefined, anchors: number[]): WindowReading | undefined {
  if (!reading) return undefined
  const match = anchors.find(a => Math.abs(reading.resetsAt - a) <= RESET_JITTER_MS)
  const resetsAt = match ?? reading.resetsAt
  if (match === undefined) anchors.push(resetsAt)
  return { pct: reading.pct, resetsAt: resetsAt - RESET_LEAD_MS }
}

/// One group's readings in the shape the Claude math takes.
function groupReadings(readings: AntigravityReading[], id: string): LimitReading[] {
  const out: LimitReading[] = []
  const fiveHourAnchors: number[] = []
  const sevenDayAnchors: number[] = []
  for (const r of readings) {
    const g = r.groups.find(x => x.id === id)
    if (!g) continue
    const fiveHour = stabilizeAndShift(g.fiveHour, fiveHourAnchors)
    const sevenDay = stabilizeAndShift(g.sevenDay, sevenDayAnchors)
    out.push({
      at: r.at,
      ...(r.plan ? { plan: r.plan } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
    })
  }
  return out
}

export type AntigravityLimitsInput = {
  now: number
  readings: AntigravityReading[]
  failures: AntigravityFailedCheck[]
  calls: LimitCall[]
  prompts?: LimitPrompt[]
  /// Optional multi-account registry and timeline. Multi-account mode also
  /// activates automatically if any reading carries `account`.
  accountsFile?: AntigravityAccountsFile
  timeline?: AntigravityTimelineEntry[]
  /// Explicit account selection (`--account <id>`), or `"legacy"`.
  accountId?: string
  /// Full (un-windowed) readings used for attribution & account discovery when
  /// `readings` has already been filtered to the lookback window.
  allReadings?: AntigravityReading[]
}

function computeSingleAccountAntigravityLimits(
  now: number,
  rawReadings: AntigravityReading[],
  failures: FailedCheck[],
  rawCalls: LimitCall[],
  prompts: LimitPrompt[],
  fallbackPlan: string | null = null,
): AntigravityLimitsOutput {
  const readings = [...rawReadings].sort((a, b) => a.at - b.at)
  const groups = knownGroups(readings)
  const callsByGroup = new Map<string, LimitCall[]>()
  for (const call of rawCalls) {
    const id = groupForModel(call.model, groups)
    if (!id) continue
    const list = callsByGroup.get(id) ?? []
    list.push(call)
    callsByGroup.set(id, list)
  }
  const out: AntigravityGroupOut[] = groups.map(g => {
    const calls = callsByGroup.get(g.id) ?? []
    const chats = new Set(calls.map(c => c.chatId))
    return {
      id: g.id,
      name: g.name,
      models: g.models,
      report: computeClaudeLimits({
        now,
        readings: groupReadings(readings, g.id),
        failures,
        events: [],
        calls,
        prompts: prompts.filter(p => chats.has(p.chatId)),
        windowStepMs: STEP_MS,
      }),
    }
  })
  const plan = [...readings].reverse().find(r => r.plan)?.plan ?? fallbackPlan
  const last = readings.at(-1)
  return {
    generatedAt: new Date(now).toISOString(),
    plan,
    readingsThrough: last ? new Date(last.at).toISOString() : null,
    groups: out,
  }
}

function accountBucketOf(account: string | undefined): string {
  const trimmed = account?.trim()
  return trimmed && trimmed !== ANTIGRAVITY_LEGACY_ACCOUNT_ID ? trimmed : ANTIGRAVITY_LEGACY_ACCOUNT_ID
}

export function computeAntigravityLimits(input: AntigravityLimitsInput): AntigravityLimitsOutput {
  const accountsFile = input.accountsFile ?? emptyAntigravityAccountsFile()
  const timeline = input.timeline ?? []
  const attributionReadings = input.allReadings ?? input.readings
  const prompts = input.prompts ?? []
  const requestedAccountId = input.accountId?.trim() || undefined

  if (!hasTrackedAntigravityAccounts(accountsFile, timeline, attributionReadings)) {
    if (!requestedAccountId || requestedAccountId === ANTIGRAVITY_LEGACY_ACCOUNT_ID) {
      return computeSingleAccountAntigravityLimits(
        input.now,
        input.readings,
        input.failures,
        input.calls,
        prompts,
      )
    }
    const empty = computeSingleAccountAntigravityLimits(input.now, [], [], [], [])
    return {
      ...empty,
      accountId: requestedAccountId,
      activeAccountId: null,
      accounts: [],
    }
  }

  const { attributeCall } = buildAntigravityAttributionIndex({
    timeline,
    readings: attributionReadings,
  })

  const readingsByAccount = new Map<string, AntigravityReading[]>()
  for (const r of [...input.readings].sort((a, b) => a.at - b.at)) {
    const id = accountBucketOf(r.account)
    const list = readingsByAccount.get(id) ?? []
    list.push(r)
    readingsByAccount.set(id, list)
  }

  const failuresByAccount = new Map<string, FailedCheck[]>()
  for (const f of input.failures) {
    const tagged = f.account?.trim()
    const id = tagged && tagged !== ANTIGRAVITY_LEGACY_ACCOUNT_ID
      ? tagged
      : attributeCall({ at: f.at })
    const list = failuresByAccount.get(id) ?? []
    list.push(f)
    failuresByAccount.set(id, list)
  }

  const callsByAccount = new Map<string, LimitCall[]>()
  const chatAccounts = new Map<string, Set<string>>()
  for (const call of input.calls) {
    const id = attributeCall({ at: call.at, cascadeId: call.chatId })
    const list = callsByAccount.get(id) ?? []
    list.push(call)
    callsByAccount.set(id, list)
    let accs = chatAccounts.get(call.chatId)
    if (!accs) {
      accs = new Set()
      chatAccounts.set(call.chatId, accs)
    }
    accs.add(id)
  }

  const roster = resolveAntigravityAccountRoster({
    accountsFile,
    timeline,
    readings: attributionReadings,
  })

  const accounts: AntigravityAccountSummary[] = roster.accounts.map(acc => ({
    id: acc.id,
    ...(acc.email ? { email: acc.email } : {}),
    ...(acc.label ? { label: acc.label } : {}),
    plan: acc.plan,
    lastSeenAt: acc.lastSeenAt,
    active: acc.active,
    hasReadings: (readingsByAccount.get(acc.id)?.length ?? 0) > 0,
    hasCalls: (callsByAccount.get(acc.id)?.length ?? 0) > 0,
  }))

  const legacyReadings = readingsByAccount.get(ANTIGRAVITY_LEGACY_ACCOUNT_ID) ?? []
  const legacyCalls = callsByAccount.get(ANTIGRAVITY_LEGACY_ACCOUNT_ID) ?? []
  if (legacyReadings.length > 0 || legacyCalls.length > 0) {
    let legacyPlan: string | null = null
    for (let i = legacyReadings.length - 1; i >= 0; i--) {
      const plan = legacyReadings[i]!.plan
      if (plan) {
        legacyPlan = plan
        break
      }
    }
    let maxLegacyMs = -Infinity
    for (const r of legacyReadings) {
      if (Number.isFinite(r.at) && r.at > maxLegacyMs) maxLegacyMs = r.at
    }
    for (const c of legacyCalls) {
      if (Number.isFinite(c.at) && c.at > maxLegacyMs) maxLegacyMs = c.at
    }
    const legacyLastSeenAt = Number.isFinite(maxLegacyMs) ? new Date(maxLegacyMs).toISOString() : null
    accounts.push({
      id: ANTIGRAVITY_LEGACY_ACCOUNT_ID,
      label: 'Legacy',
      plan: legacyPlan,
      lastSeenAt: legacyLastSeenAt,
      active: false,
      isLegacy: true,
      hasReadings: legacyReadings.length > 0,
      hasCalls: legacyCalls.length > 0,
    })
  }

  const selectedAccountId = requestedAccountId
    ?? roster.activeAccountId
    ?? roster.accounts[0]?.id
    ?? ANTIGRAVITY_LEGACY_ACCOUNT_ID

  const selectedReadings = readingsByAccount.get(selectedAccountId) ?? []
  const selectedFailures = failuresByAccount.get(selectedAccountId) ?? []
  const selectedCalls = callsByAccount.get(selectedAccountId) ?? []
  const selectedPrompts = prompts.filter(p => {
    const accs = chatAccounts.get(p.chatId)
    if (!accs || !accs.has(selectedAccountId)) return false
    if (accs.size === 1) return true
    return attributeCall({ at: p.at, cascadeId: p.chatId }) === selectedAccountId
  })

  const selectedRecord = accountsFile.accounts[selectedAccountId]
  const fallbackPlan = selectedAccountId === ANTIGRAVITY_LEGACY_ACCOUNT_ID
    ? null
    : (selectedRecord?.plan ?? selectedRecord?.lastQuota?.plan ?? null)

  const base = computeSingleAccountAntigravityLimits(
    input.now,
    selectedReadings,
    selectedFailures,
    selectedCalls,
    selectedPrompts,
    fallbackPlan,
  )

  return {
    ...base,
    accountId: selectedAccountId,
    activeAccountId: roster.activeAccountId,
    accounts,
  }
}

/// Antigravity's chats are not tied to a folder CodeBurn can `cd` into: the
/// project is the app it came from ("antigravity-cli").
function flattenCalls(projects: ProjectSummary[]): { calls: LimitCall[]; prompts: LimitPrompt[] } {
  const calls = collectLimitCalls(projects).map(c => {
    const { chatPath: _path, ...rest } = c
    return rest
  })
  return { calls, prompts: collectLimitPrompts(projects) }
}

export async function buildAntigravityLimitsReport(
  now = new Date(),
  opts: { accountId?: string; cacheDir?: string } = {},
): Promise<AntigravityLimitsOutput> {
  // Whole local days, as `limits` does for Claude, so the parse memo is reused.
  const lookbackStart = new Date(now.getTime() - ANTIGRAVITY_LOOKBACK_MS)
  const start = new Date(lookbackStart.getFullYear(), lookbackStart.getMonth(), lookbackStart.getDate())
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
  const since = start.getTime()
  const cacheDir = opts.cacheDir ?? getCodeburnCacheDir()
  const [log, accountsFile, timeline, projects] = await Promise.all([
    readAntigravityReadingLog(join(cacheDir, ANTIGRAVITY_READING_LOG_FILE)),
    readAntigravityAccounts(cacheDir),
    readAntigravityTimeline(cacheDir),
    parseAllSessions({ start, end }, 'antigravity'),
  ])
  const { calls, prompts } = flattenCalls(projects)
  return computeAntigravityLimits({
    now: now.getTime(),
    readings: log.readings.filter(r => r.at >= since),
    allReadings: log.readings,
    failures: log.failures.filter(f => f.at >= since),
    calls,
    prompts,
    accountsFile,
    timeline,
    ...(opts.accountId ? { accountId: opts.accountId } : {}),
  })
}
