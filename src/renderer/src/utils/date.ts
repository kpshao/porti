/** 本地时区今日 YYYY-MM-DD（渲染层共用：净值管理页默认日期、收益日历今天标记） */
export function todayString(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
