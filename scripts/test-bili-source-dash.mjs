// P49-R4：DASH 高清源选择 + 慢源 fallback（纯函数 + 离线 fetch fixture；不联网）。
// 钉死：优先 id=80 / 缺 80 回退最高档 / 同 id 优先 avc1 / 无 dash 返回 null / backup_url+低一档最多 2 个。
import assert from 'node:assert/strict'
import {
  pickDashVideo, pickPlayFallbacks, nextLowerQuality,
  resolvePlayInfo, resolvePlayInfoHigh, sourceForPlay, fallbackSourcesForPlay,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/video-source.mjs'

let passed = 0
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1) }
  passed += 1
}
const eq = (actual, expected, label) => ok(
  JSON.stringify(actual) === JSON.stringify(expected), label, `${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`,
)

const dashEntry = (id, codecid, url, extra = {}) => ({
  id, codecid, baseUrl: url, width: extra.width ?? (id === 80 ? 1910 : 1272), height: extra.height ?? (id === 80 ? 1080 : 720),
  codecs: codecid === 7 ? 'avc1.640033' : 'hvc1.1.6.L150.90', mimeType: 'video/mp4',
  backupUrl: extra.backupUrl ?? [`${url}-b1`, `${url}-b2`],
})

// ── 选流：优先 80；同档优先 avc1；缺 80 取最高 ──
const mixed = [
  dashEntry(64, 7, 'u64avc'),
  dashEntry(80, 12, 'u80hevc'),
  dashEntry(80, 7, 'u80avc'),
  dashEntry(32, 7, 'u32avc'),
]
const best = pickDashVideo(mixed)
ok(best && best.url === 'u80avc', '优先 id=80 + avc1', best && best.url)
eq([best.qn, best.width, best.height, best.qualityText], [80, 1910, 1080, '1080P'], '选流返回 qn/尺寸/画质文案')
eq(best.backupUrls, ['u80avc-b1', 'u80avc-b2'], '备份 URL 归一')

const no80 = pickDashVideo([dashEntry(32, 7, 'u32'), dashEntry(64, 7, 'u64'), dashEntry(16, 7, 'u16')])
ok(no80 && no80.url === 'u64', '缺 80 回退最高档 64', no80 && no80.url)

const hevcOnly = pickDashVideo([dashEntry(80, 12, 'u80h1'), dashEntry(80, 12, 'u80h2')])
ok(hevcOnly && hevcOnly.url === 'u80h1', '同档没有 avc1 时取第一条', hevcOnly && hevcOnly.url)

const missingUrl = pickDashVideo([
  { id: 80, codecid: 7, width: 1920, height: 1080 },
  { id: 64, codecid: 7, width: 1272, height: 720 },
  dashEntry(64, 7, 'u64'),
])
ok(missingUrl && missingUrl.url === 'u64', '没有 baseUrl 的条目忽略')
ok(pickDashVideo([]) === null && pickDashVideo(null) === null, '无 dash 返回 null')

// ── 低一档 / fallback 顺序 ──
ok(nextLowerQuality(64, [64, 32, 16]) === 32, '64 的低一档 = 32')
ok(nextLowerQuality(64, [64, 16]) === 16, '64 在 [64,16] 的低一档 = 16')
ok(nextLowerQuality(16, [64, 16]) === 0 && nextLowerQuality(0, [80]) === 0, '最低档没有更低')
eq(
  pickPlayFallbacks({ url: 'main', quality: 64, backupUrls: ['b1', 'b2', 'main'], lower: { url: 'low', qn: 32 } }),
  [{ url: 'b1', qn: 64 }, { url: 'low', qn: 32 }],
  'backup_url 优先 + 低一档，最多 2 个',
)
eq(
  pickPlayFallbacks({ url: 'main', quality: 64, backupUrls: ['b1', 'b2'] }),
  [{ url: 'b1', qn: 64 }, { url: 'b2', qn: 64 }],
  '没有低一档就取 2 个 backup',
)
eq(
  pickPlayFallbacks({ url: 'main', quality: 64, backupUrls: ['main'], lower: { url: 'low', qn: 32 } }),
  [{ url: 'low', qn: 32 }],
  '主 URL 去重；只剩低一档',
)
eq(pickPlayFallbacks({ url: 'main', quality: 64, backupUrls: [], lower: null }), [], '没有 fallback 返回空')
eq(pickPlayFallbacks({ url: 'main', backupUrls: ['b1', 'b2'], max: 1 }), [{ url: 'b1', qn: null }], 'max=1 生效')

