import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { SCHEMA } from './schema'
import { selectNavPoints } from './repo'
import { createFund, createTransaction } from './transactionService'
import { autoFetchNavs, fetchAndSaveNavs, getFetchStatus, runNavFetch, upsertManualNav } from './navService'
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

function seedBuy(db: Database.Database, fundCode: string, date: string, shares = 100): void {
  createTransaction(db, {
    date,
    type: '买入',
    fundCode,
    amount: shares,
    shares,
    nav: null,
    fee: null,
    note: null
  })
}

function seedSell(db: Database.Database, fundCode: string, date: string, shares = 100): void {
  createTransaction(db, {
    date,
    type: '卖出',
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
    seedBuy(db, '000001', '2026-08-31', 100)
    seedSell(db, '000001', '2026-09-01', 100)
    // 000002：8-03 买入（窗口开始前）→ 窗口边界 8-05 仍持有
    seedBuy(db, '000002', '2026-08-03', 100)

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
    seedBuy(db, '000001', '2026-08-31', 100)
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
    seedBuy(db, '000001', '2026-08-31', 100)
    // 持有一周内全部工作日均有记录；周末 08-29 / 08-30 无记录（不视为缺口）
    for (const date of ['2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04']) {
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
    expect(selectNavPoints(db)).toHaveLength(5)
  })

  it('窗口内持有期存在缺失工作日时发一次历史请求，仅补缺失日', async () => {
    const db = freshDb()
    seedFunds(db)
    seedBuy(db, '000001', '2026-08-31', 100)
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
    seedBuy(db, '000001', '2026-08-31', 100)
    seedBuy(db, '000002', '2026-08-31', 100)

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
    seedBuy(db, '000001', '2026-08-31', 100)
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
    seedBuy(db, '000001', '2026-08-31', 100)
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
