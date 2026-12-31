#!/usr/bin/env node
// 收益日历页端到端检查（零依赖：Node >= 22 全局 WebSocket/fetch + 系统 sqlite3）
//
// 用法：node scripts/check-profit-calendar.mjs [--port 9343]
//
// 流程：npm run build -> 复制真实 porti.db 到临时 profile -> 启动 Electron ->
//       等启动自动抓取净值结束 -> 向临时库副本注入 929001 合成历史夹具（远早于真实数据，
//       仅写副本、不触真实库）-> 库副本独立重算 -> 刷新页面 -> CDP 进入「收益日历」断言。
//
// 合成夹具（固定 6 月，年份 = 真实最早数据年份 - 1；设计覆盖 4 档底色、0、首日无基准、
// ≥1 万正负缩略、周末流水、同日多笔流水、无数据日）：
//   929001 买入 06-03；净值 06-03/04/05/06/11/12/13/14；分红现金 06-05 两笔、06-08（周六）一笔。
//
// 断言（口径见 spec #53「Testing Decisions」接缝 3 与工单 #56）：
//   1. 侧栏存在「收益日历」且位于「收益统计」之后、「分析」之前；页面标题「收益日历」；
//   2. 默认日粒度、定位最新数据月并选中最新数据日，明细区非空；月历列头周一→周日、5–6 行、
//      补位留空不可点、非数据日无金额不可点、页内无错误横幅；
//   3. 每个渲染块（金额文本 / tooltip / 正负着色 / 4 档底色类 / 流水圆点 / 今日描边 / 选中态）
//      = 库副本独立重算；首日「—」、0 中性、|收益|≥1 万缩略为 ±X.XX万；
//   4. 点击选中 / 再点取消 / 点非数据格无变化；明细标题、总额、逐基金贡献（过滤 0、|金额| 降序、
//      同值按代码升序、正红负绿、Σ=总额、行不可交互）、期间流水（date,id 升序、无流水提示）；
//   5. 周 / 月视图结构（12 月分区 / 52–53 周块、4×3 月块）与切换粒度的锚点映射
//      （日↔周↔月取选中块内最后一个数据日）；
//   6. 翻页选中规则（新周期最后有数据块 / 无数据清空 / 无选中保持）与无数据周期空态；
//      「回到最新」按粒度恢复；切走再回来恢复默认；重挂载后新数据日生效；
//   7. 今天描边（含无数据格 / 无数据块）、流水圆点、金额缩略与无数据无金额。
//
// 独立事实来源：系统 sqlite3 直读库副本，脚本内按 spec 公式独立重算（不复用 src/engine 与
// src/renderer/src/utils/calendar）。
// 隐私：公开仓库，脚本只打印日期、计数与一致性，绝不回显真实金额、份额、持仓或基金名。
//
// 退出码：0 = 通过（含 SKIP：无真实库或无数据日）；1 = RED。
//
// 已知陷阱：本机 shell 可能导出 ELECTRON_RUN_AS_NODE=1，spawn 前必须 delete，
// 否则 Electron 退化为纯 Node（--remote-debugging-port 失效、页面永远起不来）；
// 窗口遮挡会节流 rAF，启动参数带三个 --disable-* 旗标。
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const PORT = process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : '9343'
const CDP = `http://127.0.0.1:${PORT}`

const ELECTRON_BIN =
  process.platform === 'darwin'
    ? join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
    : join(ROOT, 'node_modules/electron/dist/electron')

const SYNTH_CODE = '929001'
const SYNTH_NAME = '合成日历基金'

