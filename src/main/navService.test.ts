import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { SCHEMA } from './schema'
import { selectNavPoints } from './repo'
import { createFund, createTransaction } from './transactionService'
import {
  autoFetchNavs,
  fetchAndSaveNavs,
  getFetchStatus,
  runNavFetch,
  subscribeNavFetchEvents,
  upsertManualNav
} from './navService'
import type { NavFetchEvent, NavFetchProgress, NavFetchResult } from './navTypes'
import type { HttpGet } from '../fetcher/types'

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(SCHEMA)
  return db
}

function seedFunds(db: Database.Database): void {
  createFund(db, { code: '000001', name: '基金甲', productForm: '权益', fundType: null })
  createFund(db, { code: '000002', name: '基金乙', productForm: '纯债', fundType: null })
}

describe('upsertManualNav — 手动补录净值', () => {
  it('新记录以 manual 来源写入', () => {
    const db = freshDb()
    seedFunds(db)
    upsertManualNav(db, { fundCode: '000001', date: '2026-08-31', nav: 1.2345 })
    const [p] = selectNavPoints(db)
    expect(p).toMatchObject({ fundCode: '000001', date: '2026-08-31', nav: 1.2345, source: 'manual' })
  })

  it('同基金同日已有记录（导入来源）：覆盖为新净值且来源变为 manual', () => {
    const db = freshDb()
    seedFunds(db)
    db.prepare('INSERT INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)').run(
      '000001', '2026-08-28', 1.1, 'import'
    )
    upsertManualNav(db, { fundCode: '000001', date: '2026-08-28', nav: 1.25 })
    const points = selectNavPoints(db)
    expect(points).toHaveLength(1)
    expect(points[0]).toMatchObject({ nav: 1.25, source: 'manual' })
  })

  it('非法输入给出中文错误：日期格式、净值非正、基金不存在', () => {
    const db = freshDb()
    seedFunds(db)
    expect(() => upsertManualNav(db, { fundCode: '000001', date: '2026-13-01', nav: 1 })).toThrow(/日期/)
    expect(() => upsertManualNav(db, { fundCode: '000001', date: '2026-08-31', nav: 0 })).toThrow(/净值/)
    expect(() => upsertManualNav(db, { fundCode: '999999', date: '2026-08-31', nav: 1 })).toThrow(/不存在/)
  })
})

describe('fetchAndSaveNavs — 一键抓取写入 auto 记录', () => {
  const okHttpGet: HttpGet = async () =>
    `{"Datas":[
      {"FCODE":"000001","SHORTNAME":"基金甲","PDATE":"2026-08-28","NAV":"1.5"},
      {"FCODE":"000002","SHORTNAME":"基金乙","PDATE":"2026-08-28","NAV":"2.5"}
    ],"ErrCode":0,"Success":true,"TotalCount":2}`

  it('库内全部基金（含未持仓）写入当日净值，来源 auto', async () => {
    const db = freshDb()
    seedFunds(db)
    const result = await fetchAndSaveNavs(db, okHttpGet)
    expect(result.inserted).toBe(2)
    expect(result.failedCodes).toEqual([])
    const points = selectNavPoints(db)
    expect(points).toHaveLength(2)
    expect(points[0]).toMatchObject({ fundCode: '000001', date: '2026-08-28', nav: 1.5, source: 'auto' })
    expect(points[1]).toMatchObject({ fundCode: '000002', date: '2026-08-28', nav: 2.5, source: 'auto' })
  })

  it('同基金同日已有记录时不覆盖，计入 skipped', async () => {
    const db = freshDb()
    seedFunds(db)
    db.prepare('INSERT INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)').run(
      '000001', '2026-08-28', 9.9, 'import'
    )
    const result = await fetchAndSaveNavs(db, okHttpGet)
    expect(result.inserted).toBe(1)
    expect(result.skipped).toBe(1)
    const kept = selectNavPoints(db).find((p) => p.fundCode === '000001')
    expect(kept).toMatchObject({ nav: 9.9, source: 'import' }) // 原值保留
  })

  it('个别基金接口无数据：计入 failedCodes，其余正常写入', async () => {
    const db = freshDb()
    seedFunds(db)
    const partial: HttpGet = async () =>
      `{"Datas":[{"FCODE":"000001","SHORTNAME":"基金甲","PDATE":"2026-08-28","NAV":"1.5"}],"ErrCode":0,"Success":true,"TotalCount":1}`
    const result = await fetchAndSaveNavs(db, partial)
    expect(result.inserted).toBe(1)
    expect(result.failedCodes).toEqual(['000002'])
    expect(result.message).toContain('000002')
  })

  it('空库早退：不发请求（含补齐）', async () => {
    const db = freshDb()
    const httpGet = vi.fn<HttpGet>()
    const result = await fetchAndSaveNavs(db, httpGet)
    expect(httpGet).not.toHaveBeenCalled()
    expect(result.backfilled).toBe(0)
    expect(result.backfillFailedCodes).toEqual([])
    expect(result.message).toBe('暂无基金，无需抓取')
  })
})

