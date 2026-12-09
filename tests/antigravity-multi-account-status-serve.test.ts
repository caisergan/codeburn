import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'

import { describe, expect, it, vi } from 'vitest'

import {
  ANTIGRAVITY_ACCOUNTS_FILE,
  ANTIGRAVITY_LEGACY_ACCOUNT_ID,
  ANTIGRAVITY_TIMELINE_FILE,
  antigravityAccountId,
  type AntigravityAccountsFile,
} from '../src/antigravity-accounts.js'
import { ANTIGRAVITY_READING_LOG_FILE } from '../src/antigravity-limits.js'
import { DAILY_CACHE_VERSION } from '../src/daily-cache.js'
import { utcDaysAgo } from './fixtures/clock.js'

vi.setConfig({ testTimeout: 60_000 })

const ALICE_ID = antigravityAccountId('alice@example.com')
const BOB_ID = antigravityAccountId('bob@example.com')

function runCli(args: string[], home: string, extraEnv: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      HOME: home,
      USERPROFILE: home,
      TZ: 'UTC',
      ...extraEnv,
    },
    encoding: 'utf-8',
    timeout: 30_000,
  })
}

function statusLineEvent(at: string, conversationId: string, model: string, inputTokens: number, outputTokens: number): string {
  return JSON.stringify({
    at,
    conversationId,
    model,
    usage: {
      inputTokens,
      outputTokens,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    },
  })
}

async function seedFixture(home: string) {
  const cacheDir = join(home, '.cache', 'codeburn')
  await mkdir(cacheDir, { recursive: true })
  // Create a Claude projects root so serve.ts arms at least one watcher cleanly.
  await mkdir(join(home, '.claude', 'projects'), { recursive: true })

  const legacyDay = utcDaysAgo(10)
  const dayA = utcDaysAgo(5)
  const dayB = utcDaysAgo(2)

  // Three Antigravity conversations across three distinct days and models:
  // - legacyDay: before tracking started -> legacy (gemini-3.5-flash)
  // - dayA: Alice active -> Alice (claude-sonnet-4-6)
  // - dayB: Bob active -> Bob (claude-opus-4-6)
  await writeFile(
    join(cacheDir, 'antigravity-statusline.jsonl'),
    [
      statusLineEvent(`${legacyDay}T10:00:00Z`, 'cascade-legacy', 'gemini-3.5-flash', 20_000, 5_000),
      statusLineEvent(`${dayA}T10:05:00Z`, 'cascade-alice', 'claude-sonnet-4-6', 100_000, 20_000),
      statusLineEvent(`${dayB}T14:05:00Z`, 'cascade-bob', 'claude-opus-4-6', 100_000, 20_000),
    ].join('\n') + '\n',
    'utf-8',
  )

  const accountsFile: AntigravityAccountsFile = {
    version: 1,
    activeAccountId: BOB_ID,
    accounts: {
      [ALICE_ID]: {
        id: ALICE_ID,
        email: 'alice@example.com',
        label: 'Alice Pro',
        plan: 'Google AI Pro',
        firstSeenAt: `${dayA}T10:00:00Z`,
        lastSeenAt: `${dayA}T12:00:00Z`,
      },
      [BOB_ID]: {
        id: BOB_ID,
        email: 'bob@example.com',
        label: 'Bob Ultra',
        plan: 'Google AI Ultra',
        firstSeenAt: `${dayB}T14:00:00Z`,
        lastSeenAt: `${dayB}T15:00:00Z`,
      },
    },
  }
  await writeFile(join(cacheDir, ANTIGRAVITY_ACCOUNTS_FILE), JSON.stringify(accountsFile), 'utf-8')

  await writeFile(
    join(cacheDir, ANTIGRAVITY_TIMELINE_FILE),
    [
      JSON.stringify({ at: `${dayA}T10:00:00Z`, account: ALICE_ID, source: 'local', cascadeId: 'cascade-alice' }),
      JSON.stringify({ at: `${dayB}T14:00:00Z`, account: BOB_ID, source: 'local', cascadeId: 'cascade-bob' }),
    ].join('\n') + '\n',
    'utf-8',
  )

  await writeFile(
    join(cacheDir, ANTIGRAVITY_READING_LOG_FILE),
    [
      JSON.stringify({
        at: `${dayA}T10:30:00Z`,
        ok: true,
        plan: 'Google AI Pro',
        account: ALICE_ID,
        groups: [{ id: '3p', name: 'Claude and GPT models', models: ['Claude Sonnet 4.6'], five_hour: { pct: 25, resetsAt: `${dayA}T15:01:00Z` } }],
      }),
      JSON.stringify({
        at: `${dayB}T14:30:00Z`,
        ok: true,
        plan: 'Google AI Ultra',
        account: BOB_ID,
        groups: [{ id: '3p', name: 'Claude and GPT models', models: ['Claude Opus 4.6'], five_hour: { pct: 10, resetsAt: `${dayB}T19:01:00Z` } }],
      }),
    ].join('\n') + '\n',
    'utf-8',
  )

  return { cacheDir, legacyDay, dayA, dayB }
}

