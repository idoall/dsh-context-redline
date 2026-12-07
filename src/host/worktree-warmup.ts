/**
 * Deterministic, zero-token worktree dependency warmup hook.
 *
 * When a fresh isolated worktree is created, running tests or builds inside it
 * immediately fails if `node_modules` is absent or project setup scripts have
 * not run. Without this hook, every new supervised session burns 5–10 LLM steps
 * rediscovering missing dependencies and running `pnpm install --offline`.
 *
 * Resolution order (always fail-open — warmup never blocks session launch):
 *   1. Explicit project hook inside the worktree (first match wins):
 *      `.dsh/worktree-setup.sh`, `.dsh/worktree-setup.mjs`,
 *      `scripts/worktree-setup.sh`, `scripts/worktree-setup.mjs`.
 *   2. Zero-config Node package-manager offline warmup when `package.json`
 *      exists in the worktree, `worktree/node_modules` does not exist yet, and
 *      `repositoryRoot/node_modules` already exists (proving dependencies were
 *      installed in the source checkout):
 *      - `pnpm-lock.yaml` -> `pnpm install --offline --frozen-lockfile --prefer-offline`
 *      - `package-lock.json` -> `npm ci --offline --prefer-offline --no-audit --no-fund`
 *      - `yarn.lock` -> `yarn install --offline --frozen-lockfile`
 */

import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'

export const WORKTREE_HOOK_CANDIDATES: readonly string[] = [
  '.dsh/worktree-setup.sh',
  '.dsh/worktree-setup.mjs',
  'scripts/worktree-setup.sh',
  'scripts/worktree-setup.mjs',
]

export const DEFAULT_WARMUP_TIMEOUT_MS = 120_000

export type WorktreeWarmupStatus =
  | 'skipped'
  | 'hook-ok'
  | 'hook-failed'
  | 'deps-ok'
  | 'deps-failed'

export interface WorktreeWarmupResult {
  readonly status: WorktreeWarmupStatus
  readonly command?: string
  readonly hook?: string
  readonly reason?: string
  readonly exitCode?: number
  readonly durationMs: number
  readonly detail?: string
}

export interface WarmupExecResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export type WarmupExec = (
  cwd: string,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<WarmupExecResult>

export interface WorktreeWarmupOptions {
  readonly timeoutMs?: number
  readonly exec?: WarmupExec
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

async function isRegularFileInside(root: string, candidate: string): Promise<boolean> {
  try {
    const info = await lstat(candidate)
    if (!info.isFile()) return false
    const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)])
    const rel = relative(realRoot, realCandidate)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  } catch {
    return false
  }
}

async function defaultExec(
  cwd: string,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<WarmupExecResult> {
  return await new Promise<WarmupExecResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const cap = 8_192
    const append = (cur: string, chunk: Buffer): string => (
      cur.length >= cap ? cur : (cur + chunk.toString('utf8')).slice(0, cap)
    )
    const child = spawn(command, [...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }, timeoutMs)
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) })
    }
    child.stdout.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })
    child.on('error', (error) => {
      stderr = `${stderr}${stderr === '' ? '' : '\n'}${error.message}`.slice(0, cap)
      finish(127)
    })
    child.on('close', (code) => {
      finish(code ?? (timedOut ? 124 : 1))
    })
  })
}

function summarizeOutput(res: WarmupExecResult): string {
  if (res.timedOut === true) return 'warmup timed out'
  const text = (res.stderr.trim() || res.stdout.trim()).split(/\r?\n/).slice(-3).join(' | ')
  return text.slice(0, 300)
}

/**
 * Detect and run the appropriate warmup action for a newly created worktree.
 * Never throws; always returns a structured summary.
 */
export async function warmupWorktree(
  worktreePath: string,
  repositoryRoot: string,
  options: WorktreeWarmupOptions = {},
): Promise<WorktreeWarmupResult> {
  const startedAt = Date.now()
  const elapsed = (): number => Math.max(0, Date.now() - startedAt)
  try {
    if (worktreePath === '' || repositoryRoot === '' || worktreePath === repositoryRoot) {
      return { status: 'skipped', reason: 'same-or-empty-path', durationMs: elapsed() }
    }
    if (!(await pathExists(worktreePath))) {
      return { status: 'skipped', reason: 'missing-worktree', durationMs: elapsed() }
    }
    const exec = options.exec ?? defaultExec
    const timeoutMs = options.timeoutMs ?? DEFAULT_WARMUP_TIMEOUT_MS
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DSH_WORKTREE_PATH: worktreePath,
      DSH_REPOSITORY_ROOT: repositoryRoot,
    }

    // 1. Explicit project hook inside the worktree.
    for (const rel of WORKTREE_HOOK_CANDIDATES) {
      const full = join(worktreePath, rel)
      if (!(await isRegularFileInside(worktreePath, full))) continue
      const isNode = rel.endsWith('.mjs')
      const cmd = isNode ? process.execPath : 'bash'
      const args = [full]
      const res = await exec(worktreePath, cmd, args, env, timeoutMs)
      const detail = summarizeOutput(res)
      return {
        status: res.code === 0 ? 'hook-ok' : 'hook-failed',
        hook: rel,
        command: `${cmd} ${rel}`,
        exitCode: res.code,
        durationMs: elapsed(),
        ...(detail === '' ? {} : { detail }),
      }
    }

    // 2. Zero-config offline dependency warmup for Node projects.
    if (!(await pathExists(join(worktreePath, 'package.json')))) {
      return { status: 'skipped', reason: 'no-package-json', durationMs: elapsed() }
    }
    if (await pathExists(join(worktreePath, 'node_modules'))) {
      return { status: 'skipped', reason: 'node-modules-present', durationMs: elapsed() }
    }
    if (!(await pathExists(join(repositoryRoot, 'node_modules')))) {
      return { status: 'skipped', reason: 'source-node-modules-absent', durationMs: elapsed() }
    }

    let plan: { readonly command: string; readonly args: readonly string[] } | null = null
    if (await pathExists(join(worktreePath, 'pnpm-lock.yaml'))) {
      plan = { command: 'pnpm', args: ['install', '--offline', '--frozen-lockfile', '--prefer-offline'] }
    } else if (await pathExists(join(worktreePath, 'package-lock.json'))) {
      plan = { command: 'npm', args: ['ci', '--offline', '--prefer-offline', '--no-audit', '--no-fund'] }
    } else if (await pathExists(join(worktreePath, 'yarn.lock'))) {
      plan = { command: 'yarn', args: ['install', '--offline', '--frozen-lockfile'] }
    }

    if (plan === null) {
      return { status: 'skipped', reason: 'no-supported-lockfile', durationMs: elapsed() }
    }

    const res = await exec(worktreePath, plan.command, plan.args, env, timeoutMs)
    const detail = summarizeOutput(res)
    return {
      status: res.code === 0 ? 'deps-ok' : 'deps-failed',
      command: `${plan.command} ${plan.args.join(' ')}`,
      exitCode: res.code,
      durationMs: elapsed(),
      ...(detail === '' ? {} : { detail }),
    }
  } catch (error) {
    return {
      status: 'deps-failed',
      reason: 'unexpected-error',
      durationMs: elapsed(),
      detail: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    }
  }
}
