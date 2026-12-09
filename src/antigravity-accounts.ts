// Antigravity multi-account registry, attribution timeline, and call
// attribution index.
//
// Shared on-disk contract with the macOS Swift layer (no secrets/tokens):
// - `$CODEBURN_CACHE_DIR/antigravity-accounts.json` (mode 0600, atomic write)
// - `$CODEBURN_CACHE_DIR/antigravity-account-timeline.jsonl` (append-only, 0600)
// - `$CODEBURN_CACHE_DIR/antigravity-limit-readings.jsonl` (additive `account`)

import { createHash } from 'crypto'
import { readFile, stat } from 'fs/promises'
import { join } from 'path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { FIVE_HOURS_MS, MINUTE_MS } from './claude-limits.js'
import type { AntigravityReading } from './antigravity-limits.js'

export const ANTIGRAVITY_ACCOUNTS_FILE = 'antigravity-accounts.json'
export const ANTIGRAVITY_TIMELINE_FILE = 'antigravity-account-timeline.jsonl'
export const ANTIGRAVITY_LEGACY_ACCOUNT_ID = 'legacy'

const ANTIGRAVITY_READINGS_FILE = 'antigravity-limit-readings.jsonl'
const ACCOUNT_ID_SALT = 'codeburn-antigravity-account|'
const CASCADE_GRACE_MS = 10 * MINUTE_MS
const WINDOW_OPEN_ANCHOR_MAX_AGE_MS = 15 * MINUTE_MS
const IDLE_PCT = 0.5
const IDLE_SLIDE_SLACK_MS = 3 * MINUTE_MS
const FINGERPRINT_HASH_MAX_BYTES = 256 * 1024

export type AntigravityQuotaBucketSnapshot = {
  remainingFraction: number
  resetsAt?: string | null
}

export type AntigravityQuotaGroupSnapshot = {
  id: string
  name: string
  models: string[]
  fiveHour?: AntigravityQuotaBucketSnapshot | null
  weekly?: AntigravityQuotaBucketSnapshot | null
}

export type AntigravityQuotaWindowSnapshot = {
  label: string
  usedPercent: number
  resetsAt?: string | null
}

export type AntigravityQuotaSnapshot = {
  fetchedAt: string
  plan?: string | null
  source: 'local' | 'remote'
  details: AntigravityQuotaWindowSnapshot[]
  groups: AntigravityQuotaGroupSnapshot[]
}

export type AntigravityAccountRecord = {
  id: string
  email: string
  label?: string | null
  plan?: string | null
  firstSeenAt: string
  lastSeenAt: string
  lastQuota?: AntigravityQuotaSnapshot | null
}

export type AntigravityAccountsFile = {
  version: 1
  activeAccountId: string | null
  accounts: Record<string, AntigravityAccountRecord>
  removedAccountIds?: string[]
}

export type AntigravityTimelineEntry = {
  at: string
  account: string
  source?: string
  cascadeId?: string
}

export type AntigravityAttributionIndex = {
  attributeCall: (call: { at: number; cascadeId?: string }) => string
  earliestAt: number | null
}

export type ResolvedAntigravityAccount = {
  id: string
  email?: string
  label?: string
  plan: string | null
  lastSeenAt: string | null
  active: boolean
}

export function normalizeAntigravityEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * Canonical Antigravity account identifier shared with the macOS Swift layer.
 * `acc_` + first 16 lowercase hex chars of sha256("codeburn-antigravity-account|" + normalizedEmail).
 */
export function antigravityAccountId(email: string): string {
  const normalized = normalizeAntigravityEmail(email)
  const digest = createHash('sha256').update(`${ACCOUNT_ID_SALT}${normalized}`).digest('hex')
  return `acc_${digest.slice(0, 16)}`
}

