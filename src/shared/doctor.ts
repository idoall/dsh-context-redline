/**
 * 发车前体检（doctor）的纯逻辑：版本三态判定、组合配置里本插件那一行的解析、
 * 以及把事实拼成「结论 + 修法 + 退出码」。
 *
 * 为什么把 I/O 挡在外面：真正跑 `dsh --version` 与 `dsh --profile <p> --dump-config`
 * 的是 `src/cli/doctor.ts`。这里只吃字符串，所以三态判定和退出码契约可以在测试里
 * 用注入的版本字符串覆盖，测试既不 spawn 进程也不联网。
 *
 * 三条硬规则：
 *  · 版本只从 `src/shared/version.ts` 读（区间、下界、上界都是派生量），本文件不抄字面量；
 *  · 取不到 / 无法比较的版本是「不知道」，**绝不**当成「支持」；
 *  · 没有证据能说「运行中已加载」：组合配置里有这一行，最多证明它进了组合。
 */

import {
  BASELINE_DSH_VERSION,
  exceedsSupportedUpperBound,
  meetsBaseline,
  parseVersion,
  SUPPORTED_DSH_RANGE,
  SUPPORTED_DSH_UPPER_BOUND,
} from './version'

/** 版本判定的三态。`unknown` 不是「支持」，调用方必须区别对待。 */
export type HarnessSupport = 'supported' | 'unsupported' | 'unknown'

/** 插件加载检查的四态。`unavailable` = 这一步根本没跑起来，不是「没加载」。 */
export type LoadState = 'present' | 'absent' | 'disabled' | 'unavailable'

/**
 * 退出码契约：0 = 能发车；1 = 不能，且给了解法；2 = 体检环境不完整
 * （缺 dsh 命令、dump-config 跑不起来、版本取不到）。
 */
export type DoctorExitCode = 0 | 1 | 2

/** 一次版本判定：结论、用到的版本、一行原因，以及不支持时的修法。 */
export interface VersionVerdict {
  support: HarnessSupport
  /** 用来判定的版本字符串；取不到时是空串。 */
  observed: string
  /** 一行结论（人话，带原因）。 */
  summary: string
  /** 不支持时的一条可执行修法（`{profile}` 由报告层换成实际 profile）。 */
  remedy?: string
  /** 结论是「不知道」时，怎么才能知道。 */
  hint?: string
}

const SUPPORT_ORIGIN = '（来自 src/shared/version.ts 的 SUPPORTED_DSH_RANGE）'

/**
 * 版本三态判定。判定顺序本身就是契约：
 *  1. 空 → 不知道（取不到 ≠ 支持）；
 *  2. 高于上界 → 不支持（宽松解析也能证明，dev 后缀不影响数值三段）；
 *  3. 语义化版本解析失败 → 不知道（低于下界这一侧证不了）；
 *  4. 低于下界 → 不支持；
 *  5. 其余 → 支持。
 */
export function versionVerdictOf(version: string | undefined): VersionVerdict {
  const observed = (version ?? '').trim()
  if (observed === '') {
    return {
      support: 'unknown',
      observed,
      summary: '取不到 DSH 版本：既没有可用的 dsh 命令，运行期探测也没有答上来，所以既不能说支持、也不能说不支持。',
      hint: '先把 dsh 命令确认到手（command -v dsh && dsh --version）；DSH 装在别处时，用那个安装路径里的 dsh 重跑本命令。',
    }
  }
  if (exceedsSupportedUpperBound(observed)) {
    return {
      support: 'unsupported',
      observed,
      summary: `不支持：本机 DSH ${observed} 高于支持上限 ${SUPPORTED_DSH_UPPER_BOUND}（本插件支持 ${SUPPORTED_DSH_RANGE}）。DSH 会拒绝加载整个插件，启动日志会写 skipping profile bundle，界面不会有任何提示。`,
      remedy: '升级插件：dsh plugin --profile {profile} add dsh-context-redline@latest；装到最新仍然越界，就把 DSH 降回支持区间内。',
    }
  }
  if (parseVersion(observed) === null) {
    return {
      support: 'unknown',
      observed,
      summary: `不知道：版本字符串「${observed}」不是可比较的语义化版本（dev/nightly 构建），无法判定它是否落在 ${SUPPORTED_DSH_RANGE} 内——不知道不等于支持。`,
      hint: '换正式发布版 DSH 再跑；或用 DSH 自己的构建信息人工确认版本是否在支持区间内。',
    }
  }
  if (!meetsBaseline(observed)) {
    return {
      support: 'unsupported',
      observed,
      summary: `不支持：本机 DSH ${observed} 低于支持下限 ${BASELINE_DSH_VERSION}（本插件支持 ${SUPPORTED_DSH_RANGE}）。DSH 同样会拒绝加载整个插件，界面不会有任何提示。`,
      remedy: '把 DSH 升到支持区间内（npm 全局安装例如：npm install -g @deepseek-ai/dsh@latest），或装一个匹配当前 DSH 的旧版插件。',
    }
  }
  return {
    support: 'supported',
    observed,
    summary: `支持：${observed} 落在 ${SUPPORTED_DSH_RANGE} 内，DSH 会正常加载本插件。`,
  }
}

