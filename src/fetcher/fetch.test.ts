import { describe, expect, it, vi } from 'vitest'
import { buildBatchUrl, buildNavHistoryUrl, fetchNavHistory, fetchNavQuotes } from './fetch'
import type { HttpGet } from './types'

const VALID_BODY = `{"Datas":[{"FCODE":"000001","SHORTNAME":"测试基金","PDATE":"2026-08-28","NAV":"1.5"}],"ErrCode":0,"Success":true,"TotalCount":1}`

describe('fetchNavQuotes — mock HTTP（不依赖真实网络）', () => {
  it('一次批量请求全部代码并解析为净值列表', async () => {
    const httpGet = vi.fn<HttpGet>().mockResolvedValue(VALID_BODY)
    const quotes = await fetchNavQuotes(['000001', '000002'], httpGet, 5000)

    expect(httpGet).toHaveBeenCalledTimes(1)
    const url = httpGet.mock.calls[0][0]
    expect(url).toContain('fundmobapi.eastmoney.com')
    expect(url).toContain('Fcodes=000001%2C000002') // 其余参数细节见 buildBatchUrl 用例
    expect(httpGet.mock.calls[0][1]).toBe(5000)
    expect(quotes).toHaveLength(1)
    expect(quotes[0]).toMatchObject({ fundCode: '000001', nav: 1.5 })
  })

  it('空代码列表短路：返回空数组且不发起请求', async () => {
    const httpGet = vi.fn<HttpGet>()
    const quotes = await fetchNavQuotes([], httpGet)
    expect(quotes).toEqual([])
    expect(httpGet).not.toHaveBeenCalled()
  })

  it('网络错误原样传播（超时/连接失败交由调用方处理）', async () => {
    const httpGet = vi.fn<HttpGet>().mockRejectedValue(new Error('净值接口请求超时，请稍后重试'))
    await expect(fetchNavQuotes(['000001'], httpGet)).rejects.toThrow(/超时/)
  })
})

describe('buildBatchUrl — 批量接口参数', () => {
  it('多代码以逗号拼接进 Fcodes', () => {
    const url = buildBatchUrl(['519680', '000217'])
    expect(url).toContain('Fcodes=519680%2C000217')
    expect(url).toContain('pageSize=100')
  })
})

const HISTORY_VALID_BODY = `{"Datas":[{"FSRQ":"2026-08-28","DWJZ":"1.0613","LJJZ":"2.0033"},{"FSRQ":"2026-08-27","DWJZ":"1.0618","LJJZ":"2.0038"}],"ErrCode":0,"Success":true,"TotalCount":40}`

describe('buildNavHistoryUrl — 历史净值接口参数', () => {
  it('移动端历史净值接口地址与参数：FCODE、pageIndex=1、pageSize=40 及公共参数', () => {
    const url = new URL(buildNavHistoryUrl('519680'))
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNHisNetList'
    )
    expect(url.searchParams.get('FCODE')).toBe('519680')
    expect(url.searchParams.get('pageIndex')).toBe('1')
    expect(url.searchParams.get('pageSize')).toBe('40')
    expect(url.searchParams.get('plat')).toBe('Android')
    expect(url.searchParams.get('appType')).toBe('ttjj')
    expect(url.searchParams.get('product')).toBe('EFund')
    expect(url.searchParams.get('Version')).toBe('1')
  })
})

describe('fetchNavHistory — mock HTTP（不依赖真实网络）', () => {
  it('单只基金一次历史请求并解析为日期/净值列表', async () => {
    const httpGet = vi.fn<HttpGet>().mockResolvedValue(HISTORY_VALID_BODY)
    const points = await fetchNavHistory('000001', httpGet, 5000)

    expect(httpGet).toHaveBeenCalledTimes(1)
    const url = httpGet.mock.calls[0][0]
    expect(url).toContain('FundMNHisNetList')
    expect(url).toContain('FCODE=000001')
    expect(httpGet.mock.calls[0][1]).toBe(5000)
    expect(points).toEqual([
      { date: '2026-08-28', nav: 1.0613 },
      { date: '2026-08-27', nav: 1.0618 }
    ])
  })

  it('网络错误原样传播（交由调用方按单只补齐失败处理）', async () => {
    const httpGet = vi.fn<HttpGet>().mockRejectedValue(new Error('净值接口请求超时，请稍后重试'))
    await expect(fetchNavHistory('000001', httpGet)).rejects.toThrow(/超时/)
  })
})
