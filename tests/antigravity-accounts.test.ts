import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { describe, expect, it } from 'vitest'

import {
  ANTIGRAVITY_ACCOUNTS_FILE,
  ANTIGRAVITY_LEGACY_ACCOUNT_ID,
  ANTIGRAVITY_TIMELINE_FILE,
  antigravityAccountId,
  antigravityAccountsFingerprint,
  buildAntigravityAttributionIndex,
  hasTrackedAntigravityAccounts,
  parseAntigravityTimelineLine,
  readAntigravityAccounts,
  readAntigravityTimeline,
  resolveAntigravityAccountRoster,
  type AntigravityAccountsFile,
  type AntigravityTimelineEntry,
} from '../src/antigravity-accounts.js'
import type { AntigravityReading } from '../src/antigravity-limits.js'

const t = (s: string): number => Date.parse(s)

const ALICE_ID = 'acc_24df17f4f3d9904d'
const BOB_ID = antigravityAccountId('bob@example.com')
const CAROL_ID = antigravityAccountId('carol@example.com')

function makeReading(
  at: string,
  account: string | undefined,
  fiveHour?: { pct: number; resetsAt: string },
  plan = 'Google AI Pro',
): AntigravityReading {
  return {
    at: t(at),
    plan,
    ...(account ? { account } : {}),
    groups: [
      {
        id: 'gemini',
        name: 'Gemini Models',
        models: ['Gemini 3.5 Flash'],
        ...(fiveHour ? { fiveHour: { pct: fiveHour.pct, resetsAt: t(fiveHour.resetsAt) } } : {}),
      },
    ],
  }
}

describe('antigravityAccountId', () => {
  it('matches the pinned canonical hash vector for alice@example.com', () => {
    const id = antigravityAccountId('alice@example.com')
    expect(id).toBe(ALICE_ID)
    expect(id).toHaveLength(20)
    expect(id).toMatch(/^acc_[0-9a-f]{16}$/)
  })

  it('normalizes leading/trailing whitespace and case before hashing', () => {
    expect(antigravityAccountId('  Alice@Example.COM \t\n')).toBe(ALICE_ID)
    expect(antigravityAccountId('ALICE@EXAMPLE.COM')).toBe(ALICE_ID)
  })

  it('produces distinct deterministic IDs for distinct emails', () => {
    expect(BOB_ID).toMatch(/^acc_[0-9a-f]{16}$/)
    expect(BOB_ID).not.toBe(ALICE_ID)
    expect(BOB_ID).toBe(antigravityAccountId('bob@example.com'))
  })
})