const failures = []
function check(ok, label, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pad2 = (n) => String(n).padStart(2, '0')

function todayStringNode() {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

// ---------- 日期工具（纯字符串 + UTC 算术，与本地时区无关） ----------

const DAY_MS = 86_400_000
function utcMs(year, month, day) {
  const d = new Date(0)
  d.setUTCFullYear(year, month - 1, day)
  return d.getTime()
}
function parseDateMs(date) {
  const [year, month, day] = date.split('-').map(Number)
  return utcMs(year, month, day)
}
function fmtDateMs(ms) {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}
function addDays(date, days) {
  return fmtDateMs(parseDateMs(date) + days * DAY_MS)
}
function parseDateParts(date) {
  const [year, month, day] = date.split('-').map(Number)
  return { year, month, day }
}
/** 周一=0 … 周日=6 */
function weekdayMon0(date) {
  return (new Date(parseDateMs(date)).getUTCDay() + 6) % 7
}
function daysInMonth(year, month) {
  return new Date(utcMs(year, month + 1, 0)).getUTCDate()
}
function mondayOf(date) {
  return addDays(date, -weekdayMon0(date))
}
function isoWeekOf(date) {
  const thursday = addDays(date, 3 - weekdayMon0(date))
  const { year } = parseDateParts(thursday)
  const week = Math.floor((parseDateMs(thursday) - utcMs(year, 1, 1)) / DAY_MS / 7) + 1
  return { year, week }
}
function isoWeeksInYear(year) {
  const firstMonday = mondayOf(`${year}-01-04`)
  const nextFirstMonday = mondayOf(`${year + 1}-01-04`)
  return Math.round((parseDateMs(nextFirstMonday) - parseDateMs(firstMonday)) / DAY_MS / 7)
}

// ---------- 展示格式与分档（按 spec 独立实现） ----------

function formatMoney(n) {
  return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function formatSignedMoney(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  if (n > 0) return `+${formatMoney(n)}`
  if (n < 0) return `-${formatMoney(Math.abs(n))}`
  return formatMoney(0)
}
function formatProfitShort(profit) {
  if (profit === null || profit === undefined || !Number.isFinite(profit)) return '—'
  if (Math.abs(profit) >= 10000) {
    const text = `${(Math.abs(profit) / 10000).toFixed(2)}万`
    return profit > 0 ? `+${text}` : `-${text}`
  }
  return formatSignedMoney(profit)
}
function profitTier(profit, maxAbs) {
  if (profit === null || !Number.isFinite(profit) || profit === 0) return 0
  if (maxAbs === null || !Number.isFinite(maxAbs) || maxAbs <= 0) return 0
  const ratio = Math.abs(profit) / maxAbs
  if (ratio <= 0.25) return 1
  if (ratio <= 0.5) return 2
  if (ratio <= 0.75) return 3
  return 4
}
function expectedColor(profit) {
  if (profit === null || profit === undefined || profit === 0) return null
  return profit > 0 ? 'positive' : 'negative'
}
function tokens(cls) {
  return (cls ?? '').split(/\s+/).filter(Boolean)
}
function hasToken(cls, t) {
  return tokens(cls).includes(t)
}
function amountHasColor(cls, color) {
  const hasPos = hasToken(cls, 'positive')
  const hasNeg = hasToken(cls, 'negative')
  if (color === 'positive') return hasPos && !hasNeg
  if (color === 'negative') return hasNeg && !hasPos
  return !hasPos && !hasNeg
}
function expectedTierClass(block) {
  if (block.tier === 0 || block.profit === null || block.profit === 0) return null
  return block.profit > 0 ? `calendar-tier-up-${block.tier}` : `calendar-tier-down-${block.tier}`
}

// ---------- 独立重算：收益日历数据（按 spec 口径，仅依赖库副本） ----------

const EMPTY_BASIS = { shares: 0, costBasis: 0, realizedGain: 0, cashDividends: 0 }

function byDateThenId(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1
  return (a.id ?? 0) - (b.id ?? 0)
}
function byFundCode(a, b) {
  return a.fundCode < b.fundCode ? -1 : a.fundCode > b.fundCode ? 1 : 0
}

function applyCostBasis(state, t) {
  if (t.type === '买入') {
    return { ...state, shares: state.shares + (t.shares ?? 0), costBasis: state.costBasis + t.amount }
  }
  if (t.type === '卖出') {
    const sold = -(t.shares ?? 0)
    const proceeds = -t.amount
    let costConsumed = 0
    if (state.shares > 0) {
      costConsumed = Math.min((state.costBasis * sold) / state.shares, state.costBasis)
    }
    const shares = state.shares - sold
    return {
      shares,
      costBasis: shares <= 0 ? 0 : state.costBasis - costConsumed,
      realizedGain: state.realizedGain + proceeds - costConsumed,
      cashDividends: state.cashDividends
    }
  }
  if (t.type === '分红再投入') {
    return { ...state, shares: state.shares + (t.shares ?? 0) }
  }
  return { ...state, cashDividends: state.cashDividends + t.amount }
}

function computeCalendar(funds, txs, navs) {
  const sortedTx = [...txs].sort(byDateThenId)
  const nameByCode = new Map(funds.map((f) => [f.code, f.name]))
  const nameOf = (code) => nameByCode.get(code) ?? code
  const fundCodes = [
    ...new Set([...funds.map((f) => f.code), ...sortedTx.map((t) => t.fundCode)])
  ].sort()

  const navDatesByFund = new Map()
  for (const p of navs) {
    let dates = navDatesByFund.get(p.fundCode)
    if (dates === undefined) {
      dates = new Set()
      navDatesByFund.set(p.fundCode, dates)
    }
    dates.add(p.date)
  }
  const txDates = new Set(sortedTx.map((t) => t.date))
  const candidateDates = new Set([...txDates, ...navs.map((p) => p.date)])
  const sharesAsOf = (code, date) => {
    let total = 0
    for (const t of sortedTx) {
      if (t.fundCode === code && t.date <= date) total += t.shares ?? 0
    }
    return total
  }
  const latestNavAsOf = (code, date) => {
    let best = null
    for (const p of navs) {
      if (p.fundCode !== code || p.date > date) continue
      if (best === null || p.date > best.date) best = p
    }
    return best
  }
  const dataDates = [...candidateDates]
    .filter(
      (date) =>
        txDates.has(date) ||
        fundCodes.some(
          (code) => sharesAsOf(code, date) > 0 && (navDatesByFund.get(code)?.has(date) ?? false)
        )
    )
    .sort()

  const days = []
  const states = new Map()
  let prevCumulative = new Map()
  let txIndex = 0
  for (const date of dataDates) {
    while (txIndex < sortedTx.length && sortedTx[txIndex].date <= date) {
      const t = sortedTx[txIndex]
      states.set(t.fundCode, applyCostBasis(states.get(t.fundCode) ?? EMPTY_BASIS, t))
      txIndex++
    }
    const cumulative = new Map()
    for (const code of fundCodes) {
      const state = states.get(code) ?? EMPTY_BASIS
      const latest = state.shares > 0 ? latestNavAsOf(code, date) : null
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
          profit: cumulative.get(code) - prevCumulative.get(code)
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

function summarize(cal, startDate, endDate) {
  const periodDays = cal.days.filter((d) => d.date >= startDate && d.date <= endDate)
  if (periodDays.length === 0) return null
  let definedDays = 0
  let profit = 0
  const contributions = new Map()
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
  const periodTransactions = cal.transactions
    .filter((t) => t.date >= startDate && t.date <= endDate)
    .sort(byDateThenId)
  return {
    profit: definedDays === 0 ? null : profit,
    fundProfits: [...contributions.values()].sort(byFundCode),
    transactions: periodTransactions
  }
}

// ---------- 独立重算：视图块与选中态（按 spec 独立实现） ----------

function rawBlock(cal, spec, today) {
  const detail = summarize(cal, spec.startDate, spec.endDate)
  return {
    spec,
    detail,
    profit: detail === null ? null : detail.profit,
    hasTransactions: cal.transactions.some(
      (t) => t.date >= spec.startDate && t.date <= spec.endDate
    ),
    isToday: spec.startDate <= today && today <= spec.endDate
  }
}
function viewStats(raws) {
  let hasData = false
  let defined = 0
  let total = 0
  let maxAbs = 0
  for (const raw of raws) {
    if (raw.detail === null) continue
    hasData = true
    if (raw.profit === null) continue
    defined++
    total += raw.profit
    maxAbs = Math.max(maxAbs, Math.abs(raw.profit))
  }
  return { hasData, total: defined === 0 ? null : total, maxAbs: defined === 0 ? null : maxAbs }
}
function toBlock(raw, maxAbs) {
  const { spec } = raw
  return {
    key: spec.key,
    granularity: spec.granularity,
    startDate: spec.startDate,
    endDate: spec.endDate,
    label: spec.label,
    rangeText: spec.rangeText,
    detail: raw.detail,
    profit: raw.profit,
    profitText: raw.detail === null ? '' : formatProfitShort(raw.profit),
    tooltip: `${spec.rangeText} · ${formatSignedMoney(raw.profit)}`,
    hasTransactions: raw.hasTransactions,
    isToday: raw.isToday,
    tier: profitTier(raw.profit, maxAbs)
  }
}

function daySpec(date) {
  const { day } = parseDateParts(date)
  return {
    key: `day:${date}`,
    granularity: 'day',
    startDate: date,
    endDate: date,
    label: String(day),
    rangeText: date
  }
}
function weekSpecs_(isoYear) {
  const count = isoWeeksInYear(isoYear)
  const firstMonday = mondayOf(`${isoYear}-01-04`)
  const specs = []
  for (let i = 0; i < count; i++) {
    const week = i + 1
    const monday = addDays(firstMonday, i * 7)
    const sunday = addDays(monday, 6)
    const thursday = addDays(monday, 3)
    const mp = parseDateParts(monday)
    const tp = parseDateParts(thursday)
    specs.push({
      key: `week:${isoYear}-W${pad2(week)}`,
      granularity: 'week',
      startDate: monday,
      endDate: sunday,
      label: `${pad2(mp.month)}/${pad2(mp.day)}`,
      rangeText: `${monday} ~ ${sunday}`,
      month: tp.month
    })
  }
  return specs
}
function monthSpecs_(year) {
  return Array.from({ length: 12 }, (_, i) => {
    const month = i + 1
    return {
      key: `month:${year}-${pad2(month)}`,
      granularity: 'month',
      startDate: `${year}-${pad2(month)}-01`,
      endDate: `${year}-${pad2(month)}-${pad2(daysInMonth(year, month))}`,
      label: `${month}月`,
      rangeText: `${year}年${month}月`
    }
  })
}

function expectedDayView(cal, year, month, today) {
  const firstWeekday = weekdayMon0(`${year}-${pad2(month)}-01`)
  const totalDays = daysInMonth(year, month)
  const rows = Math.max(5, Math.ceil((firstWeekday + totalDays) / 7))
  const weeks = []
  for (let r = 0; r < rows; r++) {
    const row = []
    for (let c = 0; c < 7; c++) {
      const day = r * 7 + c - firstWeekday + 1
      if (day < 1 || day > totalDays) {
        row.push(null)
        continue
      }
      const date = `${year}-${pad2(month)}-${pad2(day)}`
      row.push({
        date,
        day,
        isToday: date === today,
        raw: rawBlock(cal, daySpec(date), today)
      })
    }
    weeks.push(row)
  }
  const rawBlocks = weeks
    .flat()
    .filter((cell) => cell !== null)
    .map((cell) => cell.raw)
    .filter((raw) => raw.detail !== null)
  const stats = viewStats(rawBlocks)
  const blockByKey = new Map(
    rawBlocks.map((raw) => [raw.spec.key, toBlock(raw, stats.maxAbs)])
  )
  const cells = weeks
    .flat()
    .filter((cell) => cell !== null)
    .map((cell) => ({
      date: cell.date,
      day: cell.day,
      isToday: cell.isToday,
      block: cell.raw.detail === null ? null : blockByKey.get(cell.raw.spec.key)
    }))
  const blocks = cells.filter((c) => c.block !== null).map((c) => c.block)
  return {
    title: `${year}年${month}月`,
    totalLabel: '当月收益',
    total: stats.total,
    hasData: stats.hasData,
    maxAbs: stats.maxAbs,
    rows,
    pads: rows * 7 - cells.length,
    cells,
    blocks
  }
}

function expectedWeekView(cal, year, today) {
  const specs = weekSpecs_(year)
  const raws = specs.map((spec) => rawBlock(cal, spec, today))
  const stats = viewStats(raws)
  const blocks = raws.map((raw) => toBlock(raw, stats.maxAbs))
  const byMonth = new Map()
  blocks.forEach((block, i) => {
    const month = specs[i].month
    const list = byMonth.get(month) ?? []
    list.push(block)
    byMonth.set(month, list)
  })
  const sections = Array.from({ length: 12 }, (_, i) => ({
    month: i + 1,
    title: `${i + 1}月`,
    blocks: byMonth.get(i + 1) ?? []
  }))
  return {
    title: `${year}年`,
    totalLabel: '当年收益',
    total: stats.total,
    hasData: stats.hasData,
    maxAbs: stats.maxAbs,
    sections,
    blocks
  }
}

function expectedMonthView(cal, year, today) {
  const raws = monthSpecs_(year).map((spec) => rawBlock(cal, spec, today))
  const stats = viewStats(raws)
  return {
    title: `${year}年`,
    totalLabel: '当年收益',
    total: stats.total,
    hasData: stats.hasData,
    maxAbs: stats.maxAbs,
    blocks: raws.map((raw) => toBlock(raw, stats.maxAbs))
  }
}

function expectedViewFor(cal, state, today) {
  if (state.granularity === 'day') return expectedDayView(cal, state.year, state.month, today)
  if (state.granularity === 'week') return expectedWeekView(cal, state.year, today)
  return expectedMonthView(cal, state.year, today)
}
function expectedSelectedBlock(view, selectedKey) {
  if (selectedKey === null) return null
  return view.blocks.find((b) => b.key === selectedKey) ?? null
}

function latestDate(cal) {
  return cal.days.length === 0 ? null : cal.days[cal.days.length - 1].date
}
function hasDataInRange(cal, startDate, endDate) {
  return cal.days.some((d) => d.date >= startDate && d.date <= endDate)
}
function lastDataDayInRange(cal, startDate, endDate) {
  for (let i = cal.days.length - 1; i >= 0; i--) {
    if (cal.days[i].date >= startDate && cal.days[i].date <= endDate) return cal.days[i].date
  }
  return null
}
function stateForDate(granularity, date) {
  const { year, month } = parseDateParts(date)
  if (granularity === 'day') return { granularity, year, month, selectedKey: `day:${date}` }
  if (granularity === 'week') {
    const info = isoWeekOf(date)
    return {
      granularity,
      year: info.year,
      month,
      selectedKey: `week:${info.year}-W${pad2(info.week)}`
    }
  }
  return { granularity, year, month, selectedKey: `month:${year}-${pad2(month)}` }
}
function initialExpected(cal, today) {
  const latest = latestDate(cal)
  if (latest !== null) return stateForDate('day', latest)
  const { year, month } = parseDateParts(today)
  return { granularity: 'day', year, month, selectedKey: null }
}
function specsForState(state) {
  if (state.granularity === 'day') {
    const total = daysInMonth(state.year, state.month)
    return Array.from({ length: total }, (_, i) => {
      const date = `${state.year}-${pad2(state.month)}-${pad2(i + 1)}`
      return { key: `day:${date}`, startDate: date, endDate: date }
    })
  }
  if (state.granularity === 'week') {
    return weekSpecs_(state.year).map((s) => ({
      key: s.key,
      startDate: s.startDate,
      endDate: s.endDate
    }))
  }
  return monthSpecs_(state.year).map((s) => ({
    key: s.key,
    startDate: s.startDate,
    endDate: s.endDate
  }))
}
function clickExpected(state, cal, key) {
  const spec = specsForState(state).find((s) => s.key === key)
  if (spec === undefined || !hasDataInRange(cal, spec.startDate, spec.endDate)) return state
  return { ...state, selectedKey: state.selectedKey === key ? null : key }
}
function turnExpected(state, cal, delta) {
  let next
  if (state.granularity === 'day') {
    const total = state.year * 12 + (state.month - 1) + delta
    const year = Math.floor(total / 12)
    const month = ((total % 12) + 12) % 12 + 1
    next = { ...state, year, month }
  } else {
    next = { ...state, year: state.year + delta }
  }
  if (state.selectedKey === null) return next
  const specs = specsForState(next)
  if (specs.some((s) => s.key === state.selectedKey)) return next
  let last = null
  for (let i = specs.length - 1; i >= 0; i--) {
    if (hasDataInRange(cal, specs[i].startDate, specs[i].endDate)) {
      last = specs[i]
      break
    }
  }
  return { ...next, selectedKey: last === null ? null : last.key }
}
function switchExpected(state, cal, granularity) {
  let anchor = latestDate(cal)
  if (state.selectedKey !== null) {
    const selected = specsForState(state).find((s) => s.key === state.selectedKey)
    if (selected !== undefined) {
      anchor = lastDataDayInRange(cal, selected.startDate, selected.endDate) ?? anchor
    }
  }
  if (anchor === null) return { ...state, granularity, selectedKey: null }
  return stateForDate(granularity, anchor)
}
function latestExpected(state, cal) {
  const latest = latestDate(cal)
  if (latest === null) return { ...state, selectedKey: null }
  return stateForDate(state.granularity, latest)
}

// ---------- 页面 DOM 读取（一次取回页内状态与全部块） ----------

const READ_PAGE = `(() => {
  const readBlock = (el) => ({
    key: el.dataset.key ?? null,
    date: el.dataset.date ?? null,
    tag: el.tagName,
    disabled: el.dataset.disabled ?? null,
    tier: el.dataset.tier ?? null,
    tierClasses: [...el.classList].filter((c) => c.startsWith('calendar-tier-')),
    selected: el.dataset.selected ?? null,
    isSelectedClass: el.classList.contains('is-selected'),
    today: el.dataset.today ?? null,
    isTodayClass: el.classList.contains('is-today'),
    txDot: el.querySelector('.calendar-dot') !== null,
    txAttr: el.dataset.transactions ?? null,
    tooltip: el.getAttribute('title'),
    label: el.querySelector('.calendar-block-label')?.textContent ?? '',
    amount: el.querySelector('.calendar-amount')?.textContent ?? null,
    amountClass: el.querySelector('.calendar-amount')?.className ?? '',
    hasAmountEl: el.querySelector('.calendar-amount') !== null,
    classes: [...el.classList]
  })
  const dayGrid = document.querySelector('.calendar-day-grid')
  const weekEl = document.querySelector('.calendar-week-sections')
  const monthEl = document.querySelector('.calendar-month-grid')
  const detailEl = document.querySelector('.calendar-detail')
  return {
    pageTitle: document.querySelector('.page h1')?.textContent?.trim() ?? null,
    errorBanner: document.querySelector('.page .banner-error')?.textContent?.trim() ?? null,
    pageEmpty: document.querySelector('.page > p.placeholder')?.textContent?.trim() ?? null,
    gran: [...document.querySelectorAll('.calendar-gran-btn')].map((b) => ({
      g: b.dataset.granularity ?? null,
      pressed: b.getAttribute('aria-pressed'),
      text: b.textContent.trim()
    })),
    title: document.querySelector('.calendar-title')?.textContent?.trim() ?? null,
    totalLabel: document.querySelector('.calendar-total-label')?.textContent?.trim() ?? null,
    totalValue: document.querySelector('.calendar-total-value')?.textContent?.trim() ?? null,
    totalClass: document.querySelector('.calendar-total-value')?.className ?? '',
    hasTotal: document.querySelector('.calendar-total') !== null,
    emptyText: document.querySelector('.calendar-empty')?.textContent?.trim() ?? null,
    prevBtn: document.querySelector('[data-action="prev"]') !== null,
    nextBtn: document.querySelector('[data-action="next"]') !== null,
    latestBtn: document.querySelector('[data-action="latest"]') !== null,
    prevDisabled: document.querySelector('[data-action="prev"]')?.disabled ?? null,
    nextDisabled: document.querySelector('[data-action="next"]')?.disabled ?? null,
    latestDisabled: document.querySelector('[data-action="latest"]')?.disabled ?? null,
    dayGrid: dayGrid ? {
      rows: Number(dayGrid.dataset.rows),
      weekdays: [...dayGrid.querySelectorAll('.calendar-weekday')].map((e) => e.textContent.trim()),
      pads: [...dayGrid.querySelectorAll('.calendar-cell-pad')].map((e) => ({
        tag: e.tagName,
        text: e.textContent.trim()
      })),
      cells: [...dayGrid.querySelectorAll('.calendar-cell:not(.calendar-cell-pad)')].map((el) => ({
        ...readBlock(el),
        date: el.dataset.date ?? null,
        dayLabel: el.querySelector('.calendar-block-label')?.textContent ?? '',
        text: el.textContent.trim()
      }))
    } : null,
    weekView: weekEl ? {
      weekCount: Number(weekEl.dataset.weekCount),
      sections: [...weekEl.querySelectorAll('.calendar-week-section')].map((s) => ({
        month: Number(s.dataset.month),
        title: s.querySelector('.calendar-week-month')?.textContent?.trim() ?? '',
        blocks: [...s.querySelectorAll('.calendar-week-block')].map(readBlock)
      }))
    } : null,
    monthView: monthEl ? {
      columns: getComputedStyle(monthEl).gridTemplateColumns.split(' ').filter((x) => x !== '').length,
      rows: new Set(
        [...monthEl.querySelectorAll('.calendar-month-block')].map((el) =>
          Math.round(el.getBoundingClientRect().top)
        )
      ).size,
      blocks: [...monthEl.querySelectorAll('.calendar-month-block')].map(readBlock)
    } : null,
    detail: detailEl ? {
      placeholder: detailEl.querySelector('.calendar-detail-empty')?.textContent?.trim() ?? null,
      title: detailEl.querySelector('.calendar-detail-title')?.textContent?.trim() ?? null,
      totalLabel: detailEl.querySelector('.calendar-detail-total-label')?.textContent?.trim() ?? null,
      total: detailEl.querySelector('.calendar-detail-total-value')?.textContent?.trim() ?? null,
      totalClass: detailEl.querySelector('.calendar-detail-total-value')?.className ?? '',
      nobase: detailEl.querySelector('.calendar-detail-nobase')?.textContent?.trim() ?? null,
      contributionsEmpty: detailEl.querySelector('.calendar-contributions-empty')?.textContent?.trim() ?? null,
      contributions: [...detailEl.querySelectorAll('.calendar-contribution-row')].map((tr) => ({
        code: tr.dataset.fundCode ?? null,
        name: tr.querySelector('.calendar-contribution-name')?.textContent?.trim() ?? '',
        codeText: tr.querySelector('.calendar-contribution-code')?.textContent?.trim() ?? '',
        amount: tr.querySelector('.calendar-contribution-amount')?.textContent?.trim() ?? '',
        amountClass: tr.querySelector('.calendar-contribution-amount')?.className ?? '',
        interactive: tr.querySelector('button, a, [role="button"]') !== null
      })),
      noTransactions: detailEl.querySelector('.calendar-no-transactions')?.textContent?.trim() ?? null,
      transactions: [...detailEl.querySelectorAll('.calendar-transaction-row')].map((tr) => ({
        id: Number(tr.dataset.txId),
        date: tr.dataset.date ?? null,
        tds: [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()),
        type: tr.querySelector('.tag')?.textContent?.trim() ?? null,
        interactive: tr.querySelector('button, a') !== null
      })),
      interactiveCount: detailEl.querySelectorAll('button, a, [role="button"]').length
    } : null
  }
})()`

// ---------- 断言比较（只产出日期 / 类别，不回显数值与名称） ----------

function compareBlock(dom, exp, selectedKey, where) {
  const problems = []
  if (dom.key !== exp.key) problems.push(`${where} key 不一致`)
  if (dom.date !== exp.startDate) problems.push(`${where} 日期不一致`)
  if (exp.detail === null) {
    if (dom.tag !== 'DIV') problems.push(`${where} 无数据块不应为按钮`)
    if (dom.disabled !== 'true') problems.push(`${where} 无数据块缺 disabled`)
    if (dom.hasAmountEl) problems.push(`${where} 无数据块不应有金额`)
    if (dom.label !== exp.label) problems.push(`${where} 标签不一致`)
    if (dom.tooltip !== exp.tooltip) problems.push(`${where} tooltip 不一致`)
    if (dom.txDot) problems.push(`${where} 无数据块不应有圆点`)
    if (dom.tierClasses.length > 0) problems.push(`${where} 无数据块不应有底色类`)
    if (dom.isSelectedClass) problems.push(`${where} 无数据块不应选中`)
  } else {
    if (dom.tag !== 'BUTTON') problems.push(`${where} 数据块应为按钮`)
    if (dom.disabled !== null) problems.push(`${where} 数据块不应 disabled`)
    if (dom.label !== exp.label) problems.push(`${where} 标签不一致`)
    if (dom.amount !== exp.profitText) problems.push(`${where} 金额文本不一致`)
    if (!amountHasColor(dom.amountClass, expectedColor(exp.profit))) {
      problems.push(`${where} 金额着色类不一致`)
    }
    const wantTier = expectedTierClass(exp)
    if (wantTier === null) {
      if (dom.tierClasses.length > 0) problems.push(`${where} 不应有底色类`)
      if (dom.tier !== '0') problems.push(`${where} tier 属性应为 0`)
    } else {
      if (dom.tierClasses.length !== 1 || dom.tierClasses[0] !== wantTier) {
        problems.push(`${where} 底色档位类不一致`)
      }
      if (dom.tier !== String(exp.tier)) problems.push(`${where} tier 属性不一致`)
    }
    if (dom.tooltip !== exp.tooltip) problems.push(`${where} tooltip 不一致`)
    if (dom.txDot !== exp.hasTransactions) problems.push(`${where} 流水圆点不一致`)
    if (dom.txAttr !== String(exp.hasTransactions)) problems.push(`${where} 流水标记属性不一致`)
    if (dom.isSelectedClass !== (exp.key === selectedKey)) {
      problems.push(`${where} 选中类不一致`)
    }
    if (dom.selected !== (exp.key === selectedKey ? 'true' : 'false')) {
      problems.push(`${where} 选中属性不一致`)
    }
  }
  if (dom.isTodayClass !== exp.isToday) problems.push(`${where} 今日描边类不一致`)
  if (dom.today !== (exp.isToday ? 'true' : 'false')) problems.push(`${where} 今日描边属性不一致`)
  return problems
}

function compareDayView(dom, expected, selectedKey, where) {
  const problems = []
  if (dom.dayGrid === null) return [`${where} 月历缺失`]
  const grid = dom.dayGrid
  if (grid.rows !== expected.rows) problems.push(`${where} 行数不一致`)
  if (grid.rows < 5 || grid.rows > 6) problems.push(`${where} 行数不在 5–6`)
  const wantWeekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
  if (JSON.stringify(grid.weekdays) !== JSON.stringify(wantWeekdays)) {
    problems.push(`${where} 列头不是周一→周日`)
  }
  if (grid.pads.length !== expected.pads) {
    problems.push(`${where} 补位格数量不一致（DOM ${grid.pads.length} / 期望 ${expected.pads}）`)
  }
  if (grid.pads.some((p) => p.tag !== 'DIV' || p.text !== '')) {
    problems.push(`${where} 补位格应留空且非按钮`)
  }
  if (grid.cells.length !== expected.cells.length) {
    problems.push(`${where} 月内格数量不一致（DOM ${grid.cells.length} / 期望 ${expected.cells.length}）`)
  }
  const domByDate = new Map(grid.cells.map((c) => [c.date, c]))
  for (const expCell of expected.cells) {
    const c = domByDate.get(expCell.date)
    if (c === undefined) {
      problems.push(`${where} 缺少格 ${expCell.date}`)
      continue
    }
    if (c.dayLabel !== String(expCell.day)) problems.push(`${where} ${expCell.date} 日期数字不一致`)
    if (expCell.block === null) {
      if (c.tag !== 'DIV') problems.push(`${where} ${expCell.date} 非数据日不应为按钮`)
      if (c.disabled !== 'true') problems.push(`${where} ${expCell.date} 非数据日缺 disabled`)
      if (c.hasAmountEl) problems.push(`${where} ${expCell.date} 非数据日不应有金额`)
      if (c.tierClasses.length > 0) problems.push(`${where} ${expCell.date} 非数据日不应有底色类`)
      if (c.isSelectedClass) problems.push(`${where} ${expCell.date} 非数据日不应选中`)
      if (c.txDot) problems.push(`${where} ${expCell.date} 非数据日不应有圆点`)
      if (c.isTodayClass !== expCell.isToday) problems.push(`${where} ${expCell.date} 今日描边类不一致`)
      if (c.today !== (expCell.isToday ? 'true' : 'false')) {
        problems.push(`${where} ${expCell.date} 今日描边属性不一致`)
      }
    } else {
      problems.push(...compareBlock(c, expCell.block, selectedKey, `${where} ${expCell.date}`))
    }
  }
  return problems
}

function compareWeekView(dom, expected, selectedKey, where) {
  const problems = []
  if (dom.weekView === null) return [`${where} 周视图缺失`]
  const view = dom.weekView
  if (view.weekCount !== expected.blocks.length) {
    problems.push(`${where} 周块总数属性不一致（DOM ${view.weekCount} / 期望 ${expected.blocks.length}）`)
  }
  if (view.sections.length !== 12) problems.push(`${where} 月份分区数量不是 12`)
  for (let i = 0; i < Math.min(view.sections.length, 12); i++) {
    if (view.sections[i].month !== i + 1 || view.sections[i].title !== `${i + 1}月`) {
      problems.push(`${where} 分区 ${i + 1} 标题/顺序不一致`)
      break
    }
  }
  const domBlocks = view.sections.flatMap((s) => s.blocks)
  const expBlocks = expected.sections.flatMap((s) => s.blocks)
  if (domBlocks.length !== expBlocks.length) {
    problems.push(`${where} 周块数量不一致（DOM ${domBlocks.length} / 期望 ${expBlocks.length}）`)
  }
  for (let i = 0; i < Math.min(domBlocks.length, expBlocks.length); i++) {
    problems.push(...compareBlock(domBlocks[i], expBlocks[i], selectedKey, `${where} 第${i + 1}块`))
  }
  return problems
}

function compareMonthView(dom, expected, selectedKey, where) {
  const problems = []
  if (dom.monthView === null) return [`${where} 月视图缺失`]
  const view = dom.monthView
  if (view.columns !== 4) problems.push(`${where} 月块网格列数不是 4`)
  if (view.rows !== 3) problems.push(`${where} 月块网格行数不是 3`)
  if (view.blocks.length !== 12) {
    problems.push(`${where} 月块数量不一致（DOM ${view.blocks.length}）`)
  }
  if (view.blocks.length !== expected.blocks.length) {
    problems.push(`${where} 月块数量与期望不一致（期望 ${expected.blocks.length}）`)
  }
  for (let i = 0; i < Math.min(view.blocks.length, expected.blocks.length); i++) {
    problems.push(...compareBlock(view.blocks[i], expected.blocks[i], selectedKey, `${where} 第${i + 1}月`))
  }
  return problems
}

function parseDisplayAmount(text) {
  const t = (text ?? '').trim()
  if (t === '' || t === '—') return null
  const n = Number(t.replace(/,/g, '').replace(/^\+/, ''))
  return Number.isFinite(n) ? n : null
}

function compareDetail(dom, cal, expectedBlock, where) {
  const problems = []
  if (dom.detail === null) return [`${where} 明细区缺失`]
  const d = dom.detail
  if (d.interactiveCount !== 0) problems.push(`${where} 明细含可交互元素`)
  if (expectedBlock === null) {
    if (d.placeholder === null || !d.placeholder.includes('点击')) {
      problems.push(`${where} 无选中时缺少占位提示`)
    }
    if (d.title !== null || d.total !== null) problems.push(`${where} 无选中时不应显示明细`)
    return problems
  }
  const expDetail = expectedBlock.detail
  if (expDetail === null) return [`${where} 期望块无明细`]
  if (d.placeholder !== null) problems.push(`${where} 有选中时不应显示占位提示`)
  if (d.title !== expectedBlock.rangeText) problems.push(`${where} 明细标题不一致`)
  if (d.totalLabel !== '期间总收益') problems.push(`${where} 明细总额标签不一致`)
  if (d.total !== formatSignedMoney(expDetail.profit)) problems.push(`${where} 明细总额不一致`)
  if (!amountHasColor(d.totalClass, expectedColor(expDetail.profit))) {
    problems.push(`${where} 明细总额着色类不一致`)
  }

  if (expDetail.profit === null) {
    if (d.nobase !== '无基准') problems.push(`${where} 首日缺「无基准」占位`)
    if (d.contributions.length !== 0) problems.push(`${where} 首日不应列基金贡献`)
  } else {
    if (d.nobase !== null) problems.push(`${where} 非首日不应显示「无基准」`)
    const expectedContrib = expDetail.fundProfits
      .filter((f) => f.profit !== 0)
      .sort(
        (a, b) =>
          Math.abs(b.profit) - Math.abs(a.profit) ||
          (a.fundCode < b.fundCode ? -1 : a.fundCode > b.fundCode ? 1 : 0)
      )
    if (d.contributions.length !== expectedContrib.length) {
      problems.push(`${where} 基金贡献行数不一致（DOM ${d.contributions.length} / 期望 ${expectedContrib.length}）`)
    }
    const zeroCodes = new Set(
      expDetail.fundProfits.filter((f) => f.profit === 0).map((f) => f.fundCode)
    )
    if (d.contributions.some((r) => zeroCodes.has(r.code))) {
      problems.push(`${where} 0 贡献基金不应列出`)
    }
    let sumShown = 0
    for (let i = 0; i < Math.min(d.contributions.length, expectedContrib.length); i++) {
      const row = d.contributions[i]
      const exp = expectedContrib[i]
      if (row.code !== exp.fundCode) problems.push(`${where} 第${i + 1}行基金代码/排序不一致`)
      if (row.codeText !== exp.fundCode) problems.push(`${where} 第${i + 1}行代码文本不一致`)
      if (row.name !== exp.name) problems.push(`${where} 第${i + 1}行基金名称不一致`)
      if (row.amount !== formatSignedMoney(exp.profit)) {
        problems.push(`${where} 第${i + 1}行贡献金额不一致`)
      }
      if (!amountHasColor(row.amountClass, expectedColor(exp.profit))) {
        problems.push(`${where} 第${i + 1}行贡献着色类不一致`)
      }
      if (row.interactive) problems.push(`${where} 第${i + 1}行基金行不应可交互`)
      const v = parseDisplayAmount(row.amount)
      if (v !== null) sumShown += v
    }
    if (d.contributions.length === expectedContrib.length) {
      const totalShown = parseDisplayAmount(d.total)
      const tolerance = 0.005 * d.contributions.length + 0.005 + 1e-6
      if (totalShown === null || Math.abs(sumShown - totalShown) > tolerance) {
        problems.push(`${where} Σ基金贡献与期间总收益不一致`)
      }
    }
  }

  const expTxs = expDetail.transactions
  if (expTxs.length === 0) {
    if (d.noTransactions !== '期间无流水') problems.push(`${where} 无流水时缺「期间无流水」`)
    if (d.transactions.length !== 0) problems.push(`${where} 无流水时不应有流水行`)
  } else {
    if (d.noTransactions !== null) problems.push(`${where} 有流水时不应显示「期间无流水」`)
    if (d.transactions.length !== expTxs.length) {
      problems.push(`${where} 期间流水行数不一致（DOM ${d.transactions.length} / 期望 ${expTxs.length}）`)
    }
    for (let i = 0; i < Math.min(d.transactions.length, expTxs.length); i++) {
      const row = d.transactions[i]
      const exp = expTxs[i]
      if (row.id !== exp.id) problems.push(`${where} 第${i + 1}笔流水 id/次序不一致`)
      if (row.date !== exp.date) problems.push(`${where} 第${i + 1}笔流水日期不一致`)
      if (row.tds[0] !== exp.date) problems.push(`${where} 第${i + 1}笔流水日期列不一致`)
      if (row.tds[1] !== `${exp.fundName} ${exp.fundCode}`) {
        problems.push(`${where} 第${i + 1}笔流水基金列不一致`)
      }
      if (row.tds[2] !== exp.type || row.type !== exp.type) {
        problems.push(`${where} 第${i + 1}笔流水类型不一致`)
      }
      if (row.tds[3] !== formatMoney(exp.amount)) {
        problems.push(`${where} 第${i + 1}笔流水金额列不一致`)
      }
      if (row.interactive) problems.push(`${where} 第${i + 1}笔流水行不应可交互`)
    }
    for (let i = 1; i < d.transactions.length; i++) {
      const a = d.transactions[i - 1]
      const b = d.transactions[i]
      if (a.date > b.date || (a.date === b.date && a.id > b.id)) {
        problems.push(`${where} 流水未按 date,id 升序`)
        break
      }
    }
  }
  return problems
}

async function assertState(evalJs, cal, state, today, label) {
  const dom = await evalJs(READ_PAGE)
  const expectedView = expectedViewFor(cal, state, today)
  const problems = []

  if (dom.pageTitle !== '收益日历') problems.push('页面标题不是「收益日历」')
  if (dom.errorBanner !== null) problems.push('页面出现错误横幅')
  if (dom.pageEmpty !== null) problems.push('有数据时不应显示页面级空态')

  const granKeys = dom.gran.map((g) => g.g).join(',')
  if (granKeys !== 'day,week,month') problems.push('粒度切换按钮不是 日/周/月')
  const pressed = dom.gran.filter((g) => g.pressed === 'true').map((g) => g.g)
  if (pressed.length !== 1 || pressed[0] !== state.granularity) {
    problems.push(`当前粒度不是 ${state.granularity}`)
  }
  if (!dom.prevBtn || !dom.nextBtn || !dom.latestBtn) problems.push('翻页/回到最新控件缺失')
  if (dom.prevDisabled || dom.nextDisabled || dom.latestDisabled) {
    problems.push('翻页/回到最新控件应始终可用')
  }

  if (dom.title !== expectedView.title) problems.push(`标题不一致（期望 ${expectedView.title}）`)
  if (!expectedView.hasData) {
    if (dom.emptyText !== '该周期暂无净值数据') problems.push('缺少「该周期暂无净值数据」空态')
    if (dom.hasTotal) problems.push('空周期不应显示合计数字')
    if (dom.dayGrid !== null || dom.weekView !== null || dom.monthView !== null) {
      problems.push('空周期不应渲染日历网格')
    }
  } else {
    if (dom.emptyText !== null) problems.push('有数据周期不应显示空态')
    if (!dom.hasTotal) problems.push('缺少周期合计')
    if (dom.totalLabel !== expectedView.totalLabel) problems.push('合计标签不一致')
    if (dom.totalValue !== formatSignedMoney(expectedView.total)) problems.push('合计金额不一致')
    if (!amountHasColor(dom.totalClass, expectedColor(expectedView.total))) {
      problems.push('合计着色类不一致')
    }
    if (state.granularity === 'day') {
      problems.push(...compareDayView(dom, expectedView, state.selectedKey, '日视图'))
    } else if (state.granularity === 'week') {
      problems.push(...compareWeekView(dom, expectedView, state.selectedKey, '周视图'))
    } else {
      problems.push(...compareMonthView(dom, expectedView, state.selectedKey, '月视图'))
    }
  }

  let selectedKeys = []
  if (state.granularity === 'day' && dom.dayGrid !== null) {
    selectedKeys = dom.dayGrid.cells.filter((c) => c.isSelectedClass).map((c) => c.key)
  } else if (state.granularity === 'week' && dom.weekView !== null) {
    selectedKeys = dom.weekView.sections
      .flatMap((s) => s.blocks)
      .filter((b) => b.isSelectedClass)
      .map((b) => b.key)
  } else if (state.granularity === 'month' && dom.monthView !== null) {
    selectedKeys = dom.monthView.blocks.filter((b) => b.isSelectedClass).map((b) => b.key)
  }
  const wantSelected = state.selectedKey === null ? [] : [state.selectedKey]
  if (JSON.stringify(selectedKeys) !== JSON.stringify(wantSelected)) {
    problems.push(`选中块不一致（DOM ${selectedKeys.length} 个 / 期望 ${wantSelected.length} 个）`)
  }

  const expBlock = expectedView.hasData
    ? expectedSelectedBlock(expectedView, state.selectedKey)
    : null
  problems.push(...compareDetail(dom, cal, expBlock, '明细区'))

  const detailLabel = expBlock === null ? '无选中占位' : `选中 ${expBlock.key}`
  check(problems.length === 0, `${label}（${detailLabel}）`, problems.slice(0, 4).join('; '))
  return dom
}

// ---------- 主流程 ----------

let ws = null
let electron = null
let profileDir = null
let dbPath = null

const build = spawnSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })
if (build.status !== 0) {
  console.error('构建失败')
  process.exit(1)
}

const realDbDir = join(homedir(), 'Library/Application Support/porti')
if (!existsSync(join(realDbDir, 'porti.db'))) {
  console.log('SKIP: 未找到真实数据库，无法用库副本独立重算验证收益日历。')
  process.exit(0)
}
profileDir = mkdtempSync(join(tmpdir(), 'porti-calendar-check-'))
dbPath = join(profileDir, 'porti.db')
for (const name of ['porti.db', 'porti.db-wal', 'porti.db-shm']) {
  const src = join(realDbDir, name)
  if (existsSync(src)) cpSync(src, join(profileDir, name))
}

function cleanup() {
  try {
    ws?.close()
  } catch {}
  try {
    electron?.kill('SIGTERM')
  } catch {}
  if (profileDir !== null) {
    const dir = profileDir
    if (electron !== null) electron.once('exit', () => rmSync(dir, { recursive: true, force: true }))
    else rmSync(dir, { recursive: true, force: true })
  }
}

/** sqlite3 直读（重试以避开应用写库瞬间的锁；-cmd '.timeout' 避免 PRAGMA 回显污染行） */
function sqliteRows(sql) {
  let lastErr = ''
  for (let attempt = 0; attempt < 5; attempt++) {
    const q = spawnSync('sqlite3', ['-cmd', '.timeout 5000', dbPath, sql])
    if (q.status === 0) return q.stdout.toString().split('\n').filter((line) => line !== '')
    lastErr = q.stderr?.toString().trim() || '未知错误'
    spawnSync('sleep', ['0.3'])
  }
  throw new Error(lastErr)
}
function sqliteExec(sql) {
  const q = spawnSync('sqlite3', ['-cmd', '.timeout 5000', dbPath, sql])
  if (q.status !== 0) throw new Error(q.stderr?.toString().trim() || '未知错误')
}

function readDb() {
  const funds = sqliteRows('SELECT code, name FROM funds ORDER BY code').map((line) => {
    const [code, name] = line.split('|')
    return { code, name }
  })
  const txs = sqliteRows(
    'SELECT id, date, type, fund_code, amount, shares FROM transactions ORDER BY date, id'
  ).map((line) => {
    const [id, date, type, fundCode, amount, shares] = line.split('|')
    return {
      id: Number(id),
      date,
      type,
      fundCode,
      amount: Number(amount),
      shares: shares === undefined || shares === '' ? null : Number(shares)
    }
  })
  const navs = sqliteRows('SELECT fund_code, date, nav FROM nav_history').map((line) => {
    const [fundCode, date, nav] = line.split('|')
    return { fundCode, date, nav: Number(nav) }
  })
  return { funds, txs, navs }
}

// ---- 启动 Electron（剔除 ELECTRON_RUN_AS_NODE，防退化为纯 Node） ----
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
electron = spawn(
  ELECTRON_BIN,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profileDir}`,
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    ROOT
  ],
  { stdio: 'ignore', env }
)

const waitFor = async (fn, ms, step = 250) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const v = await Promise.resolve().then(() => fn()).catch(() => null)
    if (v) return v
    await new Promise((r) => setTimeout(r, step))
  }
  return null
}

const pageTarget = await waitFor(
  () =>
    fetch(`${CDP}/json/list`)
      .then((r) => r.json())
      .then((ts) => ts.find((t) => t.type === 'page' && t.url.includes('index.html')))
      .catch(() => null),
  20000
)
if (!pageTarget) {
  console.error('RED: Electron 启动超时，未发现页面 target')
  cleanup()
  process.exit(1)
}

ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
const pending = new Map()
const logs = []
const exceptions = []
const consoleErrors = []
let msgId = 0
function send(method, params = {}) {
  const id = ++msgId
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`CDP 超时: ${method}`))
    }, 15000)
  })
}
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id !== undefined && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? reject(new Error(m.error.message)) : resolve(m.result)
    return
  }
  if (m.method === 'Runtime.exceptionThrown') {
    exceptions.push(m.params.exceptionDetails?.exception?.description ?? 'unknown')
  } else if (m.method === 'Runtime.consoleAPICalled') {
    const text =
      m.params.args?.map((a) => a.value ?? a.description ?? '').join(' ') ?? ''
    logs.push(text.slice(0, 300))
    if (m.params.type === 'error') consoleErrors.push(text.slice(0, 300))
  }
}
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = rej
})
await send('Runtime.enable')
await send('Page.enable')
await send('Page.reload', { ignoreCache: true })
await sleep(1500)

const evalJs = async (expression) => {
  const { result } = await send('Runtime.evaluate', { expression, returnByValue: true })
  return result.value
}
const evalAsync = async (expression) => {
  const { result } = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  })
  return result.value
}

// 等启动自动抓取净值结束（它会写库）：之后再取库快照并注入夹具，保证 DOM 与快照同一份数据
const fetchSettled = await waitFor(async () => {
  const status = await evalAsync('window.api.navFetchStatus()')
  return status && status.state !== 'running' && status.state !== 'idle' ? status : null
}, 30000, 500)
if (fetchSettled === null) console.log('提示：启动自动抓取净值未在 30s 内结束，按当前库继续')

// ---- 先按真实库判断是否有可断言的数据日（无数据按约定 SKIP） ----
let realCal
try {
  const real = readDb()
  realCal = computeCalendar(real.funds, real.txs, real.navs)
} catch (e) {
  console.error(`RED: 读取库副本失败：${e.message}`)
  cleanup()
  process.exit(1)
}
if (realCal.days.length === 0) {
  console.log('SKIP: 库中无数据日（无净值记录或无持仓/流水），无法断言收益日历。')
  cleanup()
  process.exit(0)
}

// ---- 向临时库副本注入合成历史夹具（远早于真实数据，仅写副本） ----
const realDbRows = readDb()
const realDates = realDbRows.navs
  .map((p) => p.date)
  .concat(realDbRows.txs.map((t) => t.date))
  .sort()
const synthYear = Number(realDates[0].slice(0, 4)) - 1
const synthD = (day) => `${synthYear}-06-${pad2(day)}`
const SYNTH = {
  first: synthD(3),
  up: synthD(4),
  down: synthD(5),
  zero: synthD(6),
  gap: synthD(7),
  weekend: synthD(8),
  gap2: synthD(9),
  gap3: synthD(10),
  nav11: synthD(11),
  nav12: synthD(12),
  nav13: synthD(13),
  last: synthD(14)
}
try {
  sqliteExec(`
    DELETE FROM nav_history WHERE fund_code = '${SYNTH_CODE}';
    DELETE FROM transactions WHERE fund_code = '${SYNTH_CODE}';
    DELETE FROM funds WHERE code = '${SYNTH_CODE}';
    INSERT INTO funds (code, name, fund_type, ledger_category, product_form, equity_ratio, equity_ratio_source, equity_ratio_as_of, created_at)
    VALUES ('${SYNTH_CODE}', '${SYNTH_NAME}', '一级债基', '债', '纯债', 0, 'manual', NULL, '${synthD(1)}');
    INSERT INTO transactions (date, type, fund_code, amount, shares, nav, fee, note, created_at, updated_at) VALUES
      ('${SYNTH.first}', '买入', '${SYNTH_CODE}', 10000, 10000, 1, 0, NULL, '${SYNTH.first}', '${SYNTH.first}'),
      ('${SYNTH.down}', '分红现金', '${SYNTH_CODE}', 300, NULL, NULL, 0, NULL, '${SYNTH.down}', '${SYNTH.down}'),
      ('${SYNTH.down}', '分红现金', '${SYNTH_CODE}', 200, NULL, NULL, 0, NULL, '${SYNTH.down}', '${SYNTH.down}'),
      ('${SYNTH.weekend}', '分红现金', '${SYNTH_CODE}', 100, NULL, NULL, 0, NULL, '${SYNTH.weekend}', '${SYNTH.weekend}');
    INSERT INTO nav_history (fund_code, date, nav, source) VALUES
      ('${SYNTH_CODE}', '${SYNTH.first}', 1.0, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.up}', 2.2, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.down}', 1.0, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.zero}', 1.0, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.nav11}', 1.42, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.nav12}', 2.2, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.nav13}', 1.9, 'manual'),
      ('${SYNTH_CODE}', '${SYNTH.last}', 2.0, 'manual');
  `)
} catch (e) {
  console.error(`RED: 注入合成历史夹具失败：${e.message}`)
  cleanup()
  process.exit(1)
}

let cal
try {
  const db = readDb()
  cal = computeCalendar(db.funds, db.txs, db.navs)
} catch (e) {
  console.error(`RED: 注入后读取库副本失败：${e.message}`)
  cleanup()
  process.exit(1)
}
const today = todayStringNode()
console.log(
  `库内独立重算：数据日 ${cal.days.length} 个（含合成夹具 ${synthYear}-06）；今天 ${today}`
)
const fixtureOk =
  cal.days.some((d) => d.date === SYNTH.first) &&
  cal.days.some((d) => d.date === SYNTH.up) &&
  cal.days.some((d) => d.date === SYNTH.down) &&
  cal.days.some((d) => d.date === SYNTH.weekend) &&
  !cal.days.some((d) => d.date === SYNTH.gap)
if (!fixtureOk) {
  console.error('RED: 合成夹具未按预期形成数据日，无法继续断言')
  cleanup()
  process.exit(1)
}

const synthDay = (date) => cal.days.find((d) => d.date === date)
if (
  synthDay(SYNTH.first).profit !== null ||
  Math.abs(synthDay(SYNTH.up).profit) < 10000 ||
  Math.abs(synthDay(SYNTH.down).profit) < 10000 ||
  synthDay(SYNTH.zero).profit !== 0
) {
  console.error('RED: 合成夹具的收益口径与设计不符（首日无基准 / ±1 万 / 零值）')
  cleanup()
  process.exit(1)
}

// 刷新页面：确保 DOM 反映夹具注入后的库快照
await send('Page.reload', { ignoreCache: true })
await waitFor(() => evalJs(`document.querySelectorAll('.nav-item').length > 0`), 20000, 250)

const clickSelector = async (selector, label) => {
  const ok = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    el.click()
    return true
  })()`)
  if (!ok) check(false, `${label}：未找到可点击元素`)
  await sleep(35)
  return ok
}
const clickBlock = (key, label) => clickSelector(`[data-key="${key}"]`, label)
const clickGran = (g) => clickSelector(`.calendar-gran-btn[data-granularity="${g}"]`, `切换粒度 ${g}`)
const clickAction = (action) => clickSelector(`[data-action="${action}"]`, `点击 ${action}`)

