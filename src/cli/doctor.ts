#!/usr/bin/env node
/**
 * `dsh-context-redline doctor` —— 重启前的发车前体检，**随插件一起构建**
 * （`lib/cli/doctor.js`，见 package.json 的 bin/files）。
 *
 * 为什么必须有这条命令：DSH 把整个插件包按需求区间拒绝加载时（启动日志
 * `skipping profile bundle`），插件自己的界面代码根本不会加载 —— 界面**不可能**
 * 给出提示。所以「支不支持 / 为什么会死」只能在重启前由这条命令回答。
 *
 * 它做的三件事：
 *  1. 取版本：PATH 上的 `dsh --version`（重启时跑的就是它），外加插件自身解析到的
 *     harness（`detectHarnessVersion`，被 link 安装时可能答不上来）；
 *  2. 读支持区间：只从 `src/shared/version.ts` 读，本文件不抄字面量；
 *  3. 查加载：`dsh --profile <p> --dump-config`，看组合配置里有没有本插件那一行。
 *
 * 退出码契约：0 = 能发车；1 = 不能，且打印了修法；2 = 体检环境不完整
 * （缺 dsh 命令、dump-config 跑不起来、版本取不到）。取不到就是「不知道」，
 * 绝不降级成「支持」。
 *
 * 为什么判定用 PATH 上的 dsh 而不是探测值：DSH 的兼容性检查读的是**启动进程那个
 * 安装**的版本；`detectHarnessVersion` 在 link 安装里可能落到仓库自己钉住的
 * devDependencies，只适合当旁证。两者不一致时报告会明说。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { detectHarnessVersion } from '../host/version'
import { doctorReportOf, type DoctorFacts, type DoctorReport } from '../shared/doctor'

/** dump-config 超时：与需求一致（20s）；版本查询 10s 足够。 */
const VERSION_TIMEOUT_MS = 10_000
const DUMP_CONFIG_TIMEOUT_MS = 20_000
/** 组合配置输出约 100KB，留足余量。 */
const DUMP_CONFIG_MAX_BUFFER = 64 * 1024 * 1024

class UsageError extends Error {}

interface Options {
  profile: string
  help: boolean
}

/** `doctor` 这个子命令词本身可写可不写（bin 名叫 dsh-context-redline）。 */
function parseArgs(argv: readonly string[]): Options {
  let profile = 'web'
  let help = false
  let index = 0
  if (argv[0] === 'doctor') index = 1
  for (; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--profile') {
      if (index + 1 >= argv.length) throw new UsageError('--profile 需要跟一个 profile 名')
      const value = argv[index + 1]
      if (value.startsWith('-')) throw new UsageError('--profile 需要跟一个 profile 名')
      profile = value
      index += 1
      continue
    }
    throw new UsageError(`不认识的参数：${arg}`)
  }
  return { profile, help }
}

/** 本包的 name/version：从产物（lib/cli）与源码（src/cli）上溯都是两级。 */
function readManifest(): { name: string; version: string } {
  const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as {
    name?: unknown
    version?: unknown
  }
  if (typeof raw.name !== 'string' || raw.name === '') throw new Error('package.json 缺少 name')
  if (typeof raw.version !== 'string' || raw.version === '') throw new Error('package.json 缺少 version')
  return { name: raw.name, version: raw.version }
}

/**
 * 错误输出取一行有用信息：优先 `Error: ...` / `dsh: ...` 这类真正的错误行，
 * 跳过 Node 未捕获异常的 `file:///...` 栈头与空行，并截断到一行。
 */
function firstLine(text: string): string {
  const lines = text.split('\n').map(part => part.trim()).filter(part => part !== '')
  const line = lines.find(part => /^(?:[A-Za-z]*Error:|dsh:)/.test(part)) ?? lines.at(0) ?? ''
  return line.length > 160 ? `${line.slice(0, 157)}...` : line
}

interface Probe {
  text: string
  error?: string
}

/** 跑一条只读诊断命令；任何失败都变成一句人话原因，不抛错。 */
function runProbe(command: string, args: readonly string[], timeoutMs: number, maxBuffer?: number): Probe {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
  })
  if (result.error !== undefined) return { text: '', error: result.error.message }
  if (result.signal !== null) return { text: '', error: `被信号 ${result.signal} 结束（超时或被打断）` }
  if (result.status !== 0) {
    const detail = firstLine(result.stderr)
    return { text: '', error: `退出码 ${String(result.status)}${detail === '' ? '' : `：${detail}`}` }
  }
  return { text: result.stdout }
}

/** 从 `dsh --version` 的输出里取第一行看起来像版本号的文本。 */
function versionIn(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const value = line.trim()
    if (/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)) return value.replace(/^v/, '')
  }
  return undefined
}

/** 插件自身解析到的 harness 版本：没有 ctx 服务，home 锚点不可用，取不到就是 undefined。 */
function runningVersionOf(): string | undefined {
  try {
    return detectHarnessVersion({ get: () => undefined } as unknown as Context)
  } catch {
    return undefined
  }
}

function collect(profile: string): DoctorFacts {
  const manifest = readManifest()
  const versionProbe = runProbe('dsh', ['--version'], VERSION_TIMEOUT_MS)
  const cliVersion = versionProbe.error === undefined ? versionIn(versionProbe.text) : undefined
  const cliVersionError = versionProbe.error
    ?? (cliVersion === undefined ? 'dsh --version 的输出里没有版本号' : undefined)
  const dumpProbe = runProbe('dsh', ['--profile', profile, '--dump-config'], DUMP_CONFIG_TIMEOUT_MS, DUMP_CONFIG_MAX_BUFFER)
  const runningVersion = runningVersionOf()
  return {
    pluginName: manifest.name,
    pluginVersion: manifest.version,
    ...(cliVersion === undefined ? {} : { cliVersion }),
    ...(cliVersionError === undefined ? {} : { cliVersionError }),
    ...(runningVersion === undefined ? {} : { runningVersion }),
    profile,
    dumpConfig: dumpProbe.error === undefined ? { output: dumpProbe.text } : { error: dumpProbe.error },
  }
}

function printReport(report: DoctorReport): void {
  console.log('dsh-context-redline doctor · 重启前发车前体检')
  for (const line of report.facts) console.log(`  ${line}`)
  console.log('')
  console.log(report.conclusion)
  console.log('')
  console.log('加载检查：')
  for (const line of report.loadNotes) console.log(`  · ${line}`)
  if (report.remedy.length > 0) {
    console.log('')
    console.log('修法 / 下一步：')
    report.remedy.forEach((line, index) => { console.log(`  ${index + 1}. ${line}`) })
  }
  console.log('')
  console.log(`退出码 ${report.exitCode}（0=能发车，1=不能且给了解法，2=体检环境不完整）`)
}

const USAGE = 'usage: dsh-context-redline doctor [--profile <name>]'

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    console.log('')
    console.log('重启前跑这一条：打印本机 DSH 版本、支持区间、结论、修法，以及插件是否进了 profile 的组合配置。')
    console.log('退出码：0 = 能发车；1 = 不能，且给了解法；2 = 体检环境不完整（缺 dsh 等）。')
    process.exit(0)
  }
  const report = doctorReportOf(collect(options.profile))
  printReport(report)
  process.exit(report.exitCode)
}

try {
  main()
} catch (error) {
  if (error instanceof UsageError) {
    console.error(USAGE)
    console.error(`  ${error.message}`)
    process.exit(2)
  }
  console.error(`dsh-context-redline doctor: 体检本身出错了：${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
