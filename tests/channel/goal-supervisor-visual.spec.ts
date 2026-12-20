import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, test } from 'vitest'
import { isScreenshotPath, runVisualWitness, visualImagePathsOf } from '../../src/host/goal-supervisor/visual'
import { reviewMilestone } from '../../src/host/goal-supervisor/milestone'
import { acceptanceNeedsVisualEvidence } from '../../src/host/goal-supervisor/run-location'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'

const run = promisify(execFile)

function task(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1', title: '场景优化', status: 'IN_PROGRESS', scope: ['docs/**'], dependsOn: [],
    acceptance: ['截图里没有穿模'], probes: [], requiredProbes: [], probeResults: {},
    evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {}, ...overrides,
  }
}

function state(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId: '20261124-demo', goal: '目标', acceptance: '验收',
    discipline: '纪律', goalHash: 'hash-1', tasks: [task()], activeTaskIds: ['T1'], parallel: 1,
    enforcement: 'warn-only', worktree: { enabled: false }, milestoneEvery: 3, status: 'active',
    createdAt: 1, updatedAt: 1, ...overrides,
  }
}

/** One tiny valid PNG (1×1) so the witness reads real bytes. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const agent = { model: { current: () => ({ provider: 'p', model: 'm' }) } }

function storeFace(root: string) {
  return { evidencePath: (taskId: string, name: string) => join(root, 'tasks', taskId, 'evidence', name) }
}

/** Every text block of a request message list, joined — what the model would read. */
function promptTextOf(messages: readonly unknown[]): string {
  const parts: string[] = []
  for (const message of messages) {
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

/** How many image attachments one request carries. */
function imageBlocksOf(messages: readonly unknown[]): number {
  let count = 0
  for (const message of messages) {
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) if ((block as { type?: unknown }).type === 'image') count += 1
  }
  return count
}

const WITNESS_ANSWER = JSON.stringify({
  findings: [{ criterion: '首页截图无错位', severity: 'warn', what: '右下角按钮溢出 4px', where: '右下角' }],
  summary: '整体可读，一处溢出',
})

interface MilestoneFakeOptions {
  /** What the text panel answers; the witness answers {@link WITNESS_ANSWER}. */
  readonly verdict?: 'pass' | 'fail' | 'insufficient'
  /** A witness reply that does not decode into findings (a text-only model). */
  readonly witnessPayload?: string
  /** Reviewer reasons/defects; default is an empty defect list. */
  readonly reasons?: readonly string[]
  readonly defects?: readonly { readonly kind: 'functional' | 'process'; readonly detail: string }[]
}

/**
 * One service registry that serves BOTH seats a milestone review uses.
 *
 * It speaks the real DSH chunk protocol, so the code under test stays the
 * production `callModel` / `callJudgeRoute` path — this fixture supplies a
 * provider, it never replaces the logic being asserted.
 */
function milestoneFake(options: MilestoneFakeOptions = {}) {
  const calls = { witness: 0, reviewer: 0, adjudicator: 0 }
  const imageBlocks: number[] = []
  const uploaded: number[] = []
  const reviewerPrompts: string[] = []
  const reviewerSystems: string[] = []
  const ctx = {
    get(name: string) {
      if (name === 'attachments') {
        return {
          saveImages: async (inputs: readonly { data: Uint8Array }[]) => {
            uploaded.push(inputs.length)
            return inputs.map((_input: unknown, index: number) => ({ attachmentId: `att-${index}` }))
          },
        }
      }
      if (name !== 'llm') return undefined
      return {
        prepareCall: async (config: Record<string, unknown>) => ({
          config: { provider: String(config.provider), model: String(config.model), temperature: 0 },
          // The witness refuses a route that never declared image input; this
          // fixture IS a vision model, so it declares one.
          inputModalities: ['text', 'image'],
          stream: (streamOptions: { system?: string; messages?: readonly unknown[] }) => (async function* () {
            const system = streamOptions.system ?? ''
            const messages = streamOptions.messages ?? []
            let payload: string
            if (system.includes('视觉取证员')) {
              calls.witness += 1
              imageBlocks.push(imageBlocksOf(messages))
              payload = options.witnessPayload ?? WITNESS_ANSWER
            } else if (system.includes('里程碑裁决者')) {
              calls.adjudicator += 1
              payload = JSON.stringify({ verdict: 'pass', why: '一致通过', defects: [] })
            } else {
              calls.reviewer += 1
              reviewerPrompts.push(promptTextOf(messages))
              reviewerSystems.push(system)
              payload = JSON.stringify({
                verdict: options.verdict ?? 'pass',
                reasons: options.reasons ?? ['已核对真实产物'],
                defects: options.defects ?? [],
              })
            }
            yield { type: 'text-delta', index: 0, text: payload }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
          })(),
        }),
      }
    },
  }
  return { ctx, calls, imageBlocks, uploaded, reviewerPrompts, reviewerSystems }
}

describe('visual witness', () => {
  test('acceptanceNeedsVisualEvidence recognizes UI visual terms and respects negation', () => {
    assert.equal(acceptanceNeedsVisualEvidence(['顶栏/个人中心/Favicon/iOS图标完成切换']), true)
    assert.equal(acceptanceNeedsVisualEvidence(['360px 响应式盘面']), true)
    assert.equal(acceptanceNeedsVisualEvidence(['全站 a11y/responsive 归档']), true)
    assert.equal(acceptanceNeedsVisualEvidence(['无需截图，仅后端单测通过']), false)
    assert.equal(acceptanceNeedsVisualEvidence(['网关挂接全部模块路由，go test 退出 0']), false)
  })

  test('stays off unless the run enabled it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-off-'))
    try {
      const witness = await runVisualWitness({
        ctx: { get: () => undefined },
        cwd: root, store: storeFace(root), state: state(), task: task(), paths: [], agent,
      })
      assert.equal(witness, undefined)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('reports unavailable (never pass) when the task changed no screenshots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-noshot-'))
    try {
      const witness = await runVisualWitness({
        ctx: { get: () => undefined },
        cwd: root, store: storeFace(root),
        state: state({ visual: { enabled: true } }), task: task(), paths: ['src/a.ts'], agent,
      })
      assert.equal(witness?.result, 'unavailable')
      assert.match(witness?.result === 'unavailable' ? witness.reason : '', /截图/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('drops images above the injectable byte budget instead of sending them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-big-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      // Small file, small injected ceiling: the cap is exercised for real instead
      // of relying on a 20 MB default that a mock-only witness never reached.
      await writeFile(join(root, 'docs', 'huge.png'), Buffer.alloc(2_048))
      let uploaded = 0
      let streamed = 0
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => { uploaded += 1; return [] } }
            if (name === 'llm') {
              return {
                prepareCall: async () => ({
                  config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
                  stream: () => (async function* () { streamed += 1 })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({ visual: { enabled: true } }), task: task(), paths: ['docs/huge.png'], agent,
        maxReadBytes: 1_024,
      })
      assert.equal(witness?.result, 'unavailable')
      assert.equal(witness?.images.length, 0, 'an over-budget screenshot is never hashed into the witness')
      assert.match(witness?.result === 'unavailable' ? witness.reason : '', /截图/)
      assert.equal(uploaded, 0, 'nothing is uploaded when the only screenshot is over the cap')
      assert.equal(streamed, 0, 'no model call is made without a usable screenshot')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('stores the observation as evidence and returns findings without a verdict', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-ok-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      const seen: { images: number } = { images: 0 }
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') {
              return {
                saveImages: async (inputs: readonly { data: Uint8Array }[]) => {
                  seen.images = inputs.length
                  return inputs.map((_, index) => ({ attachmentId: `att-${index}` }))
                },
              }
            }
            if (name === 'llm') {
              return {
                prepareCall: async () => ({
                  config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
                  stream: () => (async function* () {
                    const body = JSON.stringify({
                      findings: [{ criterion: '截图里没有穿模', severity: 'warn', what: '左肩与衣摆交界处有明显穿插', where: '中央人物左肩' }],
                      summary: '整体干净，只有一处穿插',
                    })
                    yield { type: 'text-delta', index: 0, text: body }
                    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
                  })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({ visual: { enabled: true } }), task: task(), paths: ['docs/shot.png'], agent,
      })
      assert.equal(seen.images, 1)
      assert.equal(witness?.result, 'ok')
      if (witness?.result !== 'ok') throw new Error('expected an ok witness')
      assert.equal(witness.findings.length, 1)
      assert.equal(witness.findings[0]?.severity, 'warn')
      assert.match(witness.images[0]?.sha256 ?? '', /^[0-9a-f]{64}$/)
      // The verdict is the text judge's job; the witness artifact carries observations only.
      assert.equal(witness.artifact === undefined, false)
      const artifact = JSON.parse(await readFile(join(root, 'tasks', 'T1', 'evidence', String(witness.artifact)), 'utf8')) as { findings: unknown[] }
      assert.equal(artifact.findings.length, 1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('an empty witness reply is unavailable, not an empty pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-empty-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
            if (name === 'llm') {
              return {
                prepareCall: async () => ({
                  config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
                  stream: () => (async function* () {
                    // A normal stop with zero content blocks: the witness labels
                    // it EMPTY_RESPONSE itself, which used to double-print.
                    yield { type: 'finish', reason: { kind: 'stop' } }
                  })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({ visual: { enabled: true } }), task: task(), paths: ['docs/shot.png'], agent,
        timeoutMs: 200,
      })
      assert.equal(witness?.result, 'unavailable')
      assert.match(witness?.result === 'unavailable' ? witness.reason : '', /EMPTY_RESPONSE/)
      // The label used to be concatenated in front of a detail that already was
      // that label, rendering the same sentence twice.
      const reason = witness?.result === 'unavailable' ? witness.reason : ''
      assert.equal((reason.match(/模型未返回任何文本/g) ?? []).length, 1, `the reason is not duplicated: ${reason}`)
      assert.equal((reason.match(/EMPTY_RESPONSE/g) ?? []).length, 1, `the code is not duplicated: ${reason}`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a truncated witness reply is reported as MAX_TOKENS without inventing a budget', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-maxtokens-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      const budgets: (number | undefined)[] = []
      let calls = 0
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
            if (name === 'llm') {
              return {
                prepareCall: async (config: Record<string, unknown>) => {
                  budgets.push(config.maxTokens === undefined ? undefined : Number(config.maxTokens))
                  return {
                    config: { provider: 'p', model: 'm', temperature: 0 },
                    stream: () => (async function* () {
                      calls += 1
                      yield { type: 'finish', reason: { kind: 'max-tokens' } }
                    })(),
                  }
                },
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({ visual: { enabled: true } }), task: task(), paths: ['docs/shot.png'], agent,
        timeoutMs: 200,
      })
      assert.equal(witness?.result, 'unavailable')
      assert.match(witness?.reason ?? '', /MAX_TOKENS/)
      assert.deepEqual(budgets, [undefined], 'no explicit maxTokens is requested')
      assert.equal(calls, 1, 'a truncation is not retried on the same route')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a timed-out vision route is TIMEOUT, so the visual fallback is tried', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-timeout-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
            if (name === 'llm') {
              return {
                prepareCall: async (config: Record<string, unknown>) => ({
                  config: { provider: String(config.provider), model: String(config.model), temperature: 0, maxTokens: Number(config.maxTokens) },
                  stream: (options: { signal: AbortSignal }) => (async function* () {
                    if (config.model === 'primary') {
                      await new Promise((_resolve, reject) => {
                        options.signal.addEventListener('abort', () => reject(options.signal.reason))
                      })
                      return
                    }
                    const body = JSON.stringify({
                      findings: [{ criterion: '截图里没有穿模', severity: 'info', what: '画面干净' }],
                      summary: 'ok',
                    })
                    yield { type: 'text-delta', index: 0, text: body }
                    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
                  })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({
          visual: {
            enabled: true,
            route: { provider: 'p', model: 'primary' },
            fallback: { provider: 'p2', model: 'fallback' },
          },
        }),
        task: task(), paths: ['docs/shot.png'], agent, timeoutMs: 20,
      })
      assert.equal(witness?.result, 'ok')
      assert.equal(witness?.result === 'ok' ? witness.model : '', 'p2/fallback')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a real adapter abort (failure.code UNKNOWN) is still TIMEOUT, so the fallback runs', async () => {
    // `LlmRuntime.adapterStream()` ends an aborted call with
    // `finish.reason.failure.code = 'UNKNOWN' | 'ABORTED'` — non-empty, so reading
    // the finish code first hid the deadline and left the fallback unused.
    const root = await mkdtemp(join(tmpdir(), 'visual-aborted-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
            if (name === 'llm') {
              return {
                prepareCall: async (config: Record<string, unknown>) => ({
                  config: { provider: String(config.provider), model: String(config.model), temperature: 0, maxTokens: Number(config.maxTokens) },
                  inputModalities: ['text', 'image'],
                  stream: (options: { signal: AbortSignal }) => (async function* () {
                    if (config.model === 'primary') {
                      await new Promise<void>((resolve) => {
                        if (options.signal.aborted) { resolve(); return }
                        options.signal.addEventListener('abort', () => resolve(), { once: true })
                      })
                      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'UNKNOWN', message: 'The operation was aborted.' } } }
                      return
                    }
                    const body = JSON.stringify({
                      findings: [{ criterion: '截图里没有穿模', severity: 'info', what: '画面干净' }],
                      summary: 'ok',
                    })
                    yield { type: 'text-delta', index: 0, text: body }
                    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
                  })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({
          visual: {
            enabled: true,
            route: { provider: 'p', model: 'primary' },
            fallback: { provider: 'p2', model: 'fallback' },
          },
        }),
        task: task(), paths: ['docs/shot.png'], agent, timeoutMs: 20,
      })
      assert.equal(witness?.result, 'ok', `the fallback route answered: ${witness?.result === 'unavailable' ? witness.reason : ''}`)
      assert.equal(witness?.result === 'ok' ? witness.model : '', 'p2/fallback')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a route whose adapter declares text-only input is never dispatched, and the fallback is tried', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-textonly-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      const streamed: string[] = []
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
            if (name === 'llm') {
              return {
                prepareCall: async (config: Record<string, unknown>) => ({
                  config: { provider: String(config.provider), model: String(config.model), temperature: 0, maxTokens: Number(config.maxTokens) },
                  // The real adapter does not throw UNSUPPORTED_CONTENT here: it
                  // replaces the image block with a text placeholder and answers
                  // anyway, which used to look like a normal witness pass.
                  inputModalities: config.model === 'primary' ? ['text'] : ['text', 'image'],
                  stream: () => (async function* () {
                    streamed.push(String(config.model))
                    const body = JSON.stringify({ findings: [], summary: 'ok' })
                    yield { type: 'text-delta', index: 0, text: body }
                    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
                  })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({
          visual: {
            enabled: true,
            route: { provider: 'p', model: 'primary' },
            fallback: { provider: 'p2', model: 'fallback' },
          },
        }),
        task: task(), paths: ['docs/shot.png'], agent,
      })
      assert.deepEqual(streamed, ['fallback'], 'the text-only primary is never dispatched')
      assert.equal(witness?.result, 'ok')
      assert.equal(witness?.result === 'ok' ? witness.model : '', 'p2/fallback')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a text-only route with no fallback is unavailable with an explicit modality reason', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-textonly-solo-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), PNG)
      let streamed = 0
      const witness = await runVisualWitness({
        ctx: {
          get(name: string) {
            if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
            if (name === 'llm') {
              return {
                prepareCall: async (config: Record<string, unknown>) => ({
                  config: { provider: String(config.provider), model: String(config.model), temperature: 0, maxTokens: Number(config.maxTokens) },
                  inputModalities: ['text'],
                  stream: () => (async function* () { streamed += 1 })(),
                }),
              }
            }
            return undefined
          },
        },
        cwd: root, store: storeFace(root),
        state: state({ visual: { enabled: true, route: { provider: 'p', model: 'primary' } } }),
        task: task(), paths: ['docs/shot.png'], agent,
      })
      assert.equal(streamed, 0, 'a model that never declared image input is not called')
      assert.equal(witness?.result, 'unavailable')
      assert.match(witness?.result === 'unavailable' ? witness.reason : '', /未声明图片输入/)
      assert.equal(witness?.images.length, 1, 'the image is still recorded as evidence identity')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * The call chain this whole file exists for: `runVisualWitness` used to have
   * ZERO callers, so `state.visual` persisted, the card showed "已启用", and no
   * screenshot was ever looked at.
   */
  test('a milestone review really calls the witness, feeds both seats and writes 视觉取证 into the report', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-milestone-ok-'))
    try {
      await mkdir(join(root, 'docs', 'uat'), { recursive: true })
      await writeFile(join(root, 'docs', 'uat', 'home.png'), PNG)
      const store = new GuardStore(root)
      const fake = milestoneFake()
      const ledger = state({
        visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
        tasks: [task({ scope: ['docs/**'], acceptance: ['首页截图无错位'] })],
      })

      const review = await reviewMilestone(fake.ctx, agent, ledger, ledger.tasks, 1, store, {
        cwd: root, guardDir: 'docs/guard/demo',
      })

      assert.equal(review?.verdict, 'pass')
      assert.equal(fake.calls.witness, 1, 'the vision model is really called')
      assert.deepEqual(fake.imageBlocks, [1], 'the witness received the screenshot as an image attachment')
      assert.equal(fake.uploaded[0], 1, 'the screenshot really went through attachments.saveImages')
      assert.match(fake.reviewerPrompts.join('\n'), /visual_witnesses/, 'the panel got the structured field')
      assert.match(fake.reviewerSystems[0] ?? '', /视觉取证/, 'the panel was told what the field means')
      const entry = review?.visualWitnesses?.[0]
      assert.equal(entry?.taskId, 'T1')
      assert.equal(entry?.required, true)
      assert.equal(entry?.witness.result, 'ok')
      assert.equal(entry?.witness.result === 'ok' ? entry.witness.model : '', 'vision/eyes')
      assert.match(entry?.witness.result === 'ok' ? entry.witness.images[0]?.sha256 ?? '' : '', /^[0-9a-f]{64}$/)
      const report = await readFile(join(root, review?.path ?? ''), 'utf8')
      assert.match(report, /## 视觉取证/)
      assert.match(report, /docs\/uat\/home\.png/)
      assert.match(report, /右下角按钮溢出/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a required visual task with no screenshot cannot pass, whatever the text panel says', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-milestone-missing-'))
    try {
      const store = new GuardStore(root)
      const fake = milestoneFake({ verdict: 'pass' })
      const ledger = state({
        visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
        tasks: [task({ scope: ['docs/**'], acceptance: ['页面截图无错位'] })],
      })

      const review = await reviewMilestone(fake.ctx, agent, ledger, ledger.tasks, 1, store, { cwd: root })

      // The witness itself needs no model call to answer this: no screenshot means
      // `unavailable` before any route is dispatched. What matters is that the
      // observation EXISTS and that the plugin refuses to call it a pass.
      assert.equal(fake.calls.witness, 0, 'no screenshot means no vision call at all')
      assert.equal(review?.visualWitnesses?.length, 1, 'a visual acceptance criterion is audited even with no screenshot')
      assert.equal(review?.verdict, 'insufficient', 'the plugin flips the panel pass itself')
      assert.equal(review?.severity, 'insufficient')
      assert.equal(review?.blocking, true, 'missing visual evidence is insufficient and blocks completion')
      assert.match(review?.reason ?? '', /视觉验收缺少可用取证/)
      assert.match(review?.reason ?? '', /T1/)
      const entry = review?.visualWitnesses?.[0]
      assert.equal(entry?.witness.result, 'unavailable')
      assert.match(entry?.witness.result === 'unavailable' ? entry.witness.reason : '', /截图/)
      const report = await readFile(join(root, review?.path ?? ''), 'utf8')
      assert.match(report, /结论：insufficient/)
      assert.match(report, /不可用原因/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('P1-2: fail + process-only defects + green probes is still insufficient when required visual evidence is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-milestone-fail-process-'))
    try {
      const store = new GuardStore(root)
      const fake = milestoneFake({
        verdict: 'fail',
        reasons: ['任务记录不规范'],
        defects: [{ kind: 'process', detail: '任务记录缺少小节标题' }],
      })
      const ledger = state({
        visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
        tasks: [task({
          scope: ['docs/**'],
          acceptance: ['页面截图无错位'],
          requiredProbes: ['P1'],
          probeResults: { P1: { result: 'pass', at: 1 } },
        })],
      })
      const review = await reviewMilestone(fake.ctx, agent, ledger, ledger.tasks, 1, store, { cwd: root })
      assert.equal(review?.verdict, 'insufficient', 'missing visual evidence overrides a process-only fail')
      assert.equal(review?.severity, 'insufficient')
      assert.equal(review?.blocking, true, 'an unproven visual batch blocks completion')
      assert.match(review?.reason ?? '', /视觉验收缺少可用取证/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('P1-2 regression: fail + process-only defects + green probes stays advisory when visual evidence is available', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-milestone-fail-process-ok-'))
    try {
      await mkdir(join(root, 'docs', 'uat'), { recursive: true })
      await writeFile(join(root, 'docs', 'uat', 'home.png'), PNG)
      const store = new GuardStore(root)
      const fake = milestoneFake({
        verdict: 'fail',
        reasons: ['任务记录不规范'],
        defects: [{ kind: 'process', detail: '任务记录缺少小节标题' }],
      })
      const ledger = state({
        visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
        tasks: [task({
          scope: ['docs/**'],
          acceptance: ['页面截图无错位'],
          requiredProbes: ['P1'],
          probeResults: { P1: { result: 'pass', at: 1 } },
        })],
      })
      const review = await reviewMilestone(fake.ctx, agent, ledger, ledger.tasks, 1, store, { cwd: root })
      assert.equal(fake.calls.witness, 1)
      assert.equal(review?.verdict, 'fail')
      assert.equal(review?.severity, 'advisory')
      assert.equal(review?.blocking, false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('with visual evidence disabled the witness is never called and no visual rule reaches the panel', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-milestone-off-'))
    try {
      const store = new GuardStore(root)
      const fake = milestoneFake()
      // Acceptance names a screenshot, and there is none: with the feature OFF
      // that must stay a plain text review instead of becoming an insufficient.
      const ledger = state({ tasks: [task({ scope: ['docs/**'], acceptance: ['页面截图无错位'] })] })

      const review = await reviewMilestone(fake.ctx, agent, ledger, ledger.tasks, 1, store, { cwd: root })

      assert.equal(fake.calls.witness, 0, 'no witness call when the run never enabled it')
      assert.equal(review?.verdict, 'pass', 'a disabled run is never judged insufficient for a missing screenshot')
      assert.equal(review?.visualWitnesses, undefined)
      assert.ok(!fake.reviewerPrompts.join('\n').includes('visual_witnesses'), 'no visual field is injected')
      assert.ok(!(fake.reviewerSystems[0] ?? '').includes('视觉取证'), 'no visual rule is injected')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('an enabled run whose task is purely backend never pays for a vision call', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-milestone-backend-'))
    try {
      const store = new GuardStore(root)
      const fake = milestoneFake()
      const ledger = state({
        visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
        tasks: [task({ scope: ['src/**'], acceptance: ['网关重挂接全部模块路由，单测退出 0'] })],
      })

      const review = await reviewMilestone(fake.ctx, agent, ledger, ledger.tasks, 1, store, { cwd: root })

      assert.equal(fake.calls.witness, 0, 'a backend task has nothing to look at')
      assert.equal(review?.verdict, 'pass')
      assert.equal(review?.visualWitnesses, undefined)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('candidate screenshots stay inside the task scope, including gitignored and acceptance-named ones', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visual-candidates-'))
    try {
      await run('git', ['init', '-q'], { cwd: root })
      await run('git', ['config', 'user.email', 'witness@test'], { cwd: root })
      await run('git', ['config', 'user.name', 'witness'], { cwd: root })
      await mkdir(join(root, 'docs', 'uat'), { recursive: true })
      await writeFile(join(root, 'docs', 'uat', 'old.png'), PNG)
      await writeFile(join(root, '.gitignore'), 'docs/uat/ignored/\n')
      await run('git', ['add', '.'], { cwd: root })
      await run('git', ['commit', '-qm', 'base'], { cwd: root })
      const base = (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()
      await mkdir(join(root, 'docs', 'uat', 'ignored'), { recursive: true })
      await writeFile(join(root, 'docs', 'uat', 'ignored', 'new.png'), PNG)
      await mkdir(join(root, 'assets'), { recursive: true })
      await writeFile(join(root, 'assets', 'logo.png'), PNG)
      // The ledger's own files are never the task's evidence: a screenshot parked
      // under the run directory must not become a witness candidate even when the
      // task scope covers it.
      await mkdir(join(root, 'docs', 'guard', 'demo', 'tasks', 'T1', 'evidence'), { recursive: true })
      await writeFile(join(root, 'docs', 'guard', 'demo', 'tasks', 'T1', 'evidence', 'ledger.png'), PNG)

      // A screenshot directory is normally gitignored, so `git status` alone
      // would report "no screenshot" while the deliverable sits on disk.
      const scoped = task({ scope: ['docs/**'], baseCommit: base })
      assert.deepEqual(
        await visualImagePathsOf({ cwd: root, task: scoped, guardDir: 'docs/guard/demo', runId: 'r' }),
        ['docs/uat/ignored/new.png'],
      )
      // …and the same walk must never reach outside the declared scope: a logo
      // next to the deliverable is not this task's evidence.
      const wider = task({ scope: ['assets/**'], baseCommit: base })
      assert.deepEqual(
        await visualImagePathsOf({ cwd: root, task: wider, guardDir: 'docs/guard/demo', runId: 'r' }),
        ['assets/logo.png'],
      )
      // A screenshot committed BEFORE `baseCommit` is invisible to the range
      // diff, so the acceptance line naming it is the only way the witness sees
      // it — it is added, never substituted for the ignored one.
      const named = task({ scope: ['docs/**'], baseCommit: base, acceptance: ['docs/uat/old.png 无穿帮'] })
      assert.deepEqual(
        await visualImagePathsOf({ cwd: root, task: named, guardDir: 'docs/guard/demo', runId: 'r' }),
        ['docs/uat/ignored/new.png', 'docs/uat/old.png'],
      )
      assert.equal(isScreenshotPath('docs/uat/home.PNG'), true)
      assert.equal(isScreenshotPath('docs/uat/home.apng'), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
