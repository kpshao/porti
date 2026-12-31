// 净值服务：联网抓取写入（auto 来源）、净值补齐、手动补录（manual 来源）、启动自动抓取状态

import type Database from 'better-sqlite3'
import { defaultHttpGet, fetchNavHistory, fetchNavQuotes } from '../fetcher/fetch'
import { DEFAULT_REQUEST_INTERVAL_MS, defaultSleep } from '../fetcher/throttle'
import type { Sleep } from '../fetcher/throttle'
import type { HttpGet, NavHistoryPoint } from '../fetcher/types'
import { daysBetween, isValidDateString, normalizeFundCode, sharesAsOf } from '../engine'
import type { Fund, NavPoint, Transaction } from '../engine'
import { addDays, isWeekday, todayString } from './date'
import { selectFunds, selectNavPoints, selectTransactions } from './repo'
import type { FetchStatus, NavFetchEvent, NavFetchProgress, NavFetchResult, NavInput } from './navTypes'
import { ensureFundExists } from './transactionService'

/**
 * 净值补齐规则见 CONTEXT.md「净值补齐」：窗口为今天往前推 30 天（含今日与边界日），
 * 天数口径与基金详情「近1月」一致，实际选取另排除今天之后的日期（见 isInBackfillWindow）。
 */
export const BACKFILL_WINDOW_DAYS = 30

/** fetchAndSaveNavs 的可注入选项（测试接缝：固定今天、请求间隔与等待） */
export interface NavFetchOptions {
  today?: string // 默认本地今日，流程开始时取一次
  intervalMs?: number // 默认 DEFAULT_REQUEST_INTERVAL_MS
  sleep?: Sleep // 默认真实等待；测试注入空实现
}

/** 抓取过程上报进度的回调（事件协议见 navTypes.ts 的 NavFetchProgress） */
export type NavProgressListener = (progress: NavFetchProgress) => void

/** 抓取运行选项：在 NavFetchOptions 基础上增加抓取过程的进度回调 */
export interface NavFetchRunOptions extends NavFetchOptions {
  onProgress?: NavProgressListener
}

let lastFetchStatus: FetchStatus = {
  state: 'idle',
  message: '尚未尝试抓取',
  finishedAt: null,
  progress: null
}

export function getFetchStatus(): FetchStatus {
  return lastFetchStatus
}

const fetchEventSubscribers = new Set<(event: NavFetchEvent) => void>()

/** 订阅抓取事件（进度与终态，协议见 navTypes.ts 的 NavFetchEvent）；返回退订函数 */
export function subscribeNavFetchEvents(listener: (event: NavFetchEvent) => void): () => void {
  fetchEventSubscribers.add(listener)
  return () => {
    fetchEventSubscribers.delete(listener)
  }
}

function emitFetchEvent(event: NavFetchEvent): void {
  for (const listener of fetchEventSubscribers) {
    try {
      listener(event)
    } catch {
      // 订阅者异常不影响抓取与其他订阅者
    }
  }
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

/** 是否落在补齐窗口内；diff >= 0 排除今天之后的日期 */
function isInBackfillWindow(date: string, today: string): boolean {
  const diff = daysBetween(date, today)
  return diff >= 0 && diff <= BACKFILL_WINDOW_DAYS
}

/**
 * 窗口内该基金份额 > 0 的周一至周五日期（周末无净值，不视为缺口）；
 * 沿用 sharesAsOf 的流水截断语义，含当日交易。
 */
function heldWeekdaysInWindow(transactions: Transaction[], fundCode: string, today: string): string[] {
  const dates: string[] = []
  for (let back = 0; back <= BACKFILL_WINDOW_DAYS; back += 1) {
    const date = addDays(today, -back)
    if (!isWeekday(date)) continue
    if (sharesAsOf(transactions, fundCode, date) <= 0) continue
    dates.push(date)
  }
  return dates
}

interface BackfillOutcome {
  backfilled: number
  failedCodes: string[]
}

interface BackfillOptions {
  today: string
  intervalMs: number
  sleep: Sleep
  onProgress?: NavProgressListener
}

/**
 * 净值补齐（窗口、写入与来源规则见 CONTEXT.md「净值补齐」）：
 * 仅对窗口内持有工作日存在缺口的基金顺序发起历史请求并节流；历史接口返回整页数据，
 * 窗口与持有期过滤在客户端完成。单只请求失败不回退、不中断，记录代码后继续下一只。
 * 每只基金开始处理（节流等待前）上报阶段 2 进度（i/N 为尝试口径，协议见 navTypes.ts 的 NavFetchProgress）。
 */
async function backfillMissingNavs(
  db: Database.Database,
  funds: Fund[],
  insertNav: Database.Statement<[string, string, number, string]>,
  httpGet: HttpGet,
  options: BackfillOptions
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
    return heldWeekdaysInWindow(transactions, fund.code, options.today).some(
      (date) => existing === undefined || !existing.has(date)
    )
  })

  let backfilled = 0
  const failedCodes: string[] = []
  for (let i = 0; i < gapFunds.length; i += 1) {
    const fund = gapFunds[i]
    // 先推进进度再等待节流：等待期间横幅显示正在处理的这只，而不是残留上一只的 i-1/N
    options.onProgress?.({
      phase: 'backfill',
      i: i + 1,
      total: gapFunds.length,
      fundCode: fund.code,
      fundName: fund.name
    })
    if (i > 0) await options.sleep(options.intervalMs)
    let points: NavHistoryPoint[]
    try {
      points = await fetchNavHistory(fund.code, httpGet)
    } catch {
      failedCodes.push(fund.code)
      continue
    }
    for (const point of points) {
      if (!isInBackfillWindow(point.date, options.today)) continue
      if (sharesAsOf(transactions, fund.code, point.date) <= 0) continue
      const info = insertNav.run(fund.code, point.date, point.nav, 'auto')
      if (info.changes === 1) backfilled += 1
    }
  }
  return { backfilled, failedCodes }
}