// ── 离线 fetch fixture：fnval=1 / fnval=16 请求与 fallbacks 接线 ──
const viewFixture = {
  code: 0,
  data: { bvid: 'BV1x', aid: 1, cid: 42, title: 't', owner: { name: 'u', mid: 7 }, duration: 47, tname: 'x' },
}
const playFixture = {
  code: 0,
  data: {
    quality: 64,
    accept_quality: [64, 32, 16],
    durl: [{ url: 'https://cdn/main.mp4', size: 123, backup_url: ['https://cdn/b1.mp4', 'https://cdn/b2.mp4'] }],
  },
}
const lowFixture = { code: 0, data: { quality: 32, durl: [{ url: 'https://cdn/low.mp4' }] } }
const dashFixture = {
  code: 0,
  data: {
    quality: 80,
    dash: {
      video: [
        dashEntry(64, 7, 'https://dash/64avc'),
        dashEntry(80, 12, 'https://dash/80hevc'),
        dashEntry(80, 7, 'https://dash/80avc'),
      ],
      audio: [{ id: 30280, baseUrl: 'https://dash/audio' }],
    },
  },
}
function mockFetch(fixtures, calls) {
  return async (url) => {
    calls.push(url)
    if (url.includes('/x/web-interface/view')) return { json: async () => fixtures.view }
    if (url.includes('fnval=16')) return { json: async () => fixtures.high ?? { code: -404, data: {} } }
    if (url.includes('qn=32&fnval=1')) return { json: async () => fixtures.low ?? { code: -404, data: {} } }
    if (url.includes('fnval=1')) return { json: async () => fixtures.play ?? { code: -404, data: {} } }
    throw new Error(`unexpected url: ${url}`)
  }
}

{
  const calls = []
  const play = await resolvePlayInfo('BV1x', { fetchImpl: mockFetch({ view: viewFixture, play: playFixture, low: lowFixture }, calls) })
  ok(play.ok, 'resolvePlayInfo 解析成功', JSON.stringify(play).slice(0, 200))
  ok(play.info.url === 'https://cdn/main.mp4' && play.info.quality === 64 && play.info.qualityText === '720P', '主直链/画质')
  eq(play.info.fallbacks, [{ url: 'https://cdn/b1.mp4', qn: 64 }, { url: 'https://cdn/low.mp4', qn: 32 }], 'fallbacks=backup+低一档')
  ok(calls.some((u) => /qn=80&fnval=1/.test(u)), '默认请求 fnval=1')
  ok(calls.some((u) => /qn=32&fnval=1/.test(u)), '低一档额外请求 qn=32')
  ok(!calls.some((u) => /fnval=16/.test(u)), '默认路径不请求 DASH')
}
{
  const calls = []
  const play = await resolvePlayInfo('BV1x', {
    fetchImpl: mockFetch({ view: viewFixture, play: playFixture, low: lowFixture }, calls),
    withFallbacks: false,
  })
  eq(play.info.fallbacks, [], 'withFallbacks=false 不组 fallback')
  eq(calls.length, 2, 'withFallbacks=false 只请求 view + 主直链')
}
{
  const calls = []
  const play = await resolvePlayInfoHigh('BV1x', { fetchImpl: mockFetch({ view: viewFixture, high: dashFixture }, calls) })
  ok(play.ok && play.info.dash === true, 'resolvePlayInfoHigh 成功')
  ok(play.info.url === 'https://dash/80avc', '高清源选中 80 avc1', play.info.url)
  eq([play.info.quality, play.info.width, play.info.height, play.info.qualityText], [80, 1910, 1080, '1080P'], '高清源 qn/尺寸')
  eq(play.info.fallbacks.map((f) => f.qn), [80, 80], '高清 fallback 同 qn（backup）')
  ok(calls.some((u) => /fnval=16/.test(u)), '高清请求 fnval=16')
  ok(!calls.some((u) => /fnval=1(?!6)/.test(u)), '高清路径不请求 fnval=1')
}
{
  const play = await resolvePlayInfoHigh('BV1x', {
    fetchImpl: mockFetch({ view: viewFixture, high: { code: 0, data: { dash: { video: [] } } } }, []),
  })
  ok(!play.ok && play.code === 'BILI_DASH_UNAVAILABLE', '无 dash 返回 BILI_DASH_UNAVAILABLE', JSON.stringify(play))
}
{
  const sources = fallbackSourcesForPlay({
    url: 'https://cdn/main.mp4',
    cookie: 'SESSDATA=x',
    headers: { referer: 'https://www.bilibili.com/video/BV1x/', userAgent: 'UA' },
    fallbacks: [{ url: 'https://cdn/b1.mp4', qn: 64 }, { url: 'https://cdn/low.mp4', qn: 32 }],
  })
  ok(sources.length === 2, 'fallbackSourcesForPlay 2 个', String(sources.length))
  ok(sources[0].kind === 'url' && sources[0].url === 'https://cdn/b1.mp4' && sources[0].qn === 64, 'fallback 源字段')
  ok(/Referer: https:\/\/www\.bilibili\.com/.test(sources[0].headers) && /Cookie: SESSDATA=x/.test(sources[0].headers), 'fallback 头带 Referer/Cookie')
  eq(fallbackSourcesForPlay({ url: 'main', fallbacks: [{ url: 'main' }] }), [], '主 URL 不进 fallback')
  eq(sourceForPlay({ url: 'main', headers: {}, cookie: '' }).kind, 'url', 'sourceForPlay 仍是 url 取源')
}

console.log(`✅ test-bili-source-dash: ${passed} 项断言通过`)
