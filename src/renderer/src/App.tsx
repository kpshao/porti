import { useState } from 'react'
import FirstRunDialog from './components/FirstRunDialog'
import Overview from './pages/Overview'
import Transactions from './pages/Transactions'
import NavHistory from './pages/NavHistory'
import FundConfig from './pages/FundConfig'
import Stats from './pages/Stats'
import ProfitCalendar from './pages/ProfitCalendar'
import Analysis from './pages/Analysis'
import Settings from './pages/Settings'

/** 页面可通过 onNavigate 跳转到其他页（分析页未配置 AI 时引导去设置页） */
interface PageProps {
  onNavigate?: (key: string) => void
}

const PAGES: ReadonlyArray<{
  key: string
  label: string
  component: React.ComponentType<PageProps>
}> = [
  { key: 'overview', label: '概览', component: Overview },
  { key: 'transactions', label: '交易流水', component: Transactions },
  { key: 'nav', label: '净值管理', component: NavHistory },
  { key: 'fund-config', label: '基金配置', component: FundConfig },
  { key: 'stats', label: '收益统计', component: Stats },
  { key: 'profit-calendar', label: '收益日历', component: ProfitCalendar },
  { key: 'analysis', label: '分析', component: Analysis },
  { key: 'settings', label: '设置', component: Settings }
]

export default function App(): React.JSX.Element {
  const [active, setActive] = useState<string>('overview')
  const ActivePage = PAGES.find((p) => p.key === active)!.component

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="app-title">Porti</div>
        <nav>
          {PAGES.map((p) => (
            <button
              key={p.key}
              className={active === p.key ? 'nav-item active' : 'nav-item'}
              onClick={() => setActive(p.key)}
            >
              {p.label}
            </button>
          ))}
        </nav>
      </aside>
      <main className="content">
        <ActivePage onNavigate={setActive} />
      </main>
      <FirstRunDialog />
    </div>
  )
}