/** `--dump-config` 输出里的一条 loader 行。 */
export interface DumpEntry {
  id: string
  name: string
  /** true = 明确写了 `disabled: true`；'conditional' = `!!js` 运行时表达式；false = 启用。 */
  disabled: boolean | 'conditional'
}

/** 去掉 YAML 的单/双引号包裹；别的一概原样返回（不做 YAML 求值）。 */
function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * `dsh --profile <p> --dump-config` 的输出是「`# == 包名` 注释 + `- id:` / `  name:`
 * / 可选 `  disabled:`」的条目流。这里只认条目头与两个顶层字段，不实现 YAML。
 *
 * 为什么不做成通用 YAML：这份输出由 DSH 自己的 composer 生成，形状稳定；README
 * 与测试都只依赖这三个键，解析器越小越不会跟着 DSH 的其它字段漂移。
 */
export function pluginEntriesOf(output: string, pluginName: string): DumpEntry[] {
  const entries: DumpEntry[] = []
  let current: DumpEntry | undefined
  const flush = (): void => {
    if (current !== undefined) entries.push(current)
    current = undefined
  }
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    const idMatch = /^- id:\s*(.+)$/.exec(line)
    if (idMatch !== null) {
      flush()
      current = { id: unquote(idMatch[1]), name: '', disabled: false }
      continue
    }
    if (current === undefined) continue
    // 顶层注释、空行与下一条顶层键都结束当前条目；缩进的 config 块保持在条目里但无影响。
    if (!line.startsWith(' ')) {
      flush()
      continue
    }
    const nameMatch = /^  name:\s*(.+)$/.exec(line)
    if (nameMatch !== null) {
      current.name = unquote(nameMatch[1])
      continue
    }
    const disabledMatch = /^  disabled:\s*(.+)$/.exec(line)
    if (disabledMatch !== null) {
      const value = disabledMatch[1].trim()
      current.disabled = value.startsWith('!!js') ? 'conditional' : value === 'true'
    }
  }
  flush()
  return entries.filter(entry =>
    entry.name === pluginName
    || entry.name.endsWith('/' + pluginName)
    || entry.id === pluginName,
  )
}

/**
 * 本插件那一行（同一名字可能来自 bundle 层与用户层各一条）：优先返回启用中的一条，
 * 其次运行时条件禁用，最后明确禁用；一条都没有返回 undefined。
 */
export function pluginEntryOf(output: string, pluginName: string): DumpEntry | undefined {
  const entries = pluginEntriesOf(output, pluginName)
  return entries.find(entry => entry.disabled === false)
    ?? entries.find(entry => entry.disabled === 'conditional')
    ?? entries[0]
}

/** 体检收集到的事实。所有 I/O 在 CLI 里完成，这里只吃字符串。 */
export interface DoctorFacts {
  pluginName: string
  pluginVersion: string
  /** PATH 上的 `dsh --version`；取不到时 undefined。 */
  cliVersion?: string
  /** `dsh --version` 取不到时的原因。 */
  cliVersionError?: string
  /** 运行期探测（`detectHarnessVersion`）的结果。 */
  runningVersion?: string
  profile: string
  /** `dsh --profile <p> --dump-config` 的结果：原文，或失败原因。 */
  dumpConfig: { output: string } | { error: string }
}

/** 打印所需的一切：结论、事实、修法、加载检查说明与退出码。 */
export interface DoctorReport {
  exitCode: DoctorExitCode
  support: HarnessSupport
  load: LoadState
  /** 判定用的版本（PATH 上的 dsh 优先）。 */
  observed: string
  /** 一句话结论。 */
  conclusion: string
  /** 事实行，CLI 原样打印。 */
  facts: string[]
  /** 修法 / 下一步（逐条；可能为空）。 */
  remedy: string[]
  /** 加载检查的说明与排查顺序。 */
  loadNotes: string[]
}

const ABSENT_STEPS = Object.freeze([
  '排查顺序：① 看启动日志有没有 `dsh: skipping profile bundle "dsh-context-redline"`（有就是版本/平台被拒，按上面的版本结论处理）；② 确认 profile 还选着它：`dsh plugin --profile {profile} list` 与 `$DSH_HOME/profiles/{profile}/package.json` 的 `dsh.profile.bundles`；③ 重装：`dsh plugin --profile {profile} add dsh-context-redline`；④ 若日志写的是 `disabling profile plugin row` 则是单行被禁用，仍按版本结论处理。',
])

/** 这条命令为什么是唯一的提示面：被跳过时插件的界面代码根本不会加载。 */
const SKIP_NOTE = '注意：插件被跳过时，插件自己的界面代码根本不会加载，所以这条命令是重启前唯一能看到「起不来」的地方。'

