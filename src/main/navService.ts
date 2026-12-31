// 净值服务：联网抓取写入（auto 来源）、净值补齐、手动补录（manual 来源）、启动自动抓取状态

import type Database from 'better-sqlite3'
import { defaultHttpGet, fetchNavHistory, fetchNavQuotes } from '../fetcher/fetch'
import type { HttpGet, NavHistoryPoint } from '../fetcher/types'
import { daysBetween, isValidDateString, normalizeFundCode, sharesAsOf } from '../engine'
import type { Fund, NavPoint, Transaction } from '../engine'
import { todayString } from './date'
import { selectFunds, selectNavPoints, selectTransactions } from './repo'
import type { FetchStatus, NavFetchResult, NavInput } from './navTypes'
import { ensureFundExists } from './transactionService'

/** 净值补齐窗口天数：今天往前推 30 天，含今日与边界日（与「近1月」口径一致） */
export const BACKFILL_WINDOW_DAYS = 30

/** 历史净值请求间隔（沿用权益系数批量抓取的 300ms 先例） */
export const NAV_HISTORY_INTERVAL_MS = 300

/** fetchAndSaveNavs 的可注入选项（测试接缝：固定今天、请求间隔与等待） */
export interface NavFetchOptions {
  today?: string // 默认本地今日，流程开始时取一次
  intervalMs?: number // 默认 NAV_HISTORY_INTERVAL_MS
  sleep?: (ms: number) => Promise<void> // 默认真实等待；测试注入空实现
  timeoutMs?: number // 单次请求超时，默认接口常量
}

let lastFetchStatus: FetchStatus = { state: 'idle', message: '尚未尝试抓取', finishedAt: null }

export function getFetchStatus(): FetchStatus {
  return lastFetchStatus
}

/** 校验并归一化手动补录输入 */
export function normalizeNavInput(input: NavInput): NavPoint {
  const errors: string[] = []
  const code = normalizeFundCode(input.fundCode)
  if (code === null) errors.push('基金代码需为 6 位数字')
  if (!isValidDateString(input.date)) errors.push('日期需为合法 YYYY-MM-DD')
  if (!Number.isFinite(input.nav) || input.nav <= 0) errors.push('净值必须为正数')
  if (errors.length > 0) throw new Error(errors.join('；'))
  return { fundCode: code!, date: input.date, nav: input.nav, source: 'manual' }
}

/**
 * 手动补录：同基金同日已有记录时覆盖（来源变为 manual）——覆盖行为由界面确认后调用。
 */
export function upsertManualNav(db: Database.Database, input: NavInput): void {
  const point = normalizeNavInput(input)
  ensureFundExists(db, point.fundCode)
  db.prepare(
    `INSERT INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)
     ON CONFLICT (fund_code, date) DO UPDATE SET nav = excluded.nav, source = 'manual'`
  ).run(point.fundCode, point.date, point.nav, 'manual')
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** YYYY-MM-DD 按 UTC 日历日加减（不受本地时区与夏令时影响） */
function addDays(date: string, delta: number): string {
  const ms = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) + delta * 86400000
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

/** 周一至周五（周末无净值，不视为缺口） */
function isWeekday(date: string): boolean {
  const day = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10))).getUTCDay()
  return day >= 1 && day <= 5
}

/** 窗口口径：今天往前推 30 天，含今日与边界日（见 CONTEXT.md「净值补齐」） */
function isInBackfillWindow(date: string, today: string): boolean {
  const diff = daysBetween(date, today)
  return diff >= 0 && diff <= BACKFILL_WINDOW_DAYS
}

/** 窗口内该基金当日份额 > 0 的日期（沿用 sharesAsOf 的流水截断语义，含当日交易） */
function heldDatesInWindow(
  transactions: Transaction[],
  fundCode: string,
  today: string,
  weekdaysOnly: boolean
): string[] {
  const dates: string[] = []
  for (let back = 0; back <= BACKFILL_WINDOW_DAYS; back += 1) {
    const date = addDays(today, -back)
    if (weekdaysOnly && !isWeekday(date)) continue
    if (sharesAsOf(transactions, fundCode, date) <= 0) continue
    dates.push(date)
  }
  return dates
}

interface BackfillOutcome {
  backfilled: number
  failedCodes: string[]
}

/**
 * 净值补齐：仅对窗口内持有工作日存在缺失的基金发起一次历史净值请求（顺序、按间隔节流），
 * 只写入窗口内、份额 > 0 且库内尚无记录的日期（INSERT OR IGNORE，来源 auto）。
 * 单只请求失败不回退、不中断，记录代码后继续下一只。
 */
