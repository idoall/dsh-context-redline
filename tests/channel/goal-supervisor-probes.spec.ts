import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { ProbeDef } from '../../src/host/goal-supervisor/schema'
import { insideWorkspace, isNetworkUse, probeEnv, runProbe } from '../../src/host/goal-supervisor/probes'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-probe-'))
  roots.push(root)
  return root
}

function probe(spec: ProbeDef['spec'], overrides: Partial<ProbeDef> = {}): ProbeDef {
  return { id: 'P1', taskId: 'T1', weight: 'light', spec, enabled: true, ...overrides }
}

describe('goal-supervisor probes', () => {
  test('file_exists reports pass and fail; disabled is unknown', async () => {
    const cwd = await workspace()
    await writeFile(join(cwd, 'a.ts'), 'ok')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_exists', path: 'a.ts' }))).result, 'pass')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_exists', path: 'b.ts' }))).result, 'fail')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_exists', path: 'a.ts' }, { enabled: false }))).result, 'unknown')
  })

  test('file_contains supports plain and regex patterns', async () => {
    const cwd = await workspace()
    await writeFile(join(cwd, 'a.ts'), 'export const answer = 42\n')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_contains', path: 'a.ts', pattern: 'answer' }))).result, 'pass')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_contains', path: 'a.ts', pattern: 'ANSWER', flags: 'i' }))).result, 'pass')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_contains', path: 'a.ts', pattern: 'missing' }))).result, 'fail')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_contains', path: 'gone.ts', pattern: 'x' }))).result, 'fail')
  })

  test('number_gte reads a captured number from a file', async () => {
    const cwd = await workspace()
    await writeFile(join(cwd, 'counts.txt'), 'samples: 42\n')
    const read = probe({ kind: 'number_gte', source: { type: 'file', path: 'counts.txt', pattern: 'samples:\\s*(\\d+)' }, threshold: 40 })
    assert.equal((await runProbe(cwd, read)).result, 'pass')
    const high = probe({ kind: 'number_gte', source: { type: 'file', path: 'counts.txt', pattern: 'samples:\\s*(\\d+)' }, threshold: 50 })
    assert.equal((await runProbe(cwd, high)).result, 'fail')
  })

  test('command probes report exit codes and treat a missing binary as unknown', async () => {
    const cwd = await workspace()
    const ok = probe({ kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(0)'] })
    assert.equal((await runProbe(cwd, ok)).result, 'pass')
    const bad = probe({ kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(2)'] })
    const failed = await runProbe(cwd, bad)
    assert.equal(failed.result, 'fail')
    assert.equal(failed.exitCode, 2)
    const missing = probe({ kind: 'command', cmd: 'definitely-not-a-real-binary-xyz', args: [] })
    assert.equal((await runProbe(cwd, missing)).result, 'unknown')
  })

  test('probe commands never inherit secret-looking environment variables', async () => {
    const previous = process.env.GUARD_TEST_TOKEN
    process.env.GUARD_TEST_TOKEN = 'leak'
    try {
      const cwd = await workspace()
      const probeDef = probe({
        kind: 'command',
        cmd: process.execPath,
        args: ['-e', 'process.exit(process.env.GUARD_TEST_TOKEN ? 3 : 0)'],
      })
      assert.equal((await runProbe(cwd, probeDef)).result, 'pass')
      assert.equal(probeEnv({ GUARD_TEST_TOKEN: 'x', PATH: '/bin' }).GUARD_TEST_TOKEN, undefined)
      assert.match(probeEnv({ GUARD_TEST_TOKEN: 'x', PATH: '/bin' }).PATH ?? '', /^\/bin:/)
      assert.match(probeEnv({ GUARD_TEST_TOKEN: 'x', PATH: '/bin' }).PATH ?? '', /\/opt\/homebrew\/bin/)
    } finally {
      if (previous === undefined) delete process.env.GUARD_TEST_TOKEN
      else process.env.GUARD_TEST_TOKEN = previous
    }
  })

  test('a scan fails on TODO markers and passes on a clean tree', async () => {
    const cwd = await workspace()
    await writeFile(join(cwd, 'clean.md'), '# clean\n')
    const scan = probe({ kind: 'scan', scanKind: 'todo-tbd', paths: ['clean.md'] })
    assert.equal((await runProbe(cwd, scan)).result, 'pass')
    await writeFile(join(cwd, 'dirty.md'), '- TODO: fix\n')
    const dirtyScan = probe({ kind: 'scan', scanKind: 'todo-tbd', paths: ['.'] })
    assert.equal((await runProbe(cwd, dirtyScan)).result, 'fail')
  })

  test('rg exit 2 (bad pattern or missing path) is unknown, never a silent pass', async () => {
    const cwd = await workspace()
    // A deliberately invalid regular expression makes ripgrep exit 2 with no stdout.
    const broken = probe({ kind: 'grep', pattern: '([', paths: ['a.ts'], expect: 'no_match' })
    const brokenResult = await runProbe(cwd, broken)
    assert.notEqual(brokenResult.result, 'pass')
    const brokenScan = probe({ kind: 'scan', scanKind: 'todo-tbd', paths: ['no-such-dir'] })
    const missingPath = await runProbe(cwd, brokenScan)
    assert.notEqual(missingPath.result, 'pass')
  })

  test('a command that exceeds its timeout is unknown, not a pass and not exit 127', async () => {
    const cwd = await workspace()
    const slow = probe({ kind: 'command', cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], expectExit: 0 })
    const result = await runProbe(cwd, slow, 60)
    assert.equal(result.result, 'unknown')
    assert.match(result.detail, /timed out/)
  })

  test('declared paths may not escape the workspace', async () => {
    const cwd = await workspace()
    assert.equal(insideWorkspace(cwd, 'a.ts'), 'a.ts')
    assert.equal(insideWorkspace(cwd, '../outside.ts'), null)
    assert.equal(insideWorkspace(cwd, '/etc/passwd'), null)
    assert.equal((await runProbe(cwd, probe({ kind: 'file_exists', path: '../outside.ts' }))).result, 'unknown')
    assert.equal((await runProbe(cwd, probe({ kind: 'file_contains', path: '/etc/passwd', pattern: 'root' }))).result, 'unknown')
    assert.equal((await runProbe(cwd, probe({ kind: 'scan', scanKind: 'todo-tbd', paths: ['..'] }))).result, 'unknown')
  })

  test('network commands are refused instead of reaching the internet', async () => {
    const cwd = await workspace()
    assert.equal(isNetworkUse('curl', ['https://example.com']), true)
    assert.equal(isNetworkUse('git', ['push', 'origin', 'main']), true)
    assert.equal(isNetworkUse('pnpm', ['add', 'left-pad']), true)
    assert.equal(isNetworkUse('git', ['status']), false)
    assert.equal(isNetworkUse('tsc', ['--noEmit']), false)
    const result = await runProbe(cwd, probe({ kind: 'command', cmd: 'curl', args: ['https://example.com'] }))
    assert.equal(result.result, 'unknown')
    assert.match(result.detail, /network/)
  })

  test('the probe environment points the proxy at a dead port', () => {
    const env = probeEnv({ PATH: '/bin' })
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:1')
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:1')
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(env.NO_PROXY, '')
  })
})

// Round-9 fixes: a probe may not follow a dangling symlink out of the workspace,
// and a symlinked workspace must accept the canonical absolute path of a file
// that lives inside it.
describe('goal-supervisor probe path hardening', () => {
  test('a dangling symlink is outside the workspace, not a missing file', async () => {
    const cwd = await workspace()
    await symlink('../escaped-target.txt', join(cwd, 'escape.txt'))
    assert.equal(insideWorkspace(cwd, 'escape.txt'), null)
    assert.equal((await runProbe(cwd, probe({ kind: 'file_exists', path: 'escape.txt' }))).result, 'unknown')
  })

  test('the canonical absolute path of a symlinked workspace is accepted', async () => {
    const real = await workspace()
    const holder = await workspace()
    const alias = join(holder, 'ws-link')
    await symlink(real, alias)
    const canonical = realpathSync(alias)
    assert.notEqual(canonical, alias, 'the fixture really is reached through a symlink')
    assert.equal(insideWorkspace(alias, join(canonical, 'src', 'a.ts')), 'src/a.ts')
    assert.equal(insideWorkspace(alias, '../outside.ts'), null)
  })

  test('a differently cased path inside a case-insensitive workspace is refused', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok')
    // On APFS `SRC/a.ts` names the very same file while the declared spelling
    // differs. `realpathSync` echoes the caller's case, so the "real path equals
    // the declared path" rule never fired; the probe could then read a file its
    // declared path does not name.
    let sameFile = true
    try {
      await access(join(cwd, 'SRC', 'a.ts'))
    } catch {
      sameFile = false
    }
    if (!sameFile) return
    assert.equal(insideWorkspace(cwd, 'SRC/a.ts'), null)
    assert.equal((await runProbe(cwd, probe({ kind: 'file_exists', path: 'SRC/a.ts' }))).result, 'unknown')
  })
})