describe('runNavFetch / autoFetchNavs — 启动自动抓取状态机', () => {
  it('成功：状态 ok 并记录汇总消息', async () => {
    const db = freshDb()
    seedFunds(db)
    const okHttpGet: HttpGet = async () =>
      `{"Datas":[{"FCODE":"000001","SHORTNAME":"基金甲","PDATE":"2026-08-28","NAV":"1.5"}],"ErrCode":0,"Success":true,"TotalCount":1}`
    const result = await runNavFetch(db, okHttpGet)
    expect(result.inserted).toBe(1)
    const status = getFetchStatus()
    expect(status.state).toBe('ok')
    expect(status.message).toContain('成功写入 1 条')
    expect(status.finishedAt).not.toBeNull()
  })

  it('网络失败：状态 failed 并抛出；autoFetchNavs 静默吞错不阻塞', async () => {
    const db = freshDb()
    seedFunds(db)
    const badHttpGet: HttpGet = async () => {
      throw new Error('净值接口请求超时，请稍后重试')
    }
    await expect(runNavFetch(db, badHttpGet)).rejects.toThrow(/超时/)
    expect(getFetchStatus().state).toBe('failed')
    expect(getFetchStatus().message).toContain('超时')

    await expect(autoFetchNavs(db, badHttpGet)).resolves.toBeUndefined() // 不抛出
    expect(getFetchStatus().state).toBe('failed')
  })
})

// ---------- 净值补齐（spec #47） ----------

interface QuoteSpec {
  code: string
  date: string
  nav: number
}

interface HistoryPointSpec {
  date: string
  nav: number
}

function latestBody(...quotes: QuoteSpec[]): string {
  return JSON.stringify({
    Datas: quotes.map((q) => ({
      FCODE: q.code,
      SHORTNAME: q.code,
      PDATE: q.date,
      NAV: String(q.nav)
    })),
    ErrCode: 0,
    Success: true
  })
}

function historyBody(...points: HistoryPointSpec[]): string {
  return JSON.stringify({
    Datas: points.map((p) => ({ FSRQ: p.date, DWJZ: String(p.nav) })),
    ErrCode: 0,
    Success: true
  })
}

/** 按 URL 路由的 mock HTTP：记录请求 URL，历史请求按基金代码分发 */
function makeHttpGet(
  latest: string,
  history: Record<string, () => string>
): { httpGet: HttpGet; urls: string[] } {
  const urls: string[] = []
  const httpGet: HttpGet = async (url) => {
    urls.push(url)
    if (url.includes('FundMNFInfo')) return latest
    if (url.includes('FundMNHisNetList')) {
      const code = new URL(url).searchParams.get('FCODE') ?? ''
      const handler = history[code]
      if (handler === undefined) throw new Error(`未预期的历史请求：${code}`)
      return handler()
    }
    throw new Error(`未预期的请求：${url}`)
  }
  return { httpGet, urls }
}

function seedTrade(
  db: Database.Database,
  type: '买入' | '卖出',
  fundCode: string,
  date: string,
  shares = 100
): void {
  createTransaction(db, {
    date,
    type,
    fundCode,
    amount: shares,
    shares,
    nav: null,
    fee: null,
    note: null
  })
}

function seedNav(
  db: Database.Database,
  fundCode: string,
  date: string,
  nav: number,
  source: 'import' | 'auto' | 'manual'
): void {
  db.prepare('INSERT INTO nav_history (fund_code, date, nav, source) VALUES (?,?,?,?)').run(
    fundCode,
    date,
    nav,
    source
  )
}

function navOf(db: Database.Database, fundCode: string, date: string) {
  return selectNavPoints(db).find((p) => p.fundCode === fundCode && p.date === date)
}

const TODAY = '2026-09-04' // 周五；补齐窗口为 2026-08-05（30 天前）至 2026-09-04（含边界）