export function emptyAntigravityAccountsFile(): AntigravityAccountsFile {
  return { version: 1, activeAccountId: null, accounts: {} }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function parseBucketSnapshot(value: unknown): AntigravityQuotaBucketSnapshot | null | undefined {
  if (value === null) return null
  if (!isObject(value)) return undefined
  const remainingFraction = value['remainingFraction']
  if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction)) return undefined
  const resetsAt = typeof value['resetsAt'] === 'string'
    ? value['resetsAt']
    : value['resetsAt'] === null
      ? null
      : undefined
  return {
    remainingFraction,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

function parseQuotaSnapshot(value: unknown): AntigravityQuotaSnapshot | null | undefined {
  if (value === null) return null
  if (!isObject(value)) return undefined
  const fetchedAt = typeof value['fetchedAt'] === 'string' && Number.isFinite(Date.parse(value['fetchedAt']))
    ? value['fetchedAt']
    : undefined
  const source = value['source'] === 'local' || value['source'] === 'remote' ? value['source'] : undefined
  if (!fetchedAt || !source) return undefined

  const plan = typeof value['plan'] === 'string'
    ? value['plan']
    : value['plan'] === null
      ? null
      : undefined

  const details: AntigravityQuotaWindowSnapshot[] = []
  if (Array.isArray(value['details'])) {
    for (const raw of value['details']) {
      if (!isObject(raw)) continue
      const label = typeof raw['label'] === 'string' ? raw['label'] : undefined
      const usedPercent = typeof raw['usedPercent'] === 'number' && Number.isFinite(raw['usedPercent'])
        ? raw['usedPercent']
        : undefined
      if (!label || usedPercent === undefined) continue
      const resetsAt = typeof raw['resetsAt'] === 'string'
        ? raw['resetsAt']
        : raw['resetsAt'] === null
          ? null
          : undefined
      details.push({ label, usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}) })
    }
  }

  const groups: AntigravityQuotaGroupSnapshot[] = []
  if (Array.isArray(value['groups'])) {
    for (const raw of value['groups']) {
      if (!isObject(raw)) continue
      const id = typeof raw['id'] === 'string' && raw['id'] ? raw['id'] : undefined
      if (!id) continue
      const name = typeof raw['name'] === 'string' && raw['name'] ? raw['name'] : id
      const models = Array.isArray(raw['models'])
        ? raw['models'].filter((m): m is string => typeof m === 'string')
        : []
      const fiveHour = parseBucketSnapshot(raw['fiveHour'])
      const weekly = parseBucketSnapshot(raw['weekly'])
      groups.push({
        id,
        name,
        models,
        ...(fiveHour !== undefined ? { fiveHour } : {}),
        ...(weekly !== undefined ? { weekly } : {}),
      })
    }
  }

  return {
    fetchedAt,
    ...(plan !== undefined ? { plan } : {}),
    source,
    details,
    groups,
  }
}

function parseAccountRecord(fallbackId: string, raw: unknown): AntigravityAccountRecord | null {
  if (!isObject(raw)) return null
  const id = typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim() : fallbackId.trim()
  if (!id || id === ANTIGRAVITY_LEGACY_ACCOUNT_ID) return null
  const email = typeof raw['email'] === 'string' ? raw['email'].trim() : ''
  const firstSeenAt = typeof raw['firstSeenAt'] === 'string' ? raw['firstSeenAt'] : ''
  const lastSeenAt = typeof raw['lastSeenAt'] === 'string' ? raw['lastSeenAt'] : firstSeenAt
  if (!email && !firstSeenAt && !lastSeenAt) return null

  const label = typeof raw['label'] === 'string'
    ? raw['label']
    : raw['label'] === null
      ? null
      : undefined
  const plan = typeof raw['plan'] === 'string'
    ? raw['plan']
    : raw['plan'] === null
      ? null
      : undefined
  const lastQuota = parseQuotaSnapshot(raw['lastQuota'])

  return {
    id,
    email,
    ...(label !== undefined ? { label } : {}),
    ...(plan !== undefined ? { plan } : {}),
    firstSeenAt,
    lastSeenAt,
    ...(lastQuota !== undefined ? { lastQuota } : {}),
  }
}

