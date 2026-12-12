/**
 * 销毁溯源：把 `new Error().stack` 收成一条可以写进 `state.jsonl` 的小事件。
 *
 * 2026-12-12 14:40 的事故里，宿主被看门狗重启，5 个在跑的子代理同一秒被 disposed；
 * 会话日志只有一行 `turn/end · aborted · disposed`，台账完全说不出“谁杀的”。
 * 这里只回答两件事：处置发生时的调用栈（截断后原样保留），以及栈里第一个**不是本插件
 * 调度层/事件总线/宿主处置机制**的帧 —— 那才是“谁触发”的线索。判断不出来就写
 * `unknown`，绝不按时间或猜测补一个人。
 */

/** 事件里最多保留多少帧。一条小事件，不是一整份 Error。 */
export const DISPOSE_STACK_MAX_FRAMES = 20
/** 单帧最多多少字符。 */
export const DISPOSE_FRAME_MAX_CHARS = 200

/**
 * 不属于“谁触发”的帧：
 *   - 本插件自己的调度层（源码与构建产物都算）；
 *   - 事件总线（cordis）与 Node 内部事件循环；
 *   - 宿主自己的 agent 处置机制：它是「怎么销毁的」，不是「谁下的令」。
 */
const NOT_THE_TRIGGER: readonly RegExp[] = [
  // 构建产物：插件帧都在这个目录下。
  /dsh-context-redline[\\/]lib[\\/]/i,
  // 开发工作树 / 源码：按模块名认，不按仓库根目录认 —— 工作树的路径里还套着
  // `.agents/worktrees/<id>/src/...`，只匹配 `<repo>/src/` 会漏掉自己的帧。
  /goal-supervisor[\\/](?:attach|disposal|subagent-ledger)\.(?:ts|js)/i,
  /@deepseek-ai[\\/]cordis[\\/]/,
  /@deepseek-ai[\\/]dsh-agent[\\/]/,
  /(?:^|[\s(])node:(?:internal|events)[\\/]?/,
]

/** 一条可落盘的溯源：截断后的帧 + 尽力判断的触发者。 */
export interface DisposalTrace {
  readonly frames: readonly string[]
  /** 栈里第一个不属于调度层/总线/处置机制的帧；没有就 `unknown`。 */
  readonly trigger: string
}

/** 解析并截断栈帧：只留 `at ...` 行，每帧 ≤ {@link DISPOSE_FRAME_MAX_CHARS}，最多 20 帧。 */
export function disposeFramesOf(stack: string | undefined, maxFrames = DISPOSE_STACK_MAX_FRAMES): readonly string[] {
  if (typeof stack !== 'string' || stack === '') return []
  const frames: string[] = []
  for (const raw of stack.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('at ')) continue
    frames.push(line.length <= DISPOSE_FRAME_MAX_CHARS ? line : `${line.slice(0, DISPOSE_FRAME_MAX_CHARS - 1)}…`)
    if (frames.length >= maxFrames) break
  }
  return frames
}

/** 把一份栈折成事件要的两个字段。 */
export function disposeTraceOf(stack: string | undefined): DisposalTrace {
  const frames = disposeFramesOf(stack)
  const trigger = frames.find(frame => !NOT_THE_TRIGGER.some(pattern => pattern.test(frame))) ?? 'unknown'
  return { frames, trigger }
}