describe('fetchAndSaveNavs — 净值补齐', () => {
  it('窗口内持有期缺失日期被补齐（来源 auto），窗口外/买入前/清仓后不补，已有记录不覆盖且不计 skipped', async () => {
    const db = freshDb()
    seedFunds(db)
    // 000001：8-31 买入、9-1 清仓 → 持有期仅 8-31；买入前与清仓当日/之后不补
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    seedTrade(db, '卖出', '000001', '2026-09-01', 100)
    // 000002：8-03 买入（窗口开始前）→ 窗口边界 8-05 仍持有
    seedTrade(db, '买入', '000002', '2026-08-03', 100)

    const { httpGet, urls } = makeHttpGet(
      latestBody(
        { code: '000001', date: '2026-09-04', nav: 1.5 },
        { code: '000002', date: '2026-09-04', nav: 2.5 }
      ),
      {
        '000001': () =>
          historyBody(
            { date: '2026-08-06', nav: 9.6 }, // 买入前
            { date: '2026-08-31', nav: 1.0 }, // 持有日（买入当日）
            { date: '2026-09-01', nav: 1.1 }, // 清仓当日份额为 0
            { date: '2026-09-03', nav: 1.2 }, // 清仓后
            { date: '2026-08-04', nav: 9.9 } // 窗口外（31 天前）
          ),
        '000002': () =>
          historyBody(
            { date: '2026-08-04', nav: 9.9 }, // 窗口外（31 天前）
            { date: '2026-08-05', nav: 2.0 }, // 窗口边界日（30 天前，持有）
            { date: '2026-09-05', nav: 9.8 } // 今天之后
          )
      }
    )
    const sleep = vi.fn(async (_ms: number) => {})

    const result = await fetchAndSaveNavs(db, httpGet, { today: TODAY, sleep })

    expect(result.inserted).toBe(2)
    expect(result.skipped).toBe(0)
    expect(result.backfilled).toBe(2)
    expect(result.failedCodes).toEqual([])
    expect(result.backfillFailedCodes).toEqual([])
    expect(result.message).toContain('成功写入 2 条最新净值')
    expect(result.message).toContain('补齐 2 条缺失净值')

    // 000001：仅最新净值 + 持有日 8-31；买入前、清仓当日、清仓后、窗口外均未写入
    expect(navOf(db, '000001', '2026-09-04')).toMatchObject({ nav: 1.5, source: 'auto' })
    expect(navOf(db, '000001', '2026-08-31')).toMatchObject({ nav: 1.0, source: 'auto' })
    expect(navOf(db, '000001', '2026-08-06')).toBeUndefined()
    expect(navOf(db, '000001', '2026-09-01')).toBeUndefined()
    expect(navOf(db, '000001', '2026-09-03')).toBeUndefined()
    expect(navOf(db, '000001', '2026-08-04')).toBeUndefined()
    // 000002：边界日 8-05 写入；窗口外与今天之后不写
    expect(navOf(db, '000002', '2026-08-05')).toMatchObject({ nav: 2.0, source: 'auto' })
    expect(navOf(db, '000002', '2026-08-04')).toBeUndefined()
    expect(navOf(db, '000002', '2026-09-05')).toBeUndefined()
    expect(selectNavPoints(db)).toHaveLength(4)

    // 最新批量请求 1 次 + 按基金顺序历史请求各 1 次，间隔 300ms 注入等待
    expect(urls).toHaveLength(3)
    expect(urls[0]).toContain('FundMNFInfo')
    expect(urls[1]).toContain('FundMNHisNetList')
    expect(urls[1]).toContain('FCODE=000001')
    expect(urls[2]).toContain('FCODE=000002')
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(300)
  })

  it('已有记录（导入/手动/自动）不覆盖、来源保持，且不计入 backfilled 与 skipped', async () => {
    const db = freshDb()
    seedFunds(db)
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    seedNav(db, '000001', '2026-09-01', 7.7, 'auto')
    seedNav(db, '000001', '2026-09-02', 8.8, 'manual')
    seedNav(db, '000001', '2026-09-03', 9.9, 'import')

    const { httpGet } = makeHttpGet(latestBody({ code: '000001', date: '2026-09-04', nav: 1.5 }), {
      '000001': () =>
        historyBody(
          { date: '2026-08-31', nav: 1.0 }, // 唯一缺失日 → 写入
          { date: '2026-09-01', nav: 0.1 }, // 已有 auto
          { date: '2026-09-02', nav: 0.2 }, // 已有 manual
          { date: '2026-09-03', nav: 0.3 }, // 已有 import
          { date: '2026-09-04', nav: 0.4 } // 本次最新净值已写入 auto
        )
    })

    const result = await fetchAndSaveNavs(db, httpGet, { today: TODAY, sleep: async () => {} })

    expect(result.inserted).toBe(1)
    expect(result.skipped).toBe(0) // 补齐遇已有记录不计入 skipped
    expect(result.backfilled).toBe(1) // 只有 08-31 是新增
    expect(result.backfillFailedCodes).toEqual([])
    expect(result.message).toContain('补齐 1 条缺失净值')
    expect(result.message).not.toContain('跳过')

    expect(navOf(db, '000001', '2026-08-31')).toMatchObject({ nav: 1.0, source: 'auto' })
    expect(navOf(db, '000001', '2026-09-01')).toMatchObject({ nav: 7.7, source: 'auto' })
    expect(navOf(db, '000001', '2026-09-02')).toMatchObject({ nav: 8.8, source: 'manual' })
    expect(navOf(db, '000001', '2026-09-03')).toMatchObject({ nav: 9.9, source: 'import' })
    expect(navOf(db, '000001', '2026-09-04')).toMatchObject({ nav: 1.5, source: 'auto' })
    expect(selectNavPoints(db)).toHaveLength(5)
  })

  it('窗口内持有工作日全部已有记录（仅周末缺失）时不发历史请求，也不写数据', async () => {
    const db = freshDb()
    seedFunds(db)
    // 周五买入 → 周末 08-29 / 08-30 在持有期内且无记录（周末不视为缺口）
    seedTrade(db, '买入', '000001', '2026-08-28', 100)
    for (const date of [
      '2026-08-28',
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
      '2026-09-04'
    ]) {
      seedNav(db, '000001', date, 1.5, 'import')
    }
    const { httpGet, urls } = makeHttpGet(
      latestBody({ code: '000001', date: '2026-09-04', nav: 1.5 }),
      {
        '000001': () => {
          throw new Error('不应发起历史请求')
        }
      }
    )

    const result = await fetchAndSaveNavs(db, httpGet, { today: TODAY, sleep: async () => {} })

    expect(urls).toHaveLength(1) // 仅最新净值批量请求
    expect(urls[0]).toContain('FundMNFInfo')
    expect(result.inserted).toBe(0)
    expect(result.skipped).toBe(1) // 最新净值同日已有记录
    expect(result.backfilled).toBe(0)
    expect(result.backfillFailedCodes).toEqual([])
    expect(result.message).toContain('成功写入 0 条最新净值')
    expect(result.message).toContain('同日已有记录跳过 1 条')
    expect(result.message).not.toContain('补齐')
    expect(selectNavPoints(db)).toHaveLength(6)
  })

  it('窗口内持有期存在缺失工作日时发一次历史请求，仅补缺失日', async () => {
    const db = freshDb()
    seedFunds(db)
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    for (const date of ['2026-08-31', '2026-09-01', '2026-09-03', '2026-09-04']) {
      seedNav(db, '000001', date, 1.5, 'import')
    }
    const { httpGet, urls } = makeHttpGet(
      latestBody({ code: '000001', date: '2026-09-04', nav: 1.5 }),
      {
        '000001': () =>
          historyBody(
            { date: '2026-09-02', nav: 1.3 }, // 缺失工作日 → 补
            { date: '2026-09-03', nav: 0.3 } // 已有记录 → 保留
          )
      }
    )

    const result = await fetchAndSaveNavs(db, httpGet, { today: TODAY, sleep: async () => {} })

    expect(urls).toHaveLength(2)
    expect(urls[1]).toContain('FundMNHisNetList')
    expect(urls[1]).toContain('FCODE=000001')
    expect(result.skipped).toBe(1)
    expect(result.backfilled).toBe(1)
    expect(result.message).toContain('补齐 1 条缺失净值')
    expect(navOf(db, '000001', '2026-09-02')).toMatchObject({ nav: 1.3, source: 'auto' })
    expect(navOf(db, '000001', '2026-09-03')).toMatchObject({ nav: 1.5, source: 'import' })
    expect(selectNavPoints(db)).toHaveLength(5)
  })

  it('单只历史请求失败：其余基金继续补齐，最新净值照写；与「接口无数据」分别列出', async () => {
    const db = freshDb()
    seedFunds(db)
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    seedTrade(db, '买入', '000002', '2026-08-31', 100)

    // 000001：最新净值接口无数据，且历史补齐失败 → 两套字段都列出
    // 000002：最新净值成功，历史补齐成功
    const { httpGet, urls } = makeHttpGet(latestBody({ code: '000002', date: '2026-09-04', nav: 2.0 }), {
      '000001': () => {
        throw new Error('历史接口请求失败')
      },
      '000002': () =>
        historyBody(
          { date: '2026-09-03', nav: 1.9 },
          { date: '2026-09-02', nav: 1.8 },
          { date: '2026-09-01', nav: 1.7 },
          { date: '2026-08-31', nav: 1.6 }
        )
    })
    const sleep = vi.fn(async (_ms: number) => {})

    const result = await fetchAndSaveNavs(db, httpGet, { today: TODAY, sleep })

    expect(result.inserted).toBe(1)
    expect(result.skipped).toBe(0)
    expect(result.backfilled).toBe(4)
    expect(result.failedCodes).toEqual(['000001'])
    expect(result.backfillFailedCodes).toEqual(['000001'])
    expect(result.message).toContain('成功写入 1 条最新净值')
    expect(result.message).toContain('补齐 4 条缺失净值')
    expect(result.message).toContain('抓取失败（接口无数据）：000001')
    expect(result.message).toContain('补齐失败：000001')

    // 000001 无任何写入；000002 最新净值 + 4 条补齐
    expect(selectNavPoints(db).filter((p) => p.fundCode === '000001')).toEqual([])
    expect(navOf(db, '000001', '2026-09-04')).toBeUndefined()
    expect(navOf(db, '000002', '2026-09-04')).toMatchObject({ nav: 2.0, source: 'auto' })
    expect(navOf(db, '000002', '2026-09-03')).toMatchObject({ nav: 1.9, source: 'auto' })
    expect(navOf(db, '000002', '2026-08-31')).toMatchObject({ nav: 1.6, source: 'auto' })
    expect(selectNavPoints(db)).toHaveLength(5)

    // 历史请求按基金顺序，两次相邻请求间隔 300ms（首次失败仍继续下一只）
    expect(urls).toHaveLength(3)
    expect(new URL(urls[1]).searchParams.get('FCODE')).toBe('000001')
    expect(new URL(urls[2]).searchParams.get('FCODE')).toBe('000002')
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(300)
  })

  it('最新净值批量请求失败：仍抛错、状态置 failed，且不进入补齐', async () => {
    const db = freshDb()
    seedFunds(db)
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    const urls: string[] = []
    const httpGet: HttpGet = async (url) => {
      urls.push(url)
      if (url.includes('FundMNFInfo')) throw new Error('净值接口请求超时，请稍后重试')
      return historyBody({ date: '2026-08-31', nav: 1.0 })
    }
    const sleep = vi.fn(async (_ms: number) => {})

    await expect(runNavFetch(db, httpGet, { today: TODAY, sleep })).rejects.toThrow(/超时/)

    expect(getFetchStatus().state).toBe('failed')
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('FundMNFInfo')
    expect(sleep).not.toHaveBeenCalled()
    expect(selectNavPoints(db)).toHaveLength(0)
  })

  it('进行中状态消息反映正在抓取并补齐；完成后状态汇总包含补齐条数', async () => {
    const db = freshDb()
    seedFunds(db)
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    let release!: (body: string) => void
    const pending = new Promise<string>((resolve) => {
      release = resolve
    })
    const httpGet: HttpGet = (url) =>
      url.includes('FundMNFInfo')
        ? pending
        : Promise.resolve(
            historyBody(
              { date: '2026-09-03', nav: 1.4 },
              { date: '2026-09-02', nav: 1.3 },
              { date: '2026-09-01', nav: 1.2 },
              { date: '2026-08-31', nav: 1.1 }
            )
          )

    const promise = runNavFetch(db, httpGet, { today: TODAY })
    expect(getFetchStatus().state).toBe('running')
    expect(getFetchStatus().message).toContain('抓取并补齐')

    release(
      latestBody(
        { code: '000001', date: '2026-09-04', nav: 1.5 },
        { code: '000002', date: '2026-09-04', nav: 2.5 }
      )
    )
    const result = await promise
    expect(result.backfilled).toBe(4)
    expect(getFetchStatus().state).toBe('ok')
    expect(getFetchStatus().message).toContain('补齐 4 条缺失净值')
  })
})