export async function readAntigravityAccounts(
  cacheDir = getCodeburnCacheDir(),
): Promise<AntigravityAccountsFile> {
  let raw: string
  try {
    raw = await readFile(join(cacheDir, ANTIGRAVITY_ACCOUNTS_FILE), 'utf-8')
  } catch {
    return emptyAntigravityAccountsFile()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyAntigravityAccountsFile()
  }
  if (!isObject(parsed) || parsed['version'] !== 1 || !isObject(parsed['accounts'])) {
    return emptyAntigravityAccountsFile()
  }

  const accounts: Record<string, AntigravityAccountRecord> = {}
  for (const [key, value] of Object.entries(parsed['accounts'])) {
    const rec = parseAccountRecord(key, value)
    if (rec) accounts[rec.id] = rec
  }

  const rawActive = typeof parsed['activeAccountId'] === 'string' ? parsed['activeAccountId'].trim() : ''
  const activeAccountId = rawActive && rawActive !== ANTIGRAVITY_LEGACY_ACCOUNT_ID ? rawActive : null

  let removedAccountIds: string[] | undefined
  if (Array.isArray(parsed['removedAccountIds'])) {
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const rawId of parsed['removedAccountIds']) {
      if (typeof rawId !== 'string') continue
      const id = validAccountId(rawId)
      if (!id || seen.has(id)) continue
      seen.add(id)
      cleaned.push(id)
    }
    removedAccountIds = cleaned
  }

  return {
    version: 1,
    activeAccountId,
    accounts,
    ...(removedAccountIds !== undefined ? { removedAccountIds } : {}),
  }
}

export function parseAntigravityTimelineLine(line: string): AntigravityTimelineEntry | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null

  const atMs = parseTimestampMs(parsed['at'])
  if (atMs === undefined) return null
  const at = typeof parsed['at'] === 'string' ? parsed['at'] : new Date(atMs).toISOString()

  const account = typeof parsed['account'] === 'string' ? parsed['account'].trim() : ''
  if (!account || account === ANTIGRAVITY_LEGACY_ACCOUNT_ID) return null

  const source = typeof parsed['source'] === 'string' && parsed['source'].trim()
    ? parsed['source'].trim()
    : undefined
  const cascadeId = typeof parsed['cascadeId'] === 'string' && parsed['cascadeId'].trim()
    ? parsed['cascadeId'].trim()
    : undefined

  return {
    at,
    account,
    ...(source ? { source } : {}),
    ...(cascadeId ? { cascadeId } : {}),
  }
}

export async function readAntigravityTimeline(
  cacheDir = getCodeburnCacheDir(),
): Promise<AntigravityTimelineEntry[]> {
  let text: string
  try {
    text = await readFile(join(cacheDir, ANTIGRAVITY_TIMELINE_FILE), 'utf-8')
  } catch {
    return []
  }

  const entries: Array<{ ms: number; entry: AntigravityTimelineEntry }> = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const entry = parseAntigravityTimelineLine(line)
    if (!entry) continue
    entries.push({ ms: Date.parse(entry.at), entry })
  }
  entries.sort((a, b) => a.ms - b.ms)
  return entries.map(e => e.entry)
}

export function hasTrackedAntigravityAccounts(
  accountsFile: AntigravityAccountsFile,
  timeline: readonly AntigravityTimelineEntry[],
  readings: readonly Pick<AntigravityReading, 'account'>[] = [],
): boolean {
  if (Object.keys(accountsFile.accounts).length > 0) return true
  if (accountsFile.activeAccountId && accountsFile.activeAccountId !== ANTIGRAVITY_LEGACY_ACCOUNT_ID) return true
  if (timeline.some(e => e.account && e.account !== ANTIGRAVITY_LEGACY_ACCOUNT_ID)) return true
  return readings.some(r => typeof r.account === 'string' && r.account.trim().length > 0 && r.account.trim() !== ANTIGRAVITY_LEGACY_ACCOUNT_ID)
}

type Observation = { at: number; account: string }
type TransitionEvent = { at: number; account: string; kind: 0 | 1 } // 0 = anchor, 1 = observed
type CascadeTrack = { accounts: Set<string>; obsTimes: number[] }

function isIdleFiveHour(pct: number, resetsAt: number, readingAt: number): boolean {
  return pct < IDLE_PCT && resetsAt - readingAt >= FIVE_HOURS_MS - IDLE_SLIDE_SLACK_MS
}

/**
 * Deterministic, network-free attribution resolver mapping Antigravity calls
 * (timestamp + optional cascadeId) to a canonical account ID or `"legacy"`.
 */
