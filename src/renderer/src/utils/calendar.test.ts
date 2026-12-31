import { describe, expect, it } from 'vitest'
import type {
  CalendarData,
  CalendarDay,
  CalendarFundProfit,
  CalendarTransaction
} from '../../../engine'
import {
  buildCalendarView,
  clickCalendarBlock,
  formatProfitShort,
  formatSignedMoney,
  goToLatest,
  initialCalendarState,
  profitTier,
  rankContributions,
  switchCalendarGranularity,
  turnCalendarPage,
  type CalendarDayCell,
  type CalendarState,
  type DayCalendarView,
  type MonthCalendarView,
  type WeekCalendarView
} from './calendar'

function calendarDay(date: string, profit: number | null): CalendarDay {
  return {
    date,
    profit,
    fundProfits:
      profit === null ? [] : [{ fundCode: '100001', name: '虚构基金A', profit }]
  }
}

function calendarData(
  days: CalendarDay[],
  transactions: CalendarTransaction[] = []
): CalendarData {
  return { days, transactions }
}

function transaction(id: number, date: string, amount: number): CalendarTransaction {
  return { id, date, type: '买入', fundCode: '100001', fundName: '虚构基金A', amount }
}

const EMPTY_DATA: CalendarData = calendarData([])

function dayView(data: CalendarData, state: CalendarState, today: string): DayCalendarView {
  const view = buildCalendarView(data, state, today)
  if (view.granularity !== 'day') throw new Error('应为日粒度视图')
  return view
}

function weekView(data: CalendarData, state: CalendarState, today: string): WeekCalendarView {
  const view = buildCalendarView(data, state, today)
  if (view.granularity !== 'week') throw new Error('应为周粒度视图')
  return view
}

function monthView(data: CalendarData, state: CalendarState, today: string): MonthCalendarView {
  const view = buildCalendarView(data, state, today)
  if (view.granularity !== 'month') throw new Error('应为月粒度视图')
  return view
}

function cellsOf(view: DayCalendarView): Map<string, CalendarDayCell> {
  const cells = view.weeks
    .flat()
    .filter((c): c is CalendarDayCell => c !== null)
  return new Map(cells.map((c) => [c.date, c]))
}

describe('formatProfitShort — 块内缩略金额', () => {
  it('正数带「+」号，不足 1 万时两位小数 + 千分位', () => {
    expect(formatProfitShort(1234.5)).toBe('+1,234.50')
    expect(formatProfitShort(0.5)).toBe('+0.50')
    expect(formatProfitShort(9999.99)).toBe('+9,999.99')
  })

  it('|金额| ≥ 1 万时缩略为两位小数的万元', () => {
    expect(formatProfitShort(10000)).toBe('+1.00万')
    expect(formatProfitShort(12345.67)).toBe('+1.23万')
    expect(formatProfitShort(100000)).toBe('+10.00万')
  })

  it('负数保留负号，万以上与万以下各自格式', () => {
    expect(formatProfitShort(-1234.5)).toBe('-1,234.50')
    expect(formatProfitShort(-10000)).toBe('-1.00万')
    expect(formatProfitShort(-12345.67)).toBe('-1.23万')
  })

  it('0 不带正负号；无基准（null）显示「—」', () => {
    expect(formatProfitShort(0)).toBe('0.00')
    expect(formatProfitShort(-0)).toBe('0.00')
    expect(formatProfitShort(null)).toBe('—')
  })
})

describe('rankContributions — 明细贡献过滤与排序', () => {
  const contribution = (fundCode: string, profit: number): CalendarFundProfit => ({
    fundCode,
    name: `虚构基金${fundCode}`,
    profit
  })

  it('0 贡献不列；按 |金额| 降序、同值按基金代码升序', () => {
    const ranked = rankContributions([
      contribution('100003', 0),
      contribution('100002', -50),
      contribution('100001', 50),
      contribution('100004', 200),
      contribution('100000', -50)
    ])
    expect(ranked.map((f) => [f.fundCode, f.profit])).toEqual([
      ['100004', 200],
      ['100000', -50],
      ['100001', 50],
      ['100002', -50]
    ])
  })

  it('空列表或全为 0 贡献时返回空数组', () => {
    expect(rankContributions([])).toEqual([])
    expect(rankContributions([contribution('100001', 0)])).toEqual([])
  })
})

describe('formatSignedMoney — 完整带符号金额（tooltip 用）', () => {
  it('正数带「+」号、两位小数、千分位，不缩略', () => {
    expect(formatSignedMoney(12345.67)).toBe('+12,345.67')
    expect(formatSignedMoney(1000)).toBe('+1,000.00')
  })

  it('负数带负号；0 无符号；无定义显示「—」', () => {
    expect(formatSignedMoney(-12345.67)).toBe('-12,345.67')
    expect(formatSignedMoney(0)).toBe('0.00')
    expect(formatSignedMoney(null)).toBe('—')
  })
})

describe('profitTier — 底色 4 档', () => {
  it('边界：≤25% 为 1 档、≤50% 为 2 档、≤75% 为 3 档、>75% 为 4 档', () => {
    expect(profitTier(25, 100)).toBe(1)
    expect(profitTier(26, 100)).toBe(2)
    expect(profitTier(50, 100)).toBe(2)
    expect(profitTier(51, 100)).toBe(3)
    expect(profitTier(75, 100)).toBe(3)
    expect(profitTier(76, 100)).toBe(4)
    expect(profitTier(100, 100)).toBe(4)
  })

  it('负收益按绝对值分档', () => {
    expect(profitTier(-25, 100)).toBe(1)
    expect(profitTier(-50, 100)).toBe(2)
    expect(profitTier(-75, 100)).toBe(3)
    expect(profitTier(-100, 100)).toBe(4)
  })

  it('0、无定义、M 不存在或 M = 0 时不着色（0 档）', () => {
    expect(profitTier(0, 100)).toBe(0)
    expect(profitTier(null, 100)).toBe(0)
    expect(profitTier(10, null)).toBe(0)
    expect(profitTier(10, 0)).toBe(0)
  })
})

