/**
 * R13 变异实测：把测试要抓的每一类漂移真的做出来，看对应用例是否变红。
 *
 * 每次变异：读原文 → 断言每个目标串恰好出现一次 → 改写 → 跑对应门禁（spec 或 typecheck）→
 * 无论结果如何都还原 → 逐字节核对还原后的文件与原文相同。变异只活在一次子进程里，仓库里
 * 不留下改动。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..')
const SPEC = 'tests/channel/acceptance-checklist-drift.spec.ts'
const SHARED = 'src/shared/redline-acceptance-checklist.ts'

const MUTATIONS = [
  {
    id: 'm1-missing-sixth-item',
    violates: 'D1',
    file: 'docs/12-user-guide.md',
    find: "⑥ 本任务在 `evidence/` 之外至少有一条真实改动，且声明为 `kind:'docs'` 的任务，每一处改动只能是 `.md` 文件或落在 `evidence/` 里（不是只挡 `src/**`、`tests/**` 两层目录）",
    replace: '',
    expectRed: 'user-guide',
  },
  {
    id: 'm2-swapped-3-4',
    violates: 'D2',
    file: 'README.md',
    find: 'every configured probe exited 0 — the plugin runs them itself, or carries over the last result on an unchanged workspace instead of re-running; the project smoke command (when the card declares one) passed;',
    replace: 'the project smoke command (when the card declares one) passed; every configured probe exited 0 — the plugin runs them itself, or carries over the last result on an unchanged workspace instead of re-running;',
    expectRed: 'readme-en',
  },
  {
    id: 'm3-retired-phrase',
    violates: 'D3',
    file: 'AGENTS.md',
    find: 'deterministically (in-scope changes',
    replace: 'deterministically (five checks: in-scope changes',
    expectRed: 'agents-contract',
  },
  {
    id: 'm4-copy-dropped-from-registry',
    violates: 'D4',
    file: SPEC,
    find: "  {\n    id: 'readme-zh',\n    path: 'README.zh.md',\n    language: 'zh',\n    start: '- **任务验收是确定性的。**',\n    end: '任一项不过',\n  },\n",
    replace: '',
    expectRed: '拷贝清单恰好七份',
  },
  {
    id: 'm5-design-doc-missing-sixth',
    violates: 'D1 (docs/17)',
    file: 'docs/17-goal-supervisor-design.md',
    find: '6. 本任务在 `evidence/` 之外至少留下一条真实改动；声明 `kind:\'docs\'` 的任务，每一处改动只能是 `.md` 文件或落在 `evidence/` 里（不是只挡 `src/**`、`tests/**` 两层目录）\n',
    replace: '',
    expectRed: 'design-doc',
  },
  {
    id: 'm6-reason-wording-reverted',
    violates: 'R3',
    file: 'src/host/goal-supervisor/loop.ts',
    find: "      reason: '验收项对应的证据文件缺失、为空、或只有空白字符',",
    replace: "      reason: '验收项对应的证据文件缺失或为空',",
    expectRed: 'R3',
  },
  {
    // W2：一份拷贝压成「六个词 + 见 docs/17 §3」。关键词齐、顺序对、段长 80+，旧断言全绿。
    id: 'm7-copy-compressed-to-pointer',
    violates: 'W2 自含性',
    file: 'docs/12-user-guide.md',
    find: "① 改动不出本任务声明的 `scope`；② 验收项点名的证据文件存在且非空（删除类条目不做存在性要求）；③ 配置的探针全部由插件判定为通过：本轮执行或沿用的最近一次结果退出码为 0（工作区没变的重复审计沿用上一轮结论，不重跑）；④ 卡上声明的项目冒烟命令（如有）在本次审计里通过，退出码 0；⑤ 冻结卡哈希未变（冻结的探针定义一并核对）；⑥ 本任务在 `evidence/` 之外至少有一条真实改动，且声明为 `kind:'docs'` 的任务，每一处改动只能是 `.md` 文件或落在 `evidence/` 里（不是只挡 `src/**`、`tests/**` 两层目录）（一处也没改的任务不在这里判红：收尾或重试把文件恢复成 HEAD 内容时 diff 为空，判定权归探针与验收文件）。",
    replace: "改动不出 scope、证据文件、探针、冒烟、冻结卡哈希、`evidence/` 之外，详见 docs/17 §3。",
    expectRed: 'user-guide',
  },
  {
    // W5：只改措辞、三个关键词都还在（缺失 / 为空 / 只有空白字符），只有逐字相等那条会红。
    id: 'm8-reason-reworded-not-literal',
    violates: 'W5 逐字守卫',
    file: 'src/host/goal-supervisor/loop.ts',
    find: "      reason: '验收项对应的证据文件缺失、为空、或只有空白字符',",
    replace: "      reason: '验收项对应的证据文件有问题（缺失、为空，或只有空白字符）',",
    expectRed: 'R1 文件不存在',
  },
  {
    // W1 第一条：键（= 类型）与数组一起加第七项 → 长度断言红。
    id: 'm9-seventh-check-and-key',
    violates: 'W1 长度',
    edits: [
      {
        file: SHARED,
        find: "  'real-change',\n] as const",
        replace: "  'real-change',\n  'seventh',\n] as const",
      },
      {
        file: SHARED,
        find: "    en: /outside\\s+`?evidence\\//iu,\n  },\n] as const satisfies readonly AcceptanceCheck[]",
        replace: "    en: /outside\\s+`?evidence\\//iu,\n  },\n  {\n    key: 'seventh',\n    statement: '⑦ 第七项。',\n    zh: /第七/u,\n    en: /seventh/iu,\n  },\n] as const satisfies readonly AcceptanceCheck[]",
      },
    ],
    runner: 'spec',
    expectRed: '规范键恰好六项',
  },
  {
    // W1 第二条：只往数组里塞第七项、不动键清单（类型）→ 类型检查红（vitest 不做类型检查，所以这里跑 tsc）。
    id: 'm10-seventh-check-without-key',
    violates: 'W1 类型',
    edits: [
      {
        file: SHARED,
        find: "    en: /outside\\s+`?evidence\\//iu,\n  },\n] as const satisfies readonly AcceptanceCheck[]",
        replace: "    en: /outside\\s+`?evidence\\//iu,\n  },\n  {\n    key: 'seventh',\n    statement: '⑦ 第七项。',\n    zh: /第七/u,\n    en: /seventh/iu,\n  },\n] as const satisfies readonly AcceptanceCheck[]",
      },
    ],
    runner: 'typecheck',
    expectRed: 'error TS',
  },
  // ——— R13b：评审 fix-r13b 的四条收口 ———
  {
    // W2(a)：把「一行里出现 used to 就豁免」这条旧规则放回去 → H2 必须变红。
    id: 'm11-exemption-word-comes-back',
    violates: 'R13b-W2 方向 (b)',
    file: SHARED,
    find: `export function retiredPhraseIsExempt(line: string, index: number, length: number): boolean {
  if (!RETIRED_CITATION_MARKERS.test(line)) return false
  if (retiredPhraseIsQuoted(line, index, length)) return true
  return RETIRED_OLD_WORDING_MARKERS.test(line)
}`,
    replace: `export function retiredPhraseIsExempt(line: string, index: number, length: number): boolean {
  return /历史|曾经|旧版|earlier|previously|formerly|used to/iu.test(line)
}`,
    expectRed: 'H1–H11',
  },
  {
    // W3：把 docs/12 的 ① 掏空成一句话（它的解释原本在锚点之前）。
    id: 'm12-first-item-hollowed',
    violates: 'R13b-W3 ① 窗口',
    file: 'docs/12-user-guide.md',
    find: '① 改动不出本任务声明的 `scope`；',
    replace: '① `scope`；',
    expectRed: 'user-guide',
    expectMessage: '「scope」只有关键词',
  },
  {
    // W3：把 docs/12 的 ⑥ 掏空成一句话（旧窗口把「任一项不过…」收尾句也算成 ⑥ 的解释）。
    id: 'm13-last-item-hollowed',
    violates: 'R13b-W3 ⑥ 窗口',
    file: 'docs/12-user-guide.md',
    find: "⑥ 本任务在 `evidence/` 之外至少有一条真实改动，且声明为 `kind:'docs'` 的任务，每一处改动只能是 `.md` 文件或落在 `evidence/` 里（不是只挡 `src/**`、`tests/**` 两层目录）（一处也没改的任务不在这里判红：收尾或重试把文件恢复成 HEAD 内容时 diff 为空，判定权归探针与验收文件）。",
    replace: '⑥ `evidence/` 之外。',
    expectRed: 'user-guide',
    expectMessage: '「real-change」只有关键词',
  },
  {
    // W4：把 scope 与 smoke 两条分支带回的键互换 → 只比「六个键各一次」时仍然全绿。
    id: 'm14-two-branch-keys-swapped',
    violates: 'R13b-W4 夹具键',
    edits: [
      {
        file: 'src/host/goal-supervisor/loop.ts',
        find: "个改动不在本任务 scope 内`,\n      check: 'scope',",
        replace: "个改动不在本任务 scope 内`,\n      check: 'smoke',",
      },
      {
        file: 'src/host/goal-supervisor/loop.ts',
        find: "reason: '冒烟命令未通过',\n      check: 'smoke',",
        replace: "reason: '冒烟命令未通过',\n      check: 'scope',",
      },
    ],
    expectRed: '六个规范键各被打回过一次',
    expectMessage: '带回的键是',
  },
  {
    // W1：把 README.md 的功能条目改回旧句（独立评估器判任务 + 已删除的完成声明），看有没有机器守。
    id: 'm15-readme-evaluator-sentence-back',
    violates: 'R13b-W1 事实陈述',
    file: 'README.md',
    find: "decides the task itself with the six deterministic checks against the frozen card (no model in the loop), and commits a passing task",
    replace: "has an independent evaluator (following the main session by default, or an explicitly selected model for a second opinion) judge the task against the frozen card, and commits a passing task",
    runner: 'specAndDocs',
    expectGreen: '只有人读',
  },
  {
    // R13c：把引号配对改回「前后各出现过一次」→ H5（未配对引号包住裸漂移）由红转绿。
    id: 'm16-quote-pairing-reverted',
    violates: 'R13c-1 引号配对',
    file: SHARED,
    find: `    const opened = line.lastIndexOf(open, index - 1)
    if (opened < 0) return false
    const closed = line.indexOf(close, opened + open.length)
    return closed >= index + length
  })
}`,
    replace: `    return line.lastIndexOf(open, index - 1) >= 0 && line.indexOf(close, index + length) >= 0
  })
}`,
    expectRed: 'H1–H11',
    expectMessage: 'H5 引号不成对',
  },
  {
    // R13c：把对称引号分支改回 lastIndexOf → H9/H10（引号外的裸漂移）由红转绿。
    id: 'm17-symmetric-quote-parity-reverted',
    violates: 'R13c-2 对称引号奇偶',
    file: SHARED,
    find: `    if (open === close) {
      let seen = 0
      for (let at = line.indexOf(open); at >= 0 && at < index; at = line.indexOf(open, at + open.length)) {
        seen += 1
      }
      return seen % 2 === 1
    }`,
    replace: `    if (open === close) {
      const opened = line.lastIndexOf(open, index - 1)
      if (opened < 0) return false
      const closed = line.indexOf(close, opened + open.length)
      return closed >= index + length
    }`,
    expectRed: 'H1–H11',
    expectMessage: 'H9',
  },
]

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

async function run(command, args) {
  try {
    const { stdout, stderr } = await execFileAsync(join(REPO_ROOT, 'node_modules', '.bin', command), args, {
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: 'true' },
    })
    return { exitCode: 0, output: stdout + stderr }
  } catch (error) {
    return { exitCode: error.code ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

/** 直接跑 node（scripts/*.mjs 不是 node_modules/.bin 里的二进制）。 */
async function runNode(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: 'true' },
    })
    return { exitCode: 0, output: stdout + stderr }
  } catch (error) {
    return { exitCode: error.code ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

function summarizeSpec(output) {
  const failedTests = [...output.matchAll(/^ FAIL .*?> (.*)$/gmu)].map(match => match[1].trim())
  const summary = /Tests\s+(.+)$/mu.exec(output)?.[1]?.trim() ?? ''
  return { failedTests, summary }
}

const results = []
for (const mutation of MUTATIONS) {
  const edits = mutation.edits ?? [{ file: mutation.file, find: mutation.find, replace: mutation.replace }]
  const originals = new Map()
  try {
    const work = []
    for (const edit of edits) {
      const path = join(REPO_ROOT, edit.file)
      const original = originals.get(path) ?? await readFile(path, 'utf8')
      originals.set(path, original)
      const occurrences = original.split(edit.find).length - 1
      if (occurrences !== 1) throw new Error(`${edit.file}: 目标串出现 ${String(occurrences)} 次，期望 1 次`)
      work.push({ path, original, find: edit.find, replace: edit.replace })
    }
    // 同一文件的多处编辑按顺序串起来：后一处看到的是前一处改过的内容。
    let bodies = new Map([...originals])
    for (const step of work) {
      const body = bodies.get(step.path)
      const next = body.replace(step.find, step.replace)
      bodies.set(step.path, next)
      await writeFile(step.path, next, 'utf8')
    }
    const runner = mutation.runner ?? 'spec'
    let runResult
    if (runner === 'typecheck') {
      runResult = await run('tsc', ['--noEmit'])
    } else if (runner === 'specAndDocs') {
      // W1 那种纯事实陈述：spec 与文档门禁都跑，看有没有任何一门变红。
      const specRun = await run('vitest', ['run', '--project', 'channel', SPEC])
      const docsRun = await runNode(['scripts/check-docs.mjs'])
      runResult = {
        exitCode: specRun.exitCode === 0 && docsRun.exitCode === 0 ? 0 : 1,
        output: `${specRun.output}\n--- check-docs ---\n${docsRun.output}`,
      }
    } else {
      runResult = await run('vitest', ['run', '--project', 'channel', SPEC])
    }
    const { failedTests, summary } = summarizeSpec(runResult.output)
    const firstError = /^(.+error TS\d+.*)$/mu.exec(runResult.output)?.[1]?.trim()
    const messageMatched = mutation.expectMessage === undefined
      ? undefined
      : runResult.output.includes(mutation.expectMessage)
    const caught = runResult.exitCode !== 0 || failedTests.length > 0
    const matched = mutation.expectGreen !== undefined
      ? !caught
      : (runner === 'typecheck'
        ? runResult.exitCode !== 0 && runResult.output.includes(mutation.expectRed)
        : failedTests.some(name => name.includes(mutation.expectRed))) && messageMatched !== false
    results.push({
      mutation: mutation.id,
      violates: mutation.violates,
      runner,
      files: [...new Set(edits.map(edit => edit.file))],
      exitCode: runResult.exitCode,
      summary,
      failedTests,
      ...(firstError === undefined ? {} : { firstError }),
      ...(messageMatched === undefined ? {} : { messageMatched }),
      ...(mutation.expectGreen === undefined
        ? { expectRedMatched: matched }
        : { expectGreen: mutation.expectGreen, expectGreenMatched: matched }),
    })
  } catch (error) {
    results.push({ mutation: mutation.id, error: error.message })
  } finally {
    for (const [path, original] of originals) {
      await writeFile(path, original, 'utf8')
      const restored = await readFile(path, 'utf8')
      if (digest(restored) !== digest(original)) throw new Error(`${path} 还原失败`)
    }
  }
}
console.log(JSON.stringify({ restored: true, results }, null, 2))