/**
 * 一键抓取：先为库内全部基金拉取最新净值并写入，成功后执行净值补齐（见 CONTEXT.md「净值补齐」）。
 * 最新净值请求失败原样抛出且不进入补齐；单只历史请求失败记录代码后继续。
 * 进度事件由抓取过程经 options.onProgress 上报（阶段 1 开始一条，阶段 2 每只基金开始处理一条）；
 * 抓取状态快照与终态事件由 runNavFetch 状态机拥有，不在本函数内处理。
 */
export async function fetchAndSaveNavs(
  db: Database.Database,
  httpGet: HttpGet,
  options: NavFetchRunOptions = {}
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

  options.onProgress?.({ phase: 'latest' })
  const today = options.today ?? todayString()
  const quotes = await fetchNavQuotes(funds.map((f) => f.code), httpGet)
  const byCode = new Map(quotes.map((q) => [q.fundCode, q]))

  const failedCodes = funds.filter((f) => !byCode.has(f.code)).map((f) => f.code)

  // 最新净值与补齐共用同一条只新增缺失日期的写入语句
  const insertNav = db.prepare<[string, string, number, string]>(
    `INSERT OR IGNORE INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)`
  )
  let inserted = 0
  let skipped = 0
  for (const fund of funds) {
    const quote = byCode.get(fund.code)
    if (quote === undefined) continue
    const info = insertNav.run(quote.fundCode, quote.date, quote.nav, 'auto')
    if (info.changes === 1) inserted += 1
    else skipped += 1
  }

  const backfill = await backfillMissingNavs(db, funds, insertNav, httpGet, {
    today,
    intervalMs: options.intervalMs ?? DEFAULT_REQUEST_INTERVAL_MS,
    sleep: options.sleep ?? defaultSleep,
    onProgress: options.onProgress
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

/** 进行中的抓取（单飞互斥：进行中再次调用直接复用同一个 Promise 与结果） */
let inFlightFetch: Promise<NavFetchResult> | null = null

/**
 * 单飞执行一次抓取（事件协议见 navTypes.ts 的 NavFetchEvent）。
 * 职责划分：进度事件由抓取过程经 onProgress 上报（见 fetchAndSaveNavs）；
 * 抓取状态快照与终态事件由本状态机拥有，终态事件只在本次运行结束时发一条。
 * 单飞互斥：进行中再次调用（手动或启动自动抓取）复用同一个 Promise，不发起第二轮请求、不重复发事件。
 * 网络错误时状态置 failed 后重新抛出（界面据此提示手动补录）。
 */
export function runNavFetch(
  db: Database.Database,
  httpGet: HttpGet = defaultHttpGet,
  options: NavFetchOptions = {}
): Promise<NavFetchResult> {
  if (inFlightFetch !== null) return inFlightFetch

  lastFetchStatus = {
    state: 'running',
    message: '正在抓取并补齐净值…',
    finishedAt: null,
    progress: null
  }
  let resolveTask!: (result: NavFetchResult) => void
  let rejectTask!: (error: unknown) => void
  const inFlight = new Promise<NavFetchResult>((resolve, reject) => {
    resolveTask = resolve
    rejectTask = reject
  })
  inFlightFetch = inFlight
  const clearInFlight = (): void => {
    if (inFlightFetch === inFlight) inFlightFetch = null
  }
  inFlight.then(clearInFlight, clearInFlight)
  // 此时 inFlightFetch 已就位：进度监听器内再次调用也会复用本次抓取
  executeNavFetch(db, httpGet, options).then(resolveTask, rejectTask)
  return inFlight
}

/** 写入终态状态快照并广播终态事件（进度清空） */
function finishFetch(state: 'ok' | 'failed', message: string): void {
  lastFetchStatus = {
    state,
    message,
    finishedAt: new Date().toISOString(),
    progress: null
  }
  emitFetchEvent({ type: 'finished', status: lastFetchStatus })
}

async function executeNavFetch(
  db: Database.Database,
  httpGet: HttpGet,
  options: NavFetchOptions
): Promise<NavFetchResult> {
  const onProgress: NavProgressListener = (progress) => {
    lastFetchStatus = { ...lastFetchStatus, progress }
    emitFetchEvent({ type: 'progress', progress })
  }
  try {
    const result = await fetchAndSaveNavs(db, httpGet, { ...options, onProgress })
    finishFetch('ok', result.message)
    return result
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    finishFetch('failed', `抓取失败：${detail}`)
    throw e
  }
}

/** 启动自动抓取：成功静默更新，失败静默不阻塞（状态快照与抓取事件由 runNavFetch 记录并广播） */
export async function autoFetchNavs(
  db: Database.Database,
  httpGet: HttpGet = defaultHttpGet
): Promise<void> {
  try {
    await runNavFetch(db, httpGet)
  } catch {
    // 静默：失败状态已记录
  }
}
