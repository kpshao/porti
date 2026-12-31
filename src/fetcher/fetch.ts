// 净值抓取编排：批量接口 URL 拼接 + 注入式 HTTP（mock 接缝）+ 默认实现

import { createHttpGet } from './http'
import { parseNavHistoryList, parseNavQuoteList } from './parse'
import type { HttpGet, NavHistoryPoint, NavQuote } from './types'

/** 天天基金（东方财富）公开行情接口：批量查询基金最新单位净值 */
export const FUND_NAV_API = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNFInfo'

/** 天天基金（东方财富）移动端历史净值接口：单只基金按页查询历史单位净值 */
export const FUND_NAV_HISTORY_API = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNHisNetList'

/** 默认超时（spec：HTTP 超时抛错交由 UI 提示手动补录） */
export const DEFAULT_TIMEOUT_MS = 8000

/** 拼接批量查询 URL（Fcodes 以逗号分隔一次取回） */
export function buildBatchUrl(codes: string[]): string {
  const params = new URLSearchParams({
    pageIndex: '1',
    pageSize: '100',
    plat: 'Android',
    appType: 'ttjj',
    product: 'EFund',
    Version: '1',
    deviceid: 'porti-v1',
    Fcodes: codes.join(',')
  })
  return `${FUND_NAV_API}?${params.toString()}`
}

/**
 * 抓取 codes 的最新净值。HTTP 失败/超时原样抛出；
 * 个别基金净值缺失时不在结果中出现（由调用方按「抓取失败」处理）。
 */
export async function fetchNavQuotes(
  codes: string[],
  httpGet: HttpGet,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<NavQuote[]> {
  if (codes.length === 0) return []
  const body = await httpGet(buildBatchUrl(codes), timeoutMs)
  return parseNavQuoteList(body)
}

/** 净值抓取的默认 HTTP 实现 */
export const defaultHttpGet = createHttpGet({ label: '净值接口' })

/** 历史净值单页条数：覆盖 30 天补齐窗口所需交易日绰绰有余 */
const NAV_HISTORY_PAGE_SIZE = '40'

/** 拼接单只基金的历史净值 URL */
export function buildNavHistoryUrl(fundCode: string): string {
  const params = new URLSearchParams({
    pageIndex: '1',
    pageSize: NAV_HISTORY_PAGE_SIZE,
    plat: 'Android',
    appType: 'ttjj',
    product: 'EFund',
    Version: '1',
    deviceid: 'porti-v1',
    FCODE: fundCode
  })
  return `${FUND_NAV_HISTORY_API}?${params.toString()}`
}

/** 抓取单只基金的历史净值列表；HTTP/解析失败原样抛出（由调用方按单只补齐失败处理） */
export async function fetchNavHistory(
  fundCode: string,
  httpGet: HttpGet,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<NavHistoryPoint[]> {
  const body = await httpGet(buildNavHistoryUrl(fundCode), timeoutMs)
  return parseNavHistoryList(body)
}