describe('buildCalendarView — 日粒度月历网格', () => {
  const nov2026: CalendarState = {
    granularity: 'day',
    year: 2026,
    month: 11,
    selectedKey: null
  }

  it('2026 年 11 月：周一→周日 7 列、6 行，月首尾补位留空不显示邻月日期', () => {
    const view = dayView(EMPTY_DATA, nov2026, '2026-12-01')

    expect(view.title).toBe('2026年11月')
    expect(view.totalLabel).toBe('当月收益')
    expect(view.year).toBe(2026)
    expect(view.month).toBe(11)
    expect(view.weeks).toHaveLength(6)
    for (const row of view.weeks) expect(row).toHaveLength(7)
    // 2026-11-01 是周日：首行前 6 格为补位
    expect(view.weeks[0].slice(0, 6)).toEqual([null, null, null, null, null, null])
    expect(view.weeks[0][6]).toEqual({
      date: '2026-11-01',
      day: 1,
      isToday: false,
      block: null
    })
    // 11-30 落在最后一行第 1 列，其后为补位
    expect(view.weeks[5][0]).toEqual({
      date: '2026-11-30',
      day: 30,
      isToday: false,
      block: null
    })
    expect(view.weeks[5].slice(1)).toEqual([null, null, null, null, null, null])
    const cells = [...cellsOf(view).values()]
    expect(cells).toHaveLength(30)
    expect(cells[0].date).toBe('2026-11-01')
    expect(cells[29].date).toBe('2026-11-30')
    expect(view.blocks).toEqual([])
    expect(view.hasData).toBe(false)
    expect(view.total).toBeNull()
    expect(view.maxAbs).toBeNull()
  })

  it('2026 年 2 月：周日起始的 28 天月份为 5 行', () => {
    const view = dayView(
      EMPTY_DATA,
      { granularity: 'day', year: 2026, month: 2, selectedKey: null },
      '2026-12-01'
    )

    expect(view.weeks).toHaveLength(5)
    expect(view.weeks[0][6]).toEqual({
      date: '2026-02-01',
      day: 1,
      isToday: false,
      block: null
    })
    expect(view.weeks[4][5]).toEqual({
      date: '2026-02-28',
      day: 28,
      isToday: false,
      block: null
    })
    expect(view.weeks[4][6]).toBeNull()
  })

  it('周一起始的 28 天月份也固定 5 行（补位行留空）', () => {
    const view = dayView(
      EMPTY_DATA,
      { granularity: 'day', year: 2021, month: 2, selectedKey: null },
      '2026-12-01'
    )

    expect(view.weeks).toHaveLength(5)
    expect(view.weeks[0][0]).toEqual({
      date: '2021-02-01',
      day: 1,
      isToday: false,
      block: null
    })
    expect(view.weeks[3][6]).toEqual({
      date: '2021-02-28',
      day: 28,
      isToday: false,
      block: null
    })
    expect(view.weeks[4]).toEqual([null, null, null, null, null, null, null])
  })

  it('数据日格挂可点块、非数据日与补位格无块；今天格即使无数据也标出', () => {
    const data = calendarData([
      calendarDay('2026-11-02', 100),
      calendarDay('2026-11-20', -50)
    ])
    const view = dayView(data, nov2026, '2026-11-03')
    const cells = cellsOf(view)

    expect(cells.get('2026-11-02')!.block).toMatchObject({
      key: 'day:2026-11-02',
      startDate: '2026-11-02',
      endDate: '2026-11-02',
      label: '2',
      rangeText: '2026-11-02'
    })
    expect(cells.get('2026-11-02')!.block!.detail?.profit).toBe(100)
    expect(cells.get('2026-11-03')!.block).toBeNull()
    expect(cells.get('2026-11-03')!.isToday).toBe(true)
    expect(cells.get('2026-11-02')!.isToday).toBe(false)
    expect(view.weeks[0][0]).toBeNull()
    expect(view.blocks.map((b) => b.key)).toEqual(['day:2026-11-02', 'day:2026-11-20'])
    expect(view.hasData).toBe(true)
    expect(cells.get('2026-11-01')!.isToday).toBe(false)
  })

  it('今天不在展示月份时没有任何格标为今天', () => {
    const view = dayView(EMPTY_DATA, nov2026, '2026-12-01')
    const cells = [...cellsOf(view).values()]

    expect(cells.some((c) => c.isToday)).toBe(false)
  })
})

