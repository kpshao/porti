// 收益日历渲染层纯逻辑：排布、块呈现与选中态迁移。
// 领域口径见 CONTEXT.md「收益日历」「数据日」；块收益与明细统一经引擎
// summarizeCalendarPeriod 聚合，本模块不重复实现聚合公式。

import type {
  CalendarData,
  CalendarDay,
  CalendarFundProfit,
  CalendarPeriodDetail
} from '../../../engine'
import { summarizeCalendarPeriod } from '../../../engine'
import { formatMoney } from './format'

export type CalendarGranularity = 'day' | 'week' | 'month'
export type ProfitTier = 0 | 1 | 2 | 3 | 4

export interface CalendarState {
  granularity: CalendarGranularity
  /** 日 / 月粒度：自然年；周粒度：ISO 周年（周四所在年） */
  year: number
  /** 仅日粒度使用（1–12）；切换粒度时按锚点更新，周 / 月粒度忽略 */
  month: number
  /** 选中块 key；null 表示未选中 */
  selectedKey: string | null
}

export interface CalendarBlock {
  key: string
  startDate: string
  endDate: string
  /** 块内标签：日 = 日期数字；周 = 周一 MM/DD；月 = 「M月」 */
  label: string
  /** 日期 / 区间文本（明细标题与 tooltip 共用）：日 YYYY-MM-DD；周完整范围；月 YYYY年M月 */
  rangeText: string
  detail: CalendarPeriodDetail | null
  /** 块内显示文本：无数据块为空串（留白）；首日无基准为「—」；其余为缩略带符号金额 */
  profitText: string
  /** 悬停文本：完整带符号金额（两位小数、不缩略）+ 日期 / 区间范围 */
  tooltip: string
  isToday: boolean
  tier: ProfitTier
}

export interface CalendarDayCell {
  date: string
  day: number
  isToday: boolean
  /** 非数据日为 null（不可点） */
  block: CalendarBlock | null
}

export interface CalendarWeekSection {
  month: number
  title: string
  blocks: CalendarBlock[]
}

interface CalendarViewBase {
  title: string
  totalLabel: '当月收益' | '当年收益'
  /** 视图内所有块收益之和（忽略无定义块）；全无定义为 null；视图内无数据日时由 hasData 区分空态 */
  total: number | null
  /** 视图内是否存在数据日；false 时页面显示空态 */
  hasData: boolean
  /** 视图内非 null 块 |profit| 的最大值 M；无定义块时 null */
  maxAbs: number | null
}

export interface DayCalendarView extends CalendarViewBase {
  granularity: 'day'
  year: number
  month: number
  /** 5–6 行 × 7 列（周一→周日）；补位格为 null */
  weeks: (CalendarDayCell | null)[][]
  /** 数据日块，按日期升序 */
  blocks: CalendarBlock[]
}

export interface WeekCalendarView extends CalendarViewBase {
  granularity: 'week'
  year: number
  sections: CalendarWeekSection[]
  /** 该 ISO 周年全部周块，按周序（无数据块也在内） */
  blocks: CalendarBlock[]
}

export interface MonthCalendarView extends CalendarViewBase {
  granularity: 'month'
  year: number
  /** 1 月到 12 月（4×3 行优先） */
  blocks: CalendarBlock[]
}

export type CalendarView = DayCalendarView | WeekCalendarView | MonthCalendarView

/** 完整带符号金额：两位小数、千分位、正数带「+」；无定义显示「—」。 */
export function formatSignedMoney(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—'
  if (n > 0) return `+${formatMoney(n)}`
  if (n < 0) return `-${formatMoney(Math.abs(n))}`
  return formatMoney(0)
}

/**
 * 块内缩略金额：|金额| ≥ 1 万时缩略为两位小数万元（如 +1.23万），
 * 否则两位小数 + 千分位；正数带「+」；无定义显示「—」。
 */
export function formatProfitShort(profit: number | null): string {
  if (profit === null || !Number.isFinite(profit)) return '—'
  if (Math.abs(profit) >= 10000) {
    const text = `${(Math.abs(profit) / 10000).toFixed(2)}万`
    return profit > 0 ? `+${text}` : `-${text}`
  }
  return formatSignedMoney(profit)
}

