import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import zlib from 'zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cleanPrompt } from '../src/claude-limit-sources.js'
import type { LimitCall, LimitPrompt } from '../src/claude-limits.js'
import {
  clearCodexRolloutSignalsMemo,
  collectCodexRolloutSignals,
  computeCodexLimits,
  parseCodexReadingLine,
  parseCodexRolloutLimitErrorLine,
  parseCodexRolloutRateLimitLine,
  readActiveCodexAccountId,
  readCodexReadingLog,
  type CodexFailedCheck,
  type CodexLimitEvent,
  type CodexLimitReading,
} from '../src/codex-limits.js'
import { zstdSupported } from '../src/fs-utils.js'

const t = (s: string): number => Date.parse(s)

function logLine(
  at: string,
  opts: {
    five?: [number, string | null]
    week?: [number, string | null]
    plan?: string
    account?: string
  },
): string {
  return JSON.stringify({
    at,
    ok: true,
    plan: opts.plan ?? 'Plus',
    ...(opts.account ? { account: opts.account } : {}),
    ...(opts.five ? { five_hour: { pct: opts.five[0], resetsAt: opts.five[1] } } : {}),
    ...(opts.week ? { seven_day: { pct: opts.week[0], resetsAt: opts.week[1] } } : {}),
  })
}

function readingOf(line: string): CodexLimitReading {
  const parsed = parseCodexReadingLine(line)
  if (!parsed?.reading) throw new Error(`expected reading: ${line}`)
  return parsed.reading
}

function call(at: string, costUSD: number, chatId = 'chat-a', model = 'gpt-5.3-codex'): LimitCall {
  return {
    at: t(at),
    costUSD,
    tokens: { input: 500, output: 200, cacheRead: 10_000, cacheWrite: 0 },
    model,
    modelName: 'GPT-5.3 Codex',
    unpriced: false,
    chatId,
    chatTitle: `title ${chatId}`,
    chatProject: 'proj',
    chatPath: '/tmp/proj',
  }
}

function tokenCountLine(
  timestamp: string,
  rateLimits: Record<string, unknown>,
): string {
  return JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: 1000 } },
      rate_limits: rateLimits,
    },
  })
}

describe('codex reading log parser', () => {
  it('parses valid readings with normalized plan and account', () => {
    const r = readingOf(logLine('2026-12-12T12:00:00Z', {
      five: [42, '2026-12-12T16:38:31Z'],
      week: [9, '2026-12-19T11:38:31Z'],
      plan: 'plus',
      account: 'acc-1',
    }))
    expect(r.plan).toBe('Plus')
    expect(r.account).toBe('acc-1')
    expect(r.fiveHour).toEqual({ pct: 42, resetsAt: t('2026-12-12T16:38:31Z') })
    expect(r.sevenDay).toEqual({ pct: 9, resetsAt: t('2026-12-19T11:38:31Z') })
  })

  it('drops idle 0% buckets whose reset slides with now + window, while keeping started 0% windows', () => {
    const idle = readingOf(logLine('2026-12-12T12:00:00Z', {
      five: [0, '2026-12-12T17:00:00Z'],
      week: [0, '2026-12-19T12:00:00Z'],
    }))
    expect(idle.fiveHour).toBeUndefined()
    expect(idle.sevenDay).toBeUndefined()

    const activeZero = readingOf(logLine('2026-12-12T12:15:00Z', {
      five: [0, '2026-12-12T17:00:00Z'],
      week: [0, '2026-12-19T11:00:00Z'],
    }))
    expect(activeZero.fiveHour).toEqual({ pct: 0, resetsAt: t('2026-12-12T17:00:00Z') })
    expect(activeZero.sevenDay).toEqual({ pct: 0, resetsAt: t('2026-12-19T11:00:00Z') })
  })

  it('parses failures with account & retryAfter and skips malformed lines', () => {
    expect(parseCodexReadingLine('{"at":"2026-12-12T12:00:00Z","ok":false,"reason":"rate_limited","retryAfter":300,"account":"acc-1"}')?.failure)
      .toEqual({ at: t('2026-12-12T12:00:00Z'), reason: 'rate_limited', retryAfter: 300, account: 'acc-1' })
    expect(parseCodexReadingLine('{"at":"2026-12-12T12:00')).toBeNull()
    expect(parseCodexReadingLine('{"ok":true}')).toBeNull()
  })
})

