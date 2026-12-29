// 概览页契约类型（主进程与界面共用，纯类型无运行时依赖）

import type { AllocationComparison, Fund, FundWeight, PositionGroup, SummaryData } from '../engine'

/** 概览页全量数据（顶部卡片/持仓明细/配置对比一次取回） */
export interface OverviewData {
  funds: Fund[]
  positionGroups: PositionGroup[] // 在持持仓按产品形态分组（组序与组头合计口径见 compute.groupPositionsByProductForm）
  closedGroup: PositionGroup | null // 已清仓持仓（份额 ≤ 0）单列的表尾组；无已清仓时为 null（口径见 compute.groupClosedPositions）
  summary: SummaryData | null // 两种口径的汇总与单基金年化；空库为 null（不渲染汇总卡片）
  comparison: AllocationComparison // 三桶配置对比（口径见 engine/allocation.ts）
  fundWeights: FundWeight[] // 单只基金市值占比权重（与集中度指标 w_i 同一口径，取自 computeConcentrationMetrics().weights）
}
