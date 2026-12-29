#!/usr/bin/env node
// 概览持仓明细「市值占比」列端到端检查（零依赖：Node >= 22 全局 WebSocket/fetch + 系统 sqlite3）
//
// 用法：node scripts/check-overview-weight.mjs [--port 9341]
//
// 流程：npm run build -> 复制真实 porti.db 到临时 profile -> 启动 Electron ->
//       等启动自动抓取净值结束 -> 向临时库副本注入合成边界持仓 -> 库内独立重算 ->
//       刷新页面 -> CDP 断言概览持仓明细。
//
// 断言（口径见 spec #44「市值占比」与工单 #45）：
//   1. 表头为 12 列，「市值占比」紧邻「市值」之后、「持仓盈亏」之前；
//   2. 每个可估值在持行：显示值 = 库内独立重算的市值占比（基金市值 ÷ Σ可估值在持基金市值，
//      按 2 位小数显示精度留容差）；
//   3. 缺最新净值的在持行 / 可估值市值合计 ≤ 0 时显示「—」；
//   4. 新列单元格不带 positive / negative 颜色类；
//   5. 打开「显示已清仓」后，已清仓行显示「—」；
//   6. 默认窗口下不产生横向滚动，表头与单元格均不折行。
//
// 合成夹具（只写入临时 profile 的库副本，不触真实库；92xxxx 为不存在的代码，
// 注入在启动自动抓取结束后，避免被抓取改写或拖慢启动）：
//   920001 合成可估值：在持 + 有净值（占比有数值）；
//   920002 合成缺净值：在持 + 无净值（占比「—」）；
//   920003 合成已清仓：买入后份额归零（打开「显示已清仓」后占比「—」）。
//
// 独立事实来源：系统 sqlite3 直读库副本，脚本内按 spec 公式独立重算，不复用 src/engine。
// 隐私：公开仓库，脚本只打印计数与一致性，绝不回显真实金额、份额或基金名。
//
// 退出码：0 = 通过（含 SKIP：无真实库）；1 = RED。
//
// 已知陷阱：本机 shell 可能导出 ELECTRON_RUN_AS_NODE=1，spawn 前必须 delete，
// 否则 Electron 退化为纯 Node（--remote-debugging-port 失效、页面永远起不来）；
// 窗口遮挡会节流 rAF，启动参数带三个 --disable-* 旗标。
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const PORT = process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : '9341'
const CDP = `http://127.0.0.1:${PORT}`

const ELECTRON_BIN =
  process.platform === 'darwin'
    ? join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
    : join(ROOT, 'node_modules/electron/dist/electron')

const failures = []
function check(ok, label, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

/** 显示百分比文本 -> 数值（小数比例，'—' / 空 -> null） */
function percent(text) {
  const t = (text ?? '').trim()
  if (t === '' || t === '—') return null
  if (!t.endsWith('%')) return NaN
  return Number(t.slice(0, -1)) / 100
}

// ---- 1. 构建 ------------------------------------------------------------
const build = spawnSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })
if (build.status !== 0) {
  console.error('构建失败')
  process.exit(1)
}

// ---- 2. 临时 profile：复制真实 DB（避免污染用户数据）----------------------
const profileDir = mkdtempSync(join(tmpdir(), 'porti-weight-check-'))
const dbPath = join(profileDir, 'porti.db')
const realDbDir = join(homedir(), 'Library/Application Support/porti')
const hasRealData = existsSync(join(realDbDir, 'porti.db'))
if (hasRealData) {
  for (const name of ['porti.db', 'porti.db-wal', 'porti.db-shm']) {
    const src = join(realDbDir, name)
    if (existsSync(src)) cpSync(src, join(profileDir, name))
  }
} else {
  console.log('提示：未找到真实数据库，断言将 SKIP')
  rmSync(profileDir, { recursive: true, force: true })
  process.exit(0)
}