export function buildAntigravityAttributionIndex(input: {
  timeline: readonly AntigravityTimelineEntry[]
  readings?: readonly AntigravityReading[]
}): AntigravityAttributionIndex {
  const baseObs: Observation[] = []
  const cascades = new Map<string, CascadeTrack>()

  for (const entry of input.timeline) {
    const at = Date.parse(entry.at)
    const account = entry.account?.trim()
    if (!Number.isFinite(at) || !account || account === ANTIGRAVITY_LEGACY_ACCOUNT_ID) continue
    baseObs.push({ at, account })
    if (entry.cascadeId) {
      const cid = entry.cascadeId.trim()
      if (cid) {
        let track = cascades.get(cid)
        if (!track) {
          track = { accounts: new Set(), obsTimes: [] }
          cascades.set(cid, track)
        }
        track.accounts.add(account)
        track.obsTimes.push(at)
      }
    }
  }

  for (const track of cascades.values()) {
    track.obsTimes.sort((a, b) => a - b)
  }

  const taggedReadings: AntigravityReading[] = []
  for (const reading of input.readings ?? []) {
    const account = reading.account?.trim()
    if (!Number.isFinite(reading.at) || !account || account === ANTIGRAVITY_LEGACY_ACCOUNT_ID) continue
    baseObs.push({ at: reading.at, account })
    taggedReadings.push(reading)
  }

  baseObs.sort((a, b) => a.at - b.at)

  // Latest observation of any account OTHER than `account` strictly before `beforeAt`.
  const latestOtherAccountBefore = (beforeAt: number, account: string): number => {
    let lo = 0
    let hi = baseObs.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (baseObs[mid]!.at < beforeAt) lo = mid + 1
      else hi = mid
    }
    for (let i = lo - 1; i >= 0; i--) {
      if (baseObs[i]!.account !== account) return baseObs[i]!.at
    }
    return -Infinity
  }

  // Rule 2: window-open anchors for live, freshly opened 5h windows.
  const anchors: TransitionEvent[] = []
  const seenAnchors = new Set<string>()
  for (const r of taggedReadings) {
    const account = r.account!.trim()
    const latestOther = latestOtherAccountBefore(r.at, account)
    for (const g of r.groups) {
      const fh = g.fiveHour
      if (!fh || !Number.isFinite(fh.resetsAt) || !Number.isFinite(fh.pct)) continue
      if (fh.resetsAt <= 0 || fh.resetsAt <= r.at || fh.resetsAt > r.at + FIVE_HOURS_MS + IDLE_SLIDE_SLACK_MS) continue
      if (isIdleFiveHour(fh.pct, fh.resetsAt, r.at)) continue
      const windowStart = fh.resetsAt - FIVE_HOURS_MS - MINUTE_MS
      if (
        windowStart < r.at
        && r.at - windowStart <= WINDOW_OPEN_ANCHOR_MAX_AGE_MS
        && windowStart > latestOther
      ) {
        const key = `${windowStart}|${account}`
        if (!seenAnchors.has(key)) {
          seenAnchors.add(key)
          anchors.push({ at: windowStart, account, kind: 0 })
        }
      }
    }
  }

  // Combine real observations and anchors; real observations win ties at the same ms.
  const combined: TransitionEvent[] = [
    ...anchors,
    ...baseObs.map((o): TransitionEvent => ({ at: o.at, account: o.account, kind: 1 })),
  ]
  combined.sort((a, b) => a.at - b.at || a.kind - b.kind)

  // Collapse exact-timestamp duplicates (last entry at that timestamp wins),
  // then keep chronological transitions (earliest entry of each contiguous run).
  const byTimestamp: Observation[] = []
  for (const ev of combined) {
    const last = byTimestamp[byTimestamp.length - 1]
    if (last && last.at === ev.at) {
      last.account = ev.account
    } else {
      byTimestamp.push({ at: ev.at, account: ev.account })
    }
  }
  const transitions: Observation[] = []
  for (const ev of byTimestamp) {
    const last = transitions[transitions.length - 1]
    if (!last || last.account !== ev.account) {
      transitions.push(ev)
    }
  }

  // Whether any account OTHER than `account` appears in `byTimestamp`
  // (including Rule 2 window-open anchors) within `[startAt, endAt]`.
  const otherAccountObservedIn = (startAt: number, endAt: number, account: string): boolean => {
    if (startAt > endAt || byTimestamp.length === 0) return false
    let lo = 0
    let hi = byTimestamp.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (byTimestamp[mid]!.at < startAt) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < byTimestamp.length && byTimestamp[i]!.at <= endAt; i++) {
      if (byTimestamp[i]!.account !== account) return true
    }
    return false
  }

  const earliestAt = transitions.length > 0 ? transitions[0]!.at : null

  const attributeCall = (call: { at: number; cascadeId?: string }): string => {
    const { at, cascadeId } = call
    if (!Number.isFinite(at)) return ANTIGRAVITY_LEGACY_ACCOUNT_ID

    // Rule 3: cascade-level single-account backward grace (up to 10 min before
    // the next observation of this cascade, when no other account observation
    // or Rule 2 window-open anchor intervenes). Forward attribution is handled
    // by Rule 4 on `transitions` so Rule 2 anchors are never overridden.
    if (cascadeId) {
      const track = cascades.get(cascadeId.trim())
      if (track && track.accounts.size === 1) {
        const [onlyAccount] = track.accounts
        if (onlyAccount) {
          let lo = 0
          let hi = track.obsTimes.length
          while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (track.obsTimes[mid]! < at) lo = mid + 1
            else hi = mid
          }
          const nextObs = track.obsTimes[lo]
          if (
            nextObs !== undefined
            && at < nextObs
            && nextObs - at <= CASCADE_GRACE_MS
            && !otherAccountObservedIn(at, nextObs, onlyAccount)
          ) {
            return onlyAccount
          }
        }
      }
    }

    // Rule 4 & 5: binary-search sorted transitions for latest entry with entry.at <= call.at.
    if (transitions.length === 0) return ANTIGRAVITY_LEGACY_ACCOUNT_ID
    let lo = 0
    let hi = transitions.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (transitions[mid]!.at <= at) lo = mid + 1
      else hi = mid
    }
    return lo > 0 ? transitions[lo - 1]!.account : ANTIGRAVITY_LEGACY_ACCOUNT_ID
  }

  return { attributeCall, earliestAt }
}