// ---- 1. 侧栏、入口与默认状态 ----
const navLabels = await evalJs(
  `[...document.querySelectorAll('.nav-item')].map((b) => b.textContent.trim())`
)
const statsIdx = navLabels.indexOf('收益统计')
const calIdx = navLabels.indexOf('收益日历')
const analysisIdx = navLabels.indexOf('分析')
check(calIdx !== -1, '侧边栏存在「收益日历」导航项', `导航项数 ${navLabels.length}`)
check(
  statsIdx !== -1 && analysisIdx !== -1 && statsIdx < calIdx && calIdx < analysisIdx,
  '「收益日历」位于「收益统计」之后、「分析」之前',
  `位置 收益统计=${statsIdx} / 收益日历=${calIdx} / 分析=${analysisIdx}`
)

await evalJs(`(() => {
  const btn = [...document.querySelectorAll('.nav-item')].find((b) => b.textContent.trim() === '收益日历')
  if (btn) btn.click()
})()`)
const rendered = await waitFor(
  () =>
    evalJs(
      `document.querySelector('.calendar-day-grid') !== null || document.querySelector('.calendar-empty') !== null`
    ),
  10000,
  250
)
if (!rendered) {
  console.error('RED: 点击「收益日历」后未渲染日历视图或空态')
  cleanup()
  process.exit(1)
}