describe('registry and timeline file readers', () => {
  it('returns an empty accounts file on ENOENT or corrupt JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-ag-accounts-'))
    try {
      expect(await readAntigravityAccounts(dir)).toEqual({
        version: 1,
        activeAccountId: null,
        accounts: {},
      })

      await writeFile(join(dir, ANTIGRAVITY_ACCOUNTS_FILE), '{corrupt json', 'utf-8')
      expect(await readAntigravityAccounts(dir)).toEqual({
        version: 1,
        activeAccountId: null,
        accounts: {},
      })

      await writeFile(join(dir, ANTIGRAVITY_ACCOUNTS_FILE), JSON.stringify({ version: 2, accounts: {} }), 'utf-8')
      expect(await readAntigravityAccounts(dir)).toEqual({
        version: 1,
        activeAccountId: null,
        accounts: {},
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses a valid accounts file including lastQuota and drops legacy keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-ag-accounts-valid-'))
    try {
      const payload: AntigravityAccountsFile = {
        version: 1,
        activeAccountId: ALICE_ID,
        accounts: {
          [ALICE_ID]: {
            id: ALICE_ID,
            email: 'alice@example.com',
            label: 'Work',
            plan: 'Google AI Ultra',
            firstSeenAt: '2026-12-01T10:00:00.000Z',
            lastSeenAt: '2026-12-09T10:00:00.000Z',
            lastQuota: {
              fetchedAt: '2026-12-09T10:00:00.000Z',
              plan: 'Google AI Ultra',
              source: 'local',
              details: [{ label: 'Gemini 5h', usedPercent: 18, resetsAt: '2026-12-09T14:00:00.000Z' }],
              groups: [{
                id: 'gemini',
                name: 'Gemini Models',
                models: ['Gemini 3.5 Flash'],
                fiveHour: { remainingFraction: 0.82, resetsAt: '2026-12-09T14:00:00.000Z' },
                weekly: { remainingFraction: 0.9, resetsAt: '2026-12-16T10:00:00.000Z' },
              }],
            },
          },
          legacy: {
            id: 'legacy',
            email: 'ignored@example.com',
            firstSeenAt: '2026-11-01T00:00:00.000Z',
            lastSeenAt: '2026-11-01T00:00:00.000Z',
          },
        },
      }
      await writeFile(join(dir, ANTIGRAVITY_ACCOUNTS_FILE), JSON.stringify(payload), 'utf-8')
      const read = await readAntigravityAccounts(dir)
      expect(read.activeAccountId).toBe(ALICE_ID)
      expect(Object.keys(read.accounts)).toEqual([ALICE_ID])
      expect(read.accounts[ALICE_ID]).toEqual(payload.accounts[ALICE_ID])
      expect(read.removedAccountIds).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses optional removedAccountIds, normalizing, deduplicating, and dropping legacy/invalid entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-ag-accounts-removed-'))
    try {
      const rawPayload = {
        version: 1,
        activeAccountId: ALICE_ID,
        accounts: {},
        removedAccountIds: [`  ${BOB_ID}  `, 'legacy', '', 42, BOB_ID, CAROL_ID],
      }
      await writeFile(join(dir, ANTIGRAVITY_ACCOUNTS_FILE), JSON.stringify(rawPayload), 'utf-8')
      const read = await readAntigravityAccounts(dir)
      expect(read.removedAccountIds).toEqual([BOB_ID, CAROL_ID])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('sorts timeline entries chronologically and tolerates torn/malformed/legacy lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-ag-timeline-'))
    try {
      expect(await readAntigravityTimeline(dir)).toEqual([])

      const lines = [
        JSON.stringify({ at: '2026-12-05T12:00:00Z', account: BOB_ID, source: 'local', cascadeId: 'c-bob' }),
        '{"at":"2026-12-05T13:00:00Z","account":"truncated',
        JSON.stringify({ at: 'not-a-date', account: ALICE_ID }),
        JSON.stringify({ at: '2026-12-05T11:00:00Z', account: 'legacy' }),
        JSON.stringify({ at: '2026-12-05T11:00:00Z', account: '' }),
        JSON.stringify({ at: '2026-12-05T10:00:00Z', account: ALICE_ID, source: 'activity', cascadeId: 'c-alice' }),
        '',
      ].join('\n')
      await writeFile(join(dir, ANTIGRAVITY_TIMELINE_FILE), lines, 'utf-8')

      const entries = await readAntigravityTimeline(dir)
      expect(entries).toEqual([
        { at: '2026-12-05T10:00:00Z', account: ALICE_ID, source: 'activity', cascadeId: 'c-alice' },
        { at: '2026-12-05T12:00:00Z', account: BOB_ID, source: 'local', cascadeId: 'c-bob' },
      ])
      expect(parseAntigravityTimelineLine('not json')).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('detects tracked accounts across registry, timeline, and readings', () => {
    const empty: AntigravityAccountsFile = { version: 1, activeAccountId: null, accounts: {} }
    expect(hasTrackedAntigravityAccounts(empty, [], [makeReading('2026-12-05T10:00:00Z', undefined)])).toBe(false)
    expect(hasTrackedAntigravityAccounts(empty, [{ at: '2026-12-05T10:00:00Z', account: ALICE_ID }], [])).toBe(true)
    expect(hasTrackedAntigravityAccounts(empty, [], [makeReading('2026-12-05T10:00:00Z', ALICE_ID)])).toBe(true)
    expect(hasTrackedAntigravityAccounts({
      version: 1,
      activeAccountId: null,
      accounts: {
        [ALICE_ID]: { id: ALICE_ID, email: 'alice@example.com', firstSeenAt: '2026-12-05T10:00:00Z', lastSeenAt: '2026-12-05T10:00:00Z' },
      },
    }, [], [])).toBe(true)
  })

  it('changes fingerprint on creation, same-length overwrite, append, and removal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-ag-fp-'))
    try {
      const fpMissing = await antigravityAccountsFingerprint(dir)
      expect(fpMissing).not.toBeNull()

      const accPath = join(dir, ANTIGRAVITY_ACCOUNTS_FILE)
      await writeFile(accPath, JSON.stringify({ version: 1, activeAccountId: ALICE_ID, accounts: {} }), 'utf-8')
      const fpAlice = await antigravityAccountsFingerprint(dir)
      expect(fpAlice).not.toBe(fpMissing)

      // Same-length in-place overwrite (20-char ID swapped for another 20-char ID).
      await writeFile(accPath, JSON.stringify({ version: 1, activeAccountId: BOB_ID, accounts: {} }), 'utf-8')
      const fpBob = await antigravityAccountsFingerprint(dir)
      expect(fpBob).not.toBe(fpAlice)

      await writeFile(join(dir, ANTIGRAVITY_TIMELINE_FILE), JSON.stringify({ at: '2026-12-05T10:00:00Z', account: BOB_ID }) + '\n', 'utf-8')
      const fpTimeline = await antigravityAccountsFingerprint(dir)
      expect(fpTimeline).not.toBe(fpBob)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('buildAntigravityAttributionIndex', () => {
  it('returns legacy when no timeline or tagged readings exist, and for calls before earliest entry', () => {
    const emptyIndex = buildAntigravityAttributionIndex({ timeline: [], readings: [] })
    expect(emptyIndex.attributeCall({ at: t('2026-12-05T10:00:00Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)

    const index = buildAntigravityAttributionIndex({
      timeline: [{ at: '2026-12-05T10:00:00Z', account: ALICE_ID }],
    })
    expect(index.attributeCall({ at: t('2026-12-05T09:59:59.999Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(index.attributeCall({ at: t('2026-12-05T10:00:00Z') })).toBe(ALICE_ID)
  })

  it('binary-searches across multiple account switches cleanly', () => {
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T14:00:00Z', account: CAROL_ID },
      { at: '2026-12-05T10:00:00Z', account: ALICE_ID },
      { at: '2026-12-05T12:00:00Z', account: BOB_ID },
      { at: '2026-12-05T13:00:00Z', account: ALICE_ID },
    ]
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline })

    expect(attributeCall({ at: t('2026-12-05T09:30:00Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(attributeCall({ at: t('2026-12-05T10:00:00Z') })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T11:59:59Z') })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T12:00:00Z') })).toBe(BOB_ID)
    expect(attributeCall({ at: t('2026-12-05T12:45:00Z') })).toBe(BOB_ID)
    expect(attributeCall({ at: t('2026-12-05T13:00:00Z') })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T14:00:00Z') })).toBe(CAROL_ID)
    expect(attributeCall({ at: t('2026-12-05T18:00:00Z') })).toBe(CAROL_ID)
  })

  it('attributes the first call of a fresh 5h window via window-open anchor even when reading arrives minutes later', () => {
    // Alice was active at 09:00. User switches to Bob and sends a message at
    // 10:00:10 that opens Bob's 5h window (resetsAt = 15:00:12). Bob's first
    // quota poll arrives at 10:03:00 -> anchor at 15:00:12 - 5h - 1m = 09:59:12.
    const readings = [
      makeReading('2026-12-05T09:00:00Z', ALICE_ID, { pct: 15, resetsAt: '2026-12-05T13:00:00Z' }),
      makeReading('2026-12-05T10:03:00Z', BOB_ID, { pct: 4, resetsAt: '2026-12-05T15:00:12Z' }),
    ]
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline: [], readings })

    // Still Alice before Bob's window opened.
    expect(attributeCall({ at: t('2026-12-05T09:30:00Z') })).toBe(ALICE_ID)
    // First call that opened Bob's 5h window (3 min before Bob's first reading) -> Bob!
    expect(attributeCall({ at: t('2026-12-05T10:00:10Z') })).toBe(BOB_ID)
    // Subsequent call after reading -> Bob!
    expect(attributeCall({ at: t('2026-12-05T10:05:00Z') })).toBe(BOB_ID)
  })

  it('does not insert a window-open anchor across another account observation or for idle 5h buckets', () => {
    // Alice opens a 5h window at 09:00 (resetsAt 14:00). At 10:00 user switches
    // to Bob. At 11:00 user switches back to Alice (same 5h window, resetsAt 14:00,
    // windowStart 08:59). Alice's 11:00 reading must NOT anchor 08:59 over Bob at 10:00.
    const readings = [
      makeReading('2026-12-05T09:05:00Z', ALICE_ID, { pct: 10, resetsAt: '2026-12-05T14:00:00Z' }),
      makeReading('2026-12-05T10:00:00Z', BOB_ID, { pct: 0, resetsAt: '2026-12-05T15:00:00Z' }), // idle!
      makeReading('2026-12-05T11:00:00Z', ALICE_ID, { pct: 20, resetsAt: '2026-12-05T14:00:00Z' }),
    ]
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline: [], readings })

    // Idle Bob reading at 10:00 (pct=0, resetsAt = at + 5h) must NOT anchor 09:59 before 10:00.
    expect(attributeCall({ at: t('2026-12-05T09:59:30Z') })).toBe(ALICE_ID)
    // Bob at 10:30 stays Bob (Alice's 11:00 reading did not rewind past Bob's 10:00 observation).
    expect(attributeCall({ at: t('2026-12-05T10:30:00Z') })).toBe(BOB_ID)
    // Alice at 11:05 is Alice.
    expect(attributeCall({ at: t('2026-12-05T11:05:00Z') })).toBe(ALICE_ID)
  })

  it('applies 10-minute single-account cascadeId grace for long thinking turns when no other account intervened', () => {
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T09:40:00Z', account: ALICE_ID, source: 'local' },
      // User switched to Bob and started a 6-minute thinking turn at 09:54;
      // .db committed at 10:00 and recorded cascadeId "cascade-think" on Bob.
      { at: '2026-12-05T10:00:00Z', account: BOB_ID, source: 'activity', cascadeId: 'cascade-think' },
    ]
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline })

    // Within 10 min before firstObserved(cascade-think), no other account in [09:54, 10:00] -> Bob.
    expect(attributeCall({ at: t('2026-12-05T09:54:00Z'), cascadeId: 'cascade-think' })).toBe(BOB_ID)
    // Another cascade at the exact same time -> falls back to timeline -> Alice.
    expect(attributeCall({ at: t('2026-12-05T09:54:00Z'), cascadeId: 'cascade-other' })).toBe(ALICE_ID)
    // Outside 10-minute grace window (15 min before) -> falls back to timeline -> Alice.
    expect(attributeCall({ at: t('2026-12-05T09:45:00Z'), cascadeId: 'cascade-think' })).toBe(ALICE_ID)
  })

  it('blocks cascadeId grace when another account was observed between call.at and firstObserved(cascadeId)', () => {
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T09:56:00Z', account: ALICE_ID, source: 'local' },
      { at: '2026-12-05T10:00:00Z', account: BOB_ID, source: 'activity', cascadeId: 'cascade-x' },
    ]
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline })

    // Call at 09:55 is before Alice's 09:56 observation -> Alice intervened in [09:55, 10:00] -> no grace!
    expect(attributeCall({ at: t('2026-12-05T09:55:00Z'), cascadeId: 'cascade-x' })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    // Call at 09:57 has NO other account in [09:57, 10:00] -> grace applies -> Bob!
    expect(attributeCall({ at: t('2026-12-05T09:57:00Z'), cascadeId: 'cascade-x' })).toBe(BOB_ID)
  })

  it('splits a resumed cascadeId observed across two accounts cleanly by timestamp', () => {
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T10:00:00Z', account: ALICE_ID, source: 'activity', cascadeId: 'cascade-shared' },
      { at: '2026-12-05T10:05:00Z', account: BOB_ID, source: 'activity', cascadeId: 'cascade-shared' },
    ]
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline })

    // Because cascade-shared was observed under TWO accounts, grace does not merge them.
    expect(attributeCall({ at: t('2026-12-05T09:58:00Z'), cascadeId: 'cascade-shared' })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(attributeCall({ at: t('2026-12-05T10:02:00Z'), cascadeId: 'cascade-shared' })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T10:05:00Z'), cascadeId: 'cascade-shared' })).toBe(BOB_ID)
    expect(attributeCall({ at: t('2026-12-05T10:08:00Z'), cascadeId: 'cascade-shared' })).toBe(BOB_ID)
  })

  it('rejects stale expired resetsAt and bogus epoch-0 resetsAt for Rule 2 anchors', () => {
    const expiredReading = makeReading('2026-12-05T10:00:00Z', BOB_ID, {
      pct: 25,
      resetsAt: '2026-12-01T10:00:00Z', // 4 days earlier!
    })
    const epochZeroReading: AntigravityReading = {
      at: t('2026-12-05T10:00:00Z'),
      plan: 'Google AI Pro',
      account: BOB_ID,
      groups: [
        {
          id: 'gemini',
          name: 'Gemini Models',
          models: ['Gemini 3.5 Flash'],
          fiveHour: { pct: 10, resetsAt: 0 },
        },
      ],
    }

    const expiredIndex = buildAntigravityAttributionIndex({ timeline: [], readings: [expiredReading] })
    // Prior/legacy calls days before the reading must NOT be stolen by an expired resetsAt.
    expect(expiredIndex.attributeCall({ at: t('2026-12-02T12:00:00Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(expiredIndex.attributeCall({ at: t('2026-12-05T09:55:00Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(expiredIndex.attributeCall({ at: t('2026-12-05T10:00:00Z') })).toBe(BOB_ID)

    const epochZeroIndex = buildAntigravityAttributionIndex({ timeline: [], readings: [epochZeroReading] })
    // Bogus resetsAt=0 must NOT anchor back to 1969.
    expect(epochZeroIndex.earliestAt).toBe(t('2026-12-05T10:00:00Z'))
    expect(epochZeroIndex.attributeCall({ at: t('1970-01-01T00:00:00Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(epochZeroIndex.attributeCall({ at: t('2026-12-05T09:59:00Z') })).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(epochZeroIndex.attributeCall({ at: t('2026-12-05T10:00:00Z') })).toBe(BOB_ID)
  })

  it('caps Rule 2 backward rewind to 15 minutes so a 5h window opened earlier on another device cannot steal prior account calls', () => {
    // Alice was active at 09:00 and made a local call at 09:30.
    // User switches to Bob at 10:00, whose 5h window had already opened 50 minutes earlier
    // on another device at 09:10 (resetsAt = 14:10 -> windowStart = 09:09).
    const staleOtherDevice = buildAntigravityAttributionIndex({
      timeline: [{ at: '2026-12-05T09:00:00Z', account: ALICE_ID }],
      readings: [
        makeReading('2026-12-05T10:02:00Z', BOB_ID, { pct: 30, resetsAt: '2026-12-05T14:10:00Z' }),
      ],
    })
    // Alice's 09:30 call MUST remain Alice (not stolen by Bob's 50-minute-old window)!
    expect(staleOtherDevice.attributeCall({ at: t('2026-12-05T09:30:00Z') })).toBe(ALICE_ID)
    expect(staleOtherDevice.attributeCall({ at: t('2026-12-05T09:55:00Z') })).toBe(ALICE_ID)
    expect(staleOtherDevice.attributeCall({ at: t('2026-12-05T10:02:00Z') })).toBe(BOB_ID)

    // Contrast: a freshly opened window (reading 10 minutes after window start) STILL attributes
    // the opening call accurately to Bob!
    const freshWindow = buildAntigravityAttributionIndex({
      timeline: [{ at: '2026-12-05T09:00:00Z', account: ALICE_ID }],
      readings: [
        makeReading('2026-12-05T10:10:00Z', BOB_ID, { pct: 5, resetsAt: '2026-12-05T15:00:00Z' }),
      ],
    })
    expect(freshWindow.attributeCall({ at: t('2026-12-05T09:30:00Z') })).toBe(ALICE_ID)
    expect(freshWindow.attributeCall({ at: t('2026-12-05T10:00:10Z') })).toBe(BOB_ID)
    expect(freshWindow.attributeCall({ at: t('2026-12-05T10:12:00Z') })).toBe(BOB_ID)
  })

  it('does not let single-account cascadeId grace override another account Rule 2 window-open anchor', () => {
    // Account A logs cascadeId = 'chat-resumed' at 10:00.
    // User switches to Account B and resumes 'chat-resumed' at 10:02:00, opening B's 5h window
    // (resetsAt = 15:02:02 -> anchor at 10:01:02). B's reading arrives at 10:04 without cascadeId.
    const { attributeCall } = buildAntigravityAttributionIndex({
      timeline: [
        { at: '2026-12-05T10:00:00Z', account: ALICE_ID, source: 'activity', cascadeId: 'chat-resumed' },
      ],
      readings: [
        makeReading('2026-12-05T10:04:00Z', BOB_ID, { pct: 4, resetsAt: '2026-12-05T15:02:02Z' }),
      ],
    })

    // Alice owns 10:00:00, Bob owns the resumed call at 10:02:00 via Rule 2 anchor!
    expect(attributeCall({ at: t('2026-12-05T10:00:00Z'), cascadeId: 'chat-resumed' })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T10:02:00Z'), cascadeId: 'chat-resumed' })).toBe(BOB_ID)
  })

  it('blocks backward cascadeId grace when another account has repeated observations or a Rule 2 anchor inside the window', () => {
    // Alice observed at 09:50 AND 09:56 (09:56 collapses out of `transitions` but remains in `byTimestamp`).
    // Bob observed with cascade-b at 10:00. Call at 09:55 must NOT get Bob's backward grace.
    const { attributeCall } = buildAntigravityAttributionIndex({
      timeline: [
        { at: '2026-12-05T09:50:00Z', account: ALICE_ID, source: 'local' },
        { at: '2026-12-05T09:56:00Z', account: ALICE_ID, source: 'local' },
        { at: '2026-12-05T10:00:00Z', account: BOB_ID, source: 'activity', cascadeId: 'cascade-b' },
      ],
    })
    expect(attributeCall({ at: t('2026-12-05T09:55:00Z'), cascadeId: 'cascade-b' })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T09:57:00Z'), cascadeId: 'cascade-b' })).toBe(BOB_ID)
  })
})

describe('resolveAntigravityAccountRoster', () => {
  const emptyFile: AntigravityAccountsFile = { version: 1, activeAccountId: null, accounts: {} }

  it('picks whichever of timeline vs tagged readings is actually newer when activeAccountId is null', () => {
    // Timeline (12:00, Bob) is newer than tagged reading (10:00, Alice) -> Bob must win!
    const timelineNewer = resolveAntigravityAccountRoster({
      accountsFile: emptyFile,
      readings: [makeReading('2026-12-05T10:00:00Z', ALICE_ID)],
      timeline: [{ at: '2026-12-05T12:00:00Z', account: BOB_ID }],
    })
    expect(timelineNewer.activeAccountId).toBe(BOB_ID)
    expect(timelineNewer.accounts.map(a => a.id)).toEqual([BOB_ID, ALICE_ID])
    expect(timelineNewer.accounts[0]?.active).toBe(true)

    // Tagged reading (14:00, Alice) is newer than timeline (12:00, Bob) -> Alice must win!
    const readingNewer = resolveAntigravityAccountRoster({
      accountsFile: emptyFile,
      readings: [makeReading('2026-12-05T14:00:00Z', ALICE_ID)],
      timeline: [{ at: '2026-12-05T12:00:00Z', account: BOB_ID }],
    })
    expect(readingNewer.activeAccountId).toBe(ALICE_ID)
    expect(readingNewer.accounts.map(a => a.id)).toEqual([ALICE_ID, BOB_ID])
    expect(readingNewer.accounts[0]?.active).toBe(true)
  })

  it('excludes removedAccountIds from the roster without resurrecting them from timeline/readings, unless re-registered or active', () => {
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T10:00:00Z', account: ALICE_ID },
      { at: '2026-12-05T11:00:00Z', account: BOB_ID },
      { at: '2026-12-05T12:00:00Z', account: CAROL_ID },
    ]
    const readings = [
      makeReading('2026-12-05T10:05:00Z', ALICE_ID),
      makeReading('2026-12-05T11:05:00Z', BOB_ID),
      makeReading('2026-12-05T12:05:00Z', CAROL_ID),
    ]

    // Bob and Carol are removed; only Alice remains in accountsFile.
    const removedRoster = resolveAntigravityAccountRoster({
      accountsFile: {
        version: 1,
        activeAccountId: null,
        accounts: {
          [ALICE_ID]: {
            id: ALICE_ID,
            email: 'alice@example.com',
            firstSeenAt: '2026-12-05T10:00:00Z',
            lastSeenAt: '2026-12-05T10:05:00Z',
          },
        },
        removedAccountIds: [BOB_ID, CAROL_ID],
      },
      timeline,
      readings,
    })
    expect(removedRoster.accounts.map(a => a.id)).toEqual([ALICE_ID])
    expect(removedRoster.knownIds.has(BOB_ID)).toBe(false)
    expect(removedRoster.knownIds.has(CAROL_ID)).toBe(false)
    // Even though Carol had the newest reading/timeline, Carol is removed -> fallback selects Alice.
    expect(removedRoster.activeAccountId).toBe(ALICE_ID)

    // Attribution index MUST still keep Bob & Carol's timeline intervals intact so Alice doesn't absorb their calls.
    const { attributeCall } = buildAntigravityAttributionIndex({ timeline, readings })
    expect(attributeCall({ at: t('2026-12-05T10:30:00Z') })).toBe(ALICE_ID)
    expect(attributeCall({ at: t('2026-12-05T11:30:00Z') })).toBe(BOB_ID)
    expect(attributeCall({ at: t('2026-12-05T12:30:00Z') })).toBe(CAROL_ID)

    // If Bob is later re-registered in accountsFile.accounts or becomes activeAccountId, it is NOT excluded.
    const readdedRoster = resolveAntigravityAccountRoster({
      accountsFile: {
        version: 1,
        activeAccountId: CAROL_ID,
        accounts: {
          [BOB_ID]: {
            id: BOB_ID,
            email: 'bob@example.com',
            firstSeenAt: '2026-12-05T11:00:00Z',
            lastSeenAt: '2026-12-05T11:05:00Z',
          },
        },
        removedAccountIds: [BOB_ID, CAROL_ID],
      },
      timeline,
      readings,
    })
    expect(readdedRoster.activeAccountId).toBe(CAROL_ID)
    expect(readdedRoster.accounts.map(a => a.id)).toEqual([CAROL_ID, BOB_ID, ALICE_ID])
  })
})