// M4 (docs/21 §4.8, §4.10.2): evidence must keep BOTH ends of a probe log, and a
// probe process started by a non-interactive `dsh web` must still find the
// cargo/go/volta/fnm and nvm-managed node toolchains. A 10 KB log whose summary
// sits past the old 8192-byte head clip used to lose the only line a human reads.
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd)

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

describe('goal-supervisor probe evidence keeps both ends (M4)', () => {
  test('a 10 KB probe log keeps its 2048-byte head and the trailing test summary', async () => {
    const cwd = await workspace()
    // 2048 'H' + 3000 'M' + 6100 'T' + newline + summary ≈ 11.2 KB, and the
    // summary starts at byte 11149 — far past the old `slice(0, 8192)` clip.
    const script = "process.stdout.write('H'.repeat(2048)+'M'.repeat(3000)+'T'.repeat(6100)+String.fromCharCode(10)+'test result: ok. 145 passed')"
    const outcome = await runProbe(cwd, probe({ kind: 'command', cmd: process.execPath, args: ['-e', script] }))
    assert.equal(outcome.result, 'pass')
    const output = outcome.output ?? ''
    assert.ok(output.startsWith('H'.repeat(2048)), 'the first 2048 bytes of the log must survive')
    assert.ok(output.endsWith('test result: ok. 145 passed'), 'the trailing test summary must survive verbatim')
    const marker = /\[\.\.\. omitted (\d+) chars \.\.\.\]/.exec(output)
    assert.ok(marker !== null, 'an explicit omission marker must be present instead of a silent clip')
    // 3000 'M' minus the 16 that the 6144-byte tail re-includes (6144 - 6128).
    assert.equal(Number(marker[1]), 2984, 'the marker reports the omitted character count')
    assert.ok(byteLength(output) <= 2048 + 6144 + 64, 'the whole payload stays near its 8 KB budget')
    assert.equal(output.includes('M'.repeat(100)), false, 'the middle is the only part that may be dropped')
  })

  test('a failure printed on stderr survives the tail clamp too', async () => {
    const cwd = await workspace()
    const script = "process.stdout.write('S'.repeat(9000)+String.fromCharCode(10));process.stderr.write('BOOM: assertion failed at the very end');process.exit(1)"
    const outcome = await runProbe(cwd, probe({ kind: 'command', cmd: process.execPath, args: ['-e', script] }))
    assert.equal(outcome.result, 'fail')
    assert.equal(outcome.exitCode, 1)
    const output = outcome.output ?? ''
    assert.ok(output.endsWith('BOOM: assertion failed at the very end'), 'the last stderr line is the actionable one')
    assert.ok(output.includes('--- stderr ---'), 'the stream boundary stays visible')
  })

  test('short probe output is passed through untouched', async () => {
    const cwd = await workspace()
    const outcome = await runProbe(cwd, probe({ kind: 'command', cmd: process.execPath, args: ['-e', "process.stdout.write('short ok')"] }))
    assert.equal(outcome.output, 'short ok')
    assert.equal(outcome.output?.includes('omitted'), false)
  })

  test('a multi-byte character is never split at either clip boundary', async () => {
    const cwd = await workspace()
    // 2047 one-byte chars, then 4-byte emoji: a 2048-byte head cut lands inside
    // the first emoji, and the 6144-byte tail cut starts one byte into another.
    // Decoding such a slice naively yields U+FFFD in the evidence log.
    const script = "process.stdout.write('a'.repeat(2047)+'🙂'.repeat(2000)+'Z'.repeat(5))"
    const outcome = await runProbe(cwd, probe({ kind: 'command', cmd: process.execPath, args: ['-e', script] }))
    const output = outcome.output ?? ''
    assert.equal(output.includes(REPLACEMENT_CHARACTER), false, 'no half character may reach the evidence log')
    assert.ok(output.startsWith('a'.repeat(2047)))
    assert.equal(output.startsWith('a'.repeat(2048)), false, 'the emoji is not silently swallowed to fill the head')
    assert.ok(output.endsWith('Z'.repeat(5)))
    assert.ok(output.includes('🙂'))
  })
})

