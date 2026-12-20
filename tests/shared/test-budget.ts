/**
 * 测试预算的**唯一真相源**（SSOT）。
 *
 * 一个事实只在这里定义一次：分层基准（`FAST` / `INTEGRATION`）、缩放因子的计算、
 * 调试器检测、以及有界并发的上限。`vitest.config.ts`、各 spec 内部的轮询助手
 * （`settle` / `waitForEvent` / `vi.waitFor`）全部从这里取值——散落的魔法数字
 * 就是同一个事实的副本，副本会漂移。
 *
 * 三条设计约束：
 *
 *   1. **零 import**：这个模块被主进程（配置）和 worker（spec 助手）同时加载，
 *      所以它不碰 `node:*`、不碰 `src/**`。核数这类平台事实由调用方传进来
 *      （`boundedIntegrationWorkers(cpuCount)`），纯计算留在这里。
 *   2. **测试超时不是断言**：放宽预算只阻止「负载导致的误杀」，每一条期望仍然必须成立。
 *      所以这里只放大*等待*，从不放大任何判定。
 *   3. **调试器优先**：`--inspect` 下单步看变量会让任意毫秒数显得不够，这时
 *      唯一正确的行为是回到一个明确的调试上限，而不是让用户去猜缩放因子。
 *
 * 环境约定（都只在这一个文件里读）：
 *
 *   · `TEST_TIMEOUT_SCALE`  —— 合法正数（如 `1.5` / `2` / `3`），覆盖自动缩放。
 *     非法值（非数字、0、负数、Infinity）回退到自动值，绝不产生 NaN。
 *   · `CI`                  —— 非空且非 `0` / `false` 时视为共享 runner：默认 ×2。
 *   · `VITEST_MAX_WORKERS`  —— 合法正整数，覆盖有界并发的计算结果。
 *   · `NODE_OPTIONS`        —— IDE 常常通过它挂调试器，所以调试器检测也读它。
 *   · `TEST_INSPECTING`     —— **内部**约定：`vitest.config.ts` 在检测到调试器后发给
 *     worker 的标记。fork 出来的 worker 的 `process.execArgv` 只含 vitest 自己的参数
 *     （实测：父进程的 `--inspect` / `--max-old-space-size` 都不会出现），所以只靠
 *     execArgv 的话，spec 内部的轮询助手在调试时看不到调试器。这个标记是那半个
 *     信号的通道，工作方式仍然是「一处计算、多处读取」。
 */

/** 纯内存 / 无子进程 lane 的基准：毫秒级反馈，卡死 5s 就报错。 */
export const FAST_TEST_TIMEOUT_MS = 5_000

/** 真实子进程 / 真实磁盘 git 的 lane 基准：本地 15s，CI 自动 ×2 = 30s。 */
export const INTEGRATION_TEST_TIMEOUT_MS = 15_000

/** 调试器挂载时的上限：单步调试允许任意长，但仍然是有限的。 */
export const INSPECT_TIMEOUT_MS = 300_000

/** 共享 runner（CI）的自动放大倍数。 */
export const CI_TIMEOUT_SCALE = 2

/** 普通本地的缩放倍数。 */
export const DEFAULT_TIMEOUT_SCALE = 1

/** 有界并发的上限：再多就只是 fork 风暴，不是吞吐。 */
export const INTEGRATION_WORKER_CAP = 4

/** 覆盖缩放的唯一环境变量名。 */
export const ENV_TIMEOUT_SCALE = 'TEST_TIMEOUT_SCALE'

/** 覆盖有界并发的唯一环境变量名。 */
export const ENV_MAX_WORKERS = 'VITEST_MAX_WORKERS'

/** 调试器标记：由 `vitest.config.ts` 在调试模式下写入 worker 的环境。 */
export const ENV_INSPECTING = 'TEST_INSPECTING'

/** 这个模块读到的那几个环境变量（结构上兼容 `process.env`）。 */
export interface BudgetEnv {
  readonly CI?: string | undefined
  readonly NODE_OPTIONS?: string | undefined
  readonly TEST_INSPECTING?: string | undefined
  readonly TEST_TIMEOUT_SCALE?: string | undefined
  readonly VITEST_MAX_WORKERS?: string | undefined
}