// ---- 3. 启动 Electron（剔除 ELECTRON_RUN_AS_NODE，防退化为纯 Node）-------
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const electron = spawn(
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
    const v = await fn()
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

// ---- 4. CDP 检查 ----------------------------------------------------------
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
const pending = new Map()
const logs = []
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
  if (m.method === 'Runtime.exceptionThrown' || m.method === 'Runtime.consoleAPICalled') {
    const text =
      m.params.exceptionDetails?.exception?.description ??
      m.params.args?.map((a) => a.value ?? a.description ?? '').join(' ')
    logs.push(text.slice(0, 300))
  }
}
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = rej
})
await send('Runtime.enable')
await send('Page.enable')

/** 页面内执行并返回值 */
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

// 启动自动抓取净值会写库：等它结束再取库快照，随后刷新页面，保证 DOM 与快照同一份数据
const fetchSettled = await waitFor(async () => {
  const status = await evalAsync('window.api.navFetchStatus()')
  return status && status.state !== 'running' && status.state !== 'idle' ? status : null
}, 30000, 500)
if (fetchSettled === null) console.log('提示：启动自动抓取净值未在 30s 内结束，按当前库继续')

/** sqlite3 直读（重试以避开应用写库瞬间的锁）。
 *  用 -cmd '.timeout' 设置锁等待，而不是 PRAGMA busy_timeout——后者会回显 5000，
 *  污染按行解析的结果。 */
function sqliteRows(sql) {
  let lastErr = ''
  for (let attempt = 0; attempt < 5; attempt++) {
    const q = spawnSync('sqlite3', ['-cmd', '.timeout 5000', dbPath, sql])
    if (q.status === 0) {
      return q.stdout.toString().split('\n').filter((line) => line !== '')
    }
    lastErr = q.stderr?.toString().trim() || '未知错误'
    spawnSync('sleep', ['0.3'])
  }
  throw new Error(lastErr)
}

/** sqlite3 写库副本（仅用于注入合成夹具；同样以 .timeout 避开应用写库瞬间的锁） */
function sqliteExec(sql) {
  const q = spawnSync('sqlite3', ['-cmd', '.timeout 5000', dbPath, sql])
  if (q.status !== 0) throw new Error(q.stderr?.toString().trim() || '未知错误')
}

// 合成边界持仓：让「缺净值的在持行」与「已清仓行」不依赖真实库恰好有样本
const SYNTH = { valued: '920001', missingNav: '920002', closed: '920003' }
try {
  sqliteExec(`
    DELETE FROM nav_history WHERE fund_code IN ('${SYNTH.valued}','${SYNTH.missingNav}','${SYNTH.closed}');
    DELETE FROM transactions WHERE fund_code IN ('${SYNTH.valued}','${SYNTH.missingNav}','${SYNTH.closed}');
    DELETE FROM funds WHERE code IN ('${SYNTH.valued}','${SYNTH.missingNav}','${SYNTH.closed}');
    INSERT INTO funds (code, name, fund_type, ledger_category, product_form, equity_ratio, equity_ratio_source, equity_ratio_as_of, created_at) VALUES
      ('${SYNTH.valued}', '合成可估值', '一级债基', '债', '纯债', 0, 'manual', NULL, '2026-01-01'),
      ('${SYNTH.missingNav}', '合成缺净值', '一级债基', '债', '纯债', 0, 'manual', NULL, '2026-01-01'),
      ('${SYNTH.closed}', '合成已清仓', '一级债基', '债', '纯债', 0, 'manual', NULL, '2026-01-01');
    INSERT INTO transactions (date, type, fund_code, amount, shares, nav, fee, note, created_at, updated_at) VALUES
      ('2026-01-02', '买入', '${SYNTH.valued}', 1000, 1000, 1, 0, NULL, '2026-01-02', '2026-01-02'),
      ('2026-01-02', '买入', '${SYNTH.missingNav}', 1000, 1000, 1, 0, NULL, '2026-01-02', '2026-01-02'),
      ('2026-01-02', '买入', '${SYNTH.closed}', 500, 500, 1, 0, NULL, '2026-01-02', '2026-01-02'),
      ('2026-01-03', '卖出', '${SYNTH.closed}', -500, -500, 1, 0, NULL, '2026-01-03', '2026-01-03');
    INSERT INTO nav_history (fund_code, date, nav, source) VALUES
      ('${SYNTH.valued}', '2026-01-20', 1.25, 'manual'),
      ('${SYNTH.closed}', '2026-01-20', 1, 'manual');
  `)
} catch (e) {
  console.error(`RED: 注入合成边界持仓失败：${e.message}`)
  cleanup()
  process.exit(1)
}