describe('buildCalendarView — 周粒度年视图（ISO 自然周）', () => {
  const weekState = (year: number): CalendarState => ({
    granularity: 'week',
    year,
    month: 1,
    selectedKey: null
  })

  it('2026 年共 53 周：W01 与 W53 跨年，按周四归属 2026 年 1 月 / 12 月', () => {
    const view = weekView(EMPTY_DATA, weekState(2026), '2027-01-04')

    expect(view.title).toBe('2026年')
    expect(view.totalLabel).toBe('当年收益')
    expect(view.blocks).toHaveLength(53)
    expect(view.blocks[0]).toMatchObject({
      key: 'week:2026-W01',
      startDate: '2025-12-29',
      endDate: '2026-01-04',
      label: '12/29',
      rangeText: '2025-12-29 ~ 2026-01-04'
    })
    expect(view.blocks.at(-1)).toMatchObject({
      key: 'week:2026-W53',
      startDate: '2026-12-28',
      endDate: '2027-01-03',
      label: '12/28',
      rangeText: '2026-12-28 ~ 2027-01-03'
    })
  })

  it('12 个月分区：周块按时间升序归入周四所在月，分区标题为 1月…12月', () => {
    const view = weekView(EMPTY_DATA, weekState(2026), '2027-01-04')
    const keysOf = (month: number): string[] =>
      view.sections[month - 1].blocks.map((b) => b.key)

    expect(view.sections.map((s) => s.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(view.sections.map((s) => s.title)).toEqual([
      '1月',
      '2月',
      '3月',
      '4月',
      '5月',
      '6月',
      '7月',
      '8月',
      '9月',
      '10月',
      '11月',
      '12月'
    ])
    expect(keysOf(1)).toEqual([
      'week:2026-W01',
      'week:2026-W02',
      'week:2026-W03',
      'week:2026-W04',
      'week:2026-W05'
    ])
    expect(view.sections[0].blocks.map((b) => b.label)).toEqual([
      '12/29',
      '01/05',
      '01/12',
      '01/19',
      '01/26'
    ])
    // W05 周四为 2026-01-29，归属 1 月；W06 周一起于 02-02，归属 2 月
    expect(keysOf(2)).toEqual([
      'week:2026-W06',
      'week:2026-W07',
      'week:2026-W08',
      'week:2026-W09'
    ])
    expect(keysOf(12)).toEqual([
      'week:2026-W49',
      'week:2026-W50',
      'week:2026-W51',
      'week:2026-W52',
      'week:2026-W53'
    ])
    expect(view.sections[11].blocks.map((b) => b.label)).toEqual([
      '11/30',
      '12/07',
      '12/14',
      '12/21',
      '12/28'
    ])
    expect(view.sections.reduce((sum, s) => sum + s.blocks.length, 0)).toBe(53)
    expect(view.blocks).toEqual(view.sections.flatMap((s) => s.blocks))
    // 每条自然周恰好出现一次
    expect(new Set(view.blocks.map((b) => b.key)).size).toBe(53)
  })

  it('2025 年共 52 周；2025-12-29 属于 2026-W01，不在 2025 年视图中', () => {
    const view = weekView(EMPTY_DATA, weekState(2025), '2025-12-29')

    expect(view.blocks).toHaveLength(52)
    expect(view.blocks.map((b) => b.key)[0]).toBe('week:2025-W01')
    expect(view.blocks[0]).toMatchObject({
      startDate: '2024-12-30',
      endDate: '2025-01-05',
      label: '12/30'
    })
    expect(view.blocks.at(-1)).toMatchObject({
      key: 'week:2025-W52',
      startDate: '2025-12-22',
      endDate: '2025-12-28',
      label: '12/22'
    })
    expect(
      view.blocks.some((b) => b.startDate <= '2025-12-29' && '2025-12-29' <= b.endDate)
    ).toBe(false)
  })

  it('ISO 53 周年示例：2020 年为 53 周', () => {
    expect(weekView(EMPTY_DATA, weekState(2020), '2021-01-04').blocks).toHaveLength(53)
  })
})

describe('buildCalendarView — 月粒度年视图（4×3，1 月到 12 月行优先）', () => {
  const monthState = (year: number): CalendarState => ({
    granularity: 'month',
    year,
    month: 1,
    selectedKey: null
  })

  it('12 个月块按 1 月到 12 月排序，标签为「1月」…「12月」，范围为自然月', () => {
    const view = monthView(EMPTY_DATA, monthState(2026), '2026-12-31')

    expect(view.title).toBe('2026年')
    expect(view.totalLabel).toBe('当年收益')
    expect(view.blocks.map((b) => b.key)).toEqual([
      'month:2026-01',
      'month:2026-02',
      'month:2026-03',
      'month:2026-04',
      'month:2026-05',
      'month:2026-06',
      'month:2026-07',
      'month:2026-08',
      'month:2026-09',
      'month:2026-10',
      'month:2026-11',
      'month:2026-12'
    ])
    expect(view.blocks.map((b) => b.label)).toEqual([
      '1月',
      '2月',
      '3月',
      '4月',
      '5月',
      '6月',
      '7月',
      '8月',
      '9月',
      '10月',
      '11月',
      '12月'
    ])
    expect(view.blocks[0]).toMatchObject({
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      rangeText: '2026年1月'
    })
    expect(view.blocks[1]).toMatchObject({
      startDate: '2026-02-01',
      endDate: '2026-02-28',
      rangeText: '2026年2月'
    })
    expect(view.blocks[3]).toMatchObject({ startDate: '2026-04-01', endDate: '2026-04-30' })
    expect(view.blocks[11]).toMatchObject({
      key: 'month:2026-12',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      rangeText: '2026年12月'
    })
  })

  it('闰年 2 月范围为 29 日', () => {
    const view = monthView(EMPTY_DATA, monthState(2024), '2026-12-31')
    expect(view.blocks[1]).toMatchObject({
      startDate: '2024-02-01',
      endDate: '2024-02-29'
    })
  })
})

describe('块收益与明细 — 统一经 summarizeCalendarPeriod 聚合', () => {
  // 虚构数据：跨年首日（无基准）、1 月多日、2 月单日；流水含 01-04 非数据日流水
  const data = calendarData(
    [
      calendarDay('2025-12-31', null),
      calendarDay('2026-01-02', 150),
      calendarDay('2026-01-03', -30),
      calendarDay('2026-01-05', 20),
      calendarDay('2026-02-10', 1000)
    ],
    [
      transaction(1, '2026-01-02', 1000),
      transaction(2, '2026-01-03', -200),
      transaction(3, '2026-01-04', 50),
      transaction(4, '2026-01-05', 300),
      transaction(5, '2026-02-10', 800)
    ]
  )

  it('日块：当日收益与明细，流水标记只认当日', () => {
    const view = dayView(
      data,
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    const byKey = new Map(view.blocks.map((b) => [b.key, b]))

    expect(view.blocks.map((b) => b.key)).toEqual([
      'day:2026-01-02',
      'day:2026-01-03',
      'day:2026-01-05'
    ])
    expect(byKey.get('day:2026-01-02')!.detail).toEqual({
      profit: 150,
      fundProfits: [{ fundCode: '100001', name: '虚构基金A', profit: 150 }],
      transactions: [transaction(1, '2026-01-02', 1000)]
    })
    expect(byKey.get('day:2026-01-02')!.profitText).toBe('+150.00')
    expect(byKey.get('day:2026-01-02')!.tooltip).toBe('2026-01-02 · +150.00')
    expect(byKey.get('day:2026-01-03')!.profitText).toBe('-30.00')
    // 01-04 有流水但不是数据日：当天没有块
    expect(cellsOf(view).get('2026-01-04')!.block).toBeNull()
    expect(view.hasData).toBe(true)
    expect(view.total).toBe(140)
    expect(view.maxAbs).toBe(150)
  })

  it('周块：区间内各日收益之和，明细含区间内全部流水（含非数据日）', () => {
    const view = weekView(
      data,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    const byKey = new Map(view.blocks.map((b) => [b.key, b]))
    const w01 = byKey.get('week:2026-W01')!
    const w02 = byKey.get('week:2026-W02')!
    const w03 = byKey.get('week:2026-W03')!

    // W01（2025-12-29 ~ 2026-01-04）：首日 null 不计 + 01-02 150 + 01-03 -30 = 120
    expect(w01.detail!.profit).toBe(120)
    expect(w01.profitText).toBe('+120.00')
    expect(w01.detail!.transactions.map((t) => t.id)).toEqual([1, 2, 3])
    // W02（2026-01-05 ~ 2026-01-11）：仅 01-05 +20
    expect(w02.detail!.profit).toBe(20)
    expect(w02.detail!.transactions.map((t) => t.id)).toEqual([4])
    // W03 无数据日：空白、不可点
    expect(w03.detail).toBeNull()
    expect(w03.profitText).toBe('')
    expect(w03.tooltip).toBe('2026-01-12 ~ 2026-01-18 · —')
    expect(view.hasData).toBe(true)
    // 全年：W01 120 + W02 20 + 2026-02-10 1000 = 1140
    expect(view.total).toBe(1140)
    expect(view.maxAbs).toBe(1000)
  })

  it('月块：自然月区间聚合；2025-12-31 不属于 2026 年 1 月', () => {
    const view = monthView(
      data,
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    const jan = view.blocks[0]
    const feb = view.blocks[1]

    expect(jan.detail!.profit).toBe(140)
    expect(jan.detail!.transactions.map((t) => t.id)).toEqual([1, 2, 3, 4])
    expect(jan.profitText).toBe('+140.00')
    expect(feb.detail!.profit).toBe(1000)
    expect(feb.detail!.transactions.map((t) => t.id)).toEqual([5])
    expect(view.blocks[2].detail).toBeNull()
    expect(view.blocks[2].profitText).toBe('')
    expect(view.total).toBe(1140)
    expect(view.maxAbs).toBe(1000)
  })

  it('跨年周归属：2025-12-31 计入 2026-W01，2025 年周视图无数据日', () => {
    const y2026 = weekView(
      data,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(y2026.blocks[0].detail!.profit).toBe(120)

    const y2025 = weekView(
      data,
      { granularity: 'week', year: 2025, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(y2025.hasData).toBe(false)
    expect(y2025.total).toBeNull()
    expect(y2025.blocks.every((b) => b.detail === null && b.profitText === '')).toBe(true)
  })

  it('流水标记：周/月块含区间内任意流水，无流水的块不标记', () => {
    const onlyDays = calendarData(
      [calendarDay('2026-01-02', 10), calendarDay('2026-01-03', 20)],
      [transaction(1, '2026-01-02', 500)]
    )
    const dayBlocks = dayView(
      onlyDays,
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    ).blocks
    const idsOf = (block: { detail: { transactions: CalendarTransaction[] } | null }): number[] =>
      block.detail === null ? [] : block.detail.transactions.map((t) => t.id)
    expect(idsOf(dayBlocks.find((b) => b.key === 'day:2026-01-02')!)).toEqual([1])
    expect(idsOf(dayBlocks.find((b) => b.key === 'day:2026-01-03')!)).toEqual([])

    const weekBlocks = weekView(
      onlyDays,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    ).blocks
    expect(idsOf(weekBlocks.find((b) => b.key === 'week:2026-W01')!)).toEqual([1])
    expect(idsOf(weekBlocks.find((b) => b.key === 'week:2026-W02')!)).toEqual([])

    const monthBlocks = monthView(
      onlyDays,
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    ).blocks
    expect(idsOf(monthBlocks[0])).toEqual([1])
    expect(idsOf(monthBlocks[1])).toEqual([])
  })
})

describe('周期合计、底色最大值与分档', () => {
  it('日视图合计忽略 null，全部无定义返回 null，视图内无数据日 hasData 为 false', () => {
    const firstDayOnly = dayView(
      calendarData([calendarDay('2026-01-01', null)]),
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    const firstBlock = firstDayOnly.blocks[0]
    expect(firstDayOnly.hasData).toBe(true)
    expect(firstDayOnly.total).toBeNull()
    expect(firstDayOnly.maxAbs).toBeNull()
    expect(firstBlock.detail!.profit).toBeNull()
    expect(firstBlock.profitText).toBe('—')
    expect(firstBlock.tooltip).toBe('2026-01-01 · —')
    expect(firstBlock.tier).toBe(0)
    expect(firstDayOnly.weeks[0][3]!.block).not.toBeNull()

    const withDefined = dayView(
      calendarData([calendarDay('2026-01-01', null), calendarDay('2026-01-02', 100)]),
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(withDefined.total).toBe(100)
    expect(withDefined.maxAbs).toBe(100)
    expect(withDefined.blocks.map((b) => b.tier)).toEqual([0, 4])
    expect(withDefined.blocks[0].profitText).toBe('—')
    expect(withDefined.blocks[1].profitText).toBe('+100.00')
  })

  it('周视图只含首个数据日：hasData 为 true、当年收益为 null、块显示「—」', () => {
    const view = weekView(
      calendarData([calendarDay('2026-01-01', null)]),
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    const w01 = view.blocks[0]
    expect(view.hasData).toBe(true)
    expect(view.total).toBeNull()
    expect(view.maxAbs).toBeNull()
    expect(w01.detail).not.toBeNull()
    expect(w01.profitText).toBe('—')
    expect(w01.tooltip).toBe('2025-12-29 ~ 2026-01-04 · —')
    expect(w01.tier).toBe(0)
    expect(view.blocks[1].profitText).toBe('')
  })

  it('月视图只含首个数据日：hasData 为 true、当年收益为 null；1 月块「—」、2 月块留白', () => {
    const view = monthView(
      calendarData([calendarDay('2026-01-01', null)]),
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(view.hasData).toBe(true)
    expect(view.total).toBeNull()
    expect(view.maxAbs).toBeNull()
    expect(view.blocks[0].profitText).toBe('—')
    expect(view.blocks[0].tier).toBe(0)
    expect(view.blocks[1].profitText).toBe('')
    expect(view.blocks[1].detail).toBeNull()
  })

  it('日视图分档边界：M = 100 时 25/50/75/100 对应 1/2/3/4 档，0 与无基准不着色', () => {
    const view = dayView(
      calendarData([
        calendarDay('2026-01-01', null),
        calendarDay('2026-01-02', 25),
        calendarDay('2026-01-03', 50),
        calendarDay('2026-01-04', 75),
        calendarDay('2026-01-05', 100),
        calendarDay('2026-01-06', -100),
        calendarDay('2026-01-07', 0)
      ]),
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )

    expect(view.maxAbs).toBe(100)
    expect(view.total).toBe(150)
    expect(view.blocks.map((b) => [b.key, b.tier])).toEqual([
      ['day:2026-01-01', 0],
      ['day:2026-01-02', 1],
      ['day:2026-01-03', 2],
      ['day:2026-01-04', 3],
      ['day:2026-01-05', 4],
      ['day:2026-01-06', 4],
      ['day:2026-01-07', 0]
    ])
  })

  it('M = 0（全部有定义收益为 0）时不着色', () => {
    const view = dayView(
      calendarData([
        calendarDay('2026-01-01', null),
        calendarDay('2026-01-02', 0),
        calendarDay('2026-01-03', 0)
      ]),
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(view.hasData).toBe(true)
    expect(view.total).toBe(0)
    expect(view.maxAbs).toBe(0)
    expect(view.blocks.map((b) => b.tier)).toEqual([0, 0, 0])
    expect(view.blocks.map((b) => b.profitText)).toEqual(['—', '0.00', '0.00'])
  })

  it('最大底色值取当前视图内非 null 块的最大 |收益|，跨月/跨年块各自计算', () => {
    const data = calendarData([
      calendarDay('2026-01-02', 100),
      calendarDay('2026-01-03', -40),
      calendarDay('2026-03-03', 1000)
    ])
    const jan = dayView(
      data,
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(jan.maxAbs).toBe(100)
    expect(jan.blocks.map((b) => b.tier)).toEqual([4, 2])

    const year = monthView(
      data,
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(year.maxAbs).toBe(1000)
    expect(year.blocks[0].detail!.profit).toBe(60)
    expect(year.blocks[0].tier).toBe(1)
    expect(year.blocks[2].detail!.profit).toBe(1000)
    expect(year.blocks[2].tier).toBe(4)
    expect(year.total).toBe(1060)
  })
})

describe('tooltip 完整金额与今天标记', () => {
  it('各粒度 tooltip 显示不缩略的完整带符号金额与日期/区间范围', () => {
    const data = calendarData([
      calendarDay('2026-01-02', 12345.67),
      calendarDay('2026-02-02', -12345.67)
    ])

    const janDays = dayView(
      data,
      { granularity: 'day', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    )
    expect(janDays.blocks[0].profitText).toBe('+1.23万')
    expect(janDays.blocks[0].tooltip).toBe('2026-01-02 · +12,345.67')

    const febDays = dayView(
      data,
      { granularity: 'day', year: 2026, month: 2, selectedKey: null },
      '2026-12-31'
    )
    expect(febDays.blocks[0].profitText).toBe('-1.23万')
    expect(febDays.blocks[0].tooltip).toBe('2026-02-02 · -12,345.67')

    const weeks = weekView(
      data,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    ).blocks
    expect(weeks.find((b) => b.key === 'week:2026-W01')!.tooltip).toBe(
      '2025-12-29 ~ 2026-01-04 · +12,345.67'
    )
    expect(weeks.find((b) => b.key === 'week:2026-W06')!.tooltip).toBe(
      '2026-02-02 ~ 2026-02-08 · -12,345.67'
    )

    const months = monthView(
      data,
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2026-12-31'
    ).blocks
    expect(months[0].tooltip).toBe('2026年1月 · +12,345.67')
    expect(months[1].tooltip).toBe('2026年2月 · -12,345.67')
  })

  it('今天落在展示视图内时标出所在块（即使无数据）；跨年周按归属年标记', () => {
    const year2026 = weekView(
      EMPTY_DATA,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2026-01-01'
    )
    expect(year2026.blocks.filter((b) => b.isToday).map((b) => b.key)).toEqual([
      'week:2026-W01'
    ])

    const lastWeek = weekView(
      EMPTY_DATA,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2027-01-01'
    )
    expect(lastWeek.blocks.filter((b) => b.isToday).map((b) => b.key)).toEqual([
      'week:2026-W53'
    ])

    const outside = weekView(
      EMPTY_DATA,
      { granularity: 'week', year: 2026, month: 1, selectedKey: null },
      '2025-12-28'
    )
    expect(outside.blocks.some((b) => b.isToday)).toBe(false)

    const months = monthView(
      EMPTY_DATA,
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2026-05-15'
    )
    expect(months.blocks.filter((b) => b.isToday).map((b) => b.key)).toEqual([
      'month:2026-05'
    ])

    const monthsOutside = monthView(
      EMPTY_DATA,
      { granularity: 'month', year: 2026, month: 1, selectedKey: null },
      '2027-01-01'
    )
    expect(monthsOutside.blocks.some((b) => b.isToday)).toBe(false)
  })

  it('今天是有数据日时，当日格与块均标出今天', () => {
    const view = dayView(
      calendarData([calendarDay('2026-11-02', 100)]),
      { granularity: 'day', year: 2026, month: 11, selectedKey: null },
      '2026-11-02'
    )
    const cell = cellsOf(view).get('2026-11-02')!
    expect(cell.isToday).toBe(true)
    expect(cell.block!.isToday).toBe(true)
  })
})

describe('选中态迁移 — 初始与点击', () => {
  const data = calendarData([
    calendarDay('2026-02-03', 10),
    calendarDay('2026-02-27', 20)
  ])

  it('初始：日粒度、含最新数据日的月份、选中最新数据日', () => {
    expect(initialCalendarState(data, '2026-12-31')).toEqual({
      granularity: 'day',
      year: 2026,
      month: 2,
      selectedKey: 'day:2026-02-27'
    })
  })

  it('初始：最新数据日是首日（无基准）也选中', () => {
    const firstDayOnly = calendarData([calendarDay('2026-01-01', null)])
    expect(initialCalendarState(firstDayOnly, '2026-12-31')).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-01'
    })
  })

  it('初始：全库无数据日时落到今天所在月，不选中', () => {
    expect(initialCalendarState(EMPTY_DATA, '2026-12-31')).toEqual({
      granularity: 'day',
      year: 2026,
      month: 12,
      selectedKey: null
    })
  })

  it('点击有数据块选中，再点同一块取消选中', () => {
    const initial = initialCalendarState(data, '2026-12-31')
    const selected = clickCalendarBlock(initial, data, 'day:2026-02-03')
    expect(selected.selectedKey).toBe('day:2026-02-03')

    const cleared = clickCalendarBlock(selected, data, 'day:2026-02-03')
    expect(cleared.selectedKey).toBeNull()
    expect(cleared.granularity).toBe('day')
    expect(cleared.year).toBe(2026)
    expect(cleared.month).toBe(2)
  })

  it('点击非数据日或不在当前周期的日期不改变选中态', () => {
    const initial = initialCalendarState(data, '2026-12-31')
    expect(clickCalendarBlock(initial, data, 'day:2026-02-04')).toEqual(initial)
    expect(clickCalendarBlock(initial, data, 'day:2026-03-01')).toEqual(initial)

    const cleared = clickCalendarBlock(initial, data, 'day:2026-02-27')
    expect(clickCalendarBlock(cleared, data, 'day:2026-02-04').selectedKey).toBeNull()
  })

  it('周/月块：有数据块可选可取消，无数据块点击无效', () => {
    const weekData = calendarData([calendarDay('2026-02-10', 10)])
    const weekBase: CalendarState = {
      granularity: 'week',
      year: 2026,
      month: 2,
      selectedKey: null
    }
    expect(clickCalendarBlock(weekBase, weekData, 'week:2026-W06')).toEqual(weekBase)
    const weekSelected = clickCalendarBlock(weekBase, weekData, 'week:2026-W07')
    expect(weekSelected.selectedKey).toBe('week:2026-W07')
    expect(clickCalendarBlock(weekSelected, weekData, 'week:2026-W07').selectedKey).toBeNull()

    const monthBase: CalendarState = {
      granularity: 'month',
      year: 2026,
      month: 2,
      selectedKey: null
    }
    expect(clickCalendarBlock(monthBase, weekData, 'month:2026-03')).toEqual(monthBase)
    const monthSelected = clickCalendarBlock(monthBase, weekData, 'month:2026-02')
    expect(monthSelected.selectedKey).toBe('month:2026-02')
    expect(clickCalendarBlock(monthSelected, weekData, 'month:2026-02').selectedKey).toBeNull()
  })

  it('首日无基准块（profit 为 null）仍可点击选中', () => {
    const firstDayOnly = calendarData([calendarDay('2026-01-01', null)])
    const initial = initialCalendarState(firstDayOnly, '2026-12-31')
    const cleared = clickCalendarBlock(initial, firstDayOnly, 'day:2026-01-01')
    expect(cleared.selectedKey).toBeNull()
    expect(clickCalendarBlock(cleared, firstDayOnly, 'day:2026-01-01').selectedKey).toBe(
      'day:2026-01-01'
    )

    const weekBase: CalendarState = {
      granularity: 'week',
      year: 2026,
      month: 1,
      selectedKey: null
    }
    expect(clickCalendarBlock(weekBase, firstDayOnly, 'week:2026-W01').selectedKey).toBe(
      'week:2026-W01'
    )
  })
})

describe('选中态迁移 — 翻页', () => {
  it('日粒度翻月：原选中块不在新周期时，自动选中新周期最后一个有数据块', () => {
    const data = calendarData([
      calendarDay('2026-01-15', 10),
      calendarDay('2026-02-03', 20),
      calendarDay('2026-02-27', 30),
      calendarDay('2026-03-10', 40),
      calendarDay('2026-03-25', 50)
    ])
    const feb2026: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 2,
      selectedKey: 'day:2026-02-27'
    }

    expect(turnCalendarPage(feb2026, data, 1)).toEqual({
      granularity: 'day',
      year: 2026,
      month: 3,
      selectedKey: 'day:2026-03-25'
    })
    expect(turnCalendarPage(feb2026, data, -1)).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-15'
    })
  })

  it('日粒度跨年翻页：12 月 ↔ 次年 1 月', () => {
    const data = calendarData([
      calendarDay('2025-12-20', 10),
      calendarDay('2026-01-10', 20),
      calendarDay('2026-12-15', 30),
      calendarDay('2027-01-05', 40)
    ])
    const jan2026: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-10'
    }

    const dec2025 = turnCalendarPage(jan2026, data, -1)
    expect(dec2025).toEqual({
      granularity: 'day',
      year: 2025,
      month: 12,
      selectedKey: 'day:2025-12-20'
    })
    expect(turnCalendarPage(dec2025, data, 1)).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-10'
    })

    // 2026-12 → 2027-01
    const dec2026: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 12,
      selectedKey: 'day:2026-12-15'
    }
    expect(turnCalendarPage(dec2026, data, 1)).toEqual({
      granularity: 'day',
      year: 2027,
      month: 1,
      selectedKey: 'day:2027-01-05'
    })
  })

  it('日粒度翻到无数据周期时清空选中；无选中时翻页保持无选中', () => {
    const data = calendarData([
      calendarDay('2026-02-03', 10),
      calendarDay('2026-04-10', 20)
    ])
    const initial = initialCalendarState(data, '2026-12-31')
    expect(initial).toMatchObject({ year: 2026, month: 4, selectedKey: 'day:2026-04-10' })

    const mar = turnCalendarPage(initial, data, -1)
    expect(mar).toEqual({
      granularity: 'day',
      year: 2026,
      month: 3,
      selectedKey: null
    })
    // 无选中翻回有数据的 4 月，仍保持无选中
    expect(turnCalendarPage(mar, data, 1)).toEqual({
      granularity: 'day',
      year: 2026,
      month: 4,
      selectedKey: null
    })

    // 有选中翻到无数据前/后的月份
    const feb: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 2,
      selectedKey: 'day:2026-02-03'
    }
    expect(turnCalendarPage(feb, data, -1)).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: null
    })
  })

  it('周粒度翻年：自动选中新 ISO 周年最后一个有数据周（含跨年周归属）', () => {
    const data = calendarData([
      calendarDay('2025-03-05', 10),
      calendarDay('2025-10-10', 20),
      calendarDay('2025-12-22', 30),
      calendarDay('2026-02-10', 40),
      calendarDay('2027-01-02', 50)
    ])
    const state2026: CalendarState = {
      granularity: 'week',
      year: 2026,
      month: 1,
      selectedKey: 'week:2026-W53'
    }

    // 2026 → 2025：2025 年最后有数据周为 W52（2025-12-22 所在周）
    const y2025 = turnCalendarPage(state2026, data, -1)
    expect(y2025).toMatchObject({
      granularity: 'week',
      year: 2025,
      selectedKey: 'week:2025-W52'
    })

    // 2025 → 2026：2026 年最后有数据周为 W53（2027-01-02 归属 2026-W53）
    const y2026 = turnCalendarPage(y2025, data, 1)
    expect(y2026).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W53'
    })
    const view2026 = weekView(data, y2026, '2027-01-02')
    expect(view2026.blocks.some((b) => b.key === y2026.selectedKey)).toBe(true)
  })

  it('周粒度翻到无数据 ISO 周年时清空选中；无选中翻年保持无选中', () => {
    const data = calendarData([
      calendarDay('2026-02-10', 10),
      calendarDay('2027-01-02', 20)
    ])
    const state2026: CalendarState = {
      granularity: 'week',
      year: 2026,
      month: 1,
      selectedKey: 'week:2026-W53'
    }
    // 2027 年 ISO 周（2027-01-04 起）无数据日：2027-01-02 属于 2026-W53
    const y2027 = turnCalendarPage(state2026, data, 1)
    expect(y2027).toMatchObject({
      granularity: 'week',
      year: 2027,
      selectedKey: null
    })
    expect(weekView(data, y2027, '2027-01-02').hasData).toBe(false)

    const back = turnCalendarPage(y2027, data, -1)
    expect(back).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: null
    })
  })

  it('月粒度翻年：自动选中新自然年最后一个有数据月；无数据清空；无选中保持', () => {
    const data = calendarData([
      calendarDay('2025-04-10', 10),
      calendarDay('2025-11-20', 20),
      calendarDay('2026-03-15', 30),
      calendarDay('2026-08-20', 40)
    ])
    const state2026: CalendarState = {
      granularity: 'month',
      year: 2026,
      month: 8,
      selectedKey: 'month:2026-08'
    }

    const y2025 = turnCalendarPage(state2026, data, -1)
    expect(y2025).toMatchObject({
      granularity: 'month',
      year: 2025,
      selectedKey: 'month:2025-11'
    })

    const y2024 = turnCalendarPage(y2025, data, -1)
    expect(y2024).toMatchObject({
      granularity: 'month',
      year: 2024,
      selectedKey: null
    })
    expect(monthView(data, y2024, '2026-12-31').hasData).toBe(false)

    // 无选中翻回有数据的 2025 仍保持无选中
    expect(turnCalendarPage(y2024, data, 1)).toMatchObject({
      granularity: 'month',
      year: 2025,
      selectedKey: null
    })
  })
})

