// 天天基金（东方财富）净值接口响应解析：批量最新净值 FundMNFInfo 与历史净值 FundMNHisNetList（纯函数，可单测）

import { isValidDateString, normalizeFundCode } from '../engine'
import type { NavHistoryPoint, NavQuote } from './types'

/** 接口响应中的单基金条目（仅用到字段） */
interface RawFundInfo {
  FCODE?: unknown
  SHORTNAME?: unknown
  PDATE?: unknown
  NAV?: unknown
}

/** 历史净值接口响应中的单日条目（仅用到字段） */
interface RawNavHistoryItem {
  FSRQ?: unknown
  DWJZ?: unknown
}

/**
 * 净值字段取值（两个接口共用）：仅接受字符串或数字，避免 Number(true) → 1 这类隐式转换；
 * 其余类型返回 NaN，由调用方按非法条目跳过。
 */
function parseNavNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return Number.NaN
}

/** 解析响应信封：结构异常/错误码非零抛中文错误，返回 Datas 原始条目列表 */
function parseDatas(body: string): unknown[] {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    throw new Error('净值接口返回内容无法解析（非 JSON）')
  }
  const resp = json as { Datas?: unknown; ErrCode?: unknown } | null
  if (typeof resp !== 'object' || resp === null || !Array.isArray(resp.Datas)) {
    throw new Error('净值接口响应缺少数据列表')
  }
  const errCode = Number(resp.ErrCode ?? 0)
  if (!Number.isFinite(errCode) || errCode !== 0) {
    throw new Error(`净值接口返回错误码 ${resp.ErrCode}`)
  }
  return resp.Datas
}

/**
 * 解析批量查询响应体。结构异常/错误码非零时抛中文错误；
 * 个别基金净值缺失或日期非法时跳过该条目（由调用方按「抓取失败」处理，不阻塞其余基金）。
 */
export function parseNavQuoteList(body: string): NavQuote[] {
  const quotes: NavQuote[] = []
  for (const raw of parseDatas(body)) {
    if (raw === null || typeof raw !== 'object') continue
    const item = raw as RawFundInfo
    const code = normalizeFundCode(item.FCODE)
    const nav = parseNavNumber(item.NAV)
    const date = typeof item.PDATE === 'string' ? item.PDATE : ''
    if (code === null || !Number.isFinite(nav) || nav <= 0 || !isValidDateString(date)) continue
    quotes.push({ fundCode: code, name: String(item.SHORTNAME ?? ''), date, nav })
  }
  return quotes
}

/**
 * 解析历史净值响应体。结构异常/错误码非零时抛中文错误；
 * 日期非法或净值非正、非数字的条目跳过（不阻塞其余日期）。
 */
export function parseNavHistoryList(body: string): NavHistoryPoint[] {
  const points: NavHistoryPoint[] = []
  for (const raw of parseDatas(body)) {
    if (raw === null || typeof raw !== 'object') continue
    const item = raw as RawNavHistoryItem
    const nav = parseNavNumber(item.DWJZ)
    const date = typeof item.FSRQ === 'string' ? item.FSRQ : ''
    if (!Number.isFinite(nav) || nav <= 0 || !isValidDateString(date)) continue
    points.push({ date, nav })
  }
  return points
}
