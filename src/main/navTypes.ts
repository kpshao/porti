// 净值管理契约类型（主进程服务与界面共用，纯类型无运行时依赖）

import type { Fund, NavPoint } from '../engine'

/** 手动补录输入 */
export interface NavInput {
  fundCode: string
  date: string // YYYY-MM-DD
  nav: number
}

/** 净值管理页数据（基金列表 + 全部净值历史） */
export interface NavData {
  funds: Fund[]
  navPoints: NavPoint[]
}

/** 一次抓取的结果（最新净值写入/跳过/失败 + 净值补齐明细） */
export interface NavFetchResult {
  inserted: number // 新写入条数
  skipped: number // 同基金同日已有记录，跳过（只统计最新净值抓取）
  failedCodes: string[] // 接口无数据的基金代码
  backfilled: number // 补齐新写入条数
  backfillFailedCodes: string[] // 历史净值补齐失败的基金代码
  message: string // 中文汇总
}

export type FetchStatusState = 'idle' | 'running' | 'ok' | 'failed'

/**
 * 抓取并补齐净值进度（抓取状态快照与进度事件共用）：
 * - latest：阶段 1 批量最新净值请求，不确定态，无序号与总数；
 * - backfill：阶段 2 净值补齐，i 为正在处理第 i 只（从 1 起，尝试口径，失败也照常推进），
 *   total 为疑似缺口基金数 N；N = 0 时不进入阶段 2。
 */
export type NavFetchProgress =
  | { phase: 'latest' }
  | { phase: 'backfill'; i: number; total: number; fundCode: string; fundName: string }

/** 最近一次抓取状态（启动自动抓取与手动抓取共用）；进行中携带进度快照，其余状态清空 */
export interface FetchStatus {
  state: FetchStatusState
  message: string
  finishedAt: string | null // 完成时间（ISO）
  progress: NavFetchProgress | null
}

/**
 * 抓取事件（主进程广播给所有窗口，启动自动抓取与手动抓取同一事件源）：
 * - progress：进入阶段 1 时发一条，阶段 2 每只基金发起历史请求前发一条；
 * - finished：抓取结束（ok / failed）时发一条，携带进度已清空的最终状态；终态之后不再发事件。
 */
export type NavFetchEvent =
  | { type: 'progress'; progress: NavFetchProgress }
  | { type: 'finished'; status: FetchStatus }
