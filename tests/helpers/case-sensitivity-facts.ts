/**
 * 用例自己的「这个目录忽略大小写吗」事实查证 —— 与被测的探测算法**无关**。
 *
 * 为什么测试需要它：`host/card-lint` 的 `caseInsensitiveFileSystemAt` 是**被检查的
 * 实现**。如果用例直接拿它的返回值当期望值，那断言只是把实现抄了一遍：实现判错，
 * 用例跟着错，一条都不会红（这一轮要修的正是「按平台猜」这种自证式的期望）。
 *
 * 所以这里换一条完全独立的取证路线：在目标目录里写一个只含字母的文件，然后直接
 * 问磁盘「翻转拼写解不解析到同一个 `dev + ino`」。写在这里的探针文件在同一个函数
 * 里删掉，不留在任何夹具里。
 */
import { lstat, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 探针文件名与它的翻转拼写。 */
const PROBE_NAME = 'CaseFactsProbe.txt'
const PROBE_FLIPPED = 'cASEFACTSPROBE.txt'

/**
 * 目标目录的文件名比较是否忽略大小写（磁盘事实，不经过被测代码）。
 *
 * `dev + ino` 相同就是同一个文件：大小写不敏感的卷上，翻转拼写解析到的正是同一条。
 * 翻转拼写 `ENOENT`（或指向另一个 inode）就是大小写敏感。
 */
export async function caseInsensitiveFactsAt(dir: string): Promise<boolean> {
  const file = join(dir, PROBE_NAME)
  await writeFile(file, '', 'utf8')
  try {
    const original = await lstat(file)
    const flipped = await lstat(join(dir, PROBE_FLIPPED)).catch(() => null)
    if (flipped === null) return false
    return flipped.dev === original.dev && flipped.ino === original.ino && original.ino !== 0
  } finally {
    await rm(file, { force: true })
  }
}