describe('选中态迁移 — 切换粒度', () => {
  it('日 → 周 / 月：取选中块内最后一个数据日为锚点', () => {
    const data = calendarData([
      calendarDay('2025-12-30', 10),
      calendarDay('2026-01-02', 20),
      calendarDay('2026-01-20', 5),
      calendarDay('2026-03-15', 30)
    ])
    const jan2: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-02'
    }

    expect(switchCalendarGranularity(jan2, data, 'week')).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W01'
    })
    expect(switchCalendarGranularity(jan2, data, 'month')).toMatchObject({
      granularity: 'month',
      year: 2026,
      selectedKey: 'month:2026-01'
    })
  })

  it('日 → 周 / 月：锚点落在跨年周（2025-12-30 → 2026-W01），周期随目标粒度切换', () => {
    const data = calendarData([
      calendarDay('2025-12-30', 10),
      calendarDay('2026-01-02', 20),
      calendarDay('2026-03-15', 30)
    ])
    const dec30: CalendarState = {
      granularity: 'day',
      year: 2025,
      month: 12,
      selectedKey: 'day:2025-12-30'
    }

    expect(switchCalendarGranularity(dec30, data, 'week')).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W01'
    })
    expect(switchCalendarGranularity(dec30, data, 'month')).toMatchObject({
      granularity: 'month',
      year: 2025,
      selectedKey: 'month:2025-12'
    })
  })

  it('周 → 日 / 月：取周块范围内最后一个数据日为锚点，而非全库最新', () => {
    const data = calendarData([
      calendarDay('2025-12-30', 10),
      calendarDay('2026-01-02', 20),
      calendarDay('2026-01-20', 5),
      calendarDay('2026-03-15', 30)
    ])
    const w01: CalendarState = {
      granularity: 'week',
      year: 2026,
      month: 1,
      selectedKey: 'week:2026-W01'
    }

    expect(switchCalendarGranularity(w01, data, 'day')).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-02'
    })
    expect(switchCalendarGranularity(w01, data, 'month')).toMatchObject({
      granularity: 'month',
      year: 2026,
      selectedKey: 'month:2026-01'
    })
  })

  it('周 → 日 / 月：跨年周内锚点落在上一年（2025-12-31 → 2025 年 12 月）', () => {
    const data = calendarData([
      calendarDay('2025-12-30', 10),
      calendarDay('2025-12-31', 15),
      calendarDay('2026-06-01', 30)
    ])
    const w01: CalendarState = {
      granularity: 'week',
      year: 2026,
      month: 1,
      selectedKey: 'week:2026-W01'
    }

    expect(switchCalendarGranularity(w01, data, 'day')).toEqual({
      granularity: 'day',
      year: 2025,
      month: 12,
      selectedKey: 'day:2025-12-31'
    })
    expect(switchCalendarGranularity(w01, data, 'month')).toMatchObject({
      granularity: 'month',
      year: 2025,
      selectedKey: 'month:2025-12'
    })
  })

  it('月 → 日 / 周：取月块内最后一个数据日为锚点', () => {
    const data = calendarData([
      calendarDay('2026-01-20', 10),
      calendarDay('2026-01-30', 20),
      calendarDay('2026-02-03', 30),
      calendarDay('2026-03-15', 40)
    ])
    const jan: CalendarState = {
      granularity: 'month',
      year: 2026,
      month: 1,
      selectedKey: 'month:2026-01'
    }

    expect(switchCalendarGranularity(jan, data, 'day')).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-30'
    })
    // 2026-01-30 所在 ISO 周为 2026-W05（2026-01-26 ~ 2026-02-01）
    expect(switchCalendarGranularity(jan, data, 'week')).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W05'
    })
  })

  it('月 → 周：锚点落在跨年周（2025-12-30 → 2026-W01）', () => {
    const data = calendarData([
      calendarDay('2025-12-30', 10),
      calendarDay('2026-03-05', 20)
    ])
    const dec: CalendarState = {
      granularity: 'month',
      year: 2025,
      month: 12,
      selectedKey: 'month:2025-12'
    }

    expect(switchCalendarGranularity(dec, data, 'week')).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W01'
    })
  })

  it('首日锚点：选中块仅含首日（无基准）时仍可映射并保持选中', () => {
    const data = calendarData([calendarDay('2026-01-01', null)])
    const firstDay: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-01'
    }

    const week = switchCalendarGranularity(firstDay, data, 'week')
    expect(week).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W01'
    })
    const weekBlock = weekView(data, week, '2026-12-31').blocks.find(
      (b) => b.key === week.selectedKey
    )!
    expect(weekBlock.detail?.profit).toBeNull()
    expect(weekBlock.profitText).toBe('—')

    const month = switchCalendarGranularity(week, data, 'month')
    expect(month).toMatchObject({
      granularity: 'month',
      year: 2026,
      selectedKey: 'month:2026-01'
    })
    const backToDay = switchCalendarGranularity(month, data, 'day')
    expect(backToDay).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-01'
    })
  })

  it('无选中切粒度按「回到最新」定位并选中最新数据日对应的块（含跨年周）', () => {
    const data = calendarData([
      calendarDay('2025-06-02', 10),
      calendarDay('2026-03-15', 20),
      calendarDay('2027-01-01', 30)
    ])
    const noSelectionDay: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 2,
      selectedKey: null
    }

    // 最新数据日 2027-01-01 → ISO 2026-W53；自然月 2027-01
    expect(switchCalendarGranularity(noSelectionDay, data, 'week')).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W53'
    })
    expect(switchCalendarGranularity(noSelectionDay, data, 'month')).toMatchObject({
      granularity: 'month',
      year: 2027,
      selectedKey: 'month:2027-01'
    })

    const noSelectionWeek: CalendarState = {
      granularity: 'week',
      year: 2025,
      month: 1,
      selectedKey: null
    }
    expect(switchCalendarGranularity(noSelectionWeek, data, 'day')).toEqual({
      granularity: 'day',
      year: 2027,
      month: 1,
      selectedKey: 'day:2027-01-01'
    })
  })

  it('无数据时切粒度仅改粒度并保持无选中', () => {
    const state: CalendarState = {
      granularity: 'day',
      year: 2026,
      month: 2,
      selectedKey: null
    }
    expect(switchCalendarGranularity(state, EMPTY_DATA, 'week')).toMatchObject({
      granularity: 'week',
      selectedKey: null
    })
  })
})