describe('goal-supervisor toolchain PATH (M4)', () => {
  const nodeDir = dirname(process.execPath)
  const extraDirs = [
    join(homedir(), '.cargo', 'bin'),
    join(homedir(), 'go', 'bin'),
    join(homedir(), '.volta', 'bin'),
    join(homedir(), '.fnm', 'current', 'bin'),
  ]

  test('probeEnv appends the cargo/go/volta/fnm and node directories exactly once', () => {
    const parts = (probeEnv({ PATH: '/bin' }).PATH ?? '').split(':')
    for (const dir of [...extraDirs, nodeDir]) assert.ok(parts.includes(dir), `probe PATH is missing ${dir}`)
    assert.equal(new Set(parts).size, parts.length, 'a directory may appear only once on the probe PATH')
    assert.equal(parts[0], '/bin', 'the inherited PATH keeps its order and priority')
  })

  test('a directory already inherited from PATH is not appended again', () => {
    const inherited = ['/bin', ...extraDirs, nodeDir].join(':')
    const parts = (probeEnv({ PATH: inherited }).PATH ?? '').split(':')
    assert.equal(new Set(parts).size, parts.length)
    for (const dir of [...extraDirs, nodeDir]) {
      assert.equal(parts.filter(part => part === dir).length, 1, `${dir} must not be duplicated`)
    }
  })

  test('repeated probeEnv calls produce the same PATH', () => {
    assert.equal(probeEnv({ PATH: '/bin' }).PATH, probeEnv({ PATH: '/bin' }).PATH)
  })
})

