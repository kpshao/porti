import { describe, expect, it } from 'vitest'
import type { Fund, NavPoint, Transaction, TransactionRow } from './types'
import { computeCalendarData, summarizeCalendarPeriod } from './calendar'
import type { CalendarDay, CalendarTransaction } from './calendar'

/** 构造基金：测试只关心代码与名称，分类字段给中性的权益默认值。 */
function mkFund(code: string, name: string): Fund {
  return {
    code,
    name,
    fundType: null,
    ledgerCategory: '权益',
    productForm: '权益',
    equityRatio: 1,
    equityRatioSource: 'manual',
    equityRatioAsOf: null
  }
}

/** 构造流水行：id 显式给出，同日先后由 id 决定（与库内 date, id 排序同规则）。 */
function mkTx(
  id: number,
  date: string,
  type: Transaction['type'],
  fundCode: string,
  amount: number,
  shares: number | null
): TransactionRow {
  return { id, date, type, fundCode, amount, shares, nav: null, fee: 0, note: null }
}

function nav(fundCode: string, date: string, value: number): NavPoint {
  return { fundCode, date, nav: value, source: 'import' }
}

describe('computeCalendarData — 基本口径', () => {
  it('单基金两日：首日无基准为 null、次日日收益 = 累计盈亏差分，流水带基金名称', () => {
    const funds = [mkFund('000001', '测试基金A')]
    const txs = [mkTx(1, '2026-01-01', '买入', '000001', 1000, 1000)]
    const navs = [nav('000001', '2026-01-01', 1), nav('000001', '2026-01-02', 1.1)]

    const data = computeCalendarData(funds, txs, navs)

    expect(data.days).toEqual([
      { date: '2026-01-01', profit: null, fundProfits: [] },
      {
        date: '2026-01-02',
        profit: 100,
        fundProfits: [{ fundCode: '000001', name: '测试基金A', profit: 100 }]
      }
    ])
    expect(data.transactions).toEqual([
      {
        id: 1,
        date: '2026-01-01',
        type: '买入',
        fundCode: '000001',
        fundName: '测试基金A',
        amount: 1000
      }
    ])
  })

  it('无任何净值记录返回空结果（即使有流水）；有净值但无流水/无持仓无数据日', () => {
    const funds = [mkFund('000001', '测试基金A')]
    const txs = [mkTx(1, '2026-01-01', '买入', '000001', 1000, 1000)]
    expect(computeCalendarData([], [], [])).toEqual({ days: [], transactions: [] })
    expect(computeCalendarData(funds, txs, [])).toEqual({ days: [], transactions: [] })
    // 有净值但基金从未建仓：不是数据日，也不产出流水
    expect(computeCalendarData(funds, [], [nav('000001', '2026-01-01', 1)])).toEqual({
      days: [],
      transactions: []
    })
  })
})

describe('computeCalendarData — 数据日判定', () => {
  const funds = [
    mkFund('000001', '测试基金A'),
    mkFund('000002', '测试基金B'),
    mkFund('000003', '测试基金C')
  ]
  const txs = [
    mkTx(1, '2026-01-01', '买入', '000001', 1000, 1000),
    mkTx(2, '2026-01-01', '买入', '000002', 1000, 1000),
    mkTx(3, '2026-01-02', '卖出', '000002', -1100, -1000), // B 清仓
    mkTx(4, '2026-01-07', '分红现金', '000001', 10, null) // 周末仅流水
  ]
  const navs = [
    nav('000001', '2026-01-01', 1),
    nav('000002', '2026-01-01', 1),
    nav('000002', '2026-01-02', 1.1),
    nav('000002', '2026-01-03', 1.2), // 已清仓基金的新净值：不算数据日
    nav('000003', '2026-01-04', 1), // 无持仓基金的新净值：不算数据日
    nav('000001', '2026-01-05', 1.1), // 在持基金新净值：数据日
    nav('000003', '2026-01-08', 1.3) // 仅无持仓基金净值：不算数据日
  ]

  const data = computeCalendarData(funds, txs, navs)

  it('只有「在持基金有新净值」或「当日有流水」的日期是数据日', () => {
    expect(data.days.map((d) => d.date)).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-05',
      '2026-01-07'
    ])
  })

  it('已清仓基金的已实现盈亏仍持续计入：贡献 0 的基金也列出，按基金代码升序', () => {
    // 01-01：A、B 各 1000 份 ×1，累计盈亏均为 0
    // 01-02：B 清仓（回款 1100 − 成本 1000 = 已实现 100）；A 沿用 01-01 净值
    expect(data.days[1]).toEqual({
      date: '2026-01-02',
      profit: 100,
      fundProfits: [
        { fundCode: '000001', name: '测试基金A', profit: 0 },
        { fundCode: '000002', name: '测试基金B', profit: 100 },
        { fundCode: '000003', name: '测试基金C', profit: 0 }
      ]
    })
    // 01-05：仅 A 有新净值（1000 份 × 1.1 − 成本 1000 = 100）；B 已清仓平台、C 无持仓
    expect(data.days[2]).toEqual({
      date: '2026-01-05',
      profit: 100,
      fundProfits: [
        { fundCode: '000001', name: '测试基金A', profit: 100 },
        { fundCode: '000002', name: '测试基金B', profit: 0 },
        { fundCode: '000003', name: '测试基金C', profit: 0 }
      ]
    })
    // 01-07：分红现金 10 计入 A 当日累计盈亏变化
    expect(data.days[3]).toEqual({
      date: '2026-01-07',
      profit: 10,
      fundProfits: [
        { fundCode: '000001', name: '测试基金A', profit: 10 },
        { fundCode: '000002', name: '测试基金B', profit: 0 },
        { fundCode: '000003', name: '测试基金C', profit: 0 }
      ]
    })
  })
})