/** `scaledTimeout` 的两个来源：显式覆盖优先于进程自身的信号。 */
export interface BudgetOptions {
  /** 默认 `process.env`。 */
  readonly env?: BudgetEnv
  /** 默认 `process.execArgv`（vitest 主进程里就是用户敲的那条命令的参数）。 */
  readonly execArgv?: readonly string[]
}

/** 调试器的两种挂载形态；带端口时是 `--inspect=host:port`。 */
const INSPECT_FLAGS = ['--inspect', '--inspect-brk'] as const

/** 有限正数，否则 `undefined`（`'0'` / `'-2'` / `'abc'` / `'Infinity'` 全部作废）。 */
function positiveNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw.trim())
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value
}

/** 正整数覆盖值，其余一律交给公式。 */
function positiveInteger(raw: string | undefined): number | undefined {
  const value = positiveNumber(raw)
  if (value === undefined || !Number.isInteger(value)) return undefined
  return value
}

/** `CI` 的真值约定：非空、且不是 `0` / `false`。 */
function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  return value !== '' && value !== '0' && value !== 'false'
}

/**
 * 进程是否挂在调试器上。
 *
 * 判据是**完整的 flag 或 `flag=...`**：`--inspect-wait` / `--inspectable` 这类近似串
 * 不算，否则一个无关的 `NODE_OPTIONS` 就会把整个预算抬到调试上限。
 */
export function isInspecting(execArgv: readonly string[] = [], nodeOptions = ''): boolean {
  const tokens = [...execArgv, ...nodeOptions.split(/\s+/)]
  return tokens.some(token => INSPECT_FLAGS.some(flag => token === flag || token.startsWith(`${flag}=`)))
}

/**
 * 当前的缩放因子：显式覆盖 > CI > 本地。
 *
 * 调试模式的放大不在这里——它由 `scaledTimeout` 直接换成分层上限，
 * 因为「调试器」不是「更慢的机器」，而是另一种等待语义。
 */
export function testTimeoutScale(env: BudgetEnv = process.env): number {
  const requested = positiveNumber(env.TEST_TIMEOUT_SCALE)
  if (requested !== undefined) return requested
  return isTruthyFlag(env.CI) ? CI_TIMEOUT_SCALE : DEFAULT_TIMEOUT_SCALE
}

/**
 * 把某一档基准换算成本次运行的真实预算。
 *
 * `baseMs` 必须是有限正数：传错是配置缺陷，静默变成 0 或 NaN 只会让超时变成
 * 「永远不会触发」，那比报错更糟。
 */
export function scaledTimeout(baseMs: number, options: BudgetOptions = {}): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) {
    throw new RangeError(`scaledTimeout: baseMs must be a finite positive number, got ${String(baseMs)}`)
  }
  const env = options.env ?? process.env
  const execArgv = options.execArgv ?? process.execArgv
  const inspecting = isInspecting(execArgv, env.NODE_OPTIONS ?? '') || isTruthyFlag(env.TEST_INSPECTING)
  if (inspecting) return Math.max(INSPECT_TIMEOUT_MS, Math.round(baseMs))
  return Math.max(1, Math.round(baseMs * testTimeoutScale(env)))
}

/**
 * 有界并发：核数折半、封顶 4、至少 1。
 *
 * 为什么不是 vitest 的默认值（`cpu-1`）：这个仓库最重的 lane 每个文件都会 fork
 * 真实的 `git`，`cpu-1` 个 worker × 每 worker 多条 git 子进程会在低配机和共享
 * runner 上造出 fork 风暴——总耗时不会更快，只会更多超时。为什么不是 1：多核机器
 * 上单 worker 纯属浪费。4 是本仓库实测的平衡点，可以用 `VITEST_MAX_WORKERS` 覆盖。
 */
export function boundedIntegrationWorkers(cpuCount: number, env: BudgetEnv = process.env): number {
  const override = positiveInteger(env.VITEST_MAX_WORKERS)
  if (override !== undefined) return override
  const usable = Number.isFinite(cpuCount) && cpuCount >= 1 ? Math.floor(cpuCount) : 1
  return Math.max(1, Math.min(INTEGRATION_WORKER_CAP, Math.floor(usable / 2)))
}
