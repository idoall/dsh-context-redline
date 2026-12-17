/**
 * `action-card` 围栏扫描器：与宿主 `@deepseek-ai/dsh-action-cards` 的 `actionCardFences` 同口径。
 *
 * 来源（2026-12-17 对照安装包）：`@deepseek-ai/dsh-action-cards@0.3.0-rc.3`
 * 的 `src/fence.ts` / `lib/types/fence.js`（`actionCardFences`）。插件不把宿主包作为
 * 运行时依赖（装到别人家后也未必能解析到），所以这里镜像同一套扫描规则，并在
 * `tests/channel/guard-card-lint.spec.ts` 里与安装包的真实函数逐字对照。
 *
 * 规则（与宿主逐条一致）：
 *   · 围栏可在行首 0–3 个空格之后，可带列表项标记（`-`/`+`/`*` 或 `1.`/`1)` 加 1–4 空格）；
 *   · 至少三个反引号或波浪线；info 首词 trim + 小写后等于 `action-card`；
 *   · 反引号围栏的 info 里不能再出现反引号；
 *   · 闭合行必须同字符且长度不短于开围栏，缩进不超过列表项内容列（无列表项时行首）
 *     再 +3 个空格，尾随空格/制表符允许；
 *   · 未闭合围栏读到 EOF；内容行去掉至多开围栏宽度（缩进 + 列表标记）的前导空格；
 *   · 4+ 空格或制表符缩进、引用块内的围栏不读；普通围栏（非 action-card）也照常跟踪，
 *     所以嵌在 markdown 代码块里的 `action-card` 不会被误认。
 *
 * 除内容外还返回每一行在原文中的行号与被剥掉的缩进空格数：CLI 报 JSON 语法错误时
 * 需要把块内行列映射回原文件，否则列表项/缩进围栏里的报错位置会指错行。
 */

export interface ActionCardFenceBlock {
  /** 围栏内容，与宿主 `actionCardFences(text)` 返回的对应元素逐字相同。 */
  readonly text: string
  /** 内容每一行在原文里的 1-based 行号，与 `text.split('\n')` 一一对应。 */
  readonly lineNumbers: readonly number[]
  /** 内容每一行开头被剥掉的空格数；把块内列号映射回原文列号时加回去。 */
  readonly outdents: readonly number[]
}

/** 与宿主 `fence.ts` 的 OPENING 同一表达式。 */
const OPENING = /^( {0,3})((?:[-+*]|\d{1,9}[.)]) {1,4})?(`{3,}|~{3,})(.*)$/u
const ACTION_CARD_LANGUAGE = 'action-card'

interface OpenFence {
  readonly closing: RegExp
  readonly outdent: RegExp
  readonly content: {
    readonly lines: string[]
    readonly lineNumbers: number[]
    readonly outdents: number[]
  } | undefined
}

/** info 字符串首词里的小写字母、数字、下划线与连字符（宿主 languageOf）。 */
function languageOf(info: string): string {
  return info.trim().replace(/[^\w-][\s\S]*$/u, '').toLowerCase()
}

/** 这一行是否开了一个围栏；是则返回它的闭合/去缩进规则。 */
function opened(line: string): OpenFence | undefined {
  const opening = OPENING.exec(line)
  if (opening === null) return undefined
  const indent = opening[1]
  const item = opening.at(2)
  const marker = opening[3]
  const info = opening[4]
  if (marker.startsWith('`') && info.includes('`')) return undefined
  // 列表项内，内容行与闭合行都从列表项的内容列起算。
  const width = indent.length + (item?.length ?? 0)
  const closingIndent = (item === undefined ? 0 : width) + 3
  return {
    closing: new RegExp(`^ {0,${String(closingIndent)}}${marker.charAt(0)}{${String(marker.length)},}[ \\t]*$`, 'u'),
    outdent: new RegExp(`^ {0,${String(width)}}`, 'u'),
    content: languageOf(info) === ACTION_CARD_LANGUAGE
      ? { lines: [], lineNumbers: [], outdents: [] }
      : undefined,
  }
}

/**
 * 按宿主顺序扫描全部 `action-card` 围栏，返回内容及其原文行号/缩进映射。
 */
export function actionCardFenceBlocksOf(text: string): ActionCardFenceBlock[] {
  const found: ActionCardFenceBlock[] = []
  let fence: OpenFence | undefined
  const rawLines = text.split(/\r?\n/u)
  for (const [index, line] of rawLines.entries()) {
    const lineNumber = index + 1
    if (fence === undefined) {
      fence = opened(line)
    } else if (fence.closing.test(line)) {
      if (fence.content !== undefined) {
        found.push({
          text: fence.content.lines.join('\n'),
          lineNumbers: fence.content.lineNumbers,
          outdents: fence.content.outdents,
        })
      }
      fence = undefined
    } else if (fence.content !== undefined) {
      const outdented = line.replace(fence.outdent, '')
      fence.content.lines.push(outdented)
      fence.content.lineNumbers.push(lineNumber)
      fence.content.outdents.push(line.length - outdented.length)
    }
  }
  if (fence?.content !== undefined) {
    found.push({
      text: fence.content.lines.join('\n'),
      lineNumbers: fence.content.lineNumbers,
      outdents: fence.content.outdents,
    })
  }
  return found
}

/** 与宿主 `actionCardFences(text)` 返回值逐字一致的纯内容视图。 */
export function actionCardFencesOf(text: string): string[] {
  return actionCardFenceBlocksOf(text).map(block => block.text)
}

/** 把一段没有围栏的纯文本包成一个可定位的块：行号就是原文行号。 */
export function plainTextBlockOf(text: string): ActionCardFenceBlock {
  const lines = text.split(/\r?\n/u)
  return {
    text,
    lineNumbers: lines.map((_, index) => index + 1),
    outdents: lines.map(() => 0),
  }
}
