import { describe, expect, it } from 'vitest'

import {
  antigravityAccountId,
  ANTIGRAVITY_LEGACY_ACCOUNT_ID,
  type AntigravityAccountsFile,
  type AntigravityTimelineEntry,
} from '../src/antigravity-accounts.js'
import {
  computeAntigravityLimits,
  groupForModel,
  parseAntigravityReadingLine,
  type AntigravityFailedCheck,
  type AntigravityReading,
} from '../src/antigravity-limits.js'
import type { LimitCall, LimitPrompt } from '../src/claude-limits.js'

const t = (s: string): number => Date.parse(s)

const GROUPS = [
  { id: 'gemini', name: 'Gemini Models', models: ['Gemini 3.1 Pro (High)', 'Gemini 3.5 Flash (High)'] },
  { id: '3p', name: 'Claude and GPT models', models: ['Claude Sonnet 4.6', 'GPT-OSS 120B (Medium)'] },
]

function line(
  at: string,
  groups: Array<{ id: string; five?: [number, string | null]; week?: [number, string | null] }>,
  plan = 'Google AI Pro',
  account?: string,
): string {
  return JSON.stringify({
    at,
    ok: true,
    plan,
    ...(account ? { account } : {}),
    groups: groups.map(g => ({
      id: g.id,
      name: GROUPS.find(x => x.id === g.id)?.name ?? g.id,
      models: GROUPS.find(x => x.id === g.id)?.models ?? [],
      ...(g.five ? { five_hour: { pct: g.five[0], resetsAt: g.five[1] } } : {}),
      ...(g.week ? { seven_day: { pct: g.week[0], resetsAt: g.week[1] } } : {}),
    })),
  })
}

function readingOf(text: string): AntigravityReading {
  const parsed = parseAntigravityReadingLine(text)
  if (!parsed?.reading) throw new Error('not a reading')
  return parsed.reading
}

function call(at: string, costUSD: number, model = 'gemini-4-neon', chatId = 'chat-a'): LimitCall {
  return {
    at: t(at),
    costUSD,
    tokens: { input: 10, output: 20, cacheRead: 1000, cacheWrite: 0 },
    model,
    unpriced: false,
    chatId,
    chatTitle: `title ${chatId}`,
  }
}

describe('reading log', () => {
  it('reads groups with their 5-hour and weekly buckets', () => {
    const r = readingOf(line('2026-11-27T22:00:00Z', [
      { id: 'gemini', five: [12, '2026-11-28T02:02:39Z'], week: [9, '2026-12-04T15:04:49Z'] },
    ]))
    expect(r.plan).toBe('Google AI Pro')
    expect(r.groups[0]).toMatchObject({ id: 'gemini', name: 'Gemini Models', fiveHour: { pct: 12 }, sevenDay: { pct: 9 } })
  })

  it('drops idle buckets: full, with a reset sliding to now + the window, or none', () => {
    const r = readingOf(line('2026-11-27T22:00:00Z', [
      { id: 'gemini', five: [0, '2026-11-28T03:00:00Z'], week: [0, null] },
      { id: '3p', five: [0, '2026-11-28T01:00:00Z'] },
    ]))
    expect(r.groups[0]!.fiveHour).toBeUndefined()
    expect(r.groups[0]!.sevenDay).toBeUndefined()
    // A started window at 0% (tiny use) keeps its fixed reset.
    expect(r.groups[1]!.fiveHour).toEqual({ pct: 0, resetsAt: t('2026-11-28T01:00:00Z') })
  })

  it('reads failures and skips malformed lines', () => {
    expect(parseAntigravityReadingLine('{"at":"2026-11-27T22:00:00Z","ok":false,"reason":"auth"}')?.failure)
      .toEqual({ at: t('2026-11-27T22:00:00Z'), reason: 'auth' })
    expect(parseAntigravityReadingLine('{"at":"2026-11-27T22:00')).toBeNull()
    expect(parseAntigravityReadingLine('{"ok":true,"groups":[]}')).toBeNull()
  })
})

describe('groups', () => {
  it('puts each model in the group that lists its family', () => {
    expect(groupForModel('gemini-4-neon', GROUPS)).toBe('gemini')
    expect(groupForModel('claude-sonnet-4-6', GROUPS)).toBe('3p')
    expect(groupForModel('gpt-oss-120b-medium', GROUPS)).toBe('3p')
  })

  it('falls back to the group ids when no models are listed', () => {
    const bare = GROUPS.map(g => ({ ...g, models: [] }))
    expect(groupForModel('gemini-3.8-flash-n', bare)).toBe('gemini')
    expect(groupForModel('claude-opus-4-6', bare)).toBe('3p')
  })
})