describe('computeCalendarData — 多基金多日手算黄金值', () => {
  // A：两次买入（第二笔含手续费）→ 分红现金 → 两日净值上涨
  // B：买入 → 部分卖出 → 分红再投入 → 净值上涨
  // C：买入 → 次日清仓（已实现 30 持续计入）→ 清仓后仍有净值（不构成数据日）
  // D：从未建仓，仅有净值（不构成数据日）
  const funds = [
    mkFund('000004', '测试基金D'),
    mkFund('000002', '测试基金B'),
    mkFund('000003', '测试基金C'),
    mkFund('000001', '测试基金A')
  ]
  const txs: TransactionRow[] = [
    mkTx(8, '2026-01-06', '分红再投入', '000002', 0, 100),
    mkTx(4, '2026-01-02', '买入', '000001', 505, 500),
    mkTx(1, '2026-01-01', '买入', '000001', 1000, 1000),
    mkTx(6, '2026-01-04', '卖出', '000002', -600, -500),
    mkTx(3, '2026-01-01', '买入', '000003', 300, 300),
    mkTx(7, '2026-01-05', '分红现金', '000001', 50, null),
    mkTx(5, '2026-01-02', '卖出', '000003', -330, -300),
    mkTx(2, '2026-01-01', '买入', '000002', 2000, 2000)
  ]
  const navs: NavPoint[] = [
    nav('000001', '2026-01-08', 1.1),
    nav('000002', '2026-01-01', 1),
    nav('000003', '2026-01-01', 1),
    nav('000001', '2026-01-06', 1.05),
    nav('000002', '2026-01-04', 1.2),
    nav('000002', '2026-01-08', 1.4),
    nav('000001', '2026-01-02', 1.01),
    nav('000003', '2026-01-02', 1.1),
    nav('000004', '2026-01-07', 1),
    nav('000001', '2026-01-04', 1.02),
    nav('000002', '2026-01-03', 1.2),
    nav('000003', '2026-01-07', 1.5),
    nav('000001', '2026-01-01', 1),
    nav('000002', '2026-01-02', 1.1),
    nav('000003', '2026-01-03', 1.2),
    nav('000002', '2026-01-06', 1.3)
  ]

  const data = computeCalendarData(funds, txs, navs)
  const byDate = new Map(data.days.map((d) => [d.date, d]))

  it('数据日：排除仅已清仓/无持仓基金有净值的 01-07 与无净值无流水的日期', () => {
    expect(data.days.map((d) => d.date)).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
      '2026-01-05',
      '2026-01-06',
      '2026-01-08'
    ])
  })

  it('首日无基准为 null，fundProfits 为空数组', () => {
    expect(byDate.get('2026-01-01')).toEqual({
      date: '2026-01-01',
      profit: null,
      fundProfits: []
    })
  })

  it('逐日收益手算：买入/手续费/卖出/分红现金/分红再投入/缺净值沿用/间隔多日归较晚数据日', () => {
    // 01-02：A 10（含手续费 5）；B 200；C 30（清仓已实现）；D 0
    expect(byDate.get('2026-01-02')!.profit).toBeCloseTo(240, 9)
    // 01-03：A 沿用 01-02 净值 0；B 1.2 → +200；C 清仓平台 0
    expect(byDate.get('2026-01-03')!.profit).toBeCloseTo(200, 9)
    // 01-04：A 1.02 → +15；B 按 1.2 卖出 500 份，累计盈亏不变 0
    expect(byDate.get('2026-01-04')!.profit).toBeCloseTo(15, 9)
    // 01-05：仅流水日（分红现金 50）
    expect(byDate.get('2026-01-05')!.profit).toBeCloseTo(50, 9)
    // 01-06：A +45；B 分红再投入 100 份（0 成本）且净值 1.3 → +280
    expect(byDate.get('2026-01-06')!.profit).toBeCloseTo(325, 9)
    // 01-08：与 01-06 间隔 01-07（非数据日），整段变化记到 01-08：A +75，B +160
    expect(byDate.get('2026-01-08')!.profit).toBeCloseTo(235, 9)
  })

  it('逐只基金贡献：基金代码升序、含 0 贡献，Σ基金贡献 = 日收益', () => {
    expect(byDate.get('2026-01-06')!.fundProfits).toEqual([
      { fundCode: '000001', name: '测试基金A', profit: 45 },
      { fundCode: '000002', name: '测试基金B', profit: 280 },
      { fundCode: '000003', name: '测试基金C', profit: 0 },
      { fundCode: '000004', name: '测试基金D', profit: 0 }
    ])
    for (const day of data.days) {
      if (day.profit === null) {
        expect(day.fundProfits).toEqual([])
        continue
      }
      const sum = day.fundProfits.reduce((s, f) => s + f.profit, 0)
      expect(sum).toBeCloseTo(day.profit, 9)
    }
  })

  it('累计恒等：首日后各日收益之和 = 末数据日组合累计盈亏 − 首数据日组合累计盈亏', () => {
    const sum = data.days.reduce((s, d) => s + (d.profit ?? 0), 0)
    // 01-08 组合累计盈亏：A 195 + B 840 + C 30 + D 0 = 1065；01-01 为 0
    expect(sum).toBeCloseTo(1065, 9)
  })

  it('流水按 date, id 升序输出且解析基金名称；输入乱序结果一致', () => {
    expect(data.transactions.map((t) => t.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(data.transactions.find((t) => t.id === 5)).toEqual({
      id: 5,
      date: '2026-01-02',
      type: '卖出',
      fundCode: '000003',
      fundName: '测试基金C',
      amount: -330
    })
    const reversed = computeCalendarData([...funds].reverse(), [...txs].reverse(), [...navs].reverse())
    expect(reversed).toEqual(data)
  })

  it('同日多笔按 date, id 顺序推进成本基础（乱序输入一致）', () => {
    const sameDayFunds = [mkFund('000009', '测试基金E')]
    const sameDayTxs = [
      mkTx(2, '2026-02-01', '卖出', '000009', -150, -100),
      mkTx(1, '2026-02-01', '买入', '000009', 200, 200)
    ]
    const sameDayNavs = [nav('000009', '2026-02-01', 1), nav('000009', '2026-02-02', 1.5)]
    const same = computeCalendarData(sameDayFunds, sameDayTxs, sameDayNavs)
    // 先买 200 份（成本 200）再卖 100 份（消耗成本 100、回款 150 → 已实现 50）：
    // 02-01 剩 100 份 ×1 − 成本 100 + 已实现 50 = 50；02-02 净值 1.5 → 150 − 100 + 50 = 100
    expect(same.days).toEqual([
      { date: '2026-02-01', profit: null, fundProfits: [] },
      {
        date: '2026-02-02',
        profit: 50,
        fundProfits: [{ fundCode: '000009', name: '测试基金E', profit: 50 }]
      }
    ])
  })
})

