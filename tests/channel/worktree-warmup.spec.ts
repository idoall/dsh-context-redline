import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { warmupWorktree, type WarmupExec } from '../../src/host/worktree-warmup'

describe('worktree-warmup (zero-token deterministic hook)', () => {
  test('runs explicit .dsh/worktree-setup.mjs hook with DSH env vars and prefers it over lockfiles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wt-warmup-hook-'))
    try {
      const repo = join(root, 'repo')
      const wt = join(root, 'wt')
      await mkdir(join(repo, 'node_modules'), { recursive: true })
      await mkdir(join(wt, '.dsh'), { recursive: true })
      await writeFile(join(wt, 'package.json'), '{"name":"demo"}\n', 'utf8')
      await writeFile(join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
      await writeFile(
        join(wt, '.dsh', 'worktree-setup.mjs'),
        'import { writeFileSync } from "node:fs"; writeFileSync("hook-ran.json", JSON.stringify({ wt: process.env.DSH_WORKTREE_PATH, repo: process.env.DSH_REPOSITORY_ROOT }));\n',
        'utf8',
      )

      const result = await warmupWorktree(wt, repo)
      assert.equal(result.status, 'hook-ok')
      assert.equal(result.hook, '.dsh/worktree-setup.mjs')
      assert.equal(result.exitCode, 0)

      const marker = JSON.parse(await readFile(join(wt, 'hook-ran.json'), 'utf8')) as { wt: string; repo: string }
      assert.equal(marker.wt, wt)
      assert.equal(marker.repo, repo)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('fails open when a project hook exits non-zero', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wt-warmup-hook-fail-'))
    try {
      const repo = join(root, 'repo')
      const wt = join(root, 'wt')
      await mkdir(repo, { recursive: true })
      await mkdir(join(wt, 'scripts'), { recursive: true })
      await writeFile(
        join(wt, 'scripts', 'worktree-setup.mjs'),
        'console.error("setup boom"); process.exit(2);\n',
        'utf8',
      )

      const result = await warmupWorktree(wt, repo)
      assert.equal(result.status, 'hook-failed')
      assert.equal(result.hook, 'scripts/worktree-setup.mjs')
      assert.equal(result.exitCode, 2)
      assert.match(result.detail ?? '', /setup boom/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('ignores a symlinked hook that escapes the worktree directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wt-warmup-symlink-'))
    try {
      const repo = join(root, 'repo')
      const wt = join(root, 'wt')
      const outside = join(root, 'outside.mjs')
      await mkdir(repo, { recursive: true })
      await mkdir(join(wt, '.dsh'), { recursive: true })
      await writeFile(outside, 'process.exit(0)\n', 'utf8')
      await symlink(outside, join(wt, '.dsh', 'worktree-setup.mjs'))

      const result = await warmupWorktree(wt, repo)
      assert.equal(result.status, 'skipped')
      assert.equal(result.reason, 'no-package-json')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('auto-warms pnpm / npm / yarn offline when source node_modules exists and worktree node_modules is missing', async () => {
    const cases = [
      { lockfile: 'pnpm-lock.yaml', command: 'pnpm', firstArg: 'install' },
      { lockfile: 'package-lock.json', command: 'npm', firstArg: 'ci' },
      { lockfile: 'yarn.lock', command: 'yarn', firstArg: 'install' },
    ] as const

    for (const item of cases) {
      const root = await mkdtemp(join(tmpdir(), 'wt-warmup-pm-'))
      try {
        const repo = join(root, 'repo')
        const wt = join(root, 'wt')
        await mkdir(join(repo, 'node_modules'), { recursive: true })
        await mkdir(wt, { recursive: true })
        await writeFile(join(wt, 'package.json'), '{"name":"demo"}\n', 'utf8')
        await writeFile(join(wt, item.lockfile), '# lock\n', 'utf8')

        const calls: { cwd: string; command: string; args: readonly string[] }[] = []
        const exec: WarmupExec = async (cwd, command, args) => {
          calls.push({ cwd, command, args })
          return { code: 0, stdout: 'ok', stderr: '' }
        }

        const result = await warmupWorktree(wt, repo, { exec })
        assert.equal(result.status, 'deps-ok')
        assert.equal(result.exitCode, 0)
        assert.equal(calls.length, 1)
        assert.equal(calls[0]?.cwd, wt)
        assert.equal(calls[0]?.command, item.command)
        assert.equal(calls[0]?.args[0], item.firstArg)
        assert.ok(calls[0]?.args.includes('--offline'), `${item.command} must run offline`)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  test('skips when worktree already has node_modules, source lacks node_modules, or paths are identical', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wt-warmup-skip-'))
    try {
      const repo = join(root, 'repo')
      const wt = join(root, 'wt')
      await mkdir(repo, { recursive: true })
      await mkdir(wt, { recursive: true })
      await writeFile(join(wt, 'package.json'), '{"name":"demo"}\n', 'utf8')
      await writeFile(join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')

      const same = await warmupWorktree(wt, wt)
      assert.equal(same.status, 'skipped')
      assert.equal(same.reason, 'same-or-empty-path')

      const noSourceDeps = await warmupWorktree(wt, repo)
      assert.equal(noSourceDeps.status, 'skipped')
      assert.equal(noSourceDeps.reason, 'source-node-modules-absent')

      await mkdir(join(repo, 'node_modules'), { recursive: true })
      await mkdir(join(wt, 'node_modules'), { recursive: true })
      const alreadyPresent = await warmupWorktree(wt, repo)
      assert.equal(alreadyPresent.status, 'skipped')
      assert.equal(alreadyPresent.reason, 'node-modules-present')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('fails open on offline dependency install error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wt-warmup-pm-fail-'))
    try {
      const repo = join(root, 'repo')
      const wt = join(root, 'wt')
      await mkdir(join(repo, 'node_modules'), { recursive: true })
      await mkdir(wt, { recursive: true })
      await writeFile(join(wt, 'package.json'), '{"name":"demo"}\n', 'utf8')
      await writeFile(join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')

      const exec: WarmupExec = async () => ({ code: 1, stdout: '', stderr: 'ERR_PNPM_NO_OFFLINE_TARBALL' })
      const result = await warmupWorktree(wt, repo, { exec })
      assert.equal(result.status, 'deps-failed')
      assert.equal(result.exitCode, 1)
      assert.match(result.detail ?? '', /ERR_PNPM_NO_OFFLINE_TARBALL/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