const initial = initialExpected(cal, today)
let state = initial
const latest = latestDate(cal)
check(
  state.granularity === 'day' && state.selectedKey === `day:${latest}`,
  '默认定位到含最新数据日的月份',
  `最新数据日 ${latest}`
)
const initialDom = await assertState(evalJs, cal, state, today, '默认进入：日粒度、最新数据月、选中最新数据日')
const shot = await send('Page.captureScreenshot', { format: 'png' })
const shotPath = join(tmpdir(), 'porti-profit-calendar-check.png')
writeFileSync(shotPath, Buffer.from(shot.data, 'base64'))
if (initialDom.dayGrid !== null) {
  check(
    initialDom.dayGrid.rows >= 5 && initialDom.dayGrid.rows <= 6,
    '月历 5–6 行',
    `行数 ${initialDom.dayGrid.rows}`
  )
  check(
    initialDom.dayGrid.weekdays.join(',') === '周一,周二,周三,周四,周五,周六,周日',
    '月历列头为周一→周日'
  )
  check(
    initialDom.dayGrid.pads.every((p) => p.tag === 'DIV' && p.text === ''),
    '月历首尾补位格留空且不可点'
  )
}

// ---- 2. 点击选中 / 再点取消 / 非数据格不可点 / 明细内容 ----
const initialView = expectedViewFor(cal, state, today)
const monthBlocks = initialView.blocks
const otherBlock = monthBlocks[0]
const latestBlock = monthBlocks[monthBlocks.length - 1]

