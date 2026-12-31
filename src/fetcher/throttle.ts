// 顺序请求节流共用：相邻请求默认间隔 + 默认等待实现（测试可注入 sleep 避免真实等待）

/** 顺序批量请求的默认相邻间隔（毫秒）：权益系数抓取与净值补齐共用 300ms 频率控制 */
export const DEFAULT_REQUEST_INTERVAL_MS = 300

/** 等待实现（毫秒） */
export type Sleep = (ms: number) => Promise<void>

/** 默认等待实现 */
export const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
