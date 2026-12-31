import { describe, expect, it } from 'vitest'
import { parseNavHistoryList, parseNavQuoteList } from './parse'

// golden 响应体取自真实接口（天天基金 FundMNFInfo 批量查询，2026-08-28 快照）
const VALID_BODY = `{"Datas":[{"FCODE":"519680","SHORTNAME":"交银增利债券A/B","PDATE":"2026-08-28","NAV":"1.0613","ACCNAV":"2.0033","NAVCHGRT":"-0.05","GSZ":null},{"FCODE":"000217","SHORTNAME":"华安黄金ETF联接C","PDATE":"2026-08-28","NAV":"3.3460","ACCNAV":"3.3460","NAVCHGRT":"0.20","GSZ":null}],"ErrCode":0,"Success":true,"ErrMsg":null,"Message":null,"TotalCount":2}`

describe('parseNavQuoteList — 批量净值接口响应解析', () => {
  it('解析成功响应：代码/名称/净值日期/净值与真实接口逐字段一致', () => {
    const quotes = parseNavQuoteList(VALID_BODY)
    expect(quotes).toHaveLength(2)
    expect(quotes[0]).toEqual({ fundCode: '519680', name: '交银增利债券A/B', date: '2026-08-28', nav: 1.0613 })
    expect(quotes[1]).toEqual({ fundCode: '000217', name: '华安黄金ETF联接C', date: '2026-08-28', nav: 3.346 })
  })

  it('净值缺失（空串/非数字）或日期非法的条目跳过，不阻塞其余基金', () => {
    const body = `{"Datas":[
      {"FCODE":"000001","SHORTNAME":"正常基金","PDATE":"2026-08-28","NAV":"1.5"},
      {"FCODE":"000002","SHORTNAME":"无净值","PDATE":"2026-08-28","NAV":""},
      {"FCODE":"000003","SHORTNAME":"坏日期","PDATE":"2026-13-40","NAV":"2"},
      {"FCODE":"000004","SHORTNAME":"负净值","PDATE":"2026-08-28","NAV":"-1"}
    ],"ErrCode":0,"Success":true,"TotalCount":4}`
    const quotes = parseNavQuoteList(body)
    expect(quotes).toHaveLength(1)
    expect(quotes[0].fundCode).toBe('000001')
  })

  it('净值仅接受字符串或数字：布尔、数组等类型的条目跳过', () => {
    const body = `{"Datas":[
      {"FCODE":"000001","SHORTNAME":"字符串","PDATE":"2026-08-28","NAV":"1.5"},
      {"FCODE":"000002","SHORTNAME":"布尔","PDATE":"2026-08-28","NAV":true},
      {"FCODE":"000003","SHORTNAME":"数字","PDATE":"2026-08-28","NAV":2.5},
      {"FCODE":"000004","SHORTNAME":"数组","PDATE":"2026-08-28","NAV":[1.5]}
    ],"ErrCode":0,"Success":true,"TotalCount":4}`
    const quotes = parseNavQuoteList(body)
    expect(quotes).toEqual([
      { fundCode: '000001', name: '字符串', date: '2026-08-28', nav: 1.5 },
      { fundCode: '000003', name: '数字', date: '2026-08-28', nav: 2.5 }
    ])
  })

  it('ErrCode 非零（接口侧失败）抛中文错误', () => {
    const body = `{"Datas":[],"ErrCode":1002,"Success":false,"ErrMsg":"参数错误","TotalCount":0}`
    expect(() => parseNavQuoteList(body)).toThrow(/错误码 1002/)
  })

  it('接口返回非 JSON（如 404 HTML 页面）抛中文错误', () => {
    const html = '<!doctype html><html><head><title>页面未找到</title></head></html>'
    expect(() => parseNavQuoteList(html)).toThrow(/无法解析/)
  })

  it('JSON 合法但缺少 Datas 数组抛中文错误', () => {
    expect(() => parseNavQuoteList('{"foo":1}')).toThrow(/缺少数据列表/)
  })
})

// golden 响应体取自真实接口（天天基金 FundMNHisNetList 历史净值查询，2026-08-28 快照）
const HISTORY_VALID_BODY = `{"Datas":[{"FSRQ":"2026-08-28","DWJZ":"1.0613","LJJZ":"2.0033","JZZZL":"-0.05","SGZT":"开放申购","SHZT":"开放赎回"},{"FSRQ":"2026-08-27","DWJZ":"1.0618","LJJZ":"2.0038","JZZZL":"0.10","SGZT":"开放申购","SHZT":"开放赎回"}],"ErrCode":0,"Success":true,"ErrMsg":null,"Message":null,"TotalCount":40}`

describe('parseNavHistoryList — 历史净值接口响应解析', () => {
  it('解析成功响应：净值日期 FSRQ 与单位净值 DWJZ 逐字段一致', () => {
    const points = parseNavHistoryList(HISTORY_VALID_BODY)
    expect(points).toEqual([
      { date: '2026-08-28', nav: 1.0613 },
      { date: '2026-08-27', nav: 1.0618 }
    ])
  })

  it('日期非法、净值非正或非数字的条目跳过，不阻塞其余日期', () => {
    const body = `{"Datas":[
      {"FSRQ":"2026-08-28","DWJZ":"1.5"},
      {"FSRQ":"2026-08-27","DWJZ":""},
      {"FSRQ":"2026-08-26","DWJZ":"-1"},
      {"FSRQ":"2026-08-25","DWJZ":"abc"},
      {"FSRQ":"2026-13-40","DWJZ":"2"},
      null
    ],"ErrCode":0,"Success":true,"TotalCount":6}`
    const points = parseNavHistoryList(body)
    expect(points).toEqual([{ date: '2026-08-28', nav: 1.5 }])
  })

  it('净值仅接受字符串或数字：布尔、对象等类型的条目跳过', () => {
    const body = `{"Datas":[
      {"FSRQ":"2026-08-28","DWJZ":"1.5"},
      {"FSRQ":"2026-08-27","DWJZ":true},
      {"FSRQ":"2026-08-26","DWJZ":1.25},
      {"FSRQ":"2026-08-25","DWJZ":null},
      {"FSRQ":"2026-08-24","DWJZ":{}},
      {"FSRQ":"2026-08-23","DWJZ":[1.5]}
    ],"ErrCode":0,"Success":true,"TotalCount":6}`
    const points = parseNavHistoryList(body)
    expect(points).toEqual([
      { date: '2026-08-28', nav: 1.5 },
      { date: '2026-08-26', nav: 1.25 }
    ])
  })

  it('ErrCode 非零（接口侧失败）抛中文错误', () => {
    const body = `{"Datas":[],"ErrCode":1002,"Success":false,"ErrMsg":"参数错误","TotalCount":0}`
    expect(() => parseNavHistoryList(body)).toThrow(/错误码 1002/)
  })

  it('接口返回非 JSON（如 404 HTML 页面）抛中文错误', () => {
    const html = '<!doctype html><html><head><title>页面未找到</title></head></html>'
    expect(() => parseNavHistoryList(html)).toThrow(/无法解析/)
  })

  it('JSON 合法但缺少 Datas 数组抛中文错误', () => {
    expect(() => parseNavHistoryList('{"foo":1}')).toThrow(/缺少数据列表/)
  })
})