describe('选中态迁移 — 回到最新', () => {
  const data = calendarData([
    calendarDay('2025-06-02', 10),
    calendarDay('2026-02-27', 20),
    calendarDay('2027-01-02', 30)
  ])

  it('日粒度：保持日粒度，跳到含最新数据日的月份并选中最新数据日', () => {
    const state: CalendarState = {
      granularity: 'day',
      year: 2024,
      month: 5,
      selectedKey: 'day:2024-05-10'
    }
    expect(goToLatest(state, data)).toEqual({
      granularity: 'day',
      year: 2027,
      month: 1,
      selectedKey: 'day:2027-01-02'
    })
  })

  it('周粒度：按 ISO 周年跳转，2027-01-02 归属 2026-W53', () => {
    const state: CalendarState = {
      granularity: 'week',
      year: 2024,
      month: 1,
      selectedKey: 'week:2024-W10'
    }
    expect(goToLatest(state, data)).toMatchObject({
      granularity: 'week',
      year: 2026,
      selectedKey: 'week:2026-W53'
    })
  })

  it('月粒度：保持月粒度，跳到含最新数据日的自然年并选中该月', () => {
    const state: CalendarState = {
      granularity: 'month',
      year: 2024,
      month: 1,
      selectedKey: 'month:2024-01'
    }
    expect(goToLatest(state, data)).toMatchObject({
      granularity: 'month',
      year: 2027,
      selectedKey: 'month:2027-01'
    })
  })

  it('最新数据日是首日（无基准）时照常选中最新的块', () => {
    const firstDayOnly = calendarData([calendarDay('2026-01-01', null)])
    const state: CalendarState = {
      granularity: 'day',
      year: 2024,
      month: 5,
      selectedKey: null
    }
    expect(goToLatest(state, firstDayOnly)).toEqual({
      granularity: 'day',
      year: 2026,
      month: 1,
      selectedKey: 'day:2026-01-01'
    })
  })

  it('无数据日时保持粒度与周期，仅清空选中', () => {
    const state: CalendarState = {
      granularity: 'week',
      year: 2025,
      month: 3,
      selectedKey: 'week:2025-W10'
    }
    expect(goToLatest(state, EMPTY_DATA)).toEqual({
      granularity: 'week',
      year: 2025,
      month: 3,
      selectedKey: null
    })
  })
})