// 独立事实来源：库内基金 / 流水 / 最新净值 → 按 spec 公式重算每只基金的市值占比
let expected
try {
  const fundCodes = sqliteRows('SELECT code FROM funds').map((line) => line.trim())
  const sharesByFund = new Map()
  const investedByFund = new Map()
  const redeemedByFund = new Map()
  for (const line of sqliteRows('SELECT fund_code, type, amount, shares FROM transactions')) {
    const [fundCode, type, amount, shares] = line.split('|')
    const shareValue = shares === undefined || shares === '' ? 0 : Number(shares)
    sharesByFund.set(fundCode, (sharesByFund.get(fundCode) ?? 0) + shareValue)
    const amountValue = amount === undefined || amount === '' ? 0 : Number(amount)
    if (type === '买入') investedByFund.set(fundCode, (investedByFund.get(fundCode) ?? 0) + amountValue)
    if (type === '卖出') redeemedByFund.set(fundCode, (redeemedByFund.get(fundCode) ?? 0) + -amountValue)
  }
  const latestNav = new Map()
  for (const line of sqliteRows('SELECT fund_code, date, nav FROM nav_history')) {
    const [fundCode, date, nav] = line.split('|')
    const cur = latestNav.get(fundCode)
    if (cur === undefined || date > cur.date) latestNav.set(fundCode, { date, nav: Number(nav) })
  }
  // 在持 = 份额 > 0；可估值 = 在持且有最新净值（marketValue 非空）
  const held = fundCodes
    .map((fundCode) => ({ fundCode, shares: sharesByFund.get(fundCode) ?? 0 }))
    .filter((p) => p.shares > 0)
  const valued = held
    .filter((p) => latestNav.has(p.fundCode))
    .map((p) => ({ ...p, marketValue: p.shares * latestNav.get(p.fundCode).nav }))
  const total = valued.reduce((s, p) => s + p.marketValue, 0)
  const weightByFund = new Map()
  if (valued.length > 0 && total > 0) {
    for (const p of valued) weightByFund.set(p.fundCode, p.marketValue / total)
  }
  // 已清仓 = 份额 ≤ 0 且交易过（买入金额或赎回金额非 0）
  const closed = fundCodes.filter((fundCode) => {
    const shares = sharesByFund.get(fundCode) ?? 0
    if (shares > 0) return false
    return (investedByFund.get(fundCode) ?? 0) !== 0 || (redeemedByFund.get(fundCode) ?? 0) !== 0
  })
  expected = {
    heldCount: held.length,
    valuedCount: valued.length,
    weightByFund,
    closed
  }
} catch (e) {
  console.error(`RED: 读取库副本失败：${e.message}`)
  cleanup()
  process.exit(1)
}

if (expected.heldCount === 0) {
  console.log('SKIP: 库中无在持持仓，无数据无法断言市值占比。')
  cleanup()
  process.exit(0)
}

// 刷新页面：确保 DOM 反映抓取结束后的库快照
await send('Page.reload', { ignoreCache: true })
await waitFor(
  () => evalJs(`document.querySelectorAll('.table-positions tbody tr').length > 0`),
  20000,
  250
)