function validAccountId(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed || trimmed === ANTIGRAVITY_LEGACY_ACCOUNT_ID) return null
  return trimmed
}

/**
 * Shared roster resolution for both `limits --provider antigravity` and
 * `status --format menubar-json` (`antigravityAccounts`).
 *
 * Ordering: active account first (if known), then remaining accounts sorted by
 * `lastSeenAt` descending (tie-broken by id). Does not include `"legacy"` —
 * callers append `"legacy"` last only when legacy readings or calls exist.
 */
export function resolveAntigravityAccountRoster(input: {
  accountsFile: AntigravityAccountsFile
  timeline: readonly AntigravityTimelineEntry[]
  readings: readonly AntigravityReading[]
}): {
  activeAccountId: string | null
  accounts: ResolvedAntigravityAccount[]
  knownIds: Set<string>
} {
  const sortedReadings = [...input.readings].sort((a, b) => a.at - b.at)
  const sortedTimeline = [...input.timeline]
    .map(entry => ({ ms: Date.parse(entry.at), entry }))
    .filter(item => Number.isFinite(item.ms))
    .sort((a, b) => a.ms - b.ms)

  const knownIds = new Set<string>()
  for (const key of Object.keys(input.accountsFile.accounts)) {
    const id = validAccountId(key)
    if (id) knownIds.add(id)
  }
  const fileActiveId = validAccountId(input.accountsFile.activeAccountId)
  if (fileActiveId) knownIds.add(fileActiveId)

  // Exclude accounts explicitly removed by the user unless they have been
  // re-registered in `accountsFile.accounts` or are currently `activeAccountId`.
  const removedIds = new Set<string>()
  for (const rawId of input.accountsFile.removedAccountIds ?? []) {
    const id = validAccountId(rawId)
    if (id && !knownIds.has(id)) removedIds.add(id)
  }

  const lastReadingAt = new Map<string, number>()
  const lastReadingPlan = new Map<string, string>()
  let latestTaggedReadingAccount: string | null = null
  let latestTaggedReadingAt = -Infinity
  for (const r of sortedReadings) {
    const id = validAccountId(r.account)
    if (!id || removedIds.has(id)) continue
    knownIds.add(id)
    if (Number.isFinite(r.at)) {
      lastReadingAt.set(id, r.at)
      if (r.at >= latestTaggedReadingAt) {
        latestTaggedReadingAt = r.at
        latestTaggedReadingAccount = id
      }
    } else if (latestTaggedReadingAccount === null) {
      latestTaggedReadingAccount = id
    }
    if (r.plan) lastReadingPlan.set(id, r.plan)
  }

  const lastTimelineAt = new Map<string, number>()
  let latestTimelineAccount: string | null = null
  let latestTimelineAt = -Infinity
  for (const { ms, entry } of sortedTimeline) {
    const id = validAccountId(entry.account)
    if (!id || removedIds.has(id)) continue
    knownIds.add(id)
    lastTimelineAt.set(id, ms)
    if (ms >= latestTimelineAt) {
      latestTimelineAt = ms
      latestTimelineAccount = id
    }
  }

  const provisional = [...knownIds].map(id => {
    const rec = input.accountsFile.accounts[id]
    const timestamps = [
      parseTimestampMs(rec?.lastSeenAt),
      parseTimestampMs(rec?.firstSeenAt),
      lastReadingAt.get(id),
      lastTimelineAt.get(id),
    ].filter((ms): ms is number => ms !== undefined && Number.isFinite(ms))
    const lastSeenMs = timestamps.length > 0 ? Math.max(...timestamps) : null
    const email = rec?.email?.trim() || undefined
    const label = rec?.label?.trim() || undefined
    const plan = lastReadingPlan.get(id) ?? rec?.plan ?? rec?.lastQuota?.plan ?? null
    return {
      id,
      ...(email ? { email } : {}),
      ...(label ? { label } : {}),
      plan,
      lastSeenAt: lastSeenMs !== null ? new Date(lastSeenMs).toISOString() : null,
      lastSeenMs,
    }
  })

  provisional.sort((a, b) => {
    const aMs = a.lastSeenMs ?? -Infinity
    const bMs = b.lastSeenMs ?? -Infinity
    if (aMs !== bMs) return bMs - aMs
    return a.id.localeCompare(b.id)
  })

  const inferredActiveId = latestTaggedReadingAccount && latestTimelineAccount
    ? (latestTimelineAt > latestTaggedReadingAt ? latestTimelineAccount : latestTaggedReadingAccount)
    : (latestTaggedReadingAccount ?? latestTimelineAccount)

  const activeAccountId = fileActiveId
    ?? inferredActiveId
    ?? provisional[0]?.id
    ?? null

  const accounts: ResolvedAntigravityAccount[] = provisional
    .map(({ lastSeenMs: _ms, ...rest }) => ({
      ...rest,
      active: rest.id === activeAccountId,
    }))
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1
      const aMs = a.lastSeenAt ? Date.parse(a.lastSeenAt) : -Infinity
      const bMs = b.lastSeenAt ? Date.parse(b.lastSeenAt) : -Infinity
      if (aMs !== bMs) return bMs - aMs
      return a.id.localeCompare(b.id)
    })

  return { activeAccountId, accounts, knownIds }
}

/**
 * Cheap fingerprint for Antigravity multi-account state files so `serve.ts`
 * and one-shot `status` snapshots never replay stale payloads when accounts,
 * timeline entries, or account-tagged readings change.
 *
 * Returns `null` on unexpected I/O errors so callers fail closed (skip memo).
 */
export async function antigravityAccountsFingerprint(
  cacheDir = getCodeburnCacheDir(),
): Promise<string | null> {
  const paths = [
    join(cacheDir, ANTIGRAVITY_ACCOUNTS_FILE),
    join(cacheDir, ANTIGRAVITY_TIMELINE_FILE),
    join(cacheDir, ANTIGRAVITY_READINGS_FILE),
  ]
  const parts: unknown[] = []
  for (const path of paths) {
    try {
      const info = await stat(path)
      if (info.size <= FINGERPRINT_HASH_MAX_BYTES) {
        const content = await readFile(path)
        const digest = createHash('sha256').update(content).digest('hex')
        parts.push([path, info.dev, info.ino, info.size, info.mtimeMs, digest])
      } else {
        parts.push([path, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs])
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        parts.push([path, 'missing'])
      } else {
        return null
      }
    }
  }
  return JSON.stringify(parts)
}
