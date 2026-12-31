// 收益日历：数据日收益与区间明细（口径见 CONTEXT.md「收益日历」「数据日」）。

import type { Fund, NavPoint, OperationType, TransactionRow } from './types'
import {
  applyCostBasis,
  byDateThenId,
  byFundCode,
  latestNavAsOf,
  sharesAsOf,
  type CostBasisState
} from './compute'

export interface CalendarFundProfit {
  fundCode: string
  name: string
  profit: number
}

export interface CalendarDay {
  date: string
  profit: number | null // 首个数据日无基准为 null
  fundProfits: CalendarFundProfit[] // 按基金代码升序，含 0 贡献；首日为空
}

export interface CalendarTransaction {
  id: number
  date: string
  type: OperationType
  fundCode: string
  fundName: string
  amount: number
}

export interface CalendarData {
  days: CalendarDay[] // 仅数据日，按日期升序
  transactions: CalendarTransaction[] // 全部流水，按 date, id 升序
}

export interface CalendarPeriodDetail {
  profit: number | null
  fundProfits: CalendarFundProfit[]
  transactions: CalendarTransaction[]
}

const EMPTY_BASIS: CostBasisState = { shares: 0, costBasis: 0, realizedGain: 0, cashDividends: 0 }

/**
 * 收益日历数据（全部基金口径）：
 * - 数据日：净值日期 ∪ 流水日期中，至少一只截至当日份额 > 0 的基金有新净值，或当日有流水；
 * - 单基金当日累计盈亏 = 当日持有市值 − 持仓成本 + 已实现盈亏（与收益统计页同口径，
 *   成本基础由 applyCostBasis 按 date, id 推进，最新净值沿用 latestNavAsOf）；
 * - 日收益 = 数据日组合累计盈亏 − 上一数据日组合累计盈亏，首日无基准为 null。
 * 无任何净值记录时返回空 days 与空 transactions。
 */
export function computeCalendarData(
  funds: Fund[],
  transactions: TransactionRow[],
  navPoints: NavPoint[]
): CalendarData {
  if (navPoints.length === 0) return { days: [], transactions: [] }

  const sortedTx = [...transactions].sort(byDateThenId)
  const nameByCode = new Map(funds.map((f) => [f.code, f.name]))
  const nameOf = (code: string): string => nameByCode.get(code) ?? code
  // 参与累计盈亏的基金：登记基金 ∪ 流水出现的基金（已清仓基金的历史收益保留）
  const fundCodes = [...new Set([...funds.map((f) => f.code), ...sortedTx.map((t) => t.fundCode)])]

  const navDatesByFund = new Map<string, Set<string>>()
  for (const point of navPoints) {
    let dates = navDatesByFund.get(point.fundCode)
    if (dates === undefined) {
      dates = new Set()
      navDatesByFund.set(point.fundCode, dates)
    }
    dates.add(point.date)
  }
  const txDates = new Set(sortedTx.map((t) => t.date))
  const candidateDates = new Set<string>([...txDates, ...navPoints.map((p) => p.date)])
  const dataDates = [...candidateDates]
    .filter(
      (date) =>
        txDates.has(date) ||
        fundCodes.some(
          (code) => sharesAsOf(sortedTx, code, date) > 0 && (navDatesByFund.get(code)?.has(date) ?? false)
        )
    )
    .sort()

  const days: CalendarDay[] = []
  const states = new Map<string, CostBasisState>()
  let prevCumulative = new Map<string, number>()
  let txIndex = 0
  for (const date of dataDates) {
    while (txIndex < sortedTx.length && sortedTx[txIndex].date <= date) {
      const t = sortedTx[txIndex]
      states.set(t.fundCode, applyCostBasis(states.get(t.fundCode) ?? EMPTY_BASIS, t))
      txIndex++
    }
    const cumulative = new Map<string, number>()
    for (const code of fundCodes) {
      const state = states.get(code) ?? EMPTY_BASIS
      const latest = state.shares > 0 ? latestNavAsOf(navPoints, code, date) : null
      const marketValue = latest === null ? 0 : state.shares * latest.nav
      const realizedIncome = state.realizedGain + state.cashDividends
      cumulative.set(code, marketValue - state.costBasis + realizedIncome)
    }
    if (days.length === 0) {
      days.push({ date, profit: null, fundProfits: [] })
    } else {
      const fundProfits = fundCodes
        .map((code) => ({
          fundCode: code,
          name: nameOf(code),
          profit: cumulative.get(code)! - prevCumulative.get(code)!
        }))
        .sort(byFundCode)
      const profit = fundProfits.reduce((sum, f) => sum + f.profit, 0)
      days.push({ date, profit, fundProfits })
    }
    prevCumulative = cumulative
  }

  return {
    days,
    transactions: sortedTx.map((t) => ({
      id: t.id,
      date: t.date,
      type: t.type,
      fundCode: t.fundCode,
      fundName: nameOf(t.fundCode),
      amount: t.amount
    }))
  }
}

/** CalendarTransaction 只需 date、id 即可复用 byDateThenId 的时序约定。 */
function asSortableRow(t: CalendarTransaction): TransactionRow {
  return {
    id: t.id,
    date: t.date,
    type: t.type,
    fundCode: t.fundCode,
    amount: t.amount,
    shares: null,
    nav: null,
    fee: null,
    note: null
  }
}

/**
 * 区间（日 / 自然周 / 自然月，端点包含）收益明细，日/周/月块与明细区的唯一聚合入口：
 * - 区间内无数据日返回 null；
 * - 区间收益 = 区间内有定义的日收益之和（全部无定义时 null，不伪造 0）；
 * - 逐基金贡献 = 区间内各数据日贡献之和（按基金代码升序，含 0 贡献）；
 * - 区间流水含落在非数据日的流水，时序同 byDateThenId。
 */
export function summarizeCalendarPeriod(
  days: CalendarDay[],
  transactions: CalendarTransaction[],
  startDate: string,
  endDate: string
): CalendarPeriodDetail | null {
  const periodDays = days.filter((d) => d.date >= startDate && d.date <= endDate)
  if (periodDays.length === 0) return null

  let definedDays = 0
  let profit = 0
  const contributions = new Map<string, CalendarFundProfit>()
  for (const day of periodDays) {
    if (day.profit === null) continue
    definedDays++
    profit += day.profit
    for (const f of day.fundProfits) {
      const existing = contributions.get(f.fundCode)
      if (existing === undefined) contributions.set(f.fundCode, { ...f })
      else existing.profit += f.profit
    }
  }

  const periodTransactions = transactions
    .filter((t) => t.date >= startDate && t.date <= endDate)
    .sort((a, b) => byDateThenId(asSortableRow(a), asSortableRow(b)))

  return {
    profit: definedDays === 0 ? null : profit,
    fundProfits: [...contributions.values()].sort(byFundCode),
    transactions: periodTransactions
  }
}