// ---------- 抓取进度（spec #50） ----------

interface PendingRequest {
  url: string
  respond: (body: string) => void
  fail: (error: Error) => void
}

/** 可手动逐个应答的 mock HTTP：每次请求登记到队列，测试用 next() 依次取到后决定响应 */
function manualHttp(): { httpGet: HttpGet; next: () => Promise<PendingRequest>; urls: string[] } {
  const queue: PendingRequest[] = []
  const waiters: Array<(request: PendingRequest) => void> = []
  const urls: string[] = []
  const httpGet: HttpGet = (url) =>
    new Promise<string>((resolve, reject) => {
      urls.push(url)
      const request: PendingRequest = { url, respond: resolve, fail: reject }
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter(request)
      else queue.push(request)
    })
  const next = (): Promise<PendingRequest> =>
    new Promise<PendingRequest>((resolve) => {
      const queued = queue.shift()
      if (queued !== undefined) resolve(queued)
      else waiters.push(resolve)
    })
  return { httpGet, next, urls }
}

/** 取终态事件携带的最终状态（非终态事件直接失败） */
function finishedStatusOf(event: NavFetchEvent) {
  if (event.type !== 'finished') throw new Error('期望终态事件')
  return event.status
}

/** 从事件序列中提取进度载荷 */
function progressOf(events: NavFetchEvent[]): NavFetchProgress[] {
  return events.flatMap((event) => (event.type === 'progress' ? [event.progress] : []))
}

