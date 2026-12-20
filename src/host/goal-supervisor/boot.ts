/**
 * 本宿主进程的启动代次（process boot id）。
 *
 * 「重启 = 暂停」需要一个**进程级**事实：同一个进程里 agent 被销毁又重建
 * （打开会话、回收后重开、插件热重载）不是重启，不该把定时任务停掉；换了一个进程
 * 才是真的重启。`run.json.bootId` 记下写这条 run 的进程，arm 时一比就知道。
 *
 * 放在模块顶层求值：一个进程只有一个值，插件热重载也不会换。
 */
import { randomUUID } from 'node:crypto'

export const HOST_BOOT_ID: string = randomUUID()

