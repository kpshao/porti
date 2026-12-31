import { useEffect, useMemo, useState } from 'react'
import type { CalendarData } from '../../../engine'
import { TX_TYPE_CLASS } from '../components/TransactionTable'
import {
  buildCalendarView,
  clickCalendarBlock,
  formatSignedMoney,
  goToLatest,
  initialCalendarState,
  rankContributions,
  switchCalendarGranularity,
  turnCalendarPage,
  type CalendarBlock,
  type CalendarGranularity,
  type CalendarState,
  type CalendarView,
  type DayCalendarView,
  type MonthCalendarView,
  type WeekCalendarView
} from '../utils/calendar'
import { todayString } from '../utils/date'
import { formatMoney } from '../utils/format'
import { ipcErrorMessage } from '../utils/ipc'

const GRANULARITIES: ReadonlyArray<{ key: CalendarGranularity; label: string }> = [
  { key: 'day', label: '日' },
  { key: 'week', label: '周' },
  { key: 'month', label: '月' }
]

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** 正红负绿；0 与无定义（「—」）中性不着色 */
function profitClass(profit: number | null): string {
  if (profit === null || profit === 0) return ''
  return profit > 0 ? 'positive' : 'negative'
}

/** 底色档位类名：tier 0 不着色（profitTier 已保证 0 / 无定义为 0 档）；正收益红色系、负收益绿色系由浅到深（样式见 styles.css） */
function tierClass(block: CalendarBlock): string {
  if (block.tier === 0) return ''
  return profitClass(block.detail?.profit ?? null) === 'positive'
    ? `calendar-tier-up-${block.tier}`
    : `calendar-tier-down-${block.tier}`
}

function blockClass(block: CalendarBlock, base: string, selected: boolean): string {
  const names = [base]
  const tier = tierClass(block)
  if (tier !== '') names.push(tier)
  if (block.isToday) names.push('is-today')
  if (selected) names.push('is-selected')
  return names.join(' ')
}

interface ProfitBlockProps {
  block: CalendarBlock
  base: string
  selected: boolean
  onSelect: (key: string) => void
}

/** 有数据块：可点击；标签 + 缩略金额 + 流水圆点；title 为完整金额与日期/范围 */
function ProfitBlock({ block, base, selected, onSelect }: ProfitBlockProps): React.JSX.Element {
  const hasTransactions = block.detail !== null && block.detail.transactions.length > 0
  return (
    <button
      type="button"
      className={blockClass(block, base, selected)}
      data-key={block.key}
      data-date={block.startDate}
      data-tier={block.tier}
      data-selected={selected ? 'true' : 'false'}
      data-today={block.isToday ? 'true' : 'false'}
      data-transactions={hasTransactions ? 'true' : 'false'}
      title={block.tooltip}
      onClick={() => onSelect(block.key)}
    >
      <span className="calendar-block-label">{block.label}</span>
      <span className={`calendar-amount ${profitClass(block.detail?.profit ?? null)}`}>
        {block.profitText}
      </span>
      {hasTransactions && <span className="calendar-dot" aria-hidden="true" />}
    </button>
  )
}

/** 无数据块（周 / 月）：空白灰显、不可点；今天所在块仍描边 */
function EmptyBlock({ block, base }: { block: CalendarBlock; base: string }): React.JSX.Element {
  return (
    <div
      className={`${base} calendar-block-empty${block.isToday ? ' is-today' : ''}`}
      data-key={block.key}
      data-date={block.startDate}
      data-disabled="true"
      data-today={block.isToday ? 'true' : 'false'}
      title={block.tooltip}
    >
      <span className="calendar-block-label">{block.label}</span>
    </div>
  )
}

function DayGridView({
  view,
  selectedKey,
  onSelect
}: {
  view: DayCalendarView
  selectedKey: string | null
  onSelect: (key: string) => void
}): React.JSX.Element {
  return (
    <div className="calendar-day-grid" data-granularity="day" data-rows={view.weeks.length}>
      {WEEKDAYS.map((w) => (
        <div key={w} className="calendar-weekday">
          {w}
        </div>
      ))}
      {view.weeks.flat().map((cell, index) => {
        if (cell === null) {
          return (
            <div key={`pad-${index}`} className="calendar-cell calendar-cell-pad" data-pad="true" />
          )
        }
        if (cell.block !== null) {
          return (
            <ProfitBlock
              key={cell.date}
              block={cell.block}
              base="calendar-cell calendar-day-block"
              selected={selectedKey === cell.block.key}
              onSelect={onSelect}
            />
          )
        }
        return (
          <div
            key={cell.date}
            className={`calendar-cell calendar-cell-empty${cell.isToday ? ' is-today' : ''}`}
            data-date={cell.date}
            data-disabled="true"
            data-today={cell.isToday ? 'true' : 'false'}
          >
            <span className="calendar-block-label calendar-day-num">{cell.day}</span>
          </div>
        )
      })}
    </div>
  )
}