describe('codex rollout rate_limits parser', () => {
  it('extracts 5h and 7d windows from token_count lines and normalizes plan_type', () => {
    const line = tokenCountLine('2026-12-12T14:33:55.270Z', {
      limit_id: 'codex',
      primary: { used_percent: 96, window_minutes: 300, resets_at: Math.floor(t('2026-12-12T16:38:31Z') / 1000) },
      secondary: { used_percent: 15, window_minutes: 10080, resets_at: Math.floor(t('2026-12-19T11:38:31Z') / 1000) },
      plan_type: 'plus',
      rate_limit_reached_type: null,
    })
    const parsed = parseCodexRolloutRateLimitLine(line, 'acc-1')
    expect(parsed?.reading).toEqual({
      at: t('2026-12-12T14:33:55.270Z'),
      plan: 'Plus',
      account: 'acc-1',
      fiveHour: { pct: 96, resetsAt: t('2026-12-12T16:38:31Z') },
      sevenDay: { pct: 15, resetsAt: t('2026-12-19T11:38:31Z') },
    })
    expect(parsed?.reachedLimit).toBeUndefined()
  })

  it('ignores non-codex limit_ids (e.g. premium/spark) and non-5h/7d windows (Free 30-day)', () => {
    const premium = tokenCountLine('2026-12-12T02:31:02.273Z', {
      limit_id: 'premium',
      primary: { used_percent: 50, window_minutes: 300, resets_at: Math.floor(t('2026-12-12T05:35:40Z') / 1000) },
      plan_type: 'plus',
    })
    expect(parseCodexRolloutRateLimitLine(premium)).toBeNull()

    const freeMonthly = tokenCountLine('2026-11-26T01:26:28.898Z', {
      limit_id: 'codex',
      primary: { used_percent: 10, window_minutes: 43200, resets_at: Math.floor(t('2026-12-26T01:25:51Z') / 1000) },
      secondary: null,
      plan_type: 'free',
    })
    expect(parseCodexRolloutRateLimitLine(freeMonthly)).toBeNull()
  })

  it('rejects stale replayed resets (e.g. fork history re-timestamped days later)', () => {
    const stale = tokenCountLine('2026-12-12T12:00:00Z', {
      limit_id: 'codex',
      primary: { used_percent: 80, window_minutes: 300, resets_at: Math.floor(t('2026-12-10T16:00:00Z') / 1000) },
      plan_type: 'plus',
    })
    expect(parseCodexRolloutRateLimitLine(stale)).toBeNull()
  })

  it('detects rate_limit_reached_type and task_complete usage_limit_exceeded events', () => {
    const reached = tokenCountLine('2026-12-12T02:31:02.087Z', {
      limit_id: 'codex',
      primary: { used_percent: 100, window_minutes: 300, resets_at: Math.floor(t('2026-12-12T05:35:40Z') / 1000) },
      secondary: { used_percent: 16, window_minutes: 10080, resets_at: Math.floor(t('2026-12-18T17:43:21Z') / 1000) },
      plan_type: 'plus',
      rate_limit_reached_type: 'primary',
    })
    expect(parseCodexRolloutRateLimitLine(reached)?.reachedLimit).toBe('five_hour')

    const errLine = JSON.stringify({
      timestamp: '2026-12-12T02:31:02.280Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        error: { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' },
      },
    })
    expect(parseCodexRolloutLimitErrorLine(errLine)).toBe(t('2026-12-12T02:31:02.280Z'))
  })
})