state = clickExpected(state, cal, otherBlock.key)
await clickBlock(otherBlock.key, '点击月内有数据块')
await assertState(evalJs, cal, state, today, '点击有数据块选中并显示对应明细')

if (otherBlock.key !== latestBlock.key) {
  state = clickExpected(state, cal, latestBlock.key)
  await clickBlock(latestBlock.key, '点击最新数据日块')
  await assertState(evalJs, cal, state, today, '点击另一块切换选中与明细')
} else {
  console.log('  提示：该月只有一个数据日，跳过切换选中块检查')
}

const blockAgainKey = state.selectedKey
state = clickExpected(state, cal, blockAgainKey)
await clickBlock(blockAgainKey, '再点同一块取消选中')
const cancelledDom = await assertState(evalJs, cal, state, today, '再次点击同一块取消选中并显示占位')
check(
  cancelledDom.detail?.placeholder?.includes('点击') === true,
  '取消选中后明细区显示占位提示'
)

// 非数据日与补位格点击无变化
const emptyCellDate = initialView.cells.find((c) => c.block === null)?.date ?? null
if (emptyCellDate !== null) {
  const clickedEmpty = await evalJs(`(() => {
    const el = document.querySelector('.calendar-cell-empty[data-date="${emptyCellDate}"]')
    if (!el) return false
    el.click()
    return true
  })()`)
  await sleep(35)
  if (clickedEmpty) {
    await assertState(evalJs, cal, state, today, '点击非数据日不改变选中态')
  }
  const padCount = initialView.pads
  if (padCount > 0) {
    await evalJs(`(() => { const el = document.querySelector('.calendar-cell-pad'); if (el) el.click() })()`)
    await sleep(35)
    await assertState(evalJs, cal, state, today, '点击补位格不改变选中态')
  }
}