async function backfillMissingNavs(
  db: Database.Database,
  funds: Fund[],
  httpGet: HttpGet,
  options: { today: string; sleep: (ms: number) => Promise<void>; intervalMs: number; timeoutMs?: number }
): Promise<BackfillOutcome> {
  const transactions = selectTransactions(db)
  const existingDates = new Map<string, Set<string>>()
  for (const p of selectNavPoints(db)) {
    let dates = existingDates.get(p.fundCode)
    if (dates === undefined) {
      dates = new Set()
      existingDates.set(p.fundCode, dates)
    }
    dates.add(p.date)
  }

  const gapFunds = funds.filter((fund) => {
    const existing = existingDates.get(fund.code)
    return heldDatesInWindow(transactions, fund.code, options.today, true).some(
      (date) => existing === undefined || !existing.has(date)
    )
  })

  const insert = db.prepare(
    `INSERT OR IGNORE INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)`
  )
  let backfilled = 0
  const failedCodes: string[] = []
  for (let i = 0; i < gapFunds.length; i += 1) {
    if (i > 0) await options.sleep(options.intervalMs)
    const fund = gapFunds[i]
    let points: NavHistoryPoint[]
    try {
      points = await fetchNavHistory(fund.code, httpGet, options.timeoutMs)
    } catch {
      failedCodes.push(fund.code)
      continue
    }
    for (const point of points) {
      if (!isInBackfillWindow(point.date, options.today)) continue
      if (sharesAsOf(transactions, fund.code, point.date) <= 0) continue
      const info = insert.run(fund.code, point.date, point.nav, 'auto')
      if (info.changes === 1) backfilled += 1
    }
  }
  return { backfilled, failedCodes }
}

/**
 * 一键抓取：先为库内全部基金拉取最新净值并写入（auto 来源），成功后对窗口内持有期
 * 存在缺失工作日的基金补齐最近 30 天缺失净值（只新增、不覆盖，来源 auto）。
 * 最新净值请求失败原样抛出且不进入补齐；单只历史请求失败记录代码后继续。
 */
export async function fetchAndSaveNavs(
  db: Database.Database,
  httpGet: HttpGet,
  options: NavFetchOptions = {}
): Promise<NavFetchResult> {
  const funds = selectFunds(db)
  if (funds.length === 0) {
    return {
      inserted: 0,
      skipped: 0,
      failedCodes: [],
      backfilled: 0,
      backfillFailedCodes: [],
      message: '暂无基金，无需抓取'
    }
  }

  const today = options.today ?? todayString()
  const quotes = await fetchNavQuotes(funds.map((f) => f.code), httpGet, options.timeoutMs)
  const byCode = new Map(quotes.map((q) => [q.fundCode, q]))

  const failedCodes = funds.filter((f) => !byCode.has(f.code)).map((f) => f.code)

  const insert = db.prepare(
    `INSERT OR IGNORE INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)`
  )
  let inserted = 0
  let skipped = 0
  for (const fund of funds) {
    const quote = byCode.get(fund.code)
    if (quote === undefined) continue
    const info = insert.run(quote.fundCode, quote.date, quote.nav, 'auto')
    if (info.changes === 1) inserted += 1
    else skipped += 1
  }

  const backfill = await backfillMissingNavs(db, funds, httpGet, {
    today,
    sleep: options.sleep ?? defaultSleep,
    intervalMs: options.intervalMs ?? NAV_HISTORY_INTERVAL_MS,
    timeoutMs: options.timeoutMs
  })

  const parts = [`成功写入 ${inserted} 条最新净值`]
  if (backfill.backfilled > 0) parts.push(`补齐 ${backfill.backfilled} 条缺失净值`)
  if (skipped > 0) parts.push(`同日已有记录跳过 ${skipped} 条`)
  if (failedCodes.length > 0) parts.push(`抓取失败（接口无数据）：${failedCodes.join('、')}`)
  if (backfill.failedCodes.length > 0) parts.push(`补齐失败：${backfill.failedCodes.join('、')}`)
  return {
    inserted,
    skipped,
    failedCodes,
    backfilled: backfill.backfilled,
    backfillFailedCodes: backfill.failedCodes,
    message: parts.join('，')
  }
}

/** 执行一次抓取并记录状态。网络错误时状态置 failed 后重新抛出（界面据此提示手动补录）。 */
export async function runNavFetch(
  db: Database.Database,
  httpGet: HttpGet = defaultHttpGet,
  options: NavFetchOptions = {}
): Promise<NavFetchResult> {
  lastFetchStatus = { state: 'running', message: '正在抓取并补齐净值…', finishedAt: null }
  try {
    const result = await fetchAndSaveNavs(db, httpGet, options)
    lastFetchStatus = { state: 'ok', message: result.message, finishedAt: new Date().toISOString() }
    return result
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    lastFetchStatus = { state: 'failed', message: `抓取失败：${detail}`, finishedAt: new Date().toISOString() }
    throw e
  }
}

/** 启动自动抓取：成功静默更新，失败静默不阻塞（状态经 getFetchStatus 供界面展示） */
export async function autoFetchNavs(
  db: Database.Database,
  httpGet: HttpGet = defaultHttpGet,
  options: NavFetchOptions = {}
): Promise<void> {
  try {
    await runNavFetch(db, httpGet, options)
  } catch {
    // 静默：失败状态已记录
  }
}