describe('goal-supervisor probe environment negatives (M4)', () => {
  test('every secret-looking spelling stays out of the child environment', () => {
    const env = probeEnv({
      PATH: '/bin',
      GITHUB_TOKEN: 'leak',
      MY_API_SECRET: 'leak',
      SSH_PRIVATE_KEY: 'leak',
      DB_PASSWORD: 'leak',
      AWS_CREDENTIALS: 'leak',
      SESSION_COOKIE: 'leak',
      DATABASE_URL: 'postgres://leak',
      GUARD_TEST_VISIBLE: 'keep',
    })
    const secrets = ['GITHUB_TOKEN', 'MY_API_SECRET', 'SSH_PRIVATE_KEY', 'DB_PASSWORD', 'AWS_CREDENTIALS', 'SESSION_COOKIE', 'DATABASE_URL']
    for (const name of secrets) assert.equal(env[name], undefined, `${name} leaked into the probe environment`)
    assert.equal(env.GUARD_TEST_VISIBLE, 'keep')
  })

  test('an inherited proxy is replaced by the black hole in every spelling', () => {
    const env = probeEnv({
      PATH: '/bin',
      HTTP_PROXY: 'http://proxy.internal:8080',
      HTTPS_PROXY: 'http://proxy.internal:8080',
      ALL_PROXY: 'socks5://proxy.internal:1080',
      http_proxy: 'http://proxy.internal:8080',
      https_proxy: 'http://proxy.internal:8080',
      all_proxy: 'socks5://proxy.internal:1080',
      NO_PROXY: '*',
      no_proxy: '*',
    })
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      assert.equal(env[name], 'http://127.0.0.1:1', `${name} must point at the dead port`)
    }
    assert.equal(env.NO_PROXY, '')
    assert.equal(env.no_proxy, '')
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(env.GIT_ASKPASS, 'true')
  })

  test('network reach stays refused for curl / git push / pnpm install', () => {
    assert.equal(isNetworkUse('curl', ['https://example.com']), true)
    assert.equal(isNetworkUse('/usr/bin/curl', ['https://example.com']), true)
    assert.equal(isNetworkUse('git', ['push', 'origin', 'main']), true)
    assert.equal(isNetworkUse('pnpm', ['install']), true)
    assert.equal(isNetworkUse('pnpm', ['i']), true)
    assert.equal(isNetworkUse('npm', ['ci']), true)
    assert.equal(isNetworkUse('git', ['status', '--porcelain']), false)
    assert.equal(isNetworkUse('node', ['-e', 'process.exit(0)']), false)
  })

  test('a probe whose stdout is empty still records exit code and digest', async () => {
    const cwd = await workspace()
    const outcome = await runProbe(cwd, probe({ kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(3)'], expectExit: 0 }))
    assert.equal(outcome.result, 'fail')
    assert.equal(outcome.exitCode, 3)
    assert.equal(typeof outcome.output, 'string')
    assert.equal((outcome.output ?? '').trim(), '')
    assert.match(outcome.sha256 ?? '', /^[0-9a-f]{64}$/)
  })
})