function WeekYearView({
  view,
  selectedKey,
  onSelect
}: {
  view: WeekCalendarView
  selectedKey: string | null
  onSelect: (key: string) => void
}): React.JSX.Element {
  return (
    <div
      className="calendar-week-sections"
      data-granularity="week"
      data-week-count={view.blocks.length}
    >
      {view.sections.map((section) => (
        <div key={section.month} className="calendar-week-section" data-month={section.month}>
          <h3 className="calendar-week-month">{section.title}</h3>
          <div className="calendar-week-blocks">
            {section.blocks.map((block) =>
              block.detail === null ? (
                <EmptyBlock key={block.key} block={block} base="calendar-week-block" />
              ) : (
                <ProfitBlock
                  key={block.key}
                  block={block}
                  base="calendar-week-block"
                  selected={selectedKey === block.key}
                  onSelect={onSelect}
                />
              )
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

function MonthYearView({
  view,
  selectedKey,
  onSelect
}: {
  view: MonthCalendarView
  selectedKey: string | null
  onSelect: (key: string) => void
}): React.JSX.Element {
  return (
    <div className="calendar-month-grid" data-granularity="month">
      {view.blocks.map((block) =>
        block.detail === null ? (
          <EmptyBlock key={block.key} block={block} base="calendar-month-block" />
        ) : (
          <ProfitBlock
            key={block.key}
            block={block}
            base="calendar-month-block"
            selected={selectedKey === block.key}
            onSelect={onSelect}
          />
        )
      )}
    </div>
  )
}

/** 按视图粒度分派到对应网格组件（React 渲染层的唯一粒度分派点） */
function CalendarGrid({
  view,
  selectedKey,
  onSelect
}: {
  view: CalendarView
  selectedKey: string | null
  onSelect: (key: string) => void
}): React.JSX.Element {
  switch (view.granularity) {
    case 'day':
      return <DayGridView view={view} selectedKey={selectedKey} onSelect={onSelect} />
    case 'week':
      return <WeekYearView view={view} selectedKey={selectedKey} onSelect={onSelect} />
    case 'month':
      return <MonthYearView view={view} selectedKey={selectedKey} onSelect={onSelect} />
  }
}

/** 日历下方常驻明细区：期间总收益、逐只基金贡献、期间流水；基金行纯展示不可点击 */
function CalendarDetail({ block }: { block: CalendarBlock | null }): React.JSX.Element {
  if (block === null || block.detail === null) {
    return (
      <div className="card calendar-detail">
        <p className="placeholder calendar-detail-empty">点击日历中的块查看收益明细</p>
      </div>
    )
  }
  const { detail } = block
  const contributions = rankContributions(detail.fundProfits)

  return (
    <div className="card calendar-detail">
      <div className="calendar-detail-head">
        <h2 className="calendar-detail-title">{block.rangeText}</h2>
        <div className="calendar-detail-total">
          <span className="calendar-detail-total-label">期间总收益</span>
          <span className={`calendar-detail-total-value ${profitClass(detail.profit)}`}>
            {formatSignedMoney(detail.profit)}
          </span>
        </div>
      </div>

      {detail.profit === null ? (
        <p className="muted calendar-detail-nobase">无基准</p>
      ) : contributions.length === 0 ? (
        <p className="muted calendar-contributions-empty">无基金贡献</p>
      ) : (
        <table className="table calendar-contributions">
          <thead>
            <tr>
              <th>基金</th>
              <th>代码</th>
              <th>收益贡献</th>
            </tr>
          </thead>
          <tbody>
            {contributions.map((f) => (
              <tr key={f.fundCode} className="calendar-contribution-row" data-fund-code={f.fundCode}>
                <td className="calendar-contribution-name">{f.name}</td>
                <td className="calendar-contribution-code">{f.fundCode}</td>
                <td className={`calendar-contribution-amount ${profitClass(f.profit)}`}>
                  {formatSignedMoney(f.profit)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>期间流水</h3>
      {detail.transactions.length === 0 ? (
        <p className="muted calendar-no-transactions">期间无流水</p>
      ) : (
        <table className="table calendar-transactions">
          <thead>
            <tr>
              <th>日期</th>
              <th>基金</th>
              <th>类型</th>
              <th>金额（元）</th>
            </tr>
          </thead>
          <tbody>
            {detail.transactions.map((t) => (
              <tr
                key={t.id}
                className="calendar-transaction-row"
                data-tx-id={t.id}
                data-date={t.date}
              >
                <td>{t.date}</td>
                <td>
                  {t.fundName} {t.fundCode}
                </td>
                <td>
                  <span className={`tag ${TX_TYPE_CLASS[t.type]}`}>{t.type}</span>
                </td>
                <td>{formatMoney(t.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

export default function ProfitCalendar(): React.JSX.Element {
  const [data, setData] = useState<CalendarData | null>(null)
  const [state, setState] = useState<CalendarState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [today] = useState(todayString)

  // 切页即重挂载，进入本页自动取最新数据（与收益统计页同模式）
  useEffect(() => {
    window.api
      .calendarData()
      .then((d) => {
        setData(d)
        setState(initialCalendarState(d, today))
      })
      .catch((e) => setError(ipcErrorMessage(e)))
  }, [today])

  const view = useMemo(
    () => (data !== null && state !== null ? buildCalendarView(data, state, today) : null),
    [data, state, today]
  )

  const hasCalendarData = data !== null && data.days.length > 0

  const selectBlock = (key: string): void => {
    if (data === null) return
    setState((prev) => (prev === null ? prev : clickCalendarBlock(prev, data, key)))
  }
  const changeGranularity = (granularity: CalendarGranularity): void => {
    if (data === null) return
    setState((prev) => (prev === null ? prev : switchCalendarGranularity(prev, data, granularity)))
  }
  const turnPage = (delta: -1 | 1): void => {
    if (data === null) return
    setState((prev) => (prev === null ? prev : turnCalendarPage(prev, data, delta)))
  }
  const backToLatest = (): void => {
    if (data === null) return
    setState((prev) => (prev === null ? prev : goToLatest(prev, data)))
  }

  const selectedBlock =
    view !== null && state !== null && state.selectedKey !== null
      ? (view.blocks.find((b) => b.key === state.selectedKey) ?? null)
      : null

  const pageUnit = state?.granularity === 'day' ? '月' : '年'

  return (
    <section className="page">
      <h1>收益日历</h1>

      {error !== null && <div className="banner banner-error">{error}</div>}

      {data !== null && !hasCalendarData && (
        <p className="placeholder">
          暂无净值数据。请先在「交易流水」页导入 Excel 或新增基金，净值抓取/补录后即可查看收益日历。
        </p>
      )}

      {hasCalendarData && view !== null && state !== null && (
        <>
          <div className="calendar-toolbar">
            <div className="calendar-granularity" role="group" aria-label="粒度">
              {GRANULARITIES.map((g) => (
                <button
                  key={g.key}
                  type="button"
                  className="calendar-gran-btn"
                  data-granularity={g.key}
                  aria-pressed={state.granularity === g.key}
                  onClick={() => changeGranularity(g.key)}
                >
                  {g.label}
                </button>
              ))}
            </div>
            <div className="calendar-nav">
              <button
                type="button"
                className="btn btn-small calendar-nav-btn"
                data-action="prev"
                onClick={() => turnPage(-1)}
              >
                上一{pageUnit}
              </button>
              <button
                type="button"
                className="btn btn-small calendar-latest-btn"
                data-action="latest"
                onClick={backToLatest}
              >
                回到最新
              </button>
              <button
                type="button"
                className="btn btn-small calendar-nav-btn"
                data-action="next"
                onClick={() => turnPage(1)}
              >
                下一{pageUnit}
              </button>
            </div>
          </div>

          <div className="card calendar-card">
            <div className="calendar-view-head">
              <h2 className="calendar-title">{view.title}</h2>
              {view.hasData && (
                <div className="calendar-total">
                  <span className="calendar-total-label">{view.totalLabel}</span>
                  <span className={`calendar-total-value ${profitClass(view.total)}`}>
                    {formatSignedMoney(view.total)}
                  </span>
                </div>
              )}
            </div>
            {!view.hasData ? (
              <p className="placeholder calendar-empty">该周期暂无净值数据</p>
            ) : (
              <CalendarGrid view={view} selectedKey={state.selectedKey} onSelect={selectBlock} />
            )}
          </div>

          <CalendarDetail block={selectedBlock} />
        </>
      )}
    </section>
  )
}