/** 订阅并收集抓取事件（调用方负责退订） */
function collectEvents(): { events: NavFetchEvent[]; unsubscribe: () => void } {
  const events: NavFetchEvent[] = []
  return { events, unsubscribe: subscribeNavFetchEvents((event) => events.push(event)) }
}

/** 两只基金均在补齐窗口内持有（两基金都有缺失工作日） */
function seedTwoGapFunds(db: Database.Database): void {
  seedFunds(db)
  seedTrade(db, '买入', '000001', '2026-08-31', 100)
  seedTrade(db, '买入', '000002', '2026-08-31', 100)
}

/** 两基金最新净值批量响应 */
function twoQuotesBody(): string {
  return latestBody(
    { code: '000001', date: '2026-09-04', nav: 1.5 },
    { code: '000002', date: '2026-09-04', nav: 2.5 }
  )
}

/** 两只缺口基金场景：启动抓取并应答最新净值请求，停在首只历史请求前 */
async function startTwoGapFetch(): Promise<{
  db: Database.Database
  http: ReturnType<typeof manualHttp>
  events: NavFetchEvent[]
  promise: Promise<NavFetchResult>
  unsubscribe: () => void
}> {
  const db = freshDb()
  seedTwoGapFunds(db)
  const { events, unsubscribe } = collectEvents()
  const http = manualHttp()
  const promise = runNavFetch(db, http.httpGet, { today: TODAY, sleep: async () => {} })
  const latest = await http.next()
  latest.respond(twoQuotesBody())
  return { db, http, events, promise, unsubscribe }
}

