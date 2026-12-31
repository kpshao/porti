// YYYY-MM-DD 日期工具：本地时区今日、按日历日加减与工作日判断共用。

import { daysBetween } from '../engine'

const DAY_MS = 86_400_000
/** 天数基准：1970-01-01 为周四，便于由天数差推星期 */
const EPOCH = '1970-01-01'

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function todayString(): string {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** YYYY-MM-DD 按 UTC 日历日加减（不受本地时区与夏令时影响） */
export function addDays(date: string, delta: number): string {
  const d = new Date((daysBetween(EPOCH, date) + delta) * DAY_MS)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

/** 是否为周一至周五 */
export function isWeekday(date: string): boolean {
  const day = (((daysBetween(EPOCH, date) + 4) % 7) + 7) % 7 // 1970-01-01 是周四
  return day >= 1 && day <= 5
}