/**
 * 底色分档：|profit| ÷ maxAbs 线性分 4 档（≤25%、≤50%、≤75%、>75%）。
 * 0、无定义或 maxAbs 不存在 / ≤0 时返回 0（不着色）。
 */
export function profitTier(profit: number | null, maxAbs: number | null): ProfitTier {
  if (profit === null || !Number.isFinite(profit) || profit === 0) return 0
  if (maxAbs === null || !Number.isFinite(maxAbs) || maxAbs <= 0) return 0
  const ratio = Math.abs(profit) / maxAbs
  if (ratio <= 0.25) return 1
  if (ratio <= 0.5) return 2
  if (ratio <= 0.75) return 3
  return 4
}

/** 明细区基金贡献：0 贡献不列；按 |金额| 降序、同值按基金代码升序。 */
export function rankContributions(
  fundProfits: readonly CalendarFundProfit[]
): CalendarFundProfit[] {
  return fundProfits
    .filter((f) => f.profit !== 0)
    .sort(
      (a, b) =>
        Math.abs(b.profit) - Math.abs(a.profit) ||
        (a.fundCode < b.fundCode ? -1 : a.fundCode > b.fundCode ? 1 : 0)
    )
}

// ---------- 日期计算（纯字符串 + UTC 算术，避免本地时区偏移） ----------

const DAY_MS = 86_400_000

const pad2 = (n: number): string => String(n).padStart(2, '0')

function utcMs(year: number, month: number, day: number): number {
  const d = new Date(0)
  d.setUTCFullYear(year, month - 1, day)
  return d.getTime()
}

function parseDate(date: string): number {
  const [year, month, day] = date.split('-').map(Number)
  return utcMs(year, month, day)
}

function formatDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function toDateString(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`
}

function dateParts(date: string): { year: number; month: number; day: number } {
  const [year, month, day] = date.split('-').map(Number)
  return { year, month, day }
}

function addDays(date: string, days: number): string {
  return formatDate(parseDate(date) + days * DAY_MS)
}

/** 周一=0 … 周日=6 */
function weekdayMon0(date: string): number {
  return (new Date(parseDate(date)).getUTCDay() + 6) % 7
}

function daysInMonth(year: number, month: number): number {
  return new Date(utcMs(year, month + 1, 0)).getUTCDate()
}

function mondayOf(date: string): string {
  return addDays(date, -weekdayMon0(date))
}

interface IsoWeekInfo {
  year: number // ISO 周年（周四所在年）
  week: number // 1–53
}

function isoWeekOf(date: string): IsoWeekInfo {
  const thursday = addDays(date, 3 - weekdayMon0(date))
  const { year } = dateParts(thursday)
  const week = Math.floor((parseDate(thursday) - utcMs(year, 1, 1)) / DAY_MS / 7) + 1
  return { year, week }
}

function isoWeeksInYear(year: number): number {
  const firstMonday = mondayOf(toDateString(year, 1, 4))
  const nextFirstMonday = mondayOf(toDateString(year + 1, 1, 4))
  return Math.round((parseDate(nextFirstMonday) - parseDate(firstMonday)) / DAY_MS / 7)
}

/** 月历网格：周一→周日 7 列，固定 5–6 行；补位格为 null（不显示邻月日期） */
function monthGrid(year: number, month: number): (string | null)[][] {
  const firstWeekday = weekdayMon0(toDateString(year, month, 1))
  const total = daysInMonth(year, month)
  const rows = Math.max(5, Math.ceil((firstWeekday + total) / 7))
  const grid: (string | null)[][] = []
  for (let r = 0; r < rows; r++) {
    const row: (string | null)[] = []
    for (let c = 0; c < 7; c++) {
      const day = r * 7 + c - firstWeekday + 1
      row.push(day >= 1 && day <= total ? toDateString(year, month, day) : null)
    }
    grid.push(row)
  }
  return grid
}

// ---------- 块描述与视图构建 ----------

interface BlockSpec {
  key: string
  startDate: string
  endDate: string
  label: string
  rangeText: string
}

function daySpec(date: string): BlockSpec {
  return {
    key: dayKey(date),
    startDate: date,
    endDate: date,
    label: String(dateParts(date).day),
    rangeText: date
  }
}

const dayKey = (date: string): string => `day:${date}`
const weekKey = (isoYear: number, week: number): string =>
  `week:${isoYear}-W${pad2(week)}`
const monthKey = (year: number, month: number): string => `month:${year}-${pad2(month)}`

interface WeekSpec extends BlockSpec {
  /** 归属月（1–12）：周四所在月 */
  month: number
}

function weekSpecs(isoYear: number): WeekSpec[] {
  const count = isoWeeksInYear(isoYear)
  const firstMonday = mondayOf(toDateString(isoYear, 1, 4))
  const specs: WeekSpec[] = []
  for (let i = 0; i < count; i++) {
    const week = i + 1
    const monday = addDays(firstMonday, i * 7)
    const sunday = addDays(monday, 6)
    const thursday = addDays(monday, 3)
    const mondayParts = dateParts(monday)
    specs.push({
      key: weekKey(isoYear, week),
      startDate: monday,
      endDate: sunday,
      label: `${pad2(mondayParts.month)}/${pad2(mondayParts.day)}`,
      rangeText: `${monday} ~ ${sunday}`,
      month: dateParts(thursday).month
    })
  }
  return specs
}

function monthSpecs(year: number): BlockSpec[] {
  return Array.from({ length: 12 }, (_, i) => {
    const month = i + 1
    return {
      key: monthKey(year, month),
      startDate: toDateString(year, month, 1),
      endDate: toDateString(year, month, daysInMonth(year, month)),
      label: `${month}月`,
      rangeText: `${year}年${month}月`
    }
  })
}

interface RawBlock {
  spec: BlockSpec
  detail: CalendarPeriodDetail | null
  isToday: boolean
}

function rawBlock(data: CalendarData, spec: BlockSpec, today: string): RawBlock {
  return {
    spec,
    detail: summarizeCalendarPeriod(data.days, data.transactions, spec.startDate, spec.endDate),
    isToday: spec.startDate <= today && today <= spec.endDate
  }
}

function viewStats(raws: readonly RawBlock[]): {
  hasData: boolean
  total: number | null
  maxAbs: number | null
} {
  let hasData = false
  let defined = 0
  let total = 0
  let maxAbs = 0
  for (const raw of raws) {
    if (raw.detail === null) continue
    hasData = true
    if (raw.detail.profit === null) continue
    defined++
    total += raw.detail.profit
    maxAbs = Math.max(maxAbs, Math.abs(raw.detail.profit))
  }
  return {
    hasData,
    total: defined === 0 ? null : total,
    maxAbs: defined === 0 ? null : maxAbs
  }
}

function toBlock(raw: RawBlock, maxAbs: number | null): CalendarBlock {
  const { spec, detail } = raw
  const profit = detail === null ? null : detail.profit
  return {
    key: spec.key,
    startDate: spec.startDate,
    endDate: spec.endDate,
    label: spec.label,
    rangeText: spec.rangeText,
    detail,
    profitText: detail === null ? '' : formatProfitShort(profit),
    tooltip: `${spec.rangeText} · ${formatSignedMoney(profit)}`,
    isToday: raw.isToday,
    tier: profitTier(profit, maxAbs)
  }
}

function buildDayView(data: CalendarData, state: CalendarState, today: string): DayCalendarView {
  const raws = monthGrid(state.year, state.month).map((row) =>
    row.map((date) => (date === null ? null : rawBlock(data, daySpec(date), today)))
  )
  const rawBlocks = raws
    .flat()
    .filter((raw): raw is RawBlock => raw !== null && raw.detail !== null)
  const stats = viewStats(rawBlocks)
  const blocks = rawBlocks.map((raw) => toBlock(raw, stats.maxAbs))
  const blockByKey = new Map(blocks.map((b) => [b.key, b]))
  const weeks = raws.map((row) =>
    row.map((raw): CalendarDayCell | null => {
      if (raw === null) return null
      const date = raw.spec.startDate
      return {
        date,
        day: dateParts(date).day,
        isToday: raw.isToday,
        block: raw.detail === null ? null : (blockByKey.get(raw.spec.key) ?? null)
      }
    })
  )
  return {
    granularity: 'day',
    year: state.year,
    month: state.month,
    title: `${state.year}年${state.month}月`,
    totalLabel: '当月收益',
    total: stats.total,
    hasData: stats.hasData,
    maxAbs: stats.maxAbs,
    weeks,
    blocks
  }
}

function buildWeekView(data: CalendarData, state: CalendarState, today: string): WeekCalendarView {
  const specs = weekSpecs(state.year)
  const raws = specs.map((spec) => rawBlock(data, spec, today))
  const stats = viewStats(raws)
  const blocks = raws.map((raw) => toBlock(raw, stats.maxAbs))
  const blocksByMonth = new Map<number, CalendarBlock[]>()
  for (let i = 0; i < blocks.length; i++) {
    const month = specs[i].month
    const list = blocksByMonth.get(month) ?? []
    list.push(blocks[i])
    blocksByMonth.set(month, list)
  }
  const sections: CalendarWeekSection[] = Array.from({ length: 12 }, (_, i) => ({
    month: i + 1,
    title: `${i + 1}月`,
    blocks: blocksByMonth.get(i + 1) ?? []
  }))
  return {
    granularity: 'week',
    year: state.year,
    title: `${state.year}年`,
    totalLabel: '当年收益',
    total: stats.total,
    hasData: stats.hasData,
    maxAbs: stats.maxAbs,
    sections,
    blocks
  }
}

function buildMonthView(data: CalendarData, state: CalendarState, today: string): MonthCalendarView {
  const raws = monthSpecs(state.year).map((spec) => rawBlock(data, spec, today))
  const stats = viewStats(raws)
  return {
    granularity: 'month',
    year: state.year,
    title: `${state.year}年`,
    totalLabel: '当年收益',
    total: stats.total,
    hasData: stats.hasData,
    maxAbs: stats.maxAbs,
    blocks: raws.map((raw) => toBlock(raw, stats.maxAbs))
  }
}

interface GranularityOps {
  /** 当前周期的全部块规格（含无数据块），按展示顺序 */
  specs(state: CalendarState): BlockSpec[]
  /** 日期 → 包含该日期的周期状态，并选中对应块 */
  stateForDate(date: string): CalendarState
  /** 构建当前周期视图；today 用于今天标记 */
  buildView(data: CalendarData, state: CalendarState, today: string): CalendarView
  /** 翻到相邻周期（日翻月、周/月翻年），保留其余字段 */
  step(state: CalendarState, delta: -1 | 1): CalendarState
}

function daySpecs(state: CalendarState): BlockSpec[] {
  return monthGrid(state.year, state.month)
    .flat()
    .filter((date): date is string => date !== null)
    .map(daySpec)
}

/** 三种粒度的唯一分派表：块规格、周期映射、翻页与视图构建均按 granularity 查此表。 */
const GRANULARITY_OPS: Record<CalendarGranularity, GranularityOps> = {
  day: {
    specs: daySpecs,
    stateForDate: (date) => {
      const { year, month } = dateParts(date)
      return { granularity: 'day', year, month, selectedKey: dayKey(date) }
    },
    buildView: buildDayView,
    step: (state, delta) => {
      const totalMonths = state.year * 12 + (state.month - 1) + delta
      return {
        ...state,
        year: Math.floor(totalMonths / 12),
        month: ((totalMonths % 12) + 12) % 12 + 1
      }
    }
  },
  week: {
    specs: (state) => weekSpecs(state.year),
    stateForDate: (date) => {
      const info = isoWeekOf(date)
      return {
        granularity: 'week',
        year: info.year,
        month: dateParts(date).month,
        selectedKey: weekKey(info.year, info.week)
      }
    },
    buildView: buildWeekView,
    step: (state, delta) => ({ ...state, year: state.year + delta })
  },
  month: {
    specs: (state) => monthSpecs(state.year),
    stateForDate: (date) => {
      const { year, month } = dateParts(date)
      return { granularity: 'month', year, month, selectedKey: monthKey(year, month) }
    },
    buildView: buildMonthView,
    step: (state, delta) => ({ ...state, year: state.year + delta })
  }
}

/**
 * 构建当前视图（日 = 自然月月历；周 = ISO 周年 12 个月分区；月 = 自然年 12 个月）。
 * today 为本地日期 YYYY-MM-DD，用于标记今天所在块；不在视图内时不标记。
 */
export function buildCalendarView(
  data: CalendarData,
  state: CalendarState,
  today: string
): CalendarView {
  return GRANULARITY_OPS[state.granularity].buildView(data, state, today)
}

// ---------- 选中态迁移 ----------

function specsForState(state: CalendarState): BlockSpec[] {
  return GRANULARITY_OPS[state.granularity].specs(state)
}

function hasDataDayInRange(
  days: readonly CalendarDay[],
  startDate: string,
  endDate: string
): boolean {
  return days.some((d) => d.date >= startDate && d.date <= endDate)
}

function lastDataDayInRange(
  days: readonly CalendarDay[],
  startDate: string,
  endDate: string
): string | null {
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].date >= startDate && days[i].date <= endDate) return days[i].date
  }
  return null
}

function latestDataDate(data: CalendarData): string | null {
  // data.days 由引擎保证按日期升序（见引擎 CalendarData）
  return data.days.length === 0 ? null : data.days[data.days.length - 1].date
}

function stateForDate(granularity: CalendarGranularity, date: string): CalendarState {
  return GRANULARITY_OPS[granularity].stateForDate(date)
}

/**
 * 初始状态：日粒度、含最新数据日的月份、选中最新数据日；
 * 无数据日时落到今天（YYYY-MM-DD）所在月且不选中。
 */
export function initialCalendarState(data: CalendarData, today: string): CalendarState {
  const latest = latestDataDate(data)
  if (latest !== null) return stateForDate('day', latest)
  const { year, month } = dateParts(today)
  return { granularity: 'day', year, month, selectedKey: null }
}

/** 点击块：选中；再次点击同一块取消选中；非数据块与不在当前视图的块点击无效。 */
export function clickCalendarBlock(
  state: CalendarState,
  data: CalendarData,
  blockKey: string
): CalendarState {
  const spec = specsForState(state).find((s) => s.key === blockKey)
  if (spec === undefined || !hasDataDayInRange(data.days, spec.startDate, spec.endDate)) {
    return state
  }
  return { ...state, selectedKey: state.selectedKey === blockKey ? null : blockKey }
}

function lastDataSpec(
  specs: readonly BlockSpec[],
  days: readonly CalendarDay[]
): BlockSpec | null {
  for (let i = specs.length - 1; i >= 0; i--) {
    if (hasDataDayInRange(days, specs[i].startDate, specs[i].endDate)) return specs[i]
  }
  return null
}

/**
 * 翻页（日粒度翻月，周 / 月粒度翻年）：
 * 有选中且选中块不在新周期时，自动选中新周期内最后一个含数据日的块；
 * 新周期无数据日则清空选中；无选中时保持无选中。
 */
export function turnCalendarPage(
  state: CalendarState,
  data: CalendarData,
  delta: -1 | 1
): CalendarState {
  const next = GRANULARITY_OPS[state.granularity].step(state, delta)
  if (state.selectedKey === null) return next
  const specs = specsForState(next)
  if (specs.some((s) => s.key === state.selectedKey)) return next
  const last = lastDataSpec(specs, data.days)
  return { ...next, selectedKey: last === null ? null : last.key }
}

/**
 * 切换粒度：有选中时取选中块日期范围内最后一个数据日为锚点，
 * 映射到目标粒度包含该锚点的块并切到锚点所在周期；
 * 无选中时按「回到最新」定位并选中最新数据日对应的块。
 */
export function switchCalendarGranularity(
  state: CalendarState,
  data: CalendarData,
  granularity: CalendarGranularity
): CalendarState {
  let anchor = latestDataDate(data)
  if (state.selectedKey !== null) {
    const selected = specsForState(state).find((s) => s.key === state.selectedKey)
    if (selected !== undefined) {
      anchor =
        lastDataDayInRange(data.days, selected.startDate, selected.endDate) ?? anchor
    }
  }
  if (anchor === null) return { ...state, granularity, selectedKey: null }
  return stateForDate(granularity, anchor)
}

/** 回到最新：保持当前粒度，跳回含最新数据日的周期并选中包含最新数据日的块。 */
export function goToLatest(state: CalendarState, data: CalendarData): CalendarState {
  const latest = latestDataDate(data)
  if (latest === null) return { ...state, selectedKey: null }
  return stateForDate(state.granularity, latest)
}