describe('runNavFetch — 抓取进度事件与快照', () => {
  it('阶段 1 发出不确定态进度，结束时发出终态事件并清空进度；N = 0 时无阶段 2 事件', async () => {
    const db = freshDb()
    seedFunds(db)
    const { events, unsubscribe } = collectEvents()
    const http = manualHttp()

    const promise = runNavFetch(db, http.httpGet, { today: TODAY, sleep: async () => {} })
    const latest = await http.next()
    expect(latest.url).toContain('FundMNFInfo')
    expect(events).toEqual([{ type: 'progress', progress: { phase: 'latest' } }])
    expect(getFetchStatus()).toMatchObject({ state: 'running', progress: { phase: 'latest' } })

    latest.respond(twoQuotesBody())
    const result = await promise

    expect(result.inserted).toBe(2)
    expect(http.urls).toHaveLength(1) // 无缺口 → 不进入阶段 2
    expect(events.map((event) => event.type)).toEqual(['progress', 'finished'])
    const status = finishedStatusOf(events[1])
    expect(status.state).toBe('ok')
    expect(status.message).toContain('成功写入 2 条最新净值')
    expect(status.finishedAt).not.toBeNull()
    expect(status.progress).toBeNull()
    expect(getFetchStatus()).toMatchObject({ state: 'ok', progress: null })
    await Promise.resolve()
    expect(events).toHaveLength(2) // 终态之后不再发事件
    unsubscribe()
  })

  it('阶段 1 最新净值请求失败：发终态 failed 事件、进度清空并抛错，不进入补齐', async () => {
    const db = freshDb()
    seedFunds(db)
    seedTrade(db, '买入', '000001', '2026-08-31', 100)
    const { events, unsubscribe } = collectEvents()
    const http = manualHttp()

    const promise = runNavFetch(db, http.httpGet, { today: TODAY, sleep: async () => {} })
    const latest = await http.next()
    expect(events).toEqual([{ type: 'progress', progress: { phase: 'latest' } }])

    latest.fail(new Error('净值接口请求超时，请稍后重试'))
    await expect(promise).rejects.toThrow(/超时/)
    await Promise.resolve()

    expect(events.map((event) => event.type)).toEqual(['progress', 'finished'])
    const status = finishedStatusOf(events[1])
    expect(status.state).toBe('failed')
    expect(status.message).toContain('超时')
    expect(status.progress).toBeNull()
    expect(getFetchStatus()).toMatchObject({ state: 'failed', progress: null })
    expect(http.urls).toHaveLength(1)
    expect(http.urls[0]).toContain('FundMNFInfo')
    expect(selectNavPoints(db)).toHaveLength(0)
    unsubscribe()
  })

  it('空库：不发起请求也不发进度事件，结束仍发终态事件', async () => {
    const db = freshDb()
    const { events, unsubscribe } = collectEvents()
    const http = manualHttp()

    const result = await runNavFetch(db, http.httpGet)

    expect(result.message).toBe('暂无基金，无需抓取')
    expect(http.urls).toHaveLength(0)
    expect(events.map((event) => event.type)).toEqual(['finished'])
    expect(finishedStatusOf(events[0]).state).toBe('ok')
    unsubscribe()
  })

  it('阶段 2 按缺口基金顺序在每只历史请求前发进度（i/N、代码、名称），并可由状态快照恢复', async () => {
    const { http, events, promise, unsubscribe } = await startTwoGapFetch()

    const first = await http.next()
    expect(new URL(first.url).searchParams.get('FCODE')).toBe('000001')
    const firstProgress: NavFetchProgress = {
      phase: 'backfill',
      i: 1,
      total: 2,
      fundCode: '000001',
      fundName: '基金甲'
    }
    expect(events[1]).toEqual({ type: 'progress', progress: firstProgress })
    expect(getFetchStatus()).toMatchObject({ state: 'running', progress: firstProgress })

    first.respond(historyBody({ date: '2026-08-31', nav: 1.0 }))
    const second = await http.next()
    expect(new URL(second.url).searchParams.get('FCODE')).toBe('000002')
    const secondProgress: NavFetchProgress = {
      phase: 'backfill',
      i: 2,
      total: 2,
      fundCode: '000002',
      fundName: '基金乙'
    }
    expect(events[2]).toEqual({ type: 'progress', progress: secondProgress })
    expect(getFetchStatus()).toMatchObject({ state: 'running', progress: secondProgress })

    second.respond(historyBody({ date: '2026-08-31', nav: 2.0 }))
    const result = await promise

    expect(result.backfilled).toBe(2)
    expect(http.urls).toHaveLength(3)
    expect(progressOf(events)).toEqual([
      { phase: 'latest' },
      firstProgress,
      secondProgress
    ])
    expect(events.map((event) => event.type)).toEqual(['progress', 'progress', 'progress', 'finished'])
    expect(finishedStatusOf(events[3]).state).toBe('ok')
    expect(finishedStatusOf(events[3]).progress).toBeNull()
    expect(getFetchStatus()).toMatchObject({ state: 'ok', progress: null })
    await Promise.resolve()
    expect(events).toHaveLength(4)
    unsubscribe()
  })

  it('阶段 2 在节流等待前推进进度：等待期间快照已是当前基金 i/N', async () => {
    const db = freshDb()
    seedTwoGapFunds(db)
    const { events, unsubscribe } = collectEvents()
    const http = manualHttp()
    let releaseSleep!: () => void
    const sleep = vi.fn(
      (_ms: number) =>
        new Promise<void>((resolve) => {
          releaseSleep = resolve
        })
    )

    const promise = runNavFetch(db, http.httpGet, { today: TODAY, sleep })
    const latest = await http.next()
    latest.respond(twoQuotesBody())
    const first = await http.next()
    expect(new URL(first.url).searchParams.get('FCODE')).toBe('000001')
    first.respond(historyBody({ date: '2026-08-31', nav: 1.0 }))
    await new Promise<void>((resolve) => setImmediate(resolve))

    // 第 2 只的进度在等待节流前发出：等待期间快照不再是上一只的 1/2，第 2 次历史请求尚未发起
    const secondProgress: NavFetchProgress = {
      phase: 'backfill',
      i: 2,
      total: 2,
      fundCode: '000002',
      fundName: '基金乙'
    }
    expect(events).toContainEqual({ type: 'progress', progress: secondProgress })
    expect(sleep).toHaveBeenCalledWith(300)
    expect(getFetchStatus()).toMatchObject({ state: 'running', progress: secondProgress })
    expect(http.urls).toHaveLength(2)

    releaseSleep()
    const second = await http.next()
    expect(new URL(second.url).searchParams.get('FCODE')).toBe('000002')
    second.respond(historyBody({ date: '2026-08-31', nav: 2.0 }))
    await promise
    unsubscribe()
  })

  it('单只补齐失败不中断：进度仍推进到 N/N，失败代码进入结果与汇总，其余基金正常写入', async () => {
    const { db, http, events, promise, unsubscribe } = await startTwoGapFetch()

    const first = await http.next()
    expect(new URL(first.url).searchParams.get('FCODE')).toBe('000001')
    first.fail(new Error('历史接口请求失败'))
    const second = await http.next()
    expect(new URL(second.url).searchParams.get('FCODE')).toBe('000002')
    second.respond(historyBody({ date: '2026-08-31', nav: 2.0 }))

    const result = await promise

    expect(result.backfillFailedCodes).toEqual(['000001'])
    expect(result.backfilled).toBe(1)
    expect(result.message).toContain('补齐失败：000001')
    expect(navOf(db, '000002', '2026-08-31')).toMatchObject({ nav: 2.0, source: 'auto' })
    expect(navOf(db, '000001', '2026-08-31')).toBeUndefined()
    expect(progressOf(events)).toEqual([
      { phase: 'latest' },
      { phase: 'backfill', i: 1, total: 2, fundCode: '000001', fundName: '基金甲' },
      { phase: 'backfill', i: 2, total: 2, fundCode: '000002', fundName: '基金乙' }
    ])
    expect(events.at(-1)?.type).toBe('finished')
    expect(finishedStatusOf(events.at(-1)!).state).toBe('ok')
    expect(finishedStatusOf(events.at(-1)!).message).toContain('补齐失败：000001')
    unsubscribe()
  })

  it('单飞互斥：并发调用复用进行中的抓取，只发一轮请求与进度事件', async () => {
    const db = freshDb()
    seedTwoGapFunds(db)
    const { events, unsubscribe } = collectEvents()
    const http = manualHttp()

    const first = runNavFetch(db, http.httpGet, { today: TODAY, sleep: async () => {} })
    const second = runNavFetch(db, http.httpGet, { today: TODAY, sleep: async () => {} })

    const latest = await http.next()
    latest.respond(twoQuotesBody())
    const firstHistory = await http.next()
    firstHistory.respond(historyBody({ date: '2026-08-31', nav: 1.0 }))
    const secondHistory = await http.next()
    secondHistory.respond(historyBody({ date: '2026-08-31', nav: 2.0 }))

    const [r1, r2] = await Promise.all([first, second])
    expect(r2).toEqual(r1)
    expect(r1.backfilled).toBe(2)
    expect(http.urls).toHaveLength(3) // 1 次批量最新净值 + 2 次历史，未发起第二轮
    expect(progressOf(events)).toEqual([
      { phase: 'latest' },
      { phase: 'backfill', i: 1, total: 2, fundCode: '000001', fundName: '基金甲' },
      { phase: 'backfill', i: 2, total: 2, fundCode: '000002', fundName: '基金乙' }
    ])
    expect(events.map((event) => event.type)).toEqual([
      'progress',
      'progress',
      'progress',
      'finished'
    ])
    unsubscribe()
  })

  it('启动自动抓取：与手动抓取共用进行中的一轮，静默完成并产生进度事件与快照', async () => {
    const db = freshDb()
    seedFunds(db) // 无流水 → N = 0，最新净值写入后直接结束
    const { events, unsubscribe } = collectEvents()
    const http = manualHttp()

    const manual = runNavFetch(db, http.httpGet)
    let autoDone = false
    const auto = autoFetchNavs(db, http.httpGet).then(() => {
      autoDone = true
    })
    const latest = await http.next()
    expect(getFetchStatus()).toMatchObject({ state: 'running', progress: { phase: 'latest' } })
    expect(events).toEqual([{ type: 'progress', progress: { phase: 'latest' } }])

    latest.respond(twoQuotesBody())
    await expect(manual).resolves.toMatchObject({ inserted: 2 })
    await expect(auto).resolves.toBeUndefined()
    expect(autoDone).toBe(true)
    expect(http.urls).toHaveLength(1) // 两入口共用同一轮抓取
    expect(getFetchStatus()).toMatchObject({ state: 'ok', progress: null })
    expect(events.map((event) => event.type)).toEqual(['progress', 'finished'])
    unsubscribe()
  })

  it('事件订阅：多订阅者均收到；退订后不再收到；无订阅者时抓取照常', async () => {
    const db = freshDb()
    seedFunds(db)
    const http = manualHttp()
    const { events: eventsA, unsubscribe: unsubscribeA } = collectEvents()
    const { events: eventsB, unsubscribe: unsubscribeB } = collectEvents()
    const quoteBody = twoQuotesBody()

    const first = runNavFetch(db, http.httpGet)
    const latest1 = await http.next()
    latest1.respond(quoteBody)
    await first
    expect(eventsA.map((event) => event.type)).toEqual(['progress', 'finished'])
    expect(eventsB.map((event) => event.type)).toEqual(['progress', 'finished'])

    unsubscribeA()
    const second = runNavFetch(db, http.httpGet)
    const latest2 = await http.next()
    latest2.respond(quoteBody)
    await second
    expect(eventsA).toHaveLength(2) // 退订后不再收到
    expect(eventsB.map((event) => event.type)).toEqual([
      'progress',
      'finished',
      'progress',
      'finished'
    ])

    unsubscribeB()
    const third = runNavFetch(db, http.httpGet)
    const latest3 = await http.next()
    latest3.respond(quoteBody)
    await expect(third).resolves.toMatchObject({ skipped: 2 })
    expect(eventsA).toHaveLength(2)
    expect(eventsB).toHaveLength(4)
  })

  it('订阅者抛错不影响抓取与其他订阅者', async () => {
    const db = freshDb()
    seedFunds(db)
    const unsubscribeBad = subscribeNavFetchEvents(() => {
      throw new Error('订阅者异常')
    })
    const { events: received, unsubscribe: unsubscribeGood } = collectEvents()
    const httpGet: HttpGet = async () =>
      latestBody({ code: '000001', date: '2026-09-04', nav: 1.5 })

    await expect(runNavFetch(db, httpGet)).resolves.toMatchObject({ inserted: 1 })
    expect(getFetchStatus().state).toBe('ok')
    expect(received.map((event) => event.type)).toEqual(['progress', 'finished'])
    unsubscribeBad()
    unsubscribeGood()
  })
})