// 重新选中一个块，供翻页规则使用（选中块必在当前月）
state = clickExpected(state, cal, latestBlock.key)
await clickBlock(latestBlock.key, '选中最新数据日块')
await assertState(evalJs, cal, state, today, '选中最新数据日块（明细含贡献与流水核对）')

// 明细里 0 贡献不列、贡献降序：由 compareDetail 逐项核对；此处显式确认一条明细非空
const detailDom = await evalJs(READ_PAGE)
const latestExpectedBlock = expectedSelectedBlock(initialView, state.selectedKey)
const latestDetail = latestExpectedBlock?.detail
if (latestDetail !== null && latestDetail !== undefined) {
  const zeroCount = latestDetail.fundProfits.filter((f) => f.profit === 0).length
  const nonZeroCount = latestDetail.fundProfits.length - zeroCount
  check(
    detailDom.detail.contributions.length === nonZeroCount,
    '明细基金贡献行数 = 非 0 贡献基金数',
    `非 0 ${nonZeroCount} 只 / 0 贡献 ${zeroCount} 只`
  )
}

// ---- 3. 日视图翻页选中规则、空周期与「回到最新」 ----
const prevExpected = turnExpected(state, cal, -1)
await clickAction('prev')
state = prevExpected
const prevWhere = `日视图翻到上一月（${state.year}年${state.month}月）`
const prevDom = await assertState(evalJs, cal, state, today, prevWhere)
if (state.selectedKey === null) {
  check(prevDom.emptyText === '该周期暂无净值数据', '翻到无数据月显示「该周期暂无净值数据」空态')
  check(
    prevDom.prevBtn && prevDom.nextBtn && prevDom.latestBtn && !prevDom.prevDisabled && !prevDom.nextDisabled,
    '空周期下翻页与「回到最新」仍可用'
  )
} else {
  check(prevDom.emptyText === null, '翻到有数据月不显示空态')
}

const backExpected = turnExpected(state, cal, 1)
await clickAction('next')
state = backExpected
await assertState(evalJs, cal, state, today, '日视图翻回下一月（选中规则：无选中保持 / 有选中取最后有数据块）')

const latestDayState = latestExpected(state, cal)
await clickAction('latest')
state = latestDayState
await assertState(evalJs, cal, state, today, '日视图「回到最新」恢复最新数据日')

// ---- 4. 今日描边（日视图定位到今天所在月） ----
{
  const tp = parseDateParts(today)
  const delta = tp.year * 12 + tp.month - (state.year * 12 + state.month)
  const dir = delta > 0 ? 1 : -1
  for (let i = 0; i < Math.abs(delta); i++) {
    await clickAction(dir === 1 ? 'next' : 'prev')
    state = turnExpected(state, cal, dir)
  }
  const todayExpectedView = expectedViewFor(cal, state, today)
  await assertState(evalJs, cal, state, today, `日视图定位到「今天」所在月（${tp.year}年${tp.month}月）`)
  if (todayExpectedView.hasData) {
    const todayDom = await evalJs(READ_PAGE)
    const cell = todayDom.dayGrid.cells.find((c) => c.date === today)
    const isDataDay = cal.days.some((d) => d.date === today)
    check(
      cell !== undefined && cell.isTodayClass && cell.today === 'true',
      '今日描边：今天所在日格带 is-today',
      cell === undefined ? `未找到 ${today} 的格` : ''
    )
    if (cell !== undefined) {
      check(
        cell.tag === (isDataDay ? 'BUTTON' : 'DIV'),
        '今日描边：今天格是否可点与是否为数据日一致',
        `tag=${cell.tag}`
      )
      const todayCount = todayDom.dayGrid.cells.filter(
        (c) => c.isTodayClass || c.today === 'true'
      ).length
      check(todayCount === 1, '今日描边：月历中恰好一格标为今天', `count=${todayCount}`)
    }
  } else {
    console.log('  提示：今天所在月无数据日（日视图为空态），今日描边改在月视图验证')
    await clickGran('month')
    state = switchExpected(state, cal, 'month')
    const dy = tp.year - state.year
    const ydir = dy > 0 ? 1 : -1
    for (let i = 0; i < Math.abs(dy); i++) {
      await clickAction(ydir === 1 ? 'next' : 'prev')
      state = turnExpected(state, cal, ydir)
    }
    await assertState(evalJs, cal, state, today, `月视图定位到今天所在年（${tp.year}年）`)
    const yView = expectedViewFor(cal, state, today)
    if (yView.hasData) {
      const yDom = await evalJs(READ_PAGE)
      const key = `month:${tp.year}-${pad2(tp.month)}`
      const block = yDom.monthView.blocks.find((b) => b.key === key)
      check(
        block !== undefined && block.isTodayClass && block.today === 'true',
        '今日描边：月视图中今天所在月块带 is-today'
      )
    } else {
      console.log('  提示：今天所在自然年无数据日，无法验证今日描边')
    }
  }
  // 恢复：回到最新 + 日粒度（= 默认初始状态）
  await clickAction('latest')
  state = latestExpected(state, cal)
  if (state.granularity !== 'day') {
    await clickGran('day')
    state = switchExpected(state, cal, 'day')
  }
  await assertState(evalJs, cal, state, today, '今日检查后回到最新（日粒度、最新数据日）')
  state = initialExpected(cal, today)
}