describe('incremental rollout signal scanner & auth account lookup', () => {
  let rootDir: string
  let cacheDir: string

  beforeEach(async () => {
    clearCodexRolloutSignalsMemo()
    rootDir = await mkdtemp(join(tmpdir(), 'codeburn-codex-limits-'))
    cacheDir = join(rootDir, 'cache')
  })

  afterEach(async () => {
    clearCodexRolloutSignalsMemo()
    await rm(rootDir, { recursive: true, force: true })
  })

  it('scans rollouts incrementally, extracts account + readings + usage_limit_exceeded, and caches offsets', async () => {
    const dayDir = join(rootDir, 'sessions', '2026', '12', '12')
    await mkdir(dayDir, { recursive: true })
    const rolloutPath = join(dayDir, 'rollout-2026-12-12T03-35-37-01a267ad-4309-7ab2-8dfb-1d7877219757.jsonl')
    const resets5h = Math.floor(t('2026-12-12T05:35:40Z') / 1000)
    const resets7d = Math.floor(t('2026-12-18T17:43:21Z') / 1000)

    const initialLines = [
      JSON.stringify({
        timestamp: '2026-12-12T00:35:37Z',
        type: 'session_meta',
        payload: { session_id: '01a267ad-4309-7ab2-8dfb-1d7877219757', creator_account_id: 'acc-plus' },
      }),
      tokenCountLine('2026-12-12T00:40:00Z', {
        limit_id: 'codex',
        primary: { used_percent: 20, window_minutes: 300, resets_at: resets5h },
        secondary: { used_percent: 4, window_minutes: 10080, resets_at: resets7d },
        plan_type: 'plus',
      }),
      // Duplicate snapshot 10s later: thinned out.
      tokenCountLine('2026-12-12T00:40:10Z', {
        limit_id: 'codex',
        primary: { used_percent: 20, window_minutes: 300, resets_at: resets5h },
        secondary: { used_percent: 4, window_minutes: 10080, resets_at: resets7d },
        plan_type: 'plus',
      }),
      // Non-codex limit_id: ignored.
      tokenCountLine('2026-12-12T00:40:12Z', {
        limit_id: 'premium',
        primary: null,
        secondary: null,
        plan_type: 'plus',
      }),
    ]
    await writeFile(rolloutPath, initialLines.join('\n') + '\n', 'utf-8')

    const roots = [
      { path: join(rootDir, 'sessions'), label: 'sessions' },
      { path: join(rootDir, 'archived_sessions'), label: 'archived' },
    ]
    const first = await collectCodexRolloutSignals(roots, t('2026-12-01T00:00:00Z'), cacheDir, t('2026-12-12T01:00:00Z'))
    expect(first.readings).toHaveLength(1)
    expect(first.readings[0]!.account).toBe('acc-plus')
    expect(first.readings[0]!.fiveHour?.pct).toBe(20)
    expect(first.events).toHaveLength(0)
    expect(first.sessionAccounts['01a267ad-4309-7ab2-8dfb-1d7877219757']).toBe('acc-plus')

    // Append hitting 100% + usage_limit_exceeded and re-scan incrementally.
    clearCodexRolloutSignalsMemo()
    const appended = [
      tokenCountLine('2026-12-12T02:31:02.087Z', {
        limit_id: 'codex',
        primary: { used_percent: 100, window_minutes: 300, resets_at: resets5h },
        secondary: { used_percent: 16, window_minutes: 10080, resets_at: resets7d },
        plan_type: 'plus',
      }),
      JSON.stringify({
        timestamp: '2026-12-12T02:31:02.280Z',
        type: 'event_msg',
        payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } },
      }),
    ]
    await appendFile(rolloutPath, appended.join('\n') + '\n', 'utf-8')

    const second = await collectCodexRolloutSignals(roots, t('2026-12-01T00:00:00Z'), cacheDir, t('2026-12-12T03:00:00Z'))
    expect(second.readings).toHaveLength(2)
    expect(second.readings[1]!.fiveHour?.pct).toBe(100)
    expect(second.readings[1]!.account).toBe('acc-plus')
    expect(second.events).toEqual([
      {
        limit: 'five_hour',
        at: t('2026-12-12T02:31:02.280Z'),
        resetsAt: resets5h * 1000,
        account: 'acc-plus',
      },
    ])
  })

  it('reads archived .jsonl.zst rollouts when zstd is supported', async () => {
    if (!zstdSupported) return
    const archivedDir = join(rootDir, 'archived_sessions')
    await mkdir(archivedDir, { recursive: true })
    const zstPath = join(archivedDir, 'rollout-2026-12-12T10-00-00-01a267ad-4309-7ab2-8dfb-1d7877219758.jsonl.zst')
    const resets5h = Math.floor(t('2026-12-12T15:00:00Z') / 1000)
    const content = [
      JSON.stringify({ timestamp: '2026-12-12T10:00:00Z', type: 'session_meta', payload: { session_id: '01a267ad-4309-7ab2-8dfb-1d7877219758', creator_account_id: 'acc-zst' } }),
      tokenCountLine('2026-12-12T10:15:00Z', {
        limit_id: 'codex',
        primary: { used_percent: 35, window_minutes: 300, resets_at: resets5h },
        plan_type: 'pro',
      }),
    ].join('\n') + '\n'
    const compressed = (zlib as unknown as { zstdCompressSync: (buf: Buffer) => Buffer }).zstdCompressSync(Buffer.from(content))
    await writeFile(zstPath, compressed)

    const result = await collectCodexRolloutSignals(
      [{ path: archivedDir, label: 'archived' }],
      t('2026-12-01T00:00:00Z'),
      cacheDir,
      t('2026-12-12T11:00:00Z'),
    )
    expect(result.readings).toHaveLength(1)
    expect(result.readings[0]!.plan).toBe('Pro')
    expect(result.readings[0]!.account).toBe('acc-zst')
    expect(result.readings[0]!.fiveHour?.pct).toBe(35)
  })

  it('reads active account_id from CODEX_HOME/auth.json and skips api_key mode', async () => {
    const codexHome = join(rootDir, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    await writeFile(
      join(codexHome, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acc-live-123' } }),
      { mode: 0o600 },
    )
    expect(await readActiveCodexAccountId({ CODEX_HOME: codexHome }, rootDir)).toBe('acc-live-123')

    await writeFile(
      join(codexHome, 'auth.json'),
      JSON.stringify({ auth_mode: 'api_key', OPENAI_API_KEY: 'sk-test' }),
      { mode: 0o600 },
    )
    expect(await readActiveCodexAccountId({ CODEX_HOME: codexHome }, rootDir)).toBeNull()
  })

  it('reads codex-limit-readings.jsonl from disk', async () => {
    const logPath = join(rootDir, 'codex-limit-readings.jsonl')
    await writeFile(logPath, [
      logLine('2026-12-12T12:00:00Z', { five: [12, '2026-12-12T16:38:31Z'], week: [3, '2026-12-19T11:38:31Z'] }),
      '{"at":"2026-12-12T12:05:00Z","ok":false,"reason":"network"}',
      'truncated{',
    ].join('\n') + '\n')
    const log = await readCodexReadingLog(logPath)
    expect(log.readings).toHaveLength(1)
    expect(log.failures).toEqual([{ at: t('2026-12-12T12:05:00Z'), reason: 'network' }])
  })
})