/**
 * 把事实拼成体检报告。退出码优先级：环境不完整（版本不知道 / 加载检查没跑起来）
 * 先于「不能发车」，所以 2 永远不会被误报成 0。
 */
export function doctorReportOf(facts: DoctorFacts): DoctorReport {
  const verdict = versionVerdictOf(facts.cliVersion ?? facts.runningVersion)
  const withProfile = (text: string): string => text.split('{profile}').join(facts.profile)
  const factsLines: string[] = [
    `插件 ${facts.pluginName}@${facts.pluginVersion}`,
    `支持区间 ${SUPPORTED_DSH_RANGE}${SUPPORT_ORIGIN}`,
    facts.cliVersion === undefined
      ? `PATH 上的 dsh：取不到${facts.cliVersionError === undefined ? '' : `（${facts.cliVersionError}）`}`
      : `PATH 上的 dsh：${facts.cliVersion}（dsh --version）`,
    facts.runningVersion === undefined
      ? '运行期探测：没有答上来'
      : `运行期探测：${facts.runningVersion}`,
  ]
  if (facts.cliVersion !== undefined && facts.runningVersion !== undefined && facts.cliVersion !== facts.runningVersion) {
    factsLines.push('两处版本不一致：判定用 PATH 上的 dsh（重启时跑的就是它）；若你实际用另一个安装路径启动，请在那个路径上重跑本命令。')
  }

  let load: LoadState
  let loadNotes: string[]
  if ('error' in facts.dumpConfig) {
    load = 'unavailable'
    loadNotes = [`加载检查没跑起来：${facts.dumpConfig.error}`, '这一步没跑起来不等于插件没加载，所以体检结论只能是「不完整」。']
  } else {
    const entry = pluginEntryOf(facts.dumpConfig.output, facts.pluginName)
    if (entry === undefined) {
      load = 'absent'
      loadNotes = ['组合配置里没有本插件这一行：它当前就没有被加载，重启也起不来。', SKIP_NOTE]
    } else if (entry.disabled === true) {
      load = 'disabled'
      loadNotes = [
        `组合配置里有本插件，但这一行写着 disabled: true —— 它被明确关掉了（profile「${facts.profile}」）。`,
        `修法：删掉 profile 的 cordis.patch.yml 里 dsh-context-redline 那段中的 disabled: true，或执行 dsh plugin --profile ${facts.profile} add dsh-context-redline 重新启用。`,
      ]
    } else {
      load = 'present'
      loadNotes = [
        `组合配置里有本插件（id: ${entry.id}，name: ${entry.name}）—— 它进了组合，不是「没被加载」。`,
        entry.disabled === 'conditional'
          ? '这一行的 disabled 是运行时表达式（!!js），doctor 不求值：它可能仍会在启动时被关掉。'
          : '这一行没有被 disabled: true 关掉。',
        '但这只证明「进了组合」：启动日志若出现 `disabling profile plugin row`，它仍会在启动时被单独禁用——那一步 dump-config 看不到。',
      ]
    }
  }
  factsLines.push(`profile「${facts.profile}」的组合配置：${load === 'present' ? '有' : load === 'disabled' ? '有，但被关掉' : load === 'absent' ? '没有' : '无法判断'}`)

  const remedy: string[] = []
  if (verdict.remedy !== undefined) remedy.push(withProfile(verdict.remedy))
  if (verdict.hint !== undefined) remedy.push(verdict.hint)
  if (load === 'absent') remedy.push(...ABSENT_STEPS.map(withProfile))
  if (load === 'disabled') remedy.push(`删掉 profile「${facts.profile}」的 cordis.patch.yml 里 dsh-context-redline 那一行的 disabled: true，再重跑本命令。`)
  if (load === 'unavailable' && 'error' in facts.dumpConfig) remedy.push(`先修好加载检查：${facts.dumpConfig.error}`)

  let exitCode: DoctorExitCode = 0
  if (verdict.support === 'unknown' || load === 'unavailable') exitCode = 2
  else if (verdict.support === 'unsupported' || load !== 'present') exitCode = 1

  const conclusion = exitCode === 0
    ? `能发车：版本 ${verdict.observed} 在支持区间内，profile「${facts.profile}」的组合配置里有本插件。`
    : exitCode === 2
      ? `体检没做完：${verdict.support === 'unknown' ? '版本取不到或无法比较' : '加载检查没跑起来'}，所以既不判支持也不判不支持（不知道不等于支持）。`
      : verdict.support === 'unsupported'
        ? `不能发车。${verdict.summary}`
        : `不能发车：版本没问题，但插件现在就没有被加载（profile「${facts.profile}」的组合配置里没有它或它被关掉了），重启也起不来。`

  return {
    exitCode,
    support: verdict.support,
    load,
    observed: verdict.observed,
    conclusion,
    facts: factsLines,
    remedy,
    loadNotes,
  }
}