// ---- 5. 翻到合成夹具月（日视图，确定性覆盖 4 档底色 / 首日 / 0 / 缩略 / 圆点） ----
{
  const targetYear = synthYear
  const targetMonth = 6
  const delta = state.year * 12 + state.month - (targetYear * 12 + targetMonth)
  const dir = delta > 0 ? -1 : 1
  for (let i = 0; i < Math.abs(delta); i++) {
    await clickAction(dir === -1 ? 'prev' : 'next')
    state = turnExpected(state, cal, dir)
  }
  check(
    state.year === targetYear && state.month === targetMonth && state.selectedKey === null,
    '翻到合成夹具月（经过无数据月后选中已清空）',
    `到达 ${state.year}年${state.month}月`
  )
  const synthDom = await assertState(
    evalJs,
    cal,
    state,
    today,
    `日视图合成夹具月（${targetYear}年6月，独立重算全部块）`
  )
  const byDate = new Map(synthDom.dayGrid.cells.map((c) => [c.date, c]))
  const cellOf = (date) => byDate.get(date)

  const firstCell = cellOf(SYNTH.first)
  check(
    firstCell !== undefined && firstCell.amount === '—' && firstCell.tag === 'BUTTON' && firstCell.tier === '0',
    '首日无基准块显示「—」、可点击、不着色'
  )
  const upCell = cellOf(SYNTH.up)
  const downCell = cellOf(SYNTH.down)
  check(
    upCell !== undefined && upCell.amount !== null && upCell.amount.startsWith('+') && upCell.amount.endsWith('万'),
    '正收益 ≥1 万缩略为 +X.XX万',
    upCell?.amount?.startsWith('+') ? '格式符合' : ''
  )
  check(
    downCell !== undefined && downCell.amount !== null && downCell.amount.startsWith('-') && downCell.amount.endsWith('万'),
    '负收益 ≥1 万缩略为 -X.XX万',
    downCell?.amount?.startsWith('-') ? '格式符合' : ''
  )
  check(
    upCell !== undefined &&
      upCell.tierClasses.includes('calendar-tier-up-4') &&
      amountHasColor(upCell.amountClass, 'positive'),
    '正收益块：正红着色 + 红色系最深底色档'
  )
  check(
    downCell !== undefined &&
      downCell.tierClasses.includes('calendar-tier-down-4') &&
      amountHasColor(downCell.amountClass, 'negative'),
    '负收益块：负绿着色 + 绿色系最深底色档'
  )
  const zeroCell = cellOf(SYNTH.zero)
  check(
    zeroCell !== undefined &&
      zeroCell.amount === '0.00' &&
      zeroCell.tier === '0' &&
      zeroCell.tierClasses.length === 0 &&
      amountHasColor(zeroCell.amountClass, null),
    '0 收益块：中性无着色、无底色'
  )
  const weekendCell = cellOf(SYNTH.weekend)
  check(
    weekendCell !== undefined && weekendCell.txDot && weekendCell.tag === 'BUTTON',
    '有流水的数据日块显示流水圆点（含周末流水日）'
  )
  check(
    upCell !== undefined && upCell.txDot === false,
    '无流水的数据日块不显示圆点'
  )
  for (const gapDate of [SYNTH.gap, SYNTH.gap2, SYNTH.gap3]) {
    const gapCell = cellOf(gapDate)
    check(
      gapCell !== undefined &&
        gapCell.tag === 'DIV' &&
        gapCell.disabled === 'true' &&
        !gapCell.hasAmountEl,
      `非数据日 ${gapDate} 灰显无金额不可点`
    )
  }
  const tierSet = new Set(synthDom.dayGrid.cells.flatMap((c) => c.tierClasses))
  check(
    ['calendar-tier-up-1', 'calendar-tier-up-2', 'calendar-tier-up-3', 'calendar-tier-up-4', 'calendar-tier-down-1', 'calendar-tier-down-4'].every(
      (c) => tierSet.has(c)
    ),
    '4 档底色类在合成月内全部出现（红/绿深浅）',
    `档位类 ${tierSet.size} 种`
  )

  // 首日：点击 → 无基准 + 照常列流水
  state = clickExpected(state, cal, `day:${SYNTH.first}`)
  await clickBlock(`day:${SYNTH.first}`, '点击首日块')
  const firstDom = await assertState(evalJs, cal, state, today, '点击首日无基准块')
  check(firstDom.detail?.nobase === '无基准', '首日明细显示「无基准」占位')
  check(firstDom.detail?.contributions.length === 0, '首日明细不列基金贡献')
  check(
    firstDom.detail?.transactions.length === 1 && firstDom.detail.transactions[0].date === SYNTH.first,
    '首日明细照常列出当日流水'
  )

  // 正收益块：缩略 + 明细总额 + 贡献 + 无流水提示
  state = clickExpected(state, cal, `day:${SYNTH.up}`)
  await clickBlock(`day:${SYNTH.up}`, '点击正收益块')
  const upDom = await assertState(evalJs, cal, state, today, '点击正收益缩略块')
  check(
    upDom.detail?.title === SYNTH.up && upDom.detail?.total === `+${formatMoney(synthDay(SYNTH.up).profit)}`,
    '正收益块明细标题与完整总额一致'
  )
  check(
    upDom.detail?.contributions.length === 1 &&
      upDom.detail.contributions[0].amount === `+${formatMoney(synthDay(SYNTH.up).profit)}`,
    '正收益块明细列出非 0 基金贡献（0 贡献不列）'
  )
  check(upDom.detail?.noTransactions === '期间无流水', '无流水期间显示「期间无流水」')

  // 负收益块：同日两笔流水按 id 升序
  state = clickExpected(state, cal, `day:${SYNTH.down}`)
  await clickBlock(`day:${SYNTH.down}`, '点击负收益块')
  const downDom = await assertState(evalJs, cal, state, today, '点击负收益块（同日两笔流水）')
  const downRows = downDom.detail?.transactions ?? []
  check(
    downRows.length === 2 && downRows[0].id < downRows[1].id,
    '同日多笔流水按 id 升序排列'
  )
  check(
    downRows.length === 2 && downRows[0].tds[3] === formatMoney(300) && downRows[1].tds[3] === formatMoney(200),
    '同日多笔流水按录入顺序展示'
  )
  check(
    downDom.detail?.contributions.length === 1 &&
      downDom.detail.contributions[0].amount === `-${formatMoney(Math.abs(synthDay(SYNTH.down).profit))}` &&
      amountHasColor(downDom.detail.contributions[0].amountClass, 'negative'),
    '负收益基金贡献负绿着色'
  )

  // 周末流水日
  state = clickExpected(state, cal, `day:${SYNTH.weekend}`)
  await clickBlock(`day:${SYNTH.weekend}`, '点击周末流水日块')
  const weekendDom = await assertState(evalJs, cal, state, today, '点击周末流水日块')
  check(
    weekendDom.detail?.transactions.length === 1 &&
      weekendDom.detail.transactions[0].date === SYNTH.weekend,
    '周末流水日明细列出当日流水'
  )

  // 0 收益块：中性 + 贡献为空
  state = clickExpected(state, cal, `day:${SYNTH.zero}`)
  await clickBlock(`day:${SYNTH.zero}`, '点击 0 收益块')
  const zeroDom = await assertState(evalJs, cal, state, today, '点击 0 收益块')
  check(
    zeroDom.detail?.total === '0.00' &&
      amountHasColor(zeroDom.detail.totalClass, null) &&
      zeroDom.detail.contributions.length === 0,
    '0 收益块明细总额中性、0 贡献不列'
  )

  // 取消选中
  state = clickExpected(state, cal, `day:${SYNTH.zero}`)
  await clickBlock(`day:${SYNTH.zero}`, '再点同一块取消选中')
  const zeroCancelled = await assertState(evalJs, cal, state, today, '合成月内再次点击取消选中')
  check(zeroCancelled.detail?.placeholder?.includes('点击') === true, '取消后明细回到占位提示')

  // 首日锚点：选中首日 → 切周 → 切日 → 切月 → 切周 → 切日
  state = clickExpected(state, cal, `day:${SYNTH.first}`)
  await clickBlock(`day:${SYNTH.first}`, '选中首日块')
  await assertState(evalJs, cal, state, today, '选中首日块（锚点起点）')

  // 日 → 周：锚点 = 选中的首日
  await clickGran('week')
  state = switchExpected(state, cal, 'week')
  const weekAnchorExpected = stateForDate('week', SYNTH.first)
  check(
    state.selectedKey === weekAnchorExpected.selectedKey && state.year === weekAnchorExpected.year,
    '日 → 周：以选中块内最后数据日为锚点映射到所在 ISO 周',
    `选中 ${state.selectedKey}`
  )
  const weekDom = await assertState(evalJs, cal, state, today, '切到周粒度（年视图 12 月分区，独立重算全部周块）')
  const weekSectionTitles = weekDom.weekView.sections.map((s) => s.title).join(',')
  check(
    weekSectionTitles === '1月,2月,3月,4月,5月,6月,7月,8月,9月,10月,11月,12月',
    '周视图 12 个月分区 1月…12月'
  )
  const weekKeys = weekDom.weekView.sections.flatMap((s) => s.blocks.map((b) => b.key))
  const expectedWeekCount = isoWeeksInYear(state.year)
  check(
    weekKeys.length === expectedWeekCount && new Set(weekKeys).size === expectedWeekCount,
    '周视图固定渲染该 ISO 周年全部周块且不重复',
    `周块 ${weekKeys.length} 个`
  )
  const dataWeekBlocks = weekDom.weekView.sections
    .flatMap((s) => s.blocks)
    .filter((b) => b.amount !== null)
  check(dataWeekBlocks.length === 2, '周视图仅有数据的两周显示金额，其余周块空白不可点', `有数据周 ${dataWeekBlocks.length} 个`)
  const emptyWeekBlocks = weekDom.weekView.sections
    .flatMap((s) => s.blocks)
    .filter((b) => b.amount === null)
  check(
    emptyWeekBlocks.every((b) => b.tag === 'DIV' && b.disabled === 'true'),
    '无数据周块空白灰显、不可点'
  )

  // 周 → 日：锚点 = 选中周内最后数据日
  await clickGran('day')
  state = switchExpected(state, cal, 'day')
  const dayFromWeekAnchor = stateForDate('day', SYNTH.weekend)
  check(
    state.selectedKey === dayFromWeekAnchor.selectedKey,
    '周 → 日：以选中周内最后数据日为锚点切回日视图',
    `选中 ${state.selectedKey}`
  )
  await assertState(evalJs, cal, state, today, '周切日（锚点 = 周内最后数据日）')

  // 日 → 月
  await clickGran('month')
  state = switchExpected(state, cal, 'month')
  const monthAnchor = stateForDate('month', SYNTH.weekend)
  check(
    state.selectedKey === monthAnchor.selectedKey && state.year === monthAnchor.year,
    '日 → 月：锚点映射到所在自然月',
    `选中 ${state.selectedKey}`
  )
  const monthDom = await assertState(evalJs, cal, state, today, '切到月粒度（4×3 月块，独立重算全部月块）')
  check(
    monthDom.monthView !== null &&
      monthDom.monthView.columns === 4 &&
      monthDom.monthView.rows === 3 &&
      monthDom.monthView.blocks.length === 12,
    '月视图 4 列 × 3 行固定 12 个月块',
    monthDom.monthView === null ? '' : `列 ${monthDom.monthView.columns} / 行 ${monthDom.monthView.rows}`
  )
  check(
    monthDom.monthView.blocks.map((b) => b.label).join(',') ===
      '1月,2月,3月,4月,5月,6月,7月,8月,9月,10月,11月,12月',
    '月块标签按 1月…12月行优先排列'
  )
  const dataMonthBlocks = monthDom.monthView.blocks.filter((b) => b.amount !== null)
  check(
    dataMonthBlocks.length === 1 && dataMonthBlocks[0].key === `month:${synthYear}-06`,
    '合成年仅有 6 月块有数据金额，其余月块空白不可点',
    `有数据月 ${dataMonthBlocks.length} 个`
  )
  check(
    monthDom.monthView.blocks
      .filter((b) => b.amount === null)
      .every((b) => b.tag === 'DIV' && b.disabled === 'true'),
    '无数据月块空白灰显、不可点'
  )

  // 月 → 周：锚点 = 选中月内最后数据日
  await clickGran('week')
  state = switchExpected(state, cal, 'week')
  const weekFromMonth = stateForDate('week', SYNTH.last)
  check(
    state.selectedKey === weekFromMonth.selectedKey,
    '月 → 周：以选中月内最后数据日为锚点映射到所在 ISO 周',
    `选中 ${state.selectedKey}`
  )
  await assertState(evalJs, cal, state, today, '月切周（锚点 = 月内最后数据日）')

  // 周 → 日：锚点 = 该周内最后数据日（= 月内最后数据日）
  await clickGran('day')
  state = switchExpected(state, cal, 'day')
  check(
    state.selectedKey === `day:${SYNTH.last}`,
    '周 → 日：锚点为周内最后数据日',
    `选中 ${state.selectedKey}`
  )
  await assertState(evalJs, cal, state, today, '周切日（锚点 = 周内最后数据日）')

  // 日视图空周期（合成年 5 月无任何数据日）
  const emptyMonthExpected = turnExpected(state, cal, -1)
  await clickAction('prev')
  state = emptyMonthExpected
  const emptyDom = await assertState(evalJs, cal, state, today, '日视图翻到无数据月（合成年 5 月）')
  check(
    state.selectedKey === null &&
      emptyDom.emptyText === '该周期暂无净值数据' &&
      !emptyDom.hasTotal &&
      emptyDom.dayGrid === null,
    '无数据月显示「该周期暂无净值数据」空态且不显示数字'
  )
  check(
    emptyDom.prevBtn && emptyDom.nextBtn && emptyDom.latestBtn && !emptyDom.prevDisabled && !emptyDom.nextDisabled,
    '空态下翻页控件与「回到最新」仍可用'
  )
  check(
    emptyDom.detail?.placeholder?.includes('点击') === true,
    '空态下无选中，明细区显示占位提示'
  )

  // 无选中翻回有数据月：保持无选中
  await clickAction('next')
  state = turnExpected(state, cal, 1)
  const backNoSel = await assertState(evalJs, cal, state, today, '无选中翻回有数据月保持无选中')
  check(
    state.selectedKey === null && backNoSel.dayGrid !== null && backNoSel.emptyText === null,
    '无选中翻回有数据月：渲染日历但保持无选中'
  )

  // 回到最新：恢复最新数据日
  await clickAction('latest')
  state = latestExpected(state, cal)
  check(state.selectedKey === `day:${latest}`, '日视图「回到最新」恢复最新数据日选中')
  await assertState(evalJs, cal, state, today, '日视图「回到最新」恢复最新数据月与最新数据日')
}

