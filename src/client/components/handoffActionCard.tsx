/**
 * The supervised-handoff Action Card — client body.
 *
 * DSH renders the card frame (title, folded brief, "Not now") and hands this body
 * `{ proposal, decision, sessionId, summary, fallback, Folded, act, t }`. The body
 * owns ONLY the controls and the status the frame cannot know:
 *
 *   · collapsed (default): goal summary, task/probe counts, the two model
 *     dropdowns, the three switches, and 「预检并创建」;
 *   · expanded: the full task table, the probes, the fallback/visual models and
 *     the read-only pre-flight report;
 *   · launched: the run id, the branch, and 「打开督导会话」 — never a second create.
 *
 * Two rules the code below must keep:
 *   1. `strict` starts FALSE and is only ever set by the human's tick. A card's
 *      `recommendations.wantStrict` is deliberately not read for it.
 *   2. A `details` object the shared schema rejects renders `props.fallback`
 *      (the frame's title + Not now) — never a blank card and never a crash.
 *
 * The model catalogue comes from the host's own `carrier.models` op through
 * {@link readCarrierModels}, and the last pick is remembered per browser in a
 * namespaced localStorage key ({@link HANDOFF_PREFS_KEY}).
 */

import { createElement as h, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import {
  DISMISSED_PHASE,
  SUPERVISED_HANDOFF_ACTION,
  supervisedHandoffDetailsSchema,
  type HandoffCheckSummary,
  type SupervisedHandoffDetails,
} from '../../shared/redline-action-card'
import { browserStorageOf, readModelPrefs, resolvePrefsAgainstCatalog, writeModelPrefs, type HandoffModelPrefs, type HandoffRoutePref } from '../actionCardPrefs'
import type { Translate } from '../i18n'
import { carrierModelsOf, readCarrierModels, type CarrierModelOption } from '../redlineChannel'
import { openSessionVia, type ClientCtx } from '../services'

/** What the frame hands a body (only the fields this card reads). */
export interface HandoffCardFrameProps {
  readonly proposal: {
    readonly cardId: string
    readonly action: string
    readonly title: string
    readonly brief: string
    readonly details: Readonly<Record<string, unknown>>
  }
  readonly decision: { readonly cardId: string; readonly phase: string; readonly data?: Readonly<Record<string, unknown>> } | undefined
  readonly sessionId: string
  readonly summary: unknown
  readonly fallback: unknown
  readonly Folded: ComponentType<{ readonly text: string; readonly expandLabel: string; readonly collapseLabel: string }>
  readonly act: (verb: string, payload?: Record<string, unknown>) => Promise<unknown>
  readonly t: Translate
}

/** One recorded decision's `data`, narrowed field by field (never trusted). */
interface LaunchedData {
  readonly sessionId?: string
  readonly runId?: string
  readonly branch?: string
  readonly error?: string
  readonly stage?: string
  readonly checks: readonly HandoffCheckSummary[]
}

const LEVELS = new Set(['green', 'yellow', 'red', 'gray'])

/** Strictly read the checks list out of a decision's data; `[]` when unreadable. */
export function checksOfData(data: Readonly<Record<string, unknown>> | undefined): HandoffCheckSummary[] {
  if (data === undefined || !Array.isArray(data.checks)) return []
  const checks: HandoffCheckSummary[] = []
  for (const item of data.checks) {
    if (item === null || typeof item !== 'object') continue
    const bag = item as Record<string, unknown>
    if (typeof bag.id !== 'string' || typeof bag.level !== 'string' || !LEVELS.has(bag.level)) continue
    if (typeof bag.title !== 'string' || typeof bag.detail !== 'string') continue
    checks.push({
      id: bag.id,
      level: bag.level as HandoffCheckSummary['level'],
      title: bag.title,
      detail: bag.detail,
      ...(typeof bag.fix === 'string' && bag.fix !== '' ? { fix: bag.fix } : {}),
    })
  }
  return checks
}

/** The launch receipt a `launched` decision carries. */
export function launchedOfData(data: Readonly<Record<string, unknown>> | undefined): LaunchedData {
  const text = (key: string): string | undefined => {
    const value = data?.[key]
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  return {
    ...(text('sessionId') === undefined ? {} : { sessionId: text('sessionId') }),
    ...(text('runId') === undefined ? {} : { runId: text('runId') }),
    ...((text('worktreeBranch') ?? text('preparedBranch')) === undefined
      ? {}
      : { branch: text('worktreeBranch') ?? text('preparedBranch') }),
    ...(text('error') === undefined ? {} : { error: text('error') }),
    ...(text('stage') === undefined ? {} : { stage: text('stage') }),
    checks: checksOfData(data),
  }
}

/** The label key of a recorded phase; null for a phase this card does not know. */
export function phaseKeyOf(phase: string): string | null {
  if (phase === 'preflight-ok') return 'handoff.phase.preflightOk'
  if (phase === 'preflight-failed') return 'handoff.phase.preflightFailed'
  if (phase === 'launching') return 'handoff.phase.launching'
  if (phase === 'launched') return 'handoff.phase.launched'
  if (phase === 'failed') return 'handoff.phase.failed'
  if (phase === DISMISSED_PHASE) return 'handoff.phase.dismissed'
  return null
}

/** `provider/model` of a catalogue row, the one spelling used in every label. */
function labelOf(model: CarrierModelOption | undefined): string {
  return model === undefined ? '' : `${model.provider}/${model.model}`
}

/** One model route for the payload, or undefined when the row is "follow". */
function routeOf(models: readonly CarrierModelOption[], index: number, effort: string): Record<string, string> | undefined {
  // `-1` means "follow the session": `Array.prototype.at(-1)` would read the LAST
  // row instead, so the sentinel is refused before any lookup.
  const model = index < 0 ? undefined : models.at(index)
  if (model === undefined) return undefined
  return {
    provider: model.provider,
    model: model.model,
    ...(effort === '' ? {} : { reasoningEffort: effort }),
  }
}

/** The index of a remembered route, or -1 when the catalogue no longer lists it. */
function indexOfRoute(models: readonly CarrierModelOption[], route: HandoffRoutePref | undefined): number {
  if (route === undefined) return -1
  return models.findIndex(model => model.provider === route.provider && model.model === route.model)
}

/** Parse-or-fallback wrapper: hooks may only run when `details` is valid. */
export function HandoffActionCardBody(props: HandoffCardFrameProps): ReactNode {
  const parsed = supervisedHandoffDetailsSchema.safeParse(props.proposal.details)
  // A card whose details fail the schema shows the frame's own fallback
  // (title + Not now) instead of a blank body or a crash.
  if (!parsed.success) return props.fallback as ReactNode
  return h(HandoffCardView, { ...props, details: parsed.data })
}

interface HandoffCardViewProps extends HandoffCardFrameProps {
  readonly details: SupervisedHandoffDetails
}

function HandoffCardView(props: HandoffCardViewProps): ReactNode {
  // `sessionId` is consumed by the frame's own layout; the body does not need it.
  const { act, decision, details, Folded, summary, t, ctx } = props as HandoffCardViewProps & { ctx?: ClientCtx }
  const recommendations = details.recommendations
  const phase = decision?.phase
  const data = launchedOfData(decision?.data)

  const [models, setModels] = useState<readonly CarrierModelOption[]>([])
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [execIndex, setExecIndex] = useState(-1)
  const [execEffort, setExecEffort] = useState(recommendations?.executorEffort ?? '')
  const [evalIndex, setEvalIndex] = useState(-1)
  const [evalEffort, setEvalEffort] = useState(recommendations?.evaluatorEffort ?? '')
  const [execFallbackIndex, setExecFallbackIndex] = useState(-1)
  const [evalFallbackIndex, setEvalFallbackIndex] = useState(-1)
  const [visualIndex, setVisualIndex] = useState(-1)
  const [visualEffort, setVisualEffort] = useState('')
  // Red line: strict is FALSE here, unconditionally. `recommendations.wantStrict`
  // is never read — only the human's tick may turn it on.
  const [strict, setStrict] = useState(false)
  const [worktree, setWorktree] = useState(recommendations?.wantWorktree === true)
  const [visualEnabled, setVisualEnabled] = useState(false)
  const [prefsNotice, setPrefsNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // A generation counter, not a `let alive`: the lint cannot see a closure
  // assignment, so a boolean would be read as "always true" (the same idiom the
  // panel's own hooks use).
  const catalogGeneration = useRef(0)
  useEffect(() => {
    catalogGeneration.current += 1
    const mine = catalogGeneration.current
    void (async () => {
      const answer = await readCarrierModels()
      if (catalogGeneration.current !== mine) return
      if (!answer.ok) {
        setCatalogFailed(true)
        return
      }
      const list = carrierModelsOf((answer.value as { models?: unknown }).models)
      setModels(list)
      const resolved = resolvePrefsAgainstCatalog(readModelPrefs(browserStorageOf()), list)
      setEvalIndex(indexOfRoute(list, resolved.prefs.evaluator))
      setEvalEffort(resolved.prefs.evaluatorEffort ?? recommendations?.evaluatorEffort ?? '')
      setEvalFallbackIndex(indexOfRoute(list, resolved.prefs.evaluatorFallback))
      setExecFallbackIndex(indexOfRoute(list, resolved.prefs.executorFallback))
      setVisualIndex(indexOfRoute(list, resolved.prefs.visual))
      if (resolved.stale.length > 0) {
        setPrefsNotice(t('handoff.stalePref', { models: resolved.stale.join('、') }))
      }
    })()
  }, [recommendations?.evaluatorEffort, t])

  const effortOptions = useCallback((index: number): readonly { id: string; name: string }[] => {
    return index < 0 ? [] : models.at(index)?.efforts ?? []
  }, [models])

  const payloadOf = useCallback((): Record<string, unknown> => {
    const executor = routeOf(models, execIndex, execEffort)
    const evaluator = routeOf(models, evalIndex, evalEffort)
    const executorFallback = routeOf(models, execFallbackIndex, '')
    const evaluatorFallback = routeOf(models, evalFallbackIndex, '')
    const visual = routeOf(models, visualIndex, visualEffort)
    return {
      // The three explicit switches: the host refuses a payload that omits one.
      strict,
      useWorktree: worktree,
      visualEnabled,
      ...(executor === undefined ? {} : { executor }),
      ...(evaluator === undefined ? {} : { evaluator }),
      ...(executorFallback === undefined ? {} : { executorFallback }),
      ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
      ...(visualEnabled && visual !== undefined ? { visual } : {}),
    }
  }, [
    evalEffort, evalFallbackIndex, evalIndex, execEffort, execFallbackIndex, execIndex,
    models, strict, visualEffort, visualEnabled, visualIndex, worktree,
  ])

  /** Remember the human's model picks after the host accepted the click. */
  const remember = useCallback((): void => {
    const routeAt = (index: number): HandoffRoutePref | undefined => {
      const model = index < 0 ? undefined : models.at(index)
      return model === undefined ? undefined : { provider: model.provider, model: model.model }
    }
    const evaluator = routeAt(evalIndex)
    const prefs: HandoffModelPrefs = {
      ...(evaluator === undefined ? {} : { evaluator }),
      ...(evaluator === undefined || evalEffort === '' ? {} : { evaluatorEffort: evalEffort }),
      ...(routeAt(evalFallbackIndex) === undefined ? {} : { evaluatorFallback: routeAt(evalFallbackIndex) }),
      ...(routeAt(execFallbackIndex) === undefined ? {} : { executorFallback: routeAt(execFallbackIndex) }),
      ...(routeAt(visualIndex) === undefined ? {} : { visual: routeAt(visualIndex) }),
    }
    if (Object.keys(prefs).length > 0) writeModelPrefs(browserStorageOf(), prefs)
  }, [evalEffort, evalFallbackIndex, evalIndex, execFallbackIndex, models, visualIndex])

  const run = useCallback(async (verb: string, withPayload: boolean): Promise<void> => {
    if (busy !== null) return
    setBusy(verb)
    setError(null)
    try {
      const result = await act(verb, withPayload ? payloadOf() : undefined)
      if (result === undefined) {
        setError(t('handoff.transport'))
        return
      }
      const answer = result as { status?: unknown; reason?: unknown }
      if (answer.status === 'refused' || answer.status === 'unconfirmed') {
        setError(typeof answer.reason === 'string' && answer.reason !== ''
          ? answer.reason
          : t('handoff.unavailable'))
        return
      }
      remember()
    } catch (caught) {
      setError(caught instanceof Error && caught.message !== '' ? caught.message : t('handoff.unavailable'))
    } finally {
      setBusy(null)
    }
  }, [act, busy, payloadOf, remember, t])

  const launch = useCallback(() => { void run('launch', true) }, [run])
  const preflight = useCallback(() => { void run('preflight', true) }, [run])
  const dismiss = useCallback(() => { void run('dismiss', false) }, [run])

  const launched = phase === 'launched'
  const createdSessionId = data.sessionId
  const openSession = useCallback(() => {
    if (ctx === undefined || createdSessionId === undefined) return
    openSessionVia(ctx, createdSessionId)
  }, [createdSessionId, ctx])

  const phaseLabel = useMemo(() => {
    if (phase === undefined) return null
    const key = phaseKeyOf(phase)
    return key === null ? phase : t(key)
  }, [phase, t])

  const checkList = data.checks
  const redBlocked = checkList.some(check => check.level === 'red')
  const busyKey = busy === 'launch' ? 'handoff.launching' : 'handoff.checking'

  return h('div', { className: 'redline-handoff', 'data-redline-handoff-phase': phase ?? 'new' },
    h('div', { className: 'redline-handoff-head' },
      h('div', { className: 'redline-handoff-frame-summary' }, summary as never),
      phaseLabel === null ? null : h('span', { className: 'redline-handoff-phase', role: 'status' }, phaseLabel)),

    h('dl', { className: 'redline-handoff-facts' },
      h('div', { className: 'redline-handoff-fact' },
        h('dt', { className: 'redline-handoff-fact-label' }, t('handoff.goal')),
        h('dd', { className: 'redline-handoff-fact-value' }, details.goal)),
      h('div', { className: 'redline-handoff-fact' },
        h('dt', { className: 'redline-handoff-fact-label' }, t('handoff.tasks')),
        h('dd', { className: 'redline-handoff-fact-value' }, String(details.tasks.length))),
      h('div', { className: 'redline-handoff-fact' },
        h('dt', { className: 'redline-handoff-fact-label' }, t('handoff.probes')),
        h('dd', { className: 'redline-handoff-fact-value' }, String(details.probes.length)))),

    launched ? null : h('div', { className: 'redline-handoff-models' },
      modelRow({
        t,
        idPrefix: 'exec',
        label: t('handoff.execModel'),
        hint: t('handoff.execModelHint'),
        models,
        index: execIndex,
        onIndex: (next) => { setExecIndex(next); setExecEffort('') },
        effort: execEffort,
        efforts: effortOptions(execIndex),
        onEffort: setExecEffort,
      }),
      modelRow({
        t,
        idPrefix: 'eval',
        label: t('handoff.evalModel'),
        hint: t('handoff.evalModelHint'),
        models,
        index: evalIndex,
        onIndex: (next) => { setEvalIndex(next); setEvalEffort('') },
        effort: evalEffort,
        efforts: effortOptions(evalIndex),
        onEffort: setEvalEffort,
      }),
      catalogFailed ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.catalogFailed')) : null,
      prefsNotice === null ? null : h('p', { className: 'redline-handoff-note', role: 'note' }, prefsNotice)),

    launched ? null : h('div', { className: 'redline-handoff-switches' },
      switchRow({
        id: 'strict',
        label: t('handoff.strict'),
        hint: t('handoff.strictHint'),
        checked: strict,
        disabled: busy !== null,
        onChange: setStrict,
      }),
      switchRow({
        id: 'worktree',
        label: t('handoff.worktree'),
        hint: t('handoff.worktreeHint'),
        checked: worktree,
        disabled: busy !== null,
        onChange: setWorktree,
      }),
      switchRow({
        id: 'visual',
        label: t('handoff.visual'),
        hint: t('handoff.visualHint'),
        checked: visualEnabled,
        disabled: busy !== null,
        onChange: setVisualEnabled,
      })),

    error === null ? null : h('p', { className: 'redline-handoff-error', role: 'alert' }, error),

    checkList.length === 0 ? null : h('ul', { className: 'redline-handoff-checks' },
      checkList.map(check => h('li', {
        key: check.id,
        className: 'redline-handoff-check',
        'data-redline-handoff-level': check.level,
      },
      h('span', { className: 'redline-handoff-check-dot', 'data-redline-handoff-level': check.level, 'aria-hidden': 'true' }),
      h('span', { className: 'redline-handoff-check-body' },
        h('span', { className: 'redline-handoff-check-title' }, check.title),
        h('span', { className: 'redline-handoff-check-detail' }, check.detail),
        check.fix === undefined ? null : h('span', { className: 'redline-handoff-check-fix' }, check.fix))))),

    phase === 'preflight-failed' && redBlocked
      ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.blockedHint'))
      : null,

    expanded ? h('div', { className: 'redline-handoff-detail' },
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.acceptance')),
      h('div', { className: 'redline-handoff-frozen' },
        h(Folded, { text: details.acceptance, expandLabel: t('handoff.expandText'), collapseLabel: t('handoff.collapseText') })),
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.discipline')),
      h('div', { className: 'redline-handoff-frozen' },
        h(Folded, { text: details.discipline, expandLabel: t('handoff.expandText'), collapseLabel: t('handoff.collapseText') })),
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.taskTable')),
      h('div', { className: 'redline-handoff-tasks' },
        h('div', { className: 'redline-handoff-task-row redline-handoff-task-head' },
          h('span', { className: 'redline-handoff-cell redline-handoff-cell-id' }, t('handoff.colId')),
          h('span', { className: 'redline-handoff-cell' }, t('handoff.colTitle')),
          h('span', { className: 'redline-handoff-cell' }, t('handoff.colScope'))),
        details.tasks.map(task => h('div', { key: task.id, className: 'redline-handoff-task-row' },
          h('span', { className: 'redline-handoff-cell redline-handoff-cell-id' }, task.id),
          h('span', { className: 'redline-handoff-cell' },
            h('span', { className: 'redline-handoff-task-title' }, task.title),
            h('span', { className: 'redline-handoff-task-acceptance' }, task.acceptance.join('；'))),
          h('span', { className: 'redline-handoff-cell redline-handoff-cell-scope' }, task.scope.join('、'))))),
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.probeTable')),
      details.probes.length === 0
        ? h('p', { className: 'redline-handoff-note' }, t('handoff.noProbes'))
        : h('ul', { className: 'redline-handoff-probes' },
          details.probes.map((probe, index) => h('li', { key: `${probe.taskId}-${index}`, className: 'redline-handoff-probe' },
            h('span', { className: 'redline-handoff-probe-task' }, probe.taskId),
            h('code', { className: 'redline-handoff-probe-command' }, probe.command)))),
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.advanced')),
      modelRow({
        t,
        idPrefix: 'exec-fallback',
        label: t('handoff.execFallback'),
        hint: t('handoff.fallbackHint'),
        models,
        index: execFallbackIndex,
        onIndex: setExecFallbackIndex,
        effort: '',
        efforts: [],
        onEffort: () => undefined,
      }),
      modelRow({
        t,
        idPrefix: 'eval-fallback',
        label: t('handoff.evalFallback'),
        hint: t('handoff.fallbackHint'),
        models,
        index: evalFallbackIndex,
        onIndex: setEvalFallbackIndex,
        effort: '',
        efforts: [],
        onEffort: () => undefined,
      }),
      modelRow({
        t,
        idPrefix: 'visual',
        label: t('handoff.visualModel'),
        hint: t('handoff.visualModelHint'),
        models,
        index: visualIndex,
        onIndex: (next) => { setVisualIndex(next); setVisualEffort('') },
        effort: visualEffort,
        efforts: effortOptions(visualIndex),
        onEffort: setVisualEffort,
      }),
      recommendations?.notes === undefined
        ? null
        : h('p', { className: 'redline-handoff-note' }, t('handoff.cardNotes', { notes: recommendations.notes }))) : null,

    launched
      ? h('div', { className: 'redline-handoff-launched' },
        h('p', { className: 'redline-handoff-launched-line' }, t('handoff.created')),
        data.runId === undefined ? null : h('p', { className: 'redline-handoff-launched-line' }, t('handoff.runId', { runId: data.runId })),
        data.branch === undefined ? null : h('p', { className: 'redline-handoff-launched-line' }, t('handoff.branch', { branch: data.branch })),
        createdSessionId === undefined || ctx === undefined
          ? null
          : h('button', {
            type: 'button',
            className: 'redline-handoff-primary',
            onClick: openSession,
          }, t('handoff.openSession')))
      : h('div', { className: 'redline-handoff-actions' },
        h('button', {
          type: 'button',
          className: 'redline-handoff-primary',
          disabled: busy !== null,
          onClick: launch,
        }, busy === 'launch' ? t(busyKey) : t('handoff.launch')),
        h('button', {
          type: 'button',
          className: 'redline-handoff-secondary',
          disabled: busy !== null,
          onClick: () => { setExpanded(current => !current) },
        }, expanded ? t('handoff.collapse') : t('handoff.expand')),
        h('button', {
          type: 'button',
          className: 'redline-handoff-ghost',
          disabled: busy !== null,
          onClick: dismiss,
        }, t('handoff.dismiss')),
        expanded
          ? h('button', {
            type: 'button',
            className: 'redline-handoff-ghost',
            disabled: busy !== null,
            onClick: preflight,
          }, busy === 'preflight' ? t('handoff.checking') : t('handoff.preflightOnly'))
          : null),

    h('p', { className: 'redline-handoff-footnote' }, t('handoff.footnote')))
}

interface ModelRowOptions {
  readonly t: Translate
  readonly idPrefix: string
  readonly label: string
  readonly hint: string
  readonly models: readonly CarrierModelOption[]
  readonly index: number
  readonly onIndex: (index: number) => void
  readonly effort: string
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
  readonly onEffort: (effort: string) => void
}

/** One labelled model + reasoning-level pair; ⌀ index means "follow the session". */
function modelRow(options: ModelRowOptions): ReactNode {
  const { t, idPrefix, label, hint, models, index, onIndex, effort, efforts, onEffort } = options
  return h('div', { className: 'redline-handoff-model' },
    h('div', { className: 'redline-handoff-model-meta' },
      h('label', { className: 'redline-handoff-model-label', htmlFor: `redline-handoff-${idPrefix}-model` }, label),
      h('span', { className: 'redline-handoff-model-hint' }, hint)),
    h('div', { className: 'redline-handoff-model-controls' },
      h('select', {
        id: `redline-handoff-${idPrefix}-model`,
        className: 'redline-handoff-select',
        value: String(index),
        onChange: (event: { target: { value: string } }) => { onIndex(Number(event.target.value)) },
      },
      h('option', { value: '-1' }, t('handoff.followSession')),
      models.map((model, at) => h('option', { key: `${model.provider}/${model.model}`, value: String(at) }, labelOf(model)))),
      efforts.length === 0
        ? null
        : h('select', {
          id: `redline-handoff-${idPrefix}-effort`,
          className: 'redline-handoff-select redline-handoff-select-effort',
          value: effort,
          'aria-label': `${label} · ${t('handoff.effort')}`,
          onChange: (event: { target: { value: string } }) => { onEffort(event.target.value) },
        },
        h('option', { value: '' }, t('handoff.effortDefault')),
        efforts.map(level => h('option', { key: level.id, value: level.id }, level.name)))))
}

interface SwitchRowOptions {
  readonly id: string
  readonly label: string
  readonly hint: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly onChange: (checked: boolean) => void
}

/** One compact checkbox row; the input keeps the native toggle semantics. */
function switchRow(options: SwitchRowOptions): ReactNode {
  const { id, label, hint, checked, disabled, onChange } = options
  return h('label', { className: 'redline-handoff-switch', htmlFor: `redline-handoff-switch-${id}` },
    h('input', {
      id: `redline-handoff-switch-${id}`,
      className: 'redline-handoff-checkbox',
      type: 'checkbox',
      checked,
      disabled,
      onChange: (event: { target: { checked: boolean } }) => { onChange(event.target.checked) },
    }),
    h('span', { className: 'redline-handoff-switch-text' },
      h('span', { className: 'redline-handoff-switch-label' }, label),
      h('span', { className: 'redline-handoff-switch-hint' }, hint)))
}

/**
 * Bind the body to the client context.
 *
 * `openSessionVia` needs the context, and the frame does not pass one, so the
 * registration closes over it exactly like every other card in this plugin.
 */
export function makeHandoffActionCard(ctx: ClientCtx): ComponentType<HandoffCardFrameProps> {
  const Bound = (props: HandoffCardFrameProps): ReactNode => HandoffActionCardBody({ ...props, ctx } as HandoffCardFrameProps)
  return Bound
}

export { SUPERVISED_HANDOFF_ACTION }
