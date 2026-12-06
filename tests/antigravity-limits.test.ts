import { describe, expect, it } from 'vitest'

import {
  computeAntigravityLimits,
  groupForModel,
  parseAntigravityReadingLine,
  type AntigravityReading,
} from '../src/antigravity-limits.js'
import type { LimitCall } from '../src/claude-limits.js'

const t = (s: string): number => Date.parse(s)

const GROUPS = [
  { id: 'gemini', name: 'Gemini Models', models: ['Gemini 3.1 Pro (High)', 'Gemini 3.5 Flash (High)'] },
  { id: '3p', name: 'Claude and GPT models', models: ['Claude Sonnet 4.6', 'GPT-OSS 120B (Medium)'] },
]

function line(at: string, groups: Array<{ id: string; five?: [number, string | null]; week?: [number, string | null] }>, plan = 'Google AI Pro'): string {
  return JSON.stringify({
    at,
    ok: true,
    plan,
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
})
