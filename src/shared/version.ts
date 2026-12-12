/**
 * The harness-version gate's shared arithmetic — the supported dsh baseline
 * and the version compare behind it. Runtime code shared by BOTH halves (the
 * host probes and gates; the client displays what the wire record carries),
 * so this module must stay dependency-free.
 *
 * SUPPORTED_DSH_RANGE is the SINGLE source of truth for the DSH support
 * matrix. `package.json` (`engines.dsh` plus the direct DSH peer ranges) and
 * the marked blocks in README.md / README.zh.md / PRODUCT.md are generated from
 * it by `scripts/sync-version-ssot.mjs`; `scripts/check-version-ssot.mjs`
 * turns any handwritten copy red. Do not repeat the range anywhere else.
 *
 * A Harness below the lower bound gets fallback units rather than loading API
 * contracts it cannot satisfy.
 */

/** The DSH range this plugin supports. The only literal range in the repo. */
export const SUPPORTED_DSH_RANGE = '>=0.2.3-alpha.4 <0.4.0-0'

/**
 * The DSH packages that must declare {@link SUPPORTED_DSH_RANGE} in
 * `peerDependencies`. One list, consumed by the sync/check scripts.
 */
export const DSH_PEER_PACKAGES = [
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-settings',
] as const

/**
 * Both bounds, parsed once — never a second literal. The upper bound is
 * exported because the load-time notice and the doctor CLI must name it in
 * plain language ("高于上限") without re-typing the range.
 */
const SUPPORTED_DSH_BOUNDS = /^>=(\S+)\s+<(\S+)$/.exec(SUPPORTED_DSH_RANGE)
if (SUPPORTED_DSH_BOUNDS === null) {
  throw new Error(`SUPPORTED_DSH_RANGE is not a ">=lower <upper" range: ${SUPPORTED_DSH_RANGE}`)
}
const SUPPORTED_DSH_LOWER_BOUND = SUPPORTED_DSH_BOUNDS[1]

/** The exclusive upper bound of the support matrix (semver range syntax, no operator). */
export const SUPPORTED_DSH_UPPER_BOUND = SUPPORTED_DSH_BOUNDS[2]

/** The oldest supported dsh release (derived from the range). */
export const BASELINE_DSH_VERSION = SUPPORTED_DSH_LOWER_BOUND

/**
 * Release-channel rank at an equal X.Y.Z: a final release outranks its
 * release candidates, which outrank betas, which outrank alphas
 * (正式版 > RC > Beta > Alpha).
 */
function channelRank(channel: 'alpha' | 'beta' | 'rc'): number {
  return channel === 'rc' ? 3 : channel === 'beta' ? 2 : 1
}
const RELEASE_RANK = 4

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  /** Channel rank: RELEASE_RANK when there is no prerelease channel. */
  rank: number
  /** The prerelease serial within the channel (`rc.2` → 2); 0 when absent. */
  serial: number
}

/**
 * Parse `v?[major].[minor].[patch][-(alpha|beta|rc)[.N]][+build]`, or null
 * when the string is not that shape. Channels other than alpha/beta/rc
 * (nightly, dev, …) do not parse — the gate fails open on them.
 */
export function parseVersion(version: string): ParsedVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(?:\.(\d+))?)?(?:\+[0-9a-z.-]+)?$/i.exec(version.trim())
  if (match === null) return null
  const channel = match[4]?.toLowerCase() as 'alpha' | 'beta' | 'rc' | undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    rank: channel === undefined ? RELEASE_RANK : channelRank(channel),
    // The serial group is optional (typed `string` either way): truthiness
    // covers both the absent group and the impossible empty string.
    serial: match[5] ? Number(match[5]) : 0,
  }
}

/**
 * Total order over parsed versions: X.Y.Z numerically first, then the
 * channel rank, then the prerelease serial.
 */
function compareParsed(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.rank !== b.rank) return a.rank - b.rank
  return a.serial - b.serial
}