describe('summarizeCalendarPeriod — 区间收益明细', () => {
  // 跨年 / 跨月边界数据集（全部虚构）：
  // A：12-31 买入 → 01-02/01-05/01-31 净值上涨 → 01-03 分红现金 → 01-31 加仓 → 02-28、03-01 上涨
  // B：12-31 买入 → 01-02/01-05/01-31 上涨 → 02-01 分红现金 → 02-28 加仓 → 03-01 上涨
  const funds = [mkFund('000001', '测试基金A'), mkFund('000002', '测试基金B')]
  const txs: TransactionRow[] = [
    mkTx(1, '2025-12-31', '买入', '000001', 1000, 1000),
    mkTx(2, '2025-12-31', '买入', '000002', 500, 500),
    mkTx(3, '2026-01-03', '分红现金', '000001', 50, null),
    mkTx(4, '2026-01-31', '买入', '000001', 300, 300),
    mkTx(5, '2026-02-01', '分红现金', '000002', 20, null),
    mkTx(6, '2026-02-28', '买入', '000002', 200, 200)
  ]
  const navs: NavPoint[] = [
    nav('000001', '2025-12-31', 1),
    nav('000002', '2025-12-31', 1),
    nav('000001', '2026-01-02', 1.1),
    nav('000002', '2026-01-02', 1.1),
    nav('000001', '2026-01-05', 1.2),
    nav('000002', '2026-01-05', 1.2),
    nav('000001', '2026-01-31', 1.3),
    nav('000002', '2026-01-31', 1.3),
    nav('000001', '2026-02-28', 1.4),
    nav('000002', '2026-02-28', 1.4),
    nav('000001', '2026-03-01', 1.5),
    nav('000002', '2026-03-01', 1.3)
  ]
  const data = computeCalendarData(funds, txs, navs)
  const summarize = (startDate: string, endDate: string): ReturnType<typeof summarizeCalendarPeriod> =>
    summarizeCalendarPeriod(data.days, data.transactions, startDate, endDate)

  it('区间内没有数据日返回 null', () => {
    expect(summarize('2026-01-06', '2026-01-30')).toBeNull()
    expect(summarize('2026-02-02', '2026-02-27')).toBeNull()
    expect(summarize('2026-04-01', '2026-04-30')).toBeNull()
    expect(summarizeCalendarPeriod([], [], '2026-01-01', '2026-01-31')).toBeNull()
  })

  it('只含首个数据日：profit 为 null、fundProfits 为空、区间流水照列', () => {
    expect(summarize('2025-12-31', '2025-12-31')).toEqual({
      profit: null,
      fundProfits: [],
      transactions: [
        { id: 1, date: '2025-12-31', type: '买入', fundCode: '000001', fundName: '测试基金A', amount: 1000 },
        { id: 2, date: '2025-12-31', type: '买入', fundCode: '000002', fundName: '测试基金B', amount: 500 }
      ]
    })
  })

  it('含首日但已有有定义的日收益：只累加有定义的日收益', () => {
    expect(summarize('2025-12-31', '2026-01-02')).toEqual({
      profit: 150,
      fundProfits: [
        { fundCode: '000001', name: '测试基金A', profit: 100 },
        { fundCode: '000002', name: '测试基金B', profit: 50 }
      ],
      transactions: [
        { id: 1, date: '2025-12-31', type: '买入', fundCode: '000001', fundName: '测试基金A', amount: 1000 },
        { id: 2, date: '2025-12-31', type: '买入', fundCode: '000002', fundName: '测试基金B', amount: 500 }
      ]
    })
  })

  it('自然月区间：收益 = 区间内日收益之和，逐基金贡献汇总与区间流水正确', () => {
    // 1 月数据日：01-02（+150）、01-03（+50）、01-05（+150）、01-31（+240）
    const jan = summarize('2026-01-01', '2026-01-31')!
    expect(jan.profit).toBeCloseTo(590, 9)
    expect(jan.fundProfits).toEqual([
      { fundCode: '000001', name: '测试基金A', profit: expect.closeTo(440, 9) },
      { fundCode: '000002', name: '测试基金B', profit: expect.closeTo(150, 9) }
    ])
    expect(jan.transactions.map((t) => t.id)).toEqual([3, 4])
    const contribSum = jan.fundProfits.reduce((s, f) => s + f.profit, 0)
    expect(contribSum).toBeCloseTo(jan.profit!, 9)
  })

  it('区间收益与「区间末数据日累计盈亏 − 区间前最后数据日累计盈亏」等价', () => {
    const cumulative = (date: string): number =>
      data.days.filter((d) => d.date <= date).reduce((s, d) => s + (d.profit ?? 0), 0)
    // 01-03..01-31：区间内日收益 50 + 150 + 240 = 440；累计 01-31（590）− 累计 01-02（150）= 440
    const period = summarize('2026-01-03', '2026-01-31')!
    expect(period.profit).toBeCloseTo(440, 9)
    expect(period.profit).toBeCloseTo(cumulative('2026-01-31') - cumulative('2026-01-02'), 9)
    // 02-01..03-01：20 + 260 + 60 = 340；累计 03-01（930）− 累计 01-31（590）= 340
    // 注：03-01 的 B 净值 1.3（低于 02-28 的 1.4），故 03-01 日收益为 A +130、B −70 = +60
    const span = summarize('2026-02-01', '2026-03-01')!
    expect(span.profit).toBeCloseTo(340, 9)
    expect(span.profit).toBeCloseTo(cumulative('2026-03-01') - cumulative('2026-01-31'), 9)
  })

  it('区间内贡献合计为 0 的基金仍列出（含 0 贡献）', () => {
    // 01-03 当日：A +50、B 0
    expect(summarize('2026-01-03', '2026-01-03')).toEqual({
      profit: 50,
      fundProfits: [
        { fundCode: '000001', name: '测试基金A', profit: expect.closeTo(50, 9) },
        { fundCode: '000002', name: '测试基金B', profit: 0 }
      ],
      transactions: [
        { id: 3, date: '2026-01-03', type: '分红现金', fundCode: '000001', fundName: '测试基金A', amount: 50 }
      ]
    })
  })

  it('大小月边界：2 月 28 日包含在 2 月区间，3 月 1 日不包含', () => {
    const feb = summarize('2026-02-01', '2026-02-28')!
    // 02-01（+20）+ 02-28（+260）= 280；A 累计 440→570（+130），B 170→300（+130，含分红 20）
    expect(feb.profit).toBeCloseTo(280, 9)
    expect(feb.fundProfits).toEqual([
      { fundCode: '000001', name: '测试基金A', profit: expect.closeTo(130, 9) },
      { fundCode: '000002', name: '测试基金B', profit: expect.closeTo(150, 9) }
    ])
    expect(feb.transactions.map((t) => t.id)).toEqual([5, 6])
    expect(summarize('2026-02-28', '2026-02-28')!.profit).toBeCloseTo(260, 9)
    expect(summarize('2026-03-01', '2026-03-01')!.profit).toBeCloseTo(60, 9)
  })

  it('跨月区间端点包含：01-31 与 02-01 都计入', () => {
    const cross = summarize('2026-01-31', '2026-02-01')!
    expect(cross.profit).toBeCloseTo(260, 9) // 01-31 +240、02-01 +20
    expect(cross.fundProfits).toEqual([
      { fundCode: '000001', name: '测试基金A', profit: expect.closeTo(190, 9) },
      { fundCode: '000002', name: '测试基金B', profit: expect.closeTo(70, 9) }
    ])
    expect(cross.transactions.map((t) => t.id)).toEqual([4, 5])
  })

  it('跨年区间端点包含：2025-12-31 与 2026 年数据日一并汇总', () => {
    const cross = summarize('2025-12-31', '2026-01-05')!
    expect(cross.profit).toBeCloseTo(350, 9) // 首日无基准 + 150 + 50 + 150
    expect(cross.transactions.map((t) => t.id)).toEqual([1, 2, 3])
  })

  it('无流水的区间返回空流水数组', () => {
    expect(summarize('2026-03-01', '2026-03-01')!.transactions).toEqual([])
  })

  it('流水过滤：端点包含、含非数据日流水、按 date, id 升序', () => {
    const days: CalendarDay[] = [
      {
        date: '2026-04-02',
        profit: 10,
        fundProfits: [
          { fundCode: '000001', name: '测试基金A', profit: 10 },
          { fundCode: '000002', name: '测试基金B', profit: 0 }
        ]
      }
    ]
    const tx = (id: number, date: string, fundCode: string): CalendarTransaction => ({
      id,
      date,
      type: '买入',
      fundCode,
      fundName: fundCode === '000001' ? '测试基金A' : '测试基金B',
      amount: 100
    })
    const transactions = [
      tx(4, '2026-04-04', '000002'), // 区间后
      tx(1, '2026-04-03', '000002'), // 非数据日（区间内）
      tx(3, '2026-04-02', '000002'),
      tx(5, '2026-04-01', '000001'), // 区间前
      tx(2, '2026-04-02', '000001')
    ]
    const detail = summarizeCalendarPeriod(days, transactions, '2026-04-02', '2026-04-03')!
    expect(detail.profit).toBe(10)
    expect(detail.transactions.map((t) => t.id)).toEqual([2, 3, 1])
  })
})