describe('computeAntigravityLimits', () => {
  // Measured 2026-11-27: the first call at 15:04:48.97 opened a week that
  // Antigravity reported as resetting at 15:04:49 seven days later.
  const readings = [
    readingOf(line('2026-11-27T15:10:00Z', [
      { id: 'gemini', five: [4, '2026-11-27T20:04:49Z'], week: [3, '2026-12-04T15:04:49Z'] },
      { id: '3p', five: [0, '2026-11-27T20:10:00Z'], week: [0, null] },
    ])),
    readingOf(line('2026-11-27T19:00:00Z', [
      { id: 'gemini', five: [40, '2026-11-27T20:04:49Z'], week: [30, '2026-12-04T15:04:49Z'] },
    ])),
  ]
  const calls = [
    call('2026-11-27T15:04:48.972Z', 1),
    call('2026-11-27T18:30:00Z', 9),
    call('2026-11-27T16:00:00Z', 5, 'claude-sonnet-4-6', 'chat-b'),
  ]
  const out = computeAntigravityLimits({ now: t('2026-11-27T19:30:00Z'), readings, failures: [], calls })

  it('keeps the call that opened a window inside it', () => {
    const gemini = out.groups.find(g => g.id === 'gemini')!.report
    expect(gemini.sessions).toHaveLength(1)
    const session = gemini.sessions[0]!
    expect(session.startInferred).toBe(false)
    expect(session.start).toBe('2026-11-27T15:04:00.000Z')
    expect(session.spentUSD).toBe(10)
    expect(session.fiveHourPct).toBe(40)
    expect(gemini.current.week?.start).toBe('2026-11-27T15:04:00.000Z')
    expect(gemini.current.week?.spentUSD).toBe(10)
    expect(gemini.current.week?.usedPct).toBe(30)
  })

  it('splits spend by quota group', () => {
    const third = out.groups.find(g => g.id === '3p')!
    expect(third.name).toBe('Claude and GPT models')
    expect(third.report.sessions).toHaveLength(1)
    expect(third.report.sessions[0]!.spentUSD).toBe(5)
    // No reading names its window, so it is inferred from the call.
    expect(third.report.sessions[0]!.startInferred).toBe(true)
    expect(third.report.sessions[0]!.start).toBe('2026-11-27T16:00:00.000Z')
  })

  it('reports the plan and the newest reading', () => {
    expect(out.plan).toBe('Google AI Pro')
    expect(out.readingsThrough).toBe('2026-11-27T19:00:00.000Z')
  })

  it('still lists both groups before any reading', () => {
    const bare = computeAntigravityLimits({ now: t('2026-11-27T19:30:00Z'), readings: [], failures: [], calls })
    expect(bare.groups.map(g => g.id)).toEqual(['gemini', '3p'])
    expect(bare.groups[0]!.report.sessions[0]!.spentUSD).toBe(10)
  })

  it('keeps the first session after a moved weekly reset inside the new week despite stale local polls', () => {
    // Reproduces an Antigravity early weekly reset at 21:51:20Z (shifted 1m to
    // 21:50:00Z) where stale local snapshots kept reporting the old week until
    // 21:53:46Z and bounced back at 22:01:47Z, while back-to-back calls across
    // 02:50Z left the first session unbracketed on the right.
    const movedReadings = [
      readingOf(line('2026-12-03T17:22:00Z', [
        { id: 'gemini', five: [10, '2026-12-03T22:17:14Z'], week: [10, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:49:47Z', [
        { id: 'gemini', five: [10.63, '2026-12-06T00:17:14Z'], week: [57.58, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:51:46Z', [
        { id: 'gemini', five: [10.63, '2026-12-06T00:17:14Z'], week: [57.58, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:53:46Z', [
        { id: 'gemini', five: [10.63, '2026-12-06T00:17:14Z'], week: [57.58, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:55:46Z', [
        { id: 'gemini', five: [0.29, '2026-12-06T02:51:20Z'], week: [0.07, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T22:01:47Z', [
        { id: 'gemini', five: [11.66, '2026-12-06T00:17:14Z'], week: [57.21, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-06T02:51:07Z', [
        { id: 'gemini', five: [41.25, '2026-12-06T02:51:20Z'], week: [10.58, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-06T07:51:08Z', [
        { id: 'gemini', five: [31.44, '2026-12-06T07:51:20Z'], week: [17.74, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-06T12:51:02Z', [
        { id: 'gemini', five: [31.15, '2026-12-06T12:51:20Z'], week: [26.09, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-06T13:44:19Z', [
        { id: 'gemini', five: [10.2, '2026-12-06T17:51:20Z'], week: [29.12, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
    ]
    const movedCalls = [
      call('2026-12-04T10:00:00Z', 1000),
      call('2026-12-05T21:49:39Z', 15),
      call('2026-12-05T21:50:10Z', 3),
      call('2026-12-06T02:49:12Z', 128),
      call('2026-12-06T02:50:12Z', 87),
      call('2026-12-06T07:51:11Z', 143),
      call('2026-12-06T12:54:40Z', 32),
    ]
    const report = computeAntigravityLimits({
      now: t('2026-12-06T13:45:00Z'),
      readings: movedReadings,
      failures: [],
      calls: movedCalls,
    }).groups.find(g => g.id === 'gemini')!.report

    expect(report.current.week?.start).toBe('2026-12-05T21:50:00.000Z')
    expect(report.current.week?.usedPct).toBe(29.12)
    expect(report.current.week?.sessions.map(s => s.id)).toEqual([
      '2026-12-06T02:50:00.000Z',
      '2026-12-06T07:50:00.000Z',
      '2026-12-06T12:50:00.000Z',
      '2026-12-06T17:50:00.000Z',
    ])
    const first = report.sessions.find(s => s.id === '2026-12-06T02:50:00.000Z')!
    // Estimated from the new week's ratio (~29.12 / $393 = 0.074%/$, $131 -> ~9.7%),
    // not the previous week's ratio (~57.58 / $1015 = 0.057%/$, ~7.4%).
    expect(first.weekPct).toBeCloseTo(9.7, 0)
  })

  it('estimates fullWeekUSD for previous weeks that ended on early resets and excludes old plans from fullWeekAverage', () => {
    const multiResetReadings = [
      // W1: Pro plan, ended early on upgrade to Ultra.
      readingOf(line('2026-11-28T21:10:00Z', [
        { id: 'gemini', week: [40, '2026-12-04T15:04:49Z'] },
      ], 'Google AI Pro')),
      // W2: Ultra, ended early after ~2.5 days, with a small tail call after the last reading.
      readingOf(line('2026-11-28T21:40:00Z', [
        { id: 'gemini', week: [0, '2026-12-05T21:32:55Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-11-30T23:30:00Z', [
        { id: 'gemini', week: [28, '2026-12-05T21:32:55Z'] },
      ], 'Google AI Ultra')),
      // W3: Ultra, ended early after ~2.25 days.
      readingOf(line('2026-12-01T11:20:00Z', [
        { id: 'gemini', week: [0, '2026-12-08T11:15:32Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-02T23:30:00Z', [
        { id: 'gemini', week: [40, '2026-12-08T11:15:34Z'] },
      ], 'Google AI Ultra')),
      // W4: Ultra, running now.
      readingOf(line('2026-12-03T17:25:00Z', [
        { id: 'gemini', week: [0, '2026-12-10T17:17:11Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:00:00Z', [
        { id: 'gemini', week: [50, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
    ]
    const multiResetCalls = [
      // W1 Pro: $40 for 40% => $100 full week.
      call('2026-11-28T20:00:00Z', 40),
      // W2 Ultra: $560 by 23:30 (28% => $2,000), plus $100 unmeasured after the last reading.
      call('2026-11-29T12:00:00Z', 560),
      call('2026-12-01T00:30:00Z', 100),
      // W3 Ultra: $760 for 40% => $1,900 full week.
      call('2026-12-02T12:00:00Z', 760),
      // W4 Ultra (running): $900 for 50% => $1,800 full week.
      call('2026-12-04T12:00:00Z', 900),
    ]
    const report = computeAntigravityLimits({
      now: t('2026-12-05T21:10:00Z'),
      readings: multiResetReadings,
      failures: [],
      calls: multiResetCalls,
    }).groups.find(g => g.id === 'gemini')!.report

    expect(report.weeks).toHaveLength(4)
    const [w4, w3, w2, w1] = report.weeks
    expect(w4!.running).toBe(true)
    expect(w4!.fullWeekUSD).toBeCloseTo(1800)

    expect(w3!.endReason).toBe('moved')
    expect(w3!.usedQuality).toBe('measured')
    expect(w3!.fullWeekUSD).toBeCloseTo(1900)
    expect(w3!.fullWeekQuality).toBe('estimated')

    expect(w2!.endReason).toBe('moved')
    expect(w2!.spentUSD).toBe(660)
    expect(w2!.usedQuality).toBe('lowerBound')
    // Must use the $560 measured up to the peak reading, not $660.
    expect(w2!.fullWeekUSD).toBeCloseTo(2000)
    expect(w2!.fullWeekQuality).toBe('estimated')

    expect(w1!.endReason).toBe('moved')
    expect(w1!.fullWeekUSD).toBeCloseTo(100)
    expect(w1!.fullWeekQuality).toBe('estimated')

    // Average over the current plan (Google AI Ultra: W2 $2,000 and W3 $1,900),
    // excluding W1 from Google AI Pro ($100).
    expect(report.fullWeekAverage).toEqual({ usd: 1950, basis: 2 })
  })

  it('cuts at nominal start when stale cached old-week readings follow an early reset', () => {
    const staleBoundaryReadings = [
      readingOf(line('2026-12-03T17:22:00Z', [
        { id: 'gemini', week: [0, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:49:47Z', [
        { id: 'gemini', week: [50, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      // Cached stale repeats of the old window after the new cycle already began at 21:51:20Z.
      readingOf(line('2026-12-05T21:51:46Z', [
        { id: 'gemini', week: [50, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-05T21:53:46Z', [
        { id: 'gemini', week: [50, '2026-12-10T17:17:14Z'] },
      ], 'Google AI Ultra')),
      // First reading of the fresh cycle (nominal start 21:50:00Z after 1-minute lead).
      readingOf(line('2026-12-05T21:55:46Z', [
        { id: 'gemini', week: [0.1, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
      readingOf(line('2026-12-06T03:00:00Z', [
        { id: 'gemini', week: [10, '2026-12-12T21:51:20Z'] },
      ], 'Google AI Ultra')),
    ]
    const staleBoundaryCalls = [
      call('2026-12-05T21:49:00Z', 900),
      // Spend in the new cycle before the first new-cycle reading arrived.
      call('2026-12-05T21:52:00Z', 3),
      call('2026-12-06T02:00:00Z', 127),
    ]
    const report = computeAntigravityLimits({
      now: t('2026-12-06T03:05:00Z'),
      readings: staleBoundaryReadings,
      failures: [],
      calls: staleBoundaryCalls,
    }).groups.find(g => g.id === 'gemini')!.report

    const [current, previous] = report.weeks
    expect(current!.start).toBe('2026-12-05T21:50:00.000Z')
    expect(current!.spentUSD).toBe(130)
    expect(current!.fullWeekUSD).toBeCloseTo(1300)

    expect(previous!.end).toBe('2026-12-05T21:50:00.000Z')
    expect(previous!.spentUSD).toBe(900)
    expect(previous!.usedQuality).toBe('measured')
    expect(previous!.fullWeekUSD).toBeCloseTo(1800)
  })

  it('does not split a window when Antigravity reset timestamps jitter across a :30 boundary', () => {
    const jitterReadings = [
      readingOf(line('2026-12-01T11:20:00Z', [
        { id: 'gemini', five: [10, '2026-12-01T16:15:29Z'], week: [10, '2026-12-08T11:15:29Z'] },
      ])),
      readingOf(line('2026-12-01T13:00:00Z', [
        { id: 'gemini', five: [40, '2026-12-01T16:15:32Z'], week: [25, '2026-12-08T11:15:32Z'] },
      ])),
    ]
    const jitterCalls = [
      call('2026-12-01T11:16:00Z', 100),
      call('2026-12-01T12:30:00Z', 150),
    ]
    const report = computeAntigravityLimits({
      now: t('2026-12-01T13:05:00Z'),
      readings: jitterReadings,
      failures: [],
      calls: jitterCalls,
    }).groups.find(g => g.id === 'gemini')!.report

    expect(report.sessions).toHaveLength(1)
    expect(report.sessions[0]!.spentUSD).toBe(250)
    expect(report.sessions[0]!.fiveHourPct).toBe(40)
    expect(report.weeks.filter(w => !w.startInferred)).toHaveLength(1)
    expect(report.current.week!.spentUSD).toBe(250)
    expect(report.current.week!.usedPct).toBe(25)
    expect(report.current.week!.fullWeekUSD).toBeCloseTo(1000)
  })

  it('omits multi-account fields on untagged single-account logs (backwards compatibility)', () => {
    expect(out.accountId).toBeUndefined()
    expect(out.activeAccountId).toBeUndefined()
    expect(out.accounts).toBeUndefined()
  })
})

describe('multi-account Antigravity limits', () => {
  const PRO_ID = antigravityAccountId('pro@example.com')
  const ULTRA_ID = antigravityAccountId('ultra@example.com')
  const IDLE_ID = antigravityAccountId('idle@example.com')

  it('parses optional account on both ok:true and ok:false reading lines', () => {
    const okTagged = parseAntigravityReadingLine(line(
      '2026-12-05T10:00:00Z',
      [{ id: 'gemini', five: [10, '2026-12-05T15:00:00Z'] }],
      'Google AI Pro',
      PRO_ID,
    ))
    expect(okTagged?.reading?.account).toBe(PRO_ID)

    const failTagged = parseAntigravityReadingLine(JSON.stringify({
      at: '2026-12-05T10:05:00Z',
      ok: false,
      reason: 'auth',
      account: PRO_ID,
    }))
    expect(failTagged?.failure).toEqual({
      at: t('2026-12-05T10:05:00Z'),
      reason: 'auth',
      account: PRO_ID,
    })

    // Untagged lines remain free of an account property.
    const okUntagged = parseAntigravityReadingLine(line(
      '2026-12-05T10:00:00Z',
      [{ id: 'gemini', five: [10, '2026-12-05T15:00:00Z'] }],
    ))
    expect(okUntagged?.reading).not.toHaveProperty('account')
  })

  it('strictly isolates interleaved Pro and Ultra accounts with overlapping 5h windows, distinct weekly schedules, failures, prompts, and legacy data', () => {
    const accountsFile: AntigravityAccountsFile = {
      version: 1,
      activeAccountId: ULTRA_ID,
      accounts: {
        [PRO_ID]: {
          id: PRO_ID,
          email: 'pro@example.com',
          label: 'Personal Pro',
          plan: 'Google AI Pro',
          firstSeenAt: '2026-12-01T00:00:00Z',
          lastSeenAt: '2026-12-05T13:30:00Z',
        },
        [ULTRA_ID]: {
          id: ULTRA_ID,
          email: 'ultra@example.com',
          label: 'Work Ultra',
          plan: 'Google AI Ultra',
          firstSeenAt: '2026-12-01T00:00:00Z',
          lastSeenAt: '2026-12-05T14:00:00Z',
        },
        [IDLE_ID]: {
          id: IDLE_ID,
          email: 'idle@example.com',
          label: 'Unused Account',
          plan: 'Google AI Free',
          firstSeenAt: '2026-12-01T00:00:00Z',
          lastSeenAt: '2026-12-02T00:00:00Z',
        },
      },
    }

    // Legacy reading + call occurred on Dec 4 before tracking started on Dec 5 10:00.
    // On Dec 5, Pro (5h 10:00..15:00, week resets Dec 12 10:00) and Ultra
    // (5h 11:00..16:00, week resets Dec 11 18:00) interleave multiple times!
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T10:00:00Z', account: PRO_ID, source: 'local', cascadeId: 'chat-pro' },
      { at: '2026-12-05T11:00:00Z', account: ULTRA_ID, source: 'local', cascadeId: 'chat-shared' },
      { at: '2026-12-05T12:00:00Z', account: PRO_ID, source: 'local', cascadeId: 'chat-shared' },
      { at: '2026-12-05T13:00:00Z', account: ULTRA_ID, source: 'local', cascadeId: 'chat-ultra' },
    ]

    const readings: AntigravityReading[] = [
      // Legacy untagged reading on Dec 4.
      readingOf(line('2026-12-04T12:00:00Z', [
        { id: 'gemini', five: [25, '2026-12-04T15:00:00Z'], week: [20, '2026-12-11T10:00:00Z'] },
      ], 'Google AI Pro')),
      // Pro reading #1 (10:15): 20% 5h, 10% week.
      readingOf(line('2026-12-05T10:15:00Z', [
        { id: 'gemini', five: [20, '2026-12-05T15:01:00Z'], week: [10, '2026-12-12T10:01:00Z'] },
      ], 'Google AI Pro', PRO_ID)),
      // Ultra reading #1 (11:15): 10% 5h, 5% week (completely different 5h & 7d resets!).
      readingOf(line('2026-12-05T11:15:00Z', [
        { id: 'gemini', five: [10, '2026-12-05T16:01:00Z'], week: [5, '2026-12-11T18:01:00Z'] },
      ], 'Google AI Ultra', ULTRA_ID)),
      // Pro reading #2 (12:30): 40% 5h, 20% week (same Pro window, never split!).
      readingOf(line('2026-12-05T12:30:00Z', [
        { id: 'gemini', five: [40, '2026-12-05T15:01:00Z'], week: [20, '2026-12-12T10:01:00Z'] },
      ], 'Google AI Pro', PRO_ID)),
      // Ultra reading #2 (13:30): 25% 5h, 10% week (same Ultra window, never split!).
      readingOf(line('2026-12-05T13:30:00Z', [
        { id: 'gemini', five: [25, '2026-12-05T16:01:00Z'], week: [10, '2026-12-11T18:01:00Z'] },
      ], 'Google AI Ultra', ULTRA_ID)),
    ]

    const failures: AntigravityFailedCheck[] = [
      // Pre-tracking untagged failure -> legacy only.
      { at: t('2026-12-04T11:00:00Z'), reason: 'network' },
      // Tagged failure on Pro -> Pro only.
      { at: t('2026-12-05T10:30:00Z'), reason: 'auth', account: PRO_ID },
      // Untagged failure while Pro is active at 12:15 -> Pro only (NOT Ultra!).
      { at: t('2026-12-05T12:15:00Z'), reason: 'network' },
    ]

    const calls: LimitCall[] = [
      // Legacy spend: $15 -> 25% of $60 session / 20% of $75 week.
      call('2026-12-04T10:30:00Z', 15, 'gemini-4-neon', 'chat-legacy'),
      // Pro spend: $20 at 10:05 + $20 at 12:10 = $40 -> 40% 5h ($100 fullSession), 20% week ($200 fullWeek).
      call('2026-12-05T10:05:00Z', 20, 'gemini-4-neon', 'chat-pro'),
      call('2026-12-05T12:10:00Z', 20, 'gemini-4-neon', 'chat-shared'),
      // Ultra spend: $80 at 11:05 + $120 at 13:10 = $200 -> 25% 5h ($800 fullSession), 10% week ($2000 fullWeek).
      call('2026-12-05T11:05:00Z', 80, 'gemini-4-neon', 'chat-shared'),
      call('2026-12-05T13:10:00Z', 120, 'gemini-4-neon', 'chat-ultra'),
    ]

    const prompts: LimitPrompt[] = [
      { at: t('2026-12-05T10:04:00Z'), chatId: 'chat-pro', text: 'pro prompt' },
      { at: t('2026-12-05T11:04:00Z'), chatId: 'chat-shared', text: 'shared on ultra' },
      { at: t('2026-12-05T12:09:00Z'), chatId: 'chat-shared', text: 'shared on pro' },
      { at: t('2026-12-05T13:09:00Z'), chatId: 'chat-ultra', text: 'ultra prompt' },
    ]

    const now = t('2026-12-05T13:45:00Z')

    // Default selection -> active account (Ultra).
    const ultraOut = computeAntigravityLimits({ now, readings, failures, calls, prompts, accountsFile, timeline })
    expect(ultraOut.accountId).toBe(ULTRA_ID)
    expect(ultraOut.activeAccountId).toBe(ULTRA_ID)
    expect(ultraOut.plan).toBe('Google AI Ultra')
    expect(ultraOut.readingsThrough).toBe('2026-12-05T13:30:00.000Z')

    // Accounts ordering: active (Ultra) first, then Pro (newer lastSeenAt), Idle, then legacy LAST.
    expect(ultraOut.accounts?.map(a => a.id)).toEqual([ULTRA_ID, PRO_ID, IDLE_ID, ANTIGRAVITY_LEGACY_ACCOUNT_ID])
    expect(ultraOut.accounts?.[0]).toMatchObject({ id: ULTRA_ID, active: true, hasReadings: true, hasCalls: true })
    expect(ultraOut.accounts?.[2]).toMatchObject({ id: IDLE_ID, active: false, hasReadings: false, hasCalls: false })
    expect(ultraOut.accounts?.[3]).toMatchObject({ id: ANTIGRAVITY_LEGACY_ACCOUNT_ID, isLegacy: true, active: false, hasReadings: true, hasCalls: true })

    const ultraGemini = ultraOut.groups.find(g => g.id === 'gemini')!.report
    expect(ultraGemini.sessions).toHaveLength(1)
    expect(ultraGemini.sessions[0]!.start).toBe('2026-12-05T11:00:00.000Z')
    expect(ultraGemini.sessions[0]!.end).toBe('2026-12-05T16:00:00.000Z')
    expect(ultraGemini.sessions[0]!.spentUSD).toBe(200)
    expect(ultraGemini.sessions[0]!.fiveHourPct).toBe(25)
    expect(ultraGemini.sessions[0]!.fullSessionUSD).toBeCloseTo(800)
    expect(ultraGemini.weeks.filter(w => !w.startInferred)).toHaveLength(1)
    expect(ultraGemini.weeks.filter(w => w.endReason === 'moved' || w.endReason === 'early_reset')).toHaveLength(0)
    expect(ultraGemini.current.week!.endReason).toBe('running')
    expect(ultraGemini.current.week!.spentUSD).toBe(200)
    expect(ultraGemini.current.week!.usedPct).toBe(10)
    expect(ultraGemini.current.week!.fullWeekUSD).toBeCloseTo(2000)
    // Interleaved Pro readings must NOT trigger a false planRestart or gaps on Ultra.
    expect(ultraGemini.rate.restartedAt).toBeNull()
    expect(ultraGemini.gaps).toHaveLength(0)
    // Shared chat prompts must keep ONLY Ultra's prompt on Ultra!
    const ultraSharedChat = ultraGemini.sessions[0]!.chats.find(c => c.sessionId === 'chat-shared')!
    expect(ultraSharedChat.prompts.map(p => p.text)).toEqual(['shared on ultra'])

    // Explicit selection -> Pro account.
    const proOut = computeAntigravityLimits({ now, readings, failures, calls, prompts, accountsFile, timeline, accountId: PRO_ID })
    expect(proOut.accountId).toBe(PRO_ID)
    expect(proOut.plan).toBe('Google AI Pro')
    expect(proOut.readingsThrough).toBe('2026-12-05T12:30:00.000Z')
    const proGemini = proOut.groups.find(g => g.id === 'gemini')!.report
    expect(proGemini.sessions).toHaveLength(1)
    expect(proGemini.sessions[0]!.start).toBe('2026-12-05T10:00:00.000Z')
    expect(proGemini.sessions[0]!.end).toBe('2026-12-05T15:00:00.000Z')
    expect(proGemini.sessions[0]!.spentUSD).toBe(40)
    expect(proGemini.sessions[0]!.fiveHourPct).toBe(40)
    expect(proGemini.sessions[0]!.fullSessionUSD).toBeCloseTo(100)
    expect(proGemini.weeks.filter(w => !w.startInferred)).toHaveLength(1)
    expect(proGemini.weeks.filter(w => w.endReason === 'moved' || w.endReason === 'early_reset')).toHaveLength(0)
    expect(proGemini.current.week!.spentUSD).toBe(40)
    expect(proGemini.current.week!.usedPct).toBe(20)
    expect(proGemini.current.week!.fullWeekUSD).toBeCloseTo(200)
    expect(proGemini.rate.restartedAt).toBeNull()
    // Pro gets its tagged failure and untagged-during-Pro failure (2 gaps separated by 10:15 success? Wait: 10:30 and 12:15 are consecutive failures with no Pro success between them -> 1 gap from 10:30 to 12:15!).
    expect(proGemini.gaps).toHaveLength(1)
    const proSharedChat = proGemini.sessions[0]!.chats.find(c => c.sessionId === 'chat-shared')!
    expect(proSharedChat.prompts.map(p => p.text)).toEqual(['shared on pro'])

    // Explicit selection -> legacy bucket.
    const legacyOut = computeAntigravityLimits({ now, readings, failures, calls, prompts, accountsFile, timeline, accountId: ANTIGRAVITY_LEGACY_ACCOUNT_ID })
    expect(legacyOut.accountId).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(legacyOut.plan).toBe('Google AI Pro')
    const legacyGemini = legacyOut.groups.find(g => g.id === 'gemini')!.report
    expect(legacyGemini.sessions).toHaveLength(1)
    expect(legacyGemini.sessions[0]!.spentUSD).toBe(15)
    expect(legacyGemini.gaps).toHaveLength(1)
    expect(legacyGemini.gaps[0]!.from).toBe('2026-12-04T11:00:00.000Z')

    // Idle account with 0 readings falls back to registry plan without leaking other accounts.
    const idleOut = computeAntigravityLimits({ now, readings, failures, calls, prompts, accountsFile, timeline, accountId: IDLE_ID })
    expect(idleOut.accountId).toBe(IDLE_ID)
    expect(idleOut.plan).toBe('Google AI Free')
    expect(idleOut.readingsThrough).toBeNull()
    expect(idleOut.groups.find(g => g.id === 'gemini')!.report.sessions).toHaveLength(0)

    // Unknown account ID returns empty report with the real accounts list (no crash, no mixing).
    const unknownOut = computeAntigravityLimits({ now, readings, failures, calls, prompts, accountsFile, timeline, accountId: 'acc_0000000000000000' })
    expect(unknownOut.accountId).toBe('acc_0000000000000000')
    expect(unknownOut.plan).toBeNull()
    expect(unknownOut.readingsThrough).toBeNull()
    expect(unknownOut.accounts?.map(a => a.id)).toEqual([ULTRA_ID, PRO_ID, IDLE_ID, ANTIGRAVITY_LEGACY_ACCOUNT_ID])
    expect(unknownOut.groups.find(g => g.id === 'gemini')!.report.sessions).toHaveLength(0)
  })

  it('omits legacy from accounts list when legacy has neither readings nor calls', () => {
    const accountsFile: AntigravityAccountsFile = {
      version: 1,
      activeAccountId: PRO_ID,
      accounts: {
        [PRO_ID]: {
          id: PRO_ID,
          email: 'pro@example.com',
          plan: 'Google AI Pro',
          firstSeenAt: '2026-12-05T10:00:00Z',
          lastSeenAt: '2026-12-05T11:00:00Z',
        },
      },
    }
    const readings = [
      readingOf(line('2026-12-05T10:30:00Z', [
        { id: 'gemini', five: [10, '2026-12-05T15:00:00Z'] },
      ], 'Google AI Pro', PRO_ID)),
    ]
    const calls = [call('2026-12-05T10:10:00Z', 10)]
    const out = computeAntigravityLimits({
      now: t('2026-12-05T11:00:00Z'),
      readings,
      failures: [],
      calls,
      accountsFile,
      timeline: [{ at: '2026-12-05T10:00:00Z', account: PRO_ID }],
    })
    expect(out.accounts?.map(a => a.id)).toEqual([PRO_ID])
    expect(out.accounts?.some(a => a.isLegacy)).toBe(false)
  })

  it('handles 150,000 legacy calls without throwing a Math.max spread stack overflow', () => {
    const accountsFile: AntigravityAccountsFile = {
      version: 1,
      activeAccountId: PRO_ID,
      accounts: {
        [PRO_ID]: {
          id: PRO_ID,
          email: 'pro@example.com',
          plan: 'Google AI Pro',
          firstSeenAt: '2026-12-05T10:00:00Z',
          lastSeenAt: '2026-12-05T11:00:00Z',
        },
      },
    }
    const baseMs = t('2026-12-01T00:00:00Z')
    const count = 150_000
    const calls: LimitCall[] = new Array(count)
    for (let i = 0; i < count; i++) {
      calls[i] = {
        at: baseMs + i * 1000,
        costUSD: 0.01,
        tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
        model: 'gemini-4-neon',
        unpriced: false,
        chatId: 'chat-legacy',
        chatTitle: 'title chat-legacy',
      }
    }
    const out = computeAntigravityLimits({
      now: t('2026-12-05T11:00:00Z'),
      readings: [
        readingOf(line('2026-12-05T10:05:00Z', [
          { id: 'gemini', five: [10, '2026-12-05T15:00:00Z'] },
        ], 'Google AI Pro', PRO_ID)),
      ],
      failures: [],
      calls,
      accountsFile,
      timeline: [{ at: '2026-12-05T10:00:00Z', account: PRO_ID }],
    })
    const legacyAcc = out.accounts?.find(a => a.id === ANTIGRAVITY_LEGACY_ACCOUNT_ID)
    expect(legacyAcc).toBeDefined()
    expect(legacyAcc?.lastSeenAt).toBe(new Date(baseMs + (count - 1) * 1000).toISOString())
  })

  it('hides removedAccountIds from accounts list while still allowing explicit --account selection', () => {
    const accountsFile: AntigravityAccountsFile = {
      version: 1,
      activeAccountId: ULTRA_ID,
      accounts: {
        [ULTRA_ID]: {
          id: ULTRA_ID,
          email: 'ultra@example.com',
          plan: 'Google AI Ultra',
          firstSeenAt: '2026-12-05T11:00:00Z',
          lastSeenAt: '2026-12-05T11:30:00Z',
        },
      },
      removedAccountIds: [PRO_ID],
    }
    const readings = [
      readingOf(line('2026-12-05T10:15:00Z', [
        { id: 'gemini', five: [20, '2026-12-05T15:01:00Z'] },
      ], 'Google AI Pro', PRO_ID)),
      readingOf(line('2026-12-05T11:15:00Z', [
        { id: 'gemini', five: [10, '2026-12-05T16:01:00Z'] },
      ], 'Google AI Ultra', ULTRA_ID)),
    ]
    const timeline: AntigravityTimelineEntry[] = [
      { at: '2026-12-05T10:00:00Z', account: PRO_ID },
      { at: '2026-12-05T11:00:00Z', account: ULTRA_ID },
    ]
    const calls = [
      call('2026-12-05T10:05:00Z', 20),
      call('2026-12-05T11:05:00Z', 80),
    ]
    const ultraOut = computeAntigravityLimits({
      now: t('2026-12-05T11:30:00Z'),
      readings,
      failures: [],
      calls,
      accountsFile,
      timeline,
    })
    expect(ultraOut.accounts?.map(a => a.id)).toEqual([ULTRA_ID])
    expect(ultraOut.groups.find(g => g.id === 'gemini')!.report.sessions[0]!.spentUSD).toBe(80)

    const explicitRemoved = computeAntigravityLimits({
      now: t('2026-12-05T11:30:00Z'),
      readings,
      failures: [],
      calls,
      accountsFile,
      timeline,
      accountId: PRO_ID,
    })
    expect(explicitRemoved.accountId).toBe(PRO_ID)
    expect(explicitRemoved.accounts?.map(a => a.id)).toEqual([ULTRA_ID])
    expect(explicitRemoved.groups.find(g => g.id === 'gemini')!.report.sessions[0]!.spentUSD).toBe(20)
  })
})