/**
 * Compare two version strings (negative / zero / positive). An unparseable
 * side compares EQUAL — the gate only ever acts on a strict, proven
 * below-baseline result.
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (x === null || y === null) return 0
  return compareParsed(x, y)
}

/**
 * Whether `version` satisfies the supported baseline. FAIL OPEN by design: a
 * version that cannot be parsed (a dev/nightly harness build) must not blank
 * a working deployment, so it passes — the gate trips only on a proven
 * below-baseline release.
 */
export function meetsBaseline(version: string, baseline: string = BASELINE_DSH_VERSION): boolean {
  const v = parseVersion(version)
  const b = parseVersion(baseline)
  if (v === null || b === null) return true
  return compareParsed(v, b) >= 0
}

/**
 * One semver boundary (the range's upper bound): the numeric triple plus the
 * prerelease identifiers. Why not {@link parseVersion}: that parser only knows
 * the alpha/beta/rc channels (the observed-release gate's semantics), while the
 * upper bound is a range boundary such as `0.4.0-0` — a NUMERIC prerelease that
 * the strict parser rejects.
 */
interface VersionBoundary {
  major: number
  minor: number
  patch: number
  /** Empty = a final release (no prerelease part). */
  prerelease: readonly string[]
}

/** Loose semver parse for range boundaries only; null when it cannot be read. */
function boundaryOf(text: string): VersionBoundary | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i.exec(text.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** An unreadable upper bound is a broken truth source: fail at module load. */
const SUPPORTED_DSH_UPPER_BOUNDARY: VersionBoundary = (() => {
  const boundary = boundaryOf(SUPPORTED_DSH_UPPER_BOUND)
  if (boundary === null) {
    throw new Error(`SUPPORTED_DSH_RANGE 的上界不是合法版本：${SUPPORTED_DSH_UPPER_BOUND}`)
  }
  return boundary
})()

const NUMERIC_IDENTIFIER = /^\d+$/

/**
 * Prerelease identifier comparison (semver 11.4): numeric identifiers by value,
 * numeric before alphanumeric, alphanumerics by ASCII order, a shorter set is
 * smaller when it is a prefix — and a FINAL release (empty set) outranks every
 * prerelease of the same X.Y.Z.
 */
function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) {
    if (a.length === b.length) return 0
    return a.length === 0 ? 1 : -1
  }
  const longest = Math.max(a.length, b.length)
  for (let index = 0; index < longest; index += 1) {
    // 长度守卫放在取值之前：短表是长表的前缀时，短者更小（semver 11.4）。
    if (index >= a.length) return -1
    if (index >= b.length) return 1
    const left = a[index]
    const right = b[index]
    const leftNumeric = NUMERIC_IDENTIFIER.test(left)
    const rightNumeric = NUMERIC_IDENTIFIER.test(right)
    if (leftNumeric && rightNumeric) {
      const delta = Number(left) - Number(right)
      if (delta !== 0) return delta
      continue
    }
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/**
 * Whether `version` is AT OR ABOVE the range's exclusive upper bound — the
 * "harness too new for this plugin" state, in which DSH refuses to load the
 * bundle (`skipping profile bundle`) and the plugin's own UI never runs.
 *
 * A version the loose parser cannot read at all (e.g. `dev-build`) returns
 * false: the same fail-open direction as {@link meetsBaseline}. Callers that
 * must separate "inside the range" from "cannot tell" check
 * {@link parseVersion} themselves.
 */
export function exceedsSupportedUpperBound(version: string): boolean {
  const observed = boundaryOf(version)
  if (observed === null) return false
  const bound = SUPPORTED_DSH_UPPER_BOUNDARY
  if (observed.major !== bound.major) return observed.major > bound.major
  if (observed.minor !== bound.minor) return observed.minor > bound.minor
  if (observed.patch !== bound.patch) return observed.patch > bound.patch
  // 同一 X.Y.Z：`<bound` 排除 bound 本身，所以与其预发布相等也算越界。
  return comparePrerelease(observed.prerelease, bound.prerelease) >= 0
}