// ---- 6. 周视图翻页（年）与空周期 ----
{
  await clickGran('week')
  state = switchExpected(state, cal, 'week')
  await assertState(evalJs, cal, state, today, '切到周粒度（最新数据日所在 ISO 周年）')

  const prevWeekYear = turnExpected(state, cal, -1)
  await clickAction('prev')
  state = prevWeekYear
  const prevWeekDom = await assertState(
    evalJs,
    cal,
    state,
    today,
    `周视图翻到上一年（${state.year}年）`
  )
  if (state.selectedKey === null) {
    check(prevWeekDom.emptyText === '该周期暂无净值数据', '周视图翻到无数据年显示空态')
  } else {
    check(prevWeekDom.emptyText === null, '周视图翻到有数据年自动选中最后有数据周')
  }

  await clickAction('next')
  state = turnExpected(state, cal, 1)
  await assertState(evalJs, cal, state, today, '周视图翻回下一年（选中规则核对）')

  await clickAction('latest')
  state = latestExpected(state, cal)
  const latestWeekKey = stateForDate('week', latest).selectedKey
  check(state.selectedKey === latestWeekKey, '周视图「回到最新」选中最新的 ISO 周')
  await assertState(evalJs, cal, state, today, '周视图「回到最新」')

  // 翻到确定无数据的 ISO 周年（合成年 - 1）
  const emptyWeekYear = synthYear - 1
  const steps = state.year - emptyWeekYear
  for (let i = 0; i < steps; i++) {
    await clickAction('prev')
    state = turnExpected(state, cal, -1)
  }
  check(state.year === emptyWeekYear && state.selectedKey === null, '周视图翻到无数据 ISO 周年')
  const emptyWeekDom = await assertState(evalJs, cal, state, today, `周视图无数据年（${emptyWeekYear}年）空态`)
  check(
    emptyWeekDom.emptyText === '该周期暂无净值数据' && emptyWeekDom.weekView === null && !emptyWeekDom.hasTotal,
    '周视图无数据年显示空态且不渲染周块'
  )
  await clickAction('latest')
  state = latestExpected(state, cal)
  await assertState(evalJs, cal, state, today, '周视图空态后「回到最新」')
}

// ---- 7. 月视图结构、翻页（年）与空周期 ----
{
  await clickGran('month')
  state = switchExpected(state, cal, 'month')
  await assertState(evalJs, cal, state, today, '切到月粒度（最新数据日所在自然年）')
  const latestMonthKey = stateForDate('month', latest).selectedKey
  check(state.selectedKey === latestMonthKey, '月视图切粒度锚定最新数据月')

  await clickAction('prev')
  state = turnExpected(state, cal, -1)
  const prevMonthDom = await assertState(evalJs, cal, state, today, `月视图翻到上一年（${state.year}年）`)
  if (state.selectedKey === null) {
    check(prevMonthDom.emptyText === '该周期暂无净值数据', '月视图翻到无数据年显示空态')
  } else {
    check(prevMonthDom.emptyText === null, '月视图翻到有数据年自动选中最后有数据月')
  }

  await clickAction('next')
  state = turnExpected(state, cal, 1)
  await assertState(evalJs, cal, state, today, '月视图翻回下一年（选中规则核对）')

  await clickAction('latest')
  state = latestExpected(state, cal)
  check(state.selectedKey === latestMonthKey, '月视图「回到最新」选中最新的自然月')
  await assertState(evalJs, cal, state, today, '月视图「回到最新」')

  const emptyMonthYear = synthYear - 1
  const steps = state.year - emptyMonthYear
  for (let i = 0; i < steps; i++) {
    await clickAction('prev')
    state = turnExpected(state, cal, -1)
  }
  check(state.year === emptyMonthYear && state.selectedKey === null, '月视图翻到无数据自然年')
  const emptyYearDom = await assertState(evalJs, cal, state, today, `月视图无数据年（${emptyMonthYear}年）空态`)
  check(
    emptyYearDom.emptyText === '该周期暂无净值数据' && emptyYearDom.monthView === null && !emptyYearDom.hasTotal,
    '月视图无数据年显示空态且不渲染月块'
  )
  await clickAction('latest')
  state = latestExpected(state, cal)
  await assertState(evalJs, cal, state, today, '月视图空态后「回到最新」')
}

// ---- 8. 切走再回来：恢复默认（日粒度、最新数据日） ----
{
  await clickSelector(`.nav-item`, '切到其他页面')
  await waitFor(() => evalJs(`document.querySelector('.page h1')?.textContent?.trim() !== '收益日历'`), 5000)
  await evalJs(`(() => {
    const btn = [...document.querySelectorAll('.nav-item')].find((b) => b.textContent.trim() === '收益日历')
    if (btn) btn.click()
  })()`)
  await waitFor(() => evalJs(`document.querySelector('.calendar-day-grid') !== null`), 10000)
  state = initialExpected(cal, today)
  await assertState(evalJs, cal, state, today, '切走再回到收益日历恢复默认（日粒度、最新数据日）')
}

// ---- 9. 重挂载取最新数据：注入新数据日后切页回来应选中新数据日 ----
{
  const newDate = addDays(latest, 1)
  try {
    sqliteExec(
      `INSERT OR REPLACE INTO nav_history (fund_code, date, nav, source) VALUES ('${SYNTH_CODE}', '${newDate}', 2.0, 'manual');`
    )
  } catch (e) {
    console.error(`RED: 注入新数据日失败：${e.message}`)
    cleanup()
    process.exit(1)
  }
  const db2 = readDb()
  const cal2 = computeCalendar(db2.funds, db2.txs, db2.navs)
  const latest2 = latestDate(cal2)
  if (latest2 !== newDate) {
    console.error('RED: 注入新数据日后独立重算的最新数据日不符合预期')
    cleanup()
    process.exit(1)
  }
  await clickSelector(`.nav-item`, '切到其他页面')
  await waitFor(() => evalJs(`document.querySelector('.page h1')?.textContent?.trim() !== '收益日历'`), 5000)
  await evalJs(`(() => {
    const btn = [...document.querySelectorAll('.nav-item')].find((b) => b.textContent.trim() === '收益日历')
    if (btn) btn.click()
  })()`)
  await waitFor(() => evalJs(`document.querySelector('.calendar-day-grid') !== null`), 10000)
  const newState = initialExpected(cal2, today)
  check(
    newState.selectedKey === `day:${newDate}`,
    '重挂载后取到最新数据日并选中',
    `新数据日 ${newDate}`
  )
  await assertState(evalJs, cal2, newState, today, '切页重挂载取最新数据（新数据日生效）')
}

// ---- 收尾 ----
check(exceptions.length === 0, '控制台无渲染异常', `异常 ${exceptions.length} 条`)
check(consoleErrors.length === 0, '控制台无 error 级日志', `error ${consoleErrors.length} 条`)
if (logs.length > 0) console.log(`  console 消息 ${logs.length} 条（按隐私约定不回显内容）`)

console.log(`截图: ${shotPath}`)
if (failures.length > 0) {
  console.error(`RED: ${failures.length} 项断言失败：${failures.join('；')}`)
  cleanup()
  process.exit(1)
}
console.log('GREEN: 收益日历页全部断言通过')
cleanup()
process.exit(0)