describe('computeCodexLimits', () => {
  it('aligns opening calls to 1-minute windows, stabilizes jitter, and attaches ran-out events', () => {
    // Real Codex shape (2026-12-12): task starts at 00:35:37, resets_at = 05:35:40 (+3s).
    const readings: CodexLimitReading[] = [
      readingOf(logLine('2026-12-12T00:36:00Z', {
        five: [4, '2026-12-12T05:35:40Z'],
        week: [1, '2026-12-18T17:43:21Z'],
        account: 'acc-plus',
      })),
      // Server reset timestamp wobbles by 3s on next check: must stay in the same session.
      readingOf(logLine('2026-12-12T02:31:02Z', {
        five: [100, '2026-12-12T05:35:43Z'],
        week: [16, '2026-12-18T17:43:22Z'],
        account: 'acc-plus',
      })),
      // Second session starts at 11:38:28, resets_at = 16:38:31; weekly window moved to Dec 19 11:38:31.
      readingOf(logLine('2026-12-12T11:40:00Z', {
        five: [5, '2026-12-12T16:38:31Z'],
        week: [1, '2026-12-19T11:38:31Z'],
        account: 'acc-plus',
      })),
      readingOf(logLine('2026-12-12T16:30:00Z', {
        five: [98, '2026-12-12T16:38:31Z'],
        week: [15, '2026-12-19T11:38:31Z'],
        account: 'acc-plus',
      })),
    ]
    const events: CodexLimitEvent[] = [
      {
        limit: 'five_hour',
        at: t('2026-12-12T02:31:02.280Z'),
        resetsAt: t('2026-12-12T05:35:40Z'),
        account: 'acc-plus',
      },
    ]
    const calls: LimitCall[] = [
      call('2026-12-12T00:35:39Z', 5, 'chat-1'),
      call('2026-12-12T02:30:50Z', 15, 'chat-1'),
      call('2026-12-12T11:38:30Z', 6, 'chat-2'),
      call('2026-12-12T16:29:00Z', 14, 'chat-2'),
    ]
    const prompts: LimitPrompt[] = [
      { at: t('2026-12-12T00:35:38Z'), chatId: 'chat-1', text: 'First prompt' },
      { at: t('2026-12-12T11:38:29Z'), chatId: 'chat-2', text: 'Second prompt' },
    ]

    const out = computeCodexLimits({
      now: t('2026-12-12T16:31:00Z'),
      readings,
      failures: [],
      events,
      calls,
      prompts,
      activeAccountId: 'acc-plus',
    })

    // Exactly two measured sessions, no phantom inferred session from the opening call.
    expect(out.sessions).toHaveLength(2)
    const [running, finished] = out.sessions
    expect(running!.running).toBe(true)
    expect(running!.fiveHourPct).toBe(98)
    expect(running!.spentUSD).toBeCloseTo(20, 6)
    expect(running!.chats[0]?.sessionId).toBe('chat-2')

    expect(finished!.running).toBe(false)
    expect(finished!.fiveHourPct).toBe(100)
    expect(finished!.spentUSD).toBeCloseTo(20, 6)
    expect(finished!.ranOut).toEqual({ limit: 'five_hour', at: '2026-12-12T02:31:02.280Z', spentUSD: 20 })

    expect(out.current.session?.id).toBe(running!.id)
    expect(out.current.week?.usedPct).toBe(15)
    expect(out.current.week?.spentUSD).toBeCloseTo(20, 6)
  })

  it('scopes readings, failures, events, and calls to the active ChatGPT account', () => {
    const readings: CodexLimitReading[] = [
      readingOf(logLine('2026-12-12T10:00:00Z', {
        five: [80, '2026-12-12T14:00:00Z'],
        week: [50, '2026-12-19T10:00:00Z'],
        plan: 'Pro',
        account: 'acc-other',
      })),
      readingOf(logLine('2026-12-12T12:00:00Z', {
        five: [25, '2026-12-12T16:30:00Z'],
        week: [5, '2026-12-19T11:30:00Z'],
        plan: 'Plus',
        account: 'acc-active',
      })),
    ]
    const failures: CodexFailedCheck[] = [
      { at: t('2026-12-12T11:00:00Z'), reason: 'auth', account: 'acc-other' },
    ]
    const calls: LimitCall[] = [
      call('2026-12-12T10:05:00Z', 99, 'chat-other'),
      call('2026-12-12T12:05:00Z', 12, 'chat-active'),
      call('2026-12-12T12:10:00Z', 3, 'chat-untagged'),
    ]

    const out = computeCodexLimits({
      now: t('2026-12-12T12:15:00Z'),
      readings,
      failures,
      events: [],
      calls,
      activeAccountId: 'acc-active',
      sessionAccounts: {
        'chat-other': 'acc-other',
        'chat-active': 'acc-active',
      },
    })

    expect(out.sessions).toHaveLength(1)
    expect(out.current.session?.fiveHourPct).toBe(25)
    expect(out.current.session?.spentUSD).toBeCloseTo(15, 6)
    expect(out.current.session?.chats.map(c => c.sessionId).sort()).toEqual(['chat-active', 'chat-untagged'])
    expect(out.current.session?.gaps ?? []).toEqual([])
  })
})

describe('cleanPrompt with MonoCode & Codex wrappers', () => {
  it('strips MonoCode context wrappers and skips machine-generated Codex boilerplate', () => {
    expect(cleanPrompt(
      '<monocode_agents>\nMonoCode adds this, not the user.\n</monocode_agents>\n\nAttached file: /tmp/shot.png\n\n---\n\nFix the sidebar spacing',
    )).toBe('Fix the sidebar spacing')
    expect(cleanPrompt(
      'Attached file: /tmp/shot.png',
    )).toBe('')
    expect(cleanPrompt(
      '<monocode_agents>\nMonoCode adds this, not the user. Truncated before closing tag...',
    )).toBe('')
    expect(cleanPrompt(
      '<monocode_context>\n<soul>x</soul>\n</monocode_context>\n<local_time>Sat</local_time>\n[Heartbeat] An inactivity wake-up from MonoCode',
    )).toBe('')
    expect(cleanPrompt('# AGENTS.md instructions for /Users/me/repo\n<INSTRUCTIONS>')).toBe('')
    expect(cleanPrompt('<environment_context><cwd>/tmp</cwd></environment_context>')).toBe('')
  })
})