const READ_STATE = `(() => {
  const card = [...document.querySelectorAll('.card')].find(
    (c) => c.querySelector('h2')?.textContent === '持仓明细'
  )
  if (!card) return { error: 'no-card' }
  const table = card.querySelector('table.table')
  if (!table) return { error: 'no-table' }
  const headers = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim())
  // 列按表头名定位：合并列在某行未渲染时，表头数与单元格数之差即该行的缺失列数
  const codeCol = headers.indexOf('代码')
  const weightCol = headers.indexOf('市值占比')
  const isWrapped = (el) => {
    const r = document.createRange()
    r.selectNodeContents(el)
    return r.getBoundingClientRect().height > parseFloat(getComputedStyle(el).fontSize) * 1.8
  }
  const groups = [...table.querySelectorAll('tbody')].map((tb) => {
    const name = tb.querySelector('tr')?.children[0]?.textContent?.trim() ?? ''
    const rows = [...tb.querySelectorAll('tr')].map((tr) => {
      const gap = headers.length - tr.children.length
      const weightCell = tr.children[weightCol - gap] ?? null
      return {
        code: tr.children[codeCol - gap]?.textContent?.trim() ?? '',
        weight: weightCell?.textContent?.trim() ?? '',
        weightClass: weightCell?.className ?? '',
        weightWrapped: weightCell ? isWrapped(weightCell) : false
      }
    })
    return { name, rows }
  })
  const wrap = table.parentElement?.classList.contains('table-scroll-x') ? table.parentElement : null
  const cardStyle = getComputedStyle(card)
  return {
    headers,
    groups,
    marketIndex: headers.indexOf('市值'),
    weightIndex: weightCol,
    pnlIndex: headers.indexOf('持仓盈亏'),
    headerWrapped: [...table.querySelectorAll('thead th')]
      .filter(isWrapped)
      .map((th) => th.textContent.trim()),
    containerWidth:
      card.clientWidth - parseFloat(cardStyle.paddingLeft) - parseFloat(cardStyle.paddingRight),
    tableScroll:
      wrap === null
        ? null
        : { scrollWidth: wrap.scrollWidth, clientWidth: wrap.clientWidth }
  }
})()`

const state = await evalJs(READ_STATE)
const shot = await send('Page.captureScreenshot', { format: 'png' })
const shotPath = join(tmpdir(), 'porti-overview-weight-check.png') // 放 profile 外，cleanup 不删
writeFileSync(shotPath, Buffer.from(shot.data, 'base64'))

if (state.error) {
  console.error(`RED: 未找到持仓明细表（${state.error}）`)
  for (const l of logs) console.error(`  console: ${l}`)
  cleanup()
  process.exit(1)
}

// ---- 5. 断言 --------------------------------------------------------------
console.log(
  `库内独立重算：在持 ${expected.heldCount} 只 / 可估值 ${expected.valuedCount} 只 / 已清仓 ${expected.closed.length} 只`
)

check(
  state.headers.length === 12 &&
    state.weightIndex !== -1 &&
    state.weightIndex === state.marketIndex + 1 &&
    state.pnlIndex === state.weightIndex + 1,
  '表头 12 列且「市值占比」紧邻「市值」之后、「持仓盈亏」之前',
  `实际 ${state.headers.join('/')}`
)

const heldRows = state.groups.filter((g) => g.name !== '已清仓').flatMap((g) => g.rows)
check(
  heldRows.length === expected.heldCount,
  '在持组行数 = 库中在持基金数',
  `表内 ${heldRows.length} 行 vs 库中 ${expected.heldCount} 只`
)

// 逐行：显示值 = 库内独立重算占比；缺净值 / 零市值异常 → 「—」
let weightBad = []
let dashCount = 0
for (const r of heldRows) {
  const want = expected.weightByFund.get(r.code)
  if (want === undefined) {
    if (r.weight !== '—') weightBad.push(`${r.code} 应显示「—」`)
    else dashCount += 1
    continue
  }
  const got = percent(r.weight)
  // 显示为 2 位小数百分比：把比例四舍五入到 0.0001，最大偏差为半个单位 0.00005
  if (got === null || Number.isNaN(got) || Math.abs(got - want) > 0.00005 + 1e-9) {
    weightBad.push(`${r.code} 数值与库内重算不符`)
  }
}
check(
  weightBad.length === 0,
  '每只可估值在持基金的市值占比 = 库内独立重算（2 位小数容差）',
  weightBad.join('; ')
)
console.log(`  其中显示「—」的在持行 ${dashCount} 只（缺最新净值或市值合计异常，与库内一致）`)

// 合成夹具的边界行必须真的出现在表内并按口径显示，不依赖真实库恰好有这类样本
const heldByCode = new Map(heldRows.map((r) => [r.code, r]))
const synthValued = heldByCode.get(SYNTH.valued)
check(
  synthValued !== undefined && Number.isFinite(percent(synthValued.weight)),
  '可估值在持基金行显示数值占比（合成夹具）',
  synthValued === undefined ? '未找到合成可估值行' : `显示 ${synthValued.weight}`
)
const synthMissingNav = heldByCode.get(SYNTH.missingNav)
check(
  synthMissingNav !== undefined && synthMissingNav.weight === '—',
  '缺最新净值的在持基金行显示「—」（合成夹具）',
  synthMissingNav === undefined ? '未找到合成缺净值行' : ''
)