describe('Antigravity multi-account status, limits, and serve integration', () => {
  it('filters status menubar-json (Hero, Models, Trend/history.daily, timeline) per account without polluting daily-cache', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-ag-multi-status-'))
    try {
      const { cacheDir, legacyDay, dayA, dayB } = await seedFixture(home)

      // 1. Unscoped --provider all hydrates daily-cache and discovers antigravityAccounts.
      const allRes = runCli([
        'status', '--format', 'menubar-json', '--period', 'all', '--provider', 'all', '--no-optimize',
      ], home)
      expect(allRes.status, `stderr: ${allRes.stderr}`).toBe(0)
      const allPayload = JSON.parse(allRes.stdout) as {
        current: { cost: number; calls: number; sessions: number; topModels: Array<{ name: string; cost: number }> }
        history: { daily: Array<{ date: string; calls: number; cost: number }> }
        antigravityAccounts?: { activeId: string | null; selectedId: string | null; options: Array<{ id: string; label: string; active: boolean; isLegacy?: boolean }> }
      }
      expect(allPayload.current.calls).toBe(3)
      expect(allPayload.current.sessions).toBe(3)
      expect(allPayload.antigravityAccounts?.activeId).toBe(BOB_ID)
      expect(allPayload.antigravityAccounts?.selectedId).toBeNull()
      expect(allPayload.antigravityAccounts?.options.map(o => o.id)).toEqual([BOB_ID, ALICE_ID, ANTIGRAVITY_LEGACY_ACCOUNT_ID])
      expect(allPayload.antigravityAccounts?.options[0]).toMatchObject({ id: BOB_ID, label: 'Bob Ultra', active: true })
      expect(allPayload.antigravityAccounts?.options[2]).toMatchObject({ id: ANTIGRAVITY_LEGACY_ACCOUNT_ID, isLegacy: true, active: false })

      const dailyCachePath = join(cacheDir, `daily-cache.v${DAILY_CACHE_VERSION}.json`)
      const dailyCacheBefore = await readFile(dailyCachePath, 'utf-8')
      const parsedCacheBefore = JSON.parse(dailyCacheBefore) as { days: Array<{ date: string; calls: number; cost: number }> }
      expect(parsedCacheBefore.days.find(d => d.date === legacyDay)?.calls).toBe(1)
      expect(parsedCacheBefore.days.find(d => d.date === dayA)?.calls).toBe(1)
      expect(parsedCacheBefore.days.find(d => d.date === dayB)?.calls).toBe(1)

      // 2. Scoped to Alice (--provider antigravity --antigravity-account ALICE_ID).
      const aliceRes = runCli([
        'status', '--format', 'menubar-json', '--period', 'all', '--provider', 'antigravity',
        '--antigravity-account', ALICE_ID, '--no-optimize',
      ], home)
      expect(aliceRes.status, `stderr: ${aliceRes.stderr}`).toBe(0)
      const alicePayload = JSON.parse(aliceRes.stdout) as {
        current: { cost: number; calls: number; sessions: number; topModels: Array<{ name: string; calls: number }>; providers: Record<string, number> }
        history: {
          daily: Array<{ date: string; calls: number; cost: number }>
          timeline?: { points: Array<{ cost: number }>; sessionSeries: Array<{ sessionId?: string }> }
        }
        antigravityAccounts?: { activeId: string | null; selectedId: string | null }
      }
      expect(alicePayload.antigravityAccounts?.selectedId).toBe(ALICE_ID)
      expect(alicePayload.current.calls).toBe(1)
      expect(alicePayload.current.sessions).toBe(1)
      expect(alicePayload.current.cost).toBeGreaterThan(0)
      expect(alicePayload.current.cost).toBeLessThan(allPayload.current.cost)
      expect(Object.keys(alicePayload.current.providers)).toEqual(['antigravity'])
      expect(alicePayload.current.topModels.map(m => m.name)).toEqual(['Sonnet 4.6'])
      // Trend / history.daily MUST reflect Alice only (dayA only, NOT dayB or legacyDay!).
      expect(alicePayload.history.daily.filter(d => d.calls > 0).map(d => d.date)).toEqual([dayA])
      expect(alicePayload.history.timeline?.sessionSeries.map(s => s.sessionId)).toEqual(['cascade-alice'])
      expect(alicePayload.history.timeline?.points.reduce((s, p) => s + p.cost, 0)).toBeCloseTo(alicePayload.current.cost, 6)

      // 3. Scoped to Bob via --provider all --antigravity-account BOB_ID (scopes cleanly to Antigravity).
      const bobRes = runCli([
        'status', '--format', 'menubar-json', '--period', 'all', '--provider', 'all',
        '--antigravity-account', BOB_ID, '--no-optimize',
      ], home)
      expect(bobRes.status, `stderr: ${bobRes.stderr}`).toBe(0)
      const bobPayload = JSON.parse(bobRes.stdout) as {
        current: { cost: number; calls: number; topModels: Array<{ name: string }>; providers: Record<string, number> }
        history: { daily: Array<{ date: string; calls: number }> }
        antigravityAccounts?: { selectedId: string | null }
      }
      expect(bobPayload.antigravityAccounts?.selectedId).toBe(BOB_ID)
      expect(bobPayload.current.calls).toBe(1)
      expect(Object.keys(bobPayload.current.providers)).toEqual(['antigravity'])
      expect(bobPayload.current.topModels.map(m => m.name)).toEqual(['Opus 4.6'])
      expect(bobPayload.history.daily.filter(d => d.calls > 0).map(d => d.date)).toEqual([dayB])

      // 4. Scoped to legacy.
      const legacyRes = runCli([
        'status', '--format', 'menubar-json', '--period', 'all', '--provider', 'antigravity',
        '--antigravity-account', ANTIGRAVITY_LEGACY_ACCOUNT_ID, '--no-optimize',
      ], home)
      expect(legacyRes.status, `stderr: ${legacyRes.stderr}`).toBe(0)
      const legacyPayload = JSON.parse(legacyRes.stdout) as {
        current: { calls: number; topModels: Array<{ name: string }> }
        history: { daily: Array<{ date: string; calls: number }> }
        antigravityAccounts?: { selectedId: string | null }
      }
      expect(legacyPayload.antigravityAccounts?.selectedId).toBe(ANTIGRAVITY_LEGACY_ACCOUNT_ID)
      expect(legacyPayload.current.calls).toBe(1)
      expect(legacyPayload.history.daily.filter(d => d.calls > 0).map(d => d.date)).toEqual([legacyDay])

      // 5. Daily cache on disk MUST remain completely untouched/unpolluted!
      const dailyCacheAfter = await readFile(dailyCachePath, 'utf-8')
      expect(dailyCacheAfter).toBe(dailyCacheBefore)

      // 5b. One-shot status snapshot invalidates immediately when antigravity-accounts.json changes.
      const accPath = join(cacheDir, ANTIGRAVITY_ACCOUNTS_FILE)
      const accJson = await readFile(accPath, 'utf-8')
      await writeFile(accPath, accJson.replace(`"activeAccountId":"${BOB_ID}"`, `"activeAccountId":"${ALICE_ID}"`), 'utf-8')
      const afterSwitchRes = runCli([
        'status', '--format', 'menubar-json', '--period', 'all', '--provider', 'all', '--no-optimize',
      ], home)
      expect(afterSwitchRes.status, `stderr: ${afterSwitchRes.stderr}`).toBe(0)
      const afterSwitchPayload = JSON.parse(afterSwitchRes.stdout) as {
        antigravityAccounts?: { activeId: string | null; options: Array<{ id: string; active: boolean }> }
      }
      expect(afterSwitchPayload.antigravityAccounts?.activeId).toBe(ALICE_ID)
      expect(afterSwitchPayload.antigravityAccounts?.options[0]).toMatchObject({ id: ALICE_ID, active: true })
      // Restore original activeAccountId for limits check below.
      await writeFile(accPath, accJson, 'utf-8')

      // 6. Contradictory flag combinations are rejected with clear errors.
      const badProvider = runCli([
        'status', '--format', 'menubar-json', '--provider', 'claude', '--antigravity-account', ALICE_ID,
      ], home)
      expect(badProvider.status).toBe(1)
      expect(badProvider.stderr).toContain('--antigravity-account')

      const badCombined = runCli([
        'status', '--format', 'menubar-json', '--scope', 'combined', '--antigravity-account', ALICE_ID,
      ], home)
      expect(badCombined.status).toBe(1)
      expect(badCombined.stderr).toContain('--antigravity-account')

      const badJsonFormat = runCli([
        'status', '--format', 'json', '--antigravity-account', ALICE_ID,
      ], home)
      expect(badJsonFormat.status).toBe(1)
      expect(badJsonFormat.stderr).toContain('--antigravity-account requires --format menubar-json')

      const badTerminalFormat = runCli([
        'status', '--format', 'terminal', '--antigravity-account', ALICE_ID,
      ], home)
      expect(badTerminalFormat.status).toBe(1)
      expect(badTerminalFormat.stderr).toContain('--antigravity-account requires --format menubar-json')

      // 7. Limits CLI supports --account for JSON & table output and rejects --provider claude --account.
      const limitsJson = runCli([
        'limits', '--provider', 'antigravity', '--account', ALICE_ID, '--format', 'json',
      ], home)
      expect(limitsJson.status, `stderr: ${limitsJson.stderr}`).toBe(0)
      const limitsReport = JSON.parse(limitsJson.stdout) as {
        accountId: string
        activeAccountId: string
        plan: string | null
        accounts: Array<{ id: string }>
      }
      expect(limitsReport.accountId).toBe(ALICE_ID)
      expect(limitsReport.activeAccountId).toBe(BOB_ID)
      expect(limitsReport.plan).toBe('Google AI Pro')
      expect(limitsReport.accounts.map(a => a.id)).toEqual([BOB_ID, ALICE_ID, ANTIGRAVITY_LEGACY_ACCOUNT_ID])

      const limitsTable = runCli([
        'limits', '--provider', 'antigravity', '--account', ALICE_ID, '--format', 'table',
      ], home)
      expect(limitsTable.status, `stderr: ${limitsTable.stderr}`).toBe(0)
      expect(limitsTable.stdout).toContain('Antigravity · Alice Pro · Google AI Pro')
      expect(limitsTable.stdout).toContain('Other accounts:')

      const badLimits = runCli(['limits', '--provider', 'claude', '--account', ALICE_ID], home)
      expect(badLimits.status).toBe(1)
      expect(badLimits.stderr).toContain('--account')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('allows --antigravity-account and limits --account in serve --stdio and invalidates status memo on timeline/accounts updates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codeburn-ag-multi-serve-'))
    const { cacheDir, dayA, dayB } = await seedFixture(home)
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CODEBURN_CACHE_DIR: cacheDir,
        TZ: 'UTC',
      },
    })
    const exited = new Promise<void>(resolve => child.on('exit', () => resolve()))
    const lines = createInterface({ input: child.stdout })
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    let readyResolve!: () => void
    const ready = new Promise<void>(resolve => { readyResolve = resolve })
    let reqId = 0

    lines.on('line', line => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (msg['ready']) { readyResolve(); return }
      if (msg['ok'] !== undefined) {
        const id = msg['id'] as number
        waiters.get(id)?.(msg)
        waiters.delete(id)
      }
    })

    const request = (args: string[]) => new Promise<Record<string, unknown>>(resolve => {
      const id = ++reqId
      waiters.set(id, resolve)
      child.stdin.write(JSON.stringify({ id, args }) + '\n')
    })

    try {
      await ready

      // 1. Allowlist accepts limits --account and status --antigravity-account.
      const limitsRes = await request(['limits', '--provider', 'antigravity', '--account', ALICE_ID, '--format', 'json'])
      expect(limitsRes['ok']).toBe(true)
      expect((JSON.parse(limitsRes['output'] as string) as { accountId: string }).accountId).toBe(ALICE_ID)

      const aliceArgs = [
        'status', '--format', 'menubar-json', '--period', 'all', '--provider', 'antigravity',
        '--antigravity-account', ALICE_ID, '--no-optimize', '--no-timeline',
      ]

      // 2. Warm the resident output memo for Alice (wait briefly for watcher if needed).
      let first = await request(aliceArgs)
      expect(first['ok']).toBe(true)
      let memoHit = false
      for (let i = 0; i < 12; i++) {
        await new Promise(resolve => setTimeout(resolve, 100))
        const next = await request(aliceArgs)
        expect(next['ok']).toBe(true)
        if ((next['generation'] as { n: number }).n === (first['generation'] as { n: number }).n) {
          memoHit = true
          break
        }
        first = next
      }
      expect(memoHit).toBe(true)
      const beforePayload = JSON.parse(first['output'] as string) as {
        current: { calls: number }
        antigravityAccounts: { activeId: string | null }
      }
      expect(beforePayload.current.calls).toBe(1)
      expect(beforePayload.antigravityAccounts.activeId).toBe(BOB_ID)

      // 3. Append to antigravity-account-timeline.jsonl switching dayB's call back to Alice
      //    at dayB 14:02 (before cascade-bob's 14:05 call, and making cascade-bob multi-account!).
      await appendFile(
        join(cacheDir, ANTIGRAVITY_TIMELINE_FILE),
        JSON.stringify({ at: `${dayB}T14:02:00Z`, account: ALICE_ID, source: 'local', cascadeId: 'cascade-bob' }) + '\n',
        'utf-8',
      )

      const afterTimeline = await request(aliceArgs)
      expect(afterTimeline['ok']).toBe(true)
      expect((afterTimeline['generation'] as { n: number }).n).toBeGreaterThan((first['generation'] as { n: number }).n)
      const afterTimelinePayload = JSON.parse(afterTimeline['output'] as string) as {
        current: { calls: number }
        history: { daily: Array<{ date: string; calls: number }> }
      }
      // Must immediately reflect the updated timeline (2 calls now attributed to Alice)!
      expect(afterTimelinePayload.current.calls).toBe(2)
      expect(afterTimelinePayload.history.daily.filter(d => d.calls > 0).map(d => d.date)).toEqual([dayA, dayB])

      // 4. Update antigravity-accounts.json in-place (same byte length: swap activeAccountId BOB_ID -> ALICE_ID).
      const accPath = join(cacheDir, ANTIGRAVITY_ACCOUNTS_FILE)
      const rawAcc = await readFile(accPath, 'utf-8')
      await writeFile(accPath, rawAcc.replace(`"activeAccountId":"${BOB_ID}"`, `"activeAccountId":"${ALICE_ID}"`), 'utf-8')

      const afterAccounts = await request(aliceArgs)
      expect(afterAccounts['ok']).toBe(true)
      expect((afterAccounts['generation'] as { n: number }).n).toBeGreaterThan((afterTimeline['generation'] as { n: number }).n)
      const afterAccountsPayload = JSON.parse(afterAccounts['output'] as string) as {
        antigravityAccounts: { activeId: string | null }
      }
      expect(afterAccountsPayload.antigravityAccounts.activeId).toBe(ALICE_ID)
    } finally {
      lines.close()
      child.kill()
      await exited
      await rm(home, { recursive: true, force: true })
    }
  })
})
