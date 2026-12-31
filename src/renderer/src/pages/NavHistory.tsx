import { useEffect, useRef, useState } from 'react'
import { NAV_SOURCE_LABEL } from '../../../engine'
import type { NavPoint } from '../../../engine'
import type { FetchStatus, NavData, NavFetchProgress } from '../../../main/navTypes'
import { formatNav } from '../utils/format'
import { ipcErrorMessage } from '../utils/ipc'

const SOURCE_TAG_CLASS: Record<NavPoint['source'], string> = {
  import: 'tag tag-source-import',
  auto: 'tag tag-source-auto',
  manual: 'tag tag-source-manual'
}

/** 本地时区今日 YYYY-MM-DD（手动补录默认日期） */
function todayString(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 进度阶段文案（不区分触发来源；确定态的填充与文案同为 i/N） */
function progressText(progress: NavFetchProgress): string {
  if (progress.phase === 'latest') return '正在抓取最新净值…'
  return `正在补齐缺失净值 ${progress.i}/${progress.total}：${progress.fundCode} ${progress.fundName}`
}

/** 净值管理页内的抓取进度横幅：阶段 1 不确定态（减少动态效果时静止），阶段 2 确定态 i/N */
function NavProgressBanner({ progress }: { progress: NavFetchProgress }): React.JSX.Element {
  const text = progressText(progress)
  const backfill = progress.phase === 'backfill' ? progress : null
  return (
    <div className="banner banner-info nav-progress">
      <div className="nav-progress-text">{text}</div>
      <div
        className={backfill === null ? 'progress-track nav-progress-indeterminate' : 'progress-track'}
        role="progressbar"
        aria-label={backfill === null ? text : '正在补齐缺失净值'}
        aria-valuemin={backfill === null ? undefined : 0}
        aria-valuemax={backfill?.total}
        aria-valuenow={backfill?.i}
      >
        <div
          className="progress-fill"
          style={backfill === null ? undefined : { width: `${(backfill.i / backfill.total) * 100}%` }}
        />
      </div>
    </div>
  )
}

/** 本地立即进入 running 的状态（主进程随后推送进度与终态事件） */
function runningStatus(progress: NavFetchProgress): FetchStatus {
  return {
    state: 'running',
    message: '正在抓取并补齐净值…',
    finishedAt: null,
    progress
  }
}

export default function NavHistory(): React.JSX.Element {
  const [data, setData] = useState<NavData | null>(null)
  const [fundFilter, setFundFilter] = useState<string>('all')
  // 抓取状态唯一来源：进度事件更新其 progress 字段、终态事件替换整个状态、快照直接设置
  const [fetchStatus, setFetchStatus] = useState<FetchStatus | null>(null)
  // 当前 failed 是否来自手动抓取：手动失败后补录清掉 error 时不应误显示启动自动抓取失败横幅
  const [failedManually, setFailedManually] = useState(false)
  const manualFetchPending = useRef(false)
  const [busy, setBusy] = useState<'fetching' | 'saving' | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<{ fundCode: string; date: string; nav: string }>({
    fundCode: '',
    date: todayString(),
    nav: ''
  })

  const reload = (): void => {
    window.api.navData().then(setData).catch((e) => setError(ipcErrorMessage(e)))
  }

  useEffect(() => {
    reload()
    // 先订阅进度事件再读抓取状态快照：避免启动自动抓取在两者之间结束而漏掉终态事件
    const unsubscribe = window.api.navOnFetchEvent((event) => {
      if (event.type === 'progress') {
        setFetchStatus((prev) =>
          prev !== null && prev.state === 'running'
            ? { ...prev, progress: event.progress }
            : runningStatus(event.progress)
        )
        setFailedManually(false)
        return
      }
      // 终态事件：替换状态并刷新列表（进度由状态派生，随之收起）；启动自动抓取没有 Promise，靠它收尾
      const manualRun = manualFetchPending.current
      manualFetchPending.current = false
      setFetchStatus(event.status)
      setFailedManually(manualRun && event.status.state === 'failed')
      reload()
    })
    let cancelled = false
    window.api
      .navFetchStatus()
      .then((status) => {
        if (cancelled) return
        setFetchStatus(status)
        setFailedManually(false)
        if (status.state !== 'running') reload()
      })
      .catch(() => {})
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  const doFetch = async (): Promise<void> => {
    manualFetchPending.current = true
    setBusy('fetching')
    setError(null)
    setMessage(null)
    setFailedManually(false)
    // 立即显示进度横幅；单飞复用进行中的抓取时保留已有进度，不退回阶段 1
    setFetchStatus((prev) =>
      prev !== null && prev.state === 'running' && prev.progress !== null
        ? prev
        : runningStatus({ phase: 'latest' })
    )
    try {
      const result = await window.api.navFetch()
      setMessage(result.message)
    } catch (e) {
      setError(ipcErrorMessage(e))
      setFailedManually(true)
    } finally {
      setBusy(null)
    }
  }

  const submitManual = async (): Promise<void> => {
    // 仅做空值前置检查；日期格式与净值正数校验由服务层归一化统一把关（中文错误回显）
    const nav = Number(form.nav)
    if (form.fundCode === '' || form.date === '' || form.nav.trim() === '' || !Number.isFinite(nav)) {
      setError('请选择基金并填写日期与净值')
      return
    }
    // 同基金同日已有记录：明确处理方式 = 确认后覆盖为手动记录
    const existing = data?.navPoints.find((p) => p.fundCode === form.fundCode && p.date === form.date)
    if (existing !== undefined) {
      const fundName = data?.funds.find((f) => f.code === form.fundCode)?.name ?? form.fundCode
      const ok = window.confirm(
        `基金「${fundName}」${form.date} 已有净值记录（来源：${NAV_SOURCE_LABEL[existing.source]}，净值 ${formatNav(existing.nav)}）。确认覆盖为手动记录？`
      )
      if (!ok) return
    }
    setBusy('saving')
    setError(null)
    setMessage(null)
    try {
      await window.api.navPut({ fundCode: form.fundCode, date: form.date, nav })
      setMessage(`已补录 ${form.fundCode} ${form.date} 净值 ${formatNav(nav)}（来源：手动）`)
      setForm((prev) => ({ ...prev, nav: '' }))
      reload()
    } catch (e) {
      setError(ipcErrorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const funds = data?.funds ?? []
  const nameByCode = new Map(funds.map((f) => [f.code, f.name]))
  const rows = (data?.navPoints ?? [])
    .filter((p) => fundFilter === 'all' || p.fundCode === fundFilter)
    .sort((a, b) => (a.date < b.date ? 1 : -1))

  const selectedFund = form.fundCode === '' ? (funds[0]?.code ?? '') : form.fundCode
  const progress = fetchStatus?.state === 'running' ? fetchStatus.progress : null
  // 抓取进行中：本地忙碌或状态为 running
  const fetching = busy === 'fetching' || fetchStatus?.state === 'running'

  return (
    <section className="page">
      <div className="page-head">
        <h1>净值管理</h1>
        <div className="page-actions">
          <button
            className="btn btn-primary"
            onClick={doFetch}
            disabled={busy !== null || fetching || funds.length === 0}
            title={funds.length === 0 ? '暂无基金，请先在交易流水页导入或新建基金' : undefined}
          >
            {fetching ? '抓取中…' : '抓取并补齐净值'}
          </button>
        </div>
      </div>

      {error !== null && <div className="banner banner-error">{error}</div>}

      {/* 抓取进行中：页内进度横幅 */}
      {progress !== null && <NavProgressBanner progress={progress} />}

      {/* 启动自动抓取失败横幅（手动抓取的失败归 error 横幅）；抓取进行中不展示旧结果 */}
      {fetchStatus !== null &&
        fetchStatus.state === 'failed' &&
        !failedManually &&
        error === null &&
        !fetching && (
          <div className="banner banner-error">
            启动自动抓取失败：{fetchStatus.message}。可点击「抓取并补齐净值」重试，或手动补录。
          </div>
        )}
      {message !== null && <div className="banner banner-success">{message}</div>}
      {fetchStatus !== null &&
        fetchStatus.state === 'ok' &&
        message === null &&
        !fetching &&
        !fetchStatus.message.includes('暂无基金') && (
          <p className="muted">{fetchStatus.message}</p>
        )}

      {funds.length > 0 && (
        <div className="card form-card">
          <h2>手动补录净值</h2>
          <div className="form-grid">
            <div className="form-field">
              <span>基金</span>
              <select
                value={selectedFund}
                onChange={(e) => setForm((prev) => ({ ...prev, fundCode: e.target.value }))}
              >
                {funds.map((f) => (
                  <option key={f.code} value={f.code}>
                    {f.code} {f.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <span>日期</span>
              <input
                type="date"
                value={form.date}
                onChange={(e) => setForm((prev) => ({ ...prev, date: e.target.value }))}
              />
            </div>
            <div className="form-field">
              <span>净值</span>
              <input
                type="number"
                step="any"
                min="0"
                placeholder="如 1.2345"
                value={form.nav}
                onChange={(e) => setForm((prev) => ({ ...prev, nav: e.target.value }))}
              />
            </div>
          </div>
          <p className="muted">同基金同日已有记录时，提交前会要求确认覆盖（来源变为手动）。</p>
          <button
            className="btn btn-primary"
            onClick={submitManual}
            disabled={busy !== null || funds.length === 0}
          >
            {busy === 'saving' ? '保存中…' : '补录'}
          </button>
        </div>
      )}

      {funds.length > 0 && (
        <div className="card">
          <div className="filter-bar">
            <label>基金</label>
            <select value={fundFilter} onChange={(e) => setFundFilter(e.target.value)}>
              <option value="all">全部基金</option>
              {funds.map((f) => (
                <option key={f.code} value={f.code}>
                  {f.code} {f.name}
                </option>
              ))}
            </select>
            <span className="filter-count muted">{rows.length} 条记录</span>
          </div>

          {rows.length === 0 ? (
            <p className="muted">该基金暂无净值记录。可点击「抓取并补齐净值」或手动补录。</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>基金</th>
                  <th>净值</th>
                  <th>来源</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={`${p.fundCode}-${p.date}`}>
                    <td>{p.date}</td>
                    <td>
                      {p.fundCode} {nameByCode.get(p.fundCode) ?? ''}
                    </td>
                    <td>{formatNav(p.nav)}</td>
                    <td>
                      <span className={SOURCE_TAG_CLASS[p.source]}>{NAV_SOURCE_LABEL[p.source]}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {funds.length === 0 && (
        <p className="placeholder">
          暂无基金数据。请先在「交易流水」页导入 Excel 或新增基金；持仓基金的净值将自动抓取，也可在此手动补录。
        </p>
      )}
    </section>
  )
}