// 新列不着色：不带 positive / negative 类
const colorBad = state.groups
  .flatMap((g) => g.rows)
  .filter((r) => /\b(positive|negative)\b/.test(r.weightClass))
  .map((r) => r.code)
check(colorBad.length === 0, '市值占比列不带 positive / negative 颜色类', colorBad.join(', '))

// 布局：默认窗口不横向滚动；表头与单元格均不折行
console.log(`  默认窗口下持仓明细容器宽度 ${state.containerWidth}px`)
const scroll = state.tableScroll
check(
  scroll !== null && scroll.scrollWidth <= scroll.clientWidth + 1,
  '默认窗口下不产生横向滚动',
  scroll ? `${scroll.scrollWidth} vs ${scroll.clientWidth}` : '缺少 .table-scroll-x'
)
check(
  state.headerWrapped.length === 0,
  '表头在默认窗口下不折行',
  state.headerWrapped.join(', ')
)
const wrappedBad = state.groups.flatMap((g) => g.rows).filter((r) => r.weightWrapped).map((r) => r.code)
check(wrappedBad.length === 0, '市值占比列在默认窗口下不折行', wrappedBad.join(', '))

// 已清仓行：打开开关后占比显示「—」
if (expected.closed.length === 0) {
  check(false, '库中应有合成已清仓基金（夹具注入失败）')
} else {
  const toggled = await evalJs(`(() => {
    const card = [...document.querySelectorAll('.card')].find(
      (c) => c.querySelector('h2')?.textContent === '持仓明细'
    )
    const btn = card && [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === '显示已清仓')
    if (!btn) return false
    btn.click()
    return true
  })()`)
  if (toggled !== true) {
    check(false, '「显示已清仓」开关存在（库中确有已清仓基金）')
  } else {
    await new Promise((r) => setTimeout(r, 600))
    const closedState = await evalJs(READ_STATE)
    const closedGroup = closedState.groups.find((g) => g.name === '已清仓') ?? null
    check(closedGroup !== null, '打开开关后出现「已清仓」组')
    if (closedGroup !== null) {
      const closedByCode = new Map(closedGroup.rows.map((r) => [r.code, r]))
      check(
        closedByCode.get(SYNTH.closed)?.weight === '—',
        '合成已清仓行的市值占比显示「—」',
        closedByCode.has(SYNTH.closed) ? '' : '未找到合成已清仓行'
      )
      const closedBad = closedGroup.rows.filter((r) => r.weight !== '—').map((r) => r.code)
      check(
        closedBad.length === 0,
        '已清仓行的市值占比显示「—」',
        closedBad.join(', ')
      )
      const closedColorBad = closedGroup.rows
        .filter((r) => /\b(positive|negative)\b/.test(r.weightClass))
        .map((r) => r.code)
      check(closedColorBad.length === 0, '已清仓行的市值占比列不着色', closedColorBad.join(', '))
      check(
        closedGroup.rows.length === expected.closed.length,
        '已清仓组行数 = 库中已清仓基金数',
        `表内 ${closedGroup.rows.length} 行 vs 库中 ${expected.closed.length} 只`
      )
    }
  }
}

for (const l of logs) console.error(`  console: ${l}`)

if (failures.length > 0) {
  console.error(`RED: ${failures.length} 项断言失败：${failures.join('；')}`)
  console.log(`截图: ${shotPath}`)
  cleanup()
  process.exit(1)
}
console.log(`GREEN: 概览持仓明细「市值占比」列全部断言通过（console 消息 ${logs.length} 条）`)
console.log(`截图: ${shotPath}`)
cleanup()
process.exit(0)

function cleanup() {
  try {
    ws?.close()
  } catch {}
  try {
    electron.kill('SIGTERM')
  } catch {}
  electron.once('exit', () => rmSync(profileDir, { recursive: true, force: true }))
}
