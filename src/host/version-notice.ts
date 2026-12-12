/**
 * 插件被真的加载时的那一句软提示（高于支持上限）。
 *
 * 为什么只警告、不拒绝：DSH 已经决定让本插件跑起来了，此时抛错或改行为只会
 * 把一个可能还能用的部署弄坏；而用户最需要知道的是「版本越界了，重启后可能
 * 整个插件被跳过、界面不会有任何提示」，以及去哪看解法。
 *
 * 为什么只是「一句」：加载路径上的日志人人会忽略长文；结论、原因和下一步各一句，
 * 一条日志说完。真正的体检与修复留在 `dsh-context-redline doctor`。
 *
 * 纯函数：不读环境、不抛错、无副作用，方便在测试里只断言字符串。
 */

import { exceedsSupportedUpperBound, SUPPORTED_DSH_RANGE, SUPPORTED_DSH_UPPER_BOUND } from '../shared/version'

/**
 * 高于支持上限时返回一条人话警告；未越界、取不到版本、或版本无法比较时返回
 * undefined（fail open：探测失灵不该制造噪音）。
 */
export function versionNoticeOf(version: string | undefined): string | undefined {
  if (version === undefined || version.trim() === '') return undefined
  if (!exceedsSupportedUpperBound(version)) return undefined
  return `dsh-context-redline: 检测到 DSH ${version} 高于支持上限 ${SUPPORTED_DSH_UPPER_BOUND}（本插件支持 ${SUPPORTED_DSH_RANGE}）。DSH 可能因此跳过整个插件、界面届时不会有任何提示；重启前先运行 \`dsh-context-redline doctor\` 看结论与修法。`
}
