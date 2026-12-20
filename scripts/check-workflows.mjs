#!/usr/bin/env node
/** Read-only supply-chain contract for CI and release workflows. */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = path => readFileSync(join(ROOT, path), 'utf8')
const ci = read('.github/workflows/ci.yml')
const release = read('.github/workflows/release.yml')
const problems = []

/** Escape a literal command so it can be anchored in a RegExp (dots, colons, plus signs). */
const escapeForRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * One `- run:` step, matched as a whole line. Substring matching was the bug:
 * 'pnpm run test:non-gate'.includes('pnpm run test') is true, so deleting the
 * gate lane from ci.yml still passed the contract (review P3).
 */
const runStepPattern = (command) =>
  // 两种合法写法都要认：`- run: CMD` 与 `- name: …` 之后缩进的 `run: CMD`。
  // 只锚定 `- run:` 会把分步写法误判成「这一步不在 CI 里」（假红，review P3）。
  new RegExp(`^(?:\\s*-\\s*run:|\\s+run:)\\s*${escapeForRegExp(command)}\\s*$`, 'm')

// Self-test for the matcher itself: the anchored pattern must NOT treat the
// non-gate lane as evidence of the gate lane. If someone softens runStepPattern
// back to `includes`, this turns the whole contract red instead of silently
// passing the exact case the fix was written for.
if (runStepPattern('pnpm run test').test('      - run: pnpm run test:non-gate\n')) {
  problems.push('ciRequired matcher is broken: "pnpm run test" matched a "pnpm run test:non-gate" line')
}

for (const [path, text] of [['.github/workflows/ci.yml', ci], ['.github/workflows/release.yml', release]]) {
  for (const match of text.matchAll(/^\s*-\s+uses:\s+([^\s#]+)(?:\s+#.*)?$/gm)) {
    const spec = match[1]
    if (spec.startsWith('./')) continue
    const at = spec.lastIndexOf('@')
    const ref = at === -1 ? '' : spec.slice(at + 1)
    if (!/^[0-9a-f]{40}$/.test(ref)) problems.push(`${path}: action is not pinned to a full commit SHA: ${spec}`)
  }
  if (/pull_request_target\s*:/.test(text)) problems.push(`${path}: pull_request_target is forbidden for this repository`)
}

const ciRequired = [
  'pnpm install --frozen-lockfile',
  'pnpm run typecheck',
  'pnpm run lint',
  'node scripts/check-docs.mjs',
  'node scripts/namespace-contract.mjs',
  'node scripts/css-closure.mjs',
  'node scripts/i18n-orphans.mjs',
  'pnpm run build',
  'pnpm run test',
  // The two lane steps are complementary: 4 gate lanes + 3 non-gate lanes run
  // exactly once each. A bare full `vitest run` here would re-run the heaviest
  // real-git tests a second time (that was the pre-existing double run).
  'pnpm run test:non-gate',
  'node scripts/check-package.mjs',
  'node scripts/check-workflows.mjs',
  'node demo/check-static.mjs',
  'node demo/check-runtime.mjs',
  'node scripts/check-release-ready.mjs',
  // 这两条也必须出现在 CI 里：以前它们只活在 AGENTS.md 的清单里，闸机没接线。
  // `scripts/release-check.mjs` 故意不在这里——它会把上面每一条门禁再跑一遍
  // （含两条测试 lane 与 tsdown），在 CI 上等于全量跑第二遍，不能当闸机。
  'bash scripts/verify-carryin.sh',
  // 生命周期脚本照常跑：这一条同时验证「prepack 真能出包」；npm 那一半
  // （--ignore-scripts + 精确白名单）由 check-package.mjs 覆盖。
  'pnpm pack --dry-run',
]
for (const command of ciRequired) {
  if (!runStepPattern(command).test(ci)) problems.push(`CI is missing: ${command}`)
}
if (/^\s*-\s+run:\s+\.\/node_modules\/\.bin\/vitest run\s*$/m.test(ci)) {
  problems.push('CI runs the full test suite after the complementary lane steps; every project must run exactly once')
}
if (!/concurrency:[\s\S]*cancel-in-progress:\s*true/.test(ci)) problems.push('CI must cancel superseded runs')

const releaseRequired = [
  "tags: ['v*']",
  'id-token: write',
  'NODE_AUTH_TOKEN is intentionally unset',
  'npm publish "$package" --access public --provenance',
  'node scripts/check-package.mjs "$package"',
  'sha256sum -c',
  'npm sbom --sbom-format cyclonedx --omit dev',
  'docs/releases/${GITHUB_REF_NAME}.md',
  'require(\'./package.json\').version',
]
for (const contract of releaseRequired) if (!release.includes(contract)) problems.push(`Release is missing: ${contract}`)
if (!/concurrency:[\s\S]*cancel-in-progress:\s*false/.test(release)) problems.push('Release must serialize the same tag without canceling it')
if (/NPM_TOKEN\s*:|NODE_AUTH_TOKEN\s*:/.test(release)) problems.push('Release must not inject a long-lived npm token')
if (/npm publish[^\n]*--ignore-scripts/.test(release)) problems.push('Release must not bypass package lifecycle checks')

if (problems.length > 0) {
  console.error(`❌ workflow security contract found ${problems.length} problem(s):`)
  for (const problem of problems) console.error(`  · ${problem}`)
  process.exit(1)
}
console.log('✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)')
