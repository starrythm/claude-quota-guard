// 额度守卫（quota-guard）
//
// 5 小时额度或每周额度（两个分别计算，哪个先到算哪个）快封顶、手头任务又做不完时：
//   1. 按每次模型调用的实测用量（分模型、分推理强度）和当前上下文大小，算出“额度检查点”，
//      为收尾和压缩预留额度；
//   2. 到点后拦截工具调用，请 Claude 用一两句话收尾；
//   3. 回合结束后自动压缩会话。压缩指令里带检查点模板，摘要末尾就是检查点，守卫把它存成文件；
//   4. 额度重置后，你发消息（或 /quota auto on 自动）时从检查点继续。
// 手动 /compact 和自动压缩也按同一模板在摘要里写检查点并存档（/quota archive off 可关）。
//
// 额度读数来自引擎本身（每次 API 响应都会更新），不需要模型额外调用工具。
// 守卫出错时一律放行，绝不阻塞正常工作。
//
// 写法约束：$ 只能在 hook 里以 $.noun.method(...) 的形式调用，所以逻辑都写成纯函数，
// 由各个 hook 自己完成读写；压缩和自动继续放在 session.start 启动的定时器里。

import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Band } from '../types'

const TAG = '[额度守卫]'
const MARK_START = '<<<QUOTA_CHECKPOINT>>>'
const MARK_END = '<<<END_QUOTA_CHECKPOINT>>>'
const RESUME_TEXT = '【额度守卫】自动继续。'
const CKPT_TEMPLATE = [
  MARK_START,
  '## 任务目标',
  '## 已完成',
  '## 进行中 / 未完成（包括改了一半的地方）',
  '## 关键文件与当前状态（路径、分支、运行中的进程、临时文件）',
  '## 下一步（按顺序，可以直接执行）',
  '## 注意事项 / 待用户决定',
  MARK_END,
].join('\n')

// 暂停期间仍放行的工具：停止后台任务、桌面客户端的任务清单与收尾卡片
const ALLOW = new Set(['TaskStop', 'mcp__ccd_turn__update_plan', 'mcp__ccd_turn__wrap_up'])

type Settings = {
  stopAt: number | null
  autoResume: boolean
  resumeDelayMin: number
  guard: string[]
  archive: boolean
}
const DEFAULT_SETTINGS: Settings = {
  stopAt: null, autoResume: true, resumeDelayMin: 3, guard: ['five_hour', 'seven_day'], archive: true,
}
// 1 美元（按下面价格表折算的用量）大约推动几个百分点；随真实读数自动校准
const DEFAULT_K: Record<string, number> = { five_hour: 2.7, seven_day: 0.35 }
// 校准系数的硬上下限：放宽到能覆盖各档订阅（5 小时额度 1% ≈ $0.02–$5，每周额度 1% ≈ $0.2–$50）。
// 防失控靠下面三条：取最近观测的低分位数（网页端等不在账本里的消耗只会让观测偏大）、
// 校准过后每小时最多变 2 倍、刚开始校准的前几次直接用观测
const K_BOUNDS: Record<string, [number, number]> = { five_hour: [0.2, 50], seven_day: [0.02, 5] }
const K_OBS_KEEP = 20
const K_QUANTILE = 0.25
const K_FAST_N = 3
const K_RATE_PER_H = 2
const boundK = (kind: string, k: number) => {
  const b = K_BOUNDS[kind]
  return b ? Math.max(b[0], Math.min(b[1], k)) : k
}
// 窗口几分钟内就重置时不再暂停：压缩花的额度比剩下这几分钟能用掉的还多
const NEAR_RESET_MS = 5 * 60e3
// 消耗速度：至少按 3 分钟的跨度算（读数是整数，一两分钟内的跳动会被放大），并且有上限
const BURN_MIN_SPAN_MIN = 3
const BURN_MAX: Record<string, number> = { five_hour: 4, seven_day: 0.5 }
// 其他会话在共享账本里的心跳多久算“正在跑”
const PEER_FRESH_MS = 90e3
const PEER_TTL_MS = 8 * 864e5
// 还没有实测数据时的估计（token）：每次调用输出 1500、写入缓存 2000；压缩摘要 9000
const PRIOR_OUT = 1500
const PRIOR_WRITE = 2000
const PRIOR_SUMMARY = 9000

// at：这个读数是什么时候的（0 = 不知道，例如启动时读到的上一次响应）
type Win = { kind: string; pct: number; resetsAt: number; at: number }
// also：同时到了检查点的其他额度（例如 5 小时和每周额度都到了）
type Pause = { at: number; kind: string; pct: number; stopAt: number; resetsAt: number; also?: string[] }
type Ckpt = { text: string; file?: string; savedAt: number }
type SState = {
  phase: 'active' | 'pausing' | 'paused'
  pause?: Pause
  checkpoint?: Ckpt
  overrideUntil?: number // 旧版：强制继续对所有额度生效；读到时转成 overrides
  overrides?: Record<string, number> // 每种额度各自的“强制继续到何时”
  disabled?: boolean
  warned?: Record<string, number>
  finalizeDue?: boolean
  compactPending?: boolean
  compactTries?: number
  compactError?: string
  lastCompactTry?: number
  compactQueuedAt?: number
  compactedAt?: number
  resumeSubmitted?: boolean
}
// pct：按消耗速度推算的“现在大约多少”；read：最新读数本身
type Item = {
  read: number
  kind: string; pct: number; resetsAt: number; stopAt: number; reservePct: number; margin: number; stepsLeft: number
  forced: boolean
}
type Cal = {
  k: Record<string, number>
  n: Record<string, number>
  obs?: Record<string, number[]> // 最近的观测值（涨幅 ÷ 总花费）
  at?: Record<string, number> // 上次更新的时间
}
// 一次模型调用的实测：extra 是“重读上下文”以外的花费（输出含思考、写缓存、未缓存输入），美元
type StepStat = { extra: number; out: number; n: number }
// 压缩的实测：输入每百万 token 的平均单价（反映是否命中缓存）和摘要长度
type CompactStat = { perM: number; out: number; n: number }
type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}
type Msg = { role: string; text: string }
type Est = { stepUsd: number; compactUsd: number; label: string; stepN: number; baseN: number; compactN: number }
type Compacted = { skip?: string; messages?: readonly Msg[]; usage?: Usage; tokensAfter?: number }

const band = atom({ plugin: 'quota-guard', key: 'band' } as const, null)

// ───────────── 小工具 ─────────────

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x))
const r1 = (x: number) => Math.round(x * 10) / 10
const pad = (n: number) => String(n).padStart(2, '0')

function clock(ms: number | undefined, nowMs: number): string {
  if (!ms) return '未知时间'
  const d = new Date(ms)
  const n = new Date(nowMs)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.toDateString() === n.toDateString()) return hm
  if (d.toDateString() === new Date(nowMs + 864e5).toDateString()) return `明天 ${hm}`
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
}

function dur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m < 60) return `${m} 分钟`
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  if (d) return h ? `${d} 天 ${h} 小时` : `${d} 天`
  return m % 60 ? `${h} 小时 ${m % 60} 分钟` : `${h} 小时`
}

const kindZh = (k: string) => (k === 'five_hour' ? '5 小时额度' : k === 'seven_day' ? '每周额度' : k)
const WINDOW_MS: Record<string, number> = { five_hour: 5 * 3600e3, seven_day: 7 * 864e5 }
function pauseLabel(p: Pause): string {
  const also = (p.also ?? []).map(kindZh)
  return `${kindZh(p.kind)} ${p.pct}%${also.length ? `（${also.join('、')}也已到检查点）` : ''}`
}

// 每百万 token 的 API 价格（输入、输出、缓存读取）；写缓存按 1 小时缓存算输入的 2 倍。
// 只用作相对权重：绝对值的偏差会被校准系数吸收。
const PRICES: Array<[RegExp, number, number, number]> = [
  [/fable-5-2|mythos-5-2/, 8, 40, 0.2],
  [/fable|mythos/, 10, 50, 1.0],
  [/opus-5-5/, 4, 20, 0.2],
  [/opus/, 5, 25, 0.5],
  [/sonnet-5-5/, 2, 10, 0.1],
  [/sonnet-5/, 2, 10, 0.2],
  [/sonnet/, 3, 15, 0.3],
  [/haiku-5-5/, 0.1, 0.5, 0.01],
  [/haiku/, 1, 5, 0.1],
]
const norm = (model: string) => model.toLowerCase().replace(/[\s.]+/g, '-')
function priceFor(model: string) {
  const m = norm(model)
  for (const [re, inp, out, cr] of PRICES) if (re.test(m)) return { inp, out, cr, cw: inp * 2 }
  return { inp: 4, out: 20, cr: 0.2, cw: 8 }
}
// 模型族：claude-opus-5-5 → opus-5-5
function famOf(model: string): string {
  const m = norm(model)
  const x = m.match(/(?:fable|mythos|opus|sonnet|haiku)(?:-\d{1,2}(?!\d))*/)
  return x ? x[0] : m
}
const tokensIn = (u: Usage) => u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
function usdOf(u: Usage, model: string): number {
  const p = priceFor(model)
  return (u.input_tokens * p.inp + u.cache_read_input_tokens * p.cr
    + u.cache_creation_input_tokens * p.cw + u.output_tokens * p.out) / 1e6
}

function extractCkpt(text: string | undefined): string | null {
  if (!text) return null
  const i = text.lastIndexOf(MARK_START)
  if (i === -1) return null
  let body = text.slice(i + MARK_START.length)
  const j = body.indexOf(MARK_END)
  if (j !== -1) body = body.slice(0, j)
  body = body.trim()
  return body.length >= 40 ? body : null
}

// 压缩结果里的摘要：带检查点标记的那条，否则是开头那条长的用户消息
function summaryOf(ms: readonly Msg[] | undefined): string | null {
  if (!ms || !ms.length) return null
  for (const m of ms) if (m.text && m.text.includes(MARK_START)) return m.text
  const first = ms[0]
  return first && first.role === 'user' && first.text.trim().length >= 200 ? first.text : null
}

function ckptRecord(ms: readonly Msg[] | undefined): string | null {
  const s = summaryOf(ms)
  if (!s) return null
  return extractCkpt(s) ?? s.trim()
}

// ───────────── 状态（模块内；会话状态另存 $.store，重载后能找回） ─────────────

let sid = ''
let st: SState = { phase: 'active' }
let settings: Settings = { ...DEFAULT_SETTINGS }
let cal: Cal = { k: { ...DEFAULT_K }, n: {} }
let steps: Record<string, StepStat> = {}
let compacts: Record<string, CompactStat> = {}
let statsDirty = false
// 本会话改过的实测项：保存时只写这几项，不覆盖其他会话学到的组合
const dirtySteps = new Set<string>()
const dirtyCompacts = new Set<string>()
let lastStatsRead = 0
let wins: Win[] = []
let ctxTokens = 0
let curModel = ''
let curEffort = ''
let spent = 0 // 本模块看到的所有模型请求（主线程、子代理、压缩）按价格表折算的花费，用来校准
// 共享账本：每个会话进程把自己的累计花费、是否在跑、收尾 + 压缩要预留多少写进 $.store 的 spend:* 键，
// 校准时用所有会话的花费之和，算预留时把其他正在跑的会话的收尾和压缩也算进去
type Peer = { sid: string; usd: number; t: number; active: boolean; reserveUsd: number; wins?: Win[] }
let ledgerKey = ''
let peers: Record<string, Peer> = {}
let lastLedgerAt = 0
let lastLedgerUsd = -1
let lastLedgerActive = false
let lastLedgerWinsAt = 0
let lastPeerRead = 0
let lastStepAt = 0
let turnRunning = false
let compactSeen = 0 // session.compact 钩子处理过的压缩次数：定时器据此判断要不要自己存档
// 桌面客户端的 Code 会话以 SDK 方式运行，引擎不让插件直接压缩（$.session.compact 一律拒绝），
// 只能排一条 /compact 进队列，等会话空闲时由引擎当作一个回合来跑
let compactViaCommand = false
let cmdResult: { at: number; error?: string } | null = null // 排进队列的 /compact 的结果（异步回来）
let cmdInFlight = false // 排着的 /compact 还没跑完：不再排第二条，免得压缩两次
let resumeText: string | null = null // 待发的自动继续消息
let resumeInFlight = false
let resumeTries = 0
let resumeGaveUp = false
let lastResumeTry = 0
const QUEUE_RETRY_MS = 3 * 60e3
const isHeadlessRefusal = (msg: string) => /headless|\(-p \/ SDK\)|a \/compact prompt/i.test(msg)
let home = ''
let anchors: Record<string, { pct: number; usd: number; resetsAt: number }> = {}
let samples: Record<string, Array<{ t: number; pct: number }>> = {} // 每种额度最近 15 分钟的读数
let lastShownAt = 0
let ticker: { cancel?: () => void } | null = null
let busy = false

const sessionKey = () => `session:${sid}`

// 切到另一个会话 id（/clear 之后）时换用它自己的状态
function adopt(id: string, saved: SState | undefined) {
  sid = id
  st = saved ?? { phase: 'active' }
  if (st.overrideUntil) {
    st.overrides = { ...(st.overrides ?? {}) }
    for (const k of DEFAULT_SETTINGS.guard) st.overrides[k] = Math.max(st.overrides[k] ?? 0, st.overrideUntil)
    st.overrideUntil = undefined
  }
  anchors = {}
  samples = {}
}

const forcedUntil = (kind: string, t: number) => {
  const u = st.overrides?.[kind]
  return u && t < u ? u : 0
}

// 所有装了守卫的会话（含本会话）累计花费之和
function totalSpent(): number {
  let s = spent
  for (const [k, p] of Object.entries(peers)) if (k !== ledgerKey) s += p.usd
  return s
}

// 其他正在跑的会话：到检查点时它们也要各自收尾、压缩
function activePeers(t: number): Peer[] {
  return Object.entries(peers)
    .filter(([k, p]) => k !== ledgerKey && p.sid !== sid && p.active && t - p.t < PEER_FRESH_MS)
    .map(([, p]) => p)
}

// 把本会话改过的那几种额度的系数并进存储里的版本，不覆盖其他会话刚写的
function mergeCal(stored: Cal | undefined, kinds: string[]): Cal {
  const base: Cal = stored && stored.k
    ? { k: { ...stored.k }, n: { ...(stored.n ?? {}) }, obs: { ...(stored.obs ?? {}) }, at: { ...(stored.at ?? {}) } }
    : { k: {}, n: {}, obs: {}, at: {} }
  for (const k of kinds) {
    base.k[k] = cal.k[k] as number
    base.n[k] = cal.n[k] as number
    if (cal.obs?.[k]) (base.obs as Record<string, number[]>)[k] = cal.obs[k] as number[]
    if (cal.at?.[k]) (base.at as Record<string, number>)[k] = cal.at[k] as number
  }
  return base
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return NaN
  const i = (s.length - 1) * q
  const lo = Math.floor(i)
  const hi = Math.ceil(i)
  return (s[lo] as number) + ((s[hi] as number) - (s[lo] as number)) * (i - lo)
}

// 吸收一次引擎测量：额度窗口、上下文大小；“涨了几个百分点 ÷ 这段时间所有会话花了多少”更新校准系数。
// 返回系数变了的额度种类
function absorb(u: any, t: number, at: number = t): string[] {
  const changed: string[] = []
  const ws: Win[] = (u?.rateLimits ?? [])
    .filter((r: any) => r && Number.isFinite(Number(r.percentUsed)))
    .map((r: any) => ({
      kind: String(r.kind), pct: Number(r.percentUsed), resetsAt: r.resetsAt ? Date.parse(r.resetsAt) || 0 : 0, at,
    }))
  mergeWins(ws)
  if (u?.context?.tokens) ctxTokens = u.context.tokens
  const total = totalSpent()
  for (const w of ws) {
    const a = anchors[w.kind]
    if (!a || Math.abs(a.resetsAt - w.resetsAt) > 5 * 60e3 || w.pct < a.pct || total < a.usd) {
      anchors[w.kind] = { pct: w.pct, usd: total, resetsAt: w.resetsAt }
      continue
    }
    const dp = w.pct - a.pct
    const du = total - a.usd
    if (dp >= 2 && du > 0.2) {
      // 网页端、没装守卫的会话的消耗不在账本里，只会让观测偏大：取最近观测的低分位数；
      // 校准过几次之后每小时最多变 2 倍，换了订阅也能在几小时内跟上
      const prior = boundK(w.kind, cal.k[w.kind] ?? DEFAULT_K[w.kind] ?? 1)
      const n = cal.n[w.kind] ?? 0
      const seed = n > 0 ? Array<number>(Math.min(n, 3)).fill(prior) : []
      const list = [...(cal.obs?.[w.kind] ?? seed), boundK(w.kind, dp / du)].slice(-K_OBS_KEEP)
      const target = boundK(w.kind, quantile(list, K_QUANTILE))
      let nextK = target
      if (n >= K_FAST_N) {
        const hours = clamp((t - (cal.at?.[w.kind] ?? t)) / 3600e3, 0, 3)
        const f = K_RATE_PER_H ** hours
        nextK = clamp(target, prior / f, prior * f)
      }
      cal.k[w.kind] = boundK(w.kind, nextK)
      cal.n[w.kind] = n + 1
      cal.obs = { ...(cal.obs ?? {}), [w.kind]: list }
      cal.at = { ...(cal.at ?? {}), [w.kind]: t }
      anchors[w.kind] = { pct: w.pct, usd: total, resetsAt: w.resetsAt }
      changed.push(w.kind)
    }
  }
  return changed
}

// 把一组读数并进当前读数：同一种额度保留更新的那个（窗口换了就用新窗口的），并记进消耗速度的样本
function mergeWins(ws: Win[]): boolean {
  let moved = false
  const out: Record<string, Win> = {}
  for (const w of wins) out[w.kind] = w
  for (const w of ws) {
    const o = out[w.kind]
    const newer = !o || w.at > o.at || (w.at === o.at && w.pct > o.pct)
    const nextWindow = !!o && w.resetsAt - o.resetsAt > 5 * 60e3
    const oldWindow = !!o && o.resetsAt - w.resetsAt > 5 * 60e3
    // 同一个窗口里用量只增不减：时间更新、百分比却更小的读数是某个会话手里的旧值，不采用
    const stale = !!o && !nextWindow && !oldWindow && w.pct < o.pct
    if (nextWindow || (newer && !oldWindow && !stale)) {
      if (!o || o.pct !== w.pct || o.resetsAt !== w.resetsAt) moved = true
      out[w.kind] = w
      if (nextWindow) samples[w.kind] = []
      if (w.at) {
        const a = (samples[w.kind] ?? []).filter((s) => w.at - s.t < 15 * 60e3 && s.pct <= w.pct && s.t < w.at)
        a.push({ t: w.at, pct: w.pct })
        samples[w.kind] = a
      }
    }
  }
  wins = Object.values(out)
  return moved
}

// 最近的消耗速度；最新的样本已超过 15 分钟（大家都停了），就当作 0
function burnPerMin(kind: string, t: number): number {
  const ss = samples[kind] ?? []
  const a = ss[0]
  const b = ss[ss.length - 1]
  if (!a || !b || ss.length < 2 || t - b.t > 15 * 60e3) return 0
  const mins = (b.t - a.t) / 60000
  if (mins < 1) return 0
  const v = Math.max(0, (b.pct - a.pct) / Math.max(mins, BURN_MIN_SPAN_MIN))
  return Math.min(v, BURN_MAX[kind] ?? v)
}

// 记下一次主线程模型调用的真实用量（按“模型族|推理强度”分别求滑动平均）
function observeStep(u: Usage, mdl: string, effort: string) {
  const p = priceFor(mdl)
  const total = tokensIn(u)
  ctxTokens = total + u.output_tokens
  // 大面积没命中缓存（例如长时间空闲后）不代表下一次调用：只计入花费，不计入均值
  if (total > 50000 && u.cache_read_input_tokens < total * 0.5) return
  const extra = (u.input_tokens * p.inp + u.cache_creation_input_tokens * p.cw + u.output_tokens * p.out) / 1e6
  const key = `${famOf(mdl)}|${effort}`
  const s = steps[key]
  if (!s || !s.n) {
    steps[key] = { extra, out: u.output_tokens, n: 1 }
  } else {
    const a = Math.max(1 / (s.n + 1), 0.15)
    const x = s.n >= 5 ? Math.min(extra, s.extra * 5) : extra
    steps[key] = { extra: s.extra + a * (x - s.extra), out: s.out + a * (u.output_tokens - s.out), n: s.n + 1 }
  }
  dirtySteps.add(key)
  statsDirty = true
}

// 记下一次压缩的真实用量
function observeCompact(u: Usage, mdl: string) {
  const p = priceFor(mdl)
  const total = tokensIn(u)
  if (total < 1000) return
  const perM = (u.input_tokens * p.inp + u.cache_read_input_tokens * p.cr + u.cache_creation_input_tokens * p.cw) / total
  const fam = famOf(mdl)
  const c = compacts[fam]
  compacts[fam] = !c || !c.n
    ? { perM, out: u.output_tokens, n: 1 }
    : { perM: c.perM * 0.5 + perM * 0.5, out: c.out * 0.5 + u.output_tokens * 0.5, n: c.n + 1 }
  dirtyCompacts.add(fam)
  statsDirty = true
}

// 下一次调用、一次压缩各要花多少（美元，按价格表折算）
function estimates(): Est {
  const p = priceFor(curModel)
  const fam = famOf(curModel)
  const ctx = Math.max(ctxTokens, 30000)
  // 当前推理强度还没有实测时，先借用同模型其他强度里样本最多的那组，再没有就用估计值
  let base = (PRIOR_OUT * p.out + PRIOR_WRITE * p.cw) / 1e6
  let baseN = 0
  for (const [k, s] of Object.entries(steps)) {
    if (k.startsWith(`${fam}|`) && s.n > baseN) {
      base = s.extra
      baseN = s.n
    }
  }
  const ex = steps[`${fam}|${curEffort}`]
  const n = ex?.n ?? 0
  const extra = !ex ? base : n >= 3 ? ex.extra : (base * (3 - n) + ex.extra * n) / 3
  const c = compacts[fam]
  // 压缩是否命中提示缓存，实测之前不知道：按一半命中估计
  const perM = c?.perM ?? (p.cr + p.inp) / 2
  return {
    stepUsd: (ctx * p.cr) / 1e6 + extra,
    compactUsd: (ctx * perM + (c?.out ?? PRIOR_SUMMARY) * p.out) / 1e6,
    label: `${fam || '未知模型'}${curEffort ? ` · ${curEffort}` : ''}`,
    stepN: n,
    baseN: ex ? 0 : baseN,
    compactN: c?.n ?? 0,
  }
}

// 检查点 = 100% − 预留；预留 = 收尾（约 2 次调用）+ 一次压缩 + 突发（进行中的调用 / 并发消耗）+ 2% 余量。
// 5 小时额度和每周额度各算各的（系数、消耗速度分开），哪个先到检查点就按哪个暂停。
function evaluate(t: number): { items: Item[]; b: Item } | null {
  const ws = wins.filter((w) => settings.guard.includes(w.kind) && !(w.resetsAt && t >= w.resetsAt))
  if (!ws.length) return null
  const E = estimates()
  // 其他正在跑的会话到检查点时也要各自收尾、压缩：它们报在账本里的预留一并算上
  const others = activePeers(t)
  const othersUsd = others.reduce((s, p) => s + p.reserveUsd, 0)
  const consuming = turnRunning || t - lastStepAt < 3 * 60e3 || others.length > 0
  const items = ws.map((w) => {
    const k = boundK(w.kind, cal.k[w.kind] ?? DEFAULT_K[w.kind] ?? 1)
    // 消耗速度来自额度百分比本身，已经包含所有会话（以及网页端）的消耗
    const burn = burnPerMin(w.kind, t)
    const burstPct = Math.max(3 * E.stepUsd * k, burn * 2)
    const reservePct = (2 * E.stepUsd + E.compactUsd + othersUsd) * k + burstPct + 2
    const stopAt = settings.stopAt ?? clamp(100 - reservePct, 60, 97)
    // 读数只在有响应时才更新：有会话正在跑时，按最近的消耗速度推算到现在（最多推 10 分钟）；
    // 没有会话在跑时用量基本不涨，不外推（否则空闲时会凭旧速度虚高好几个百分点）
    const age = consuming && w.at ? Math.min(Math.max(0, t - w.at), 10 * 60e3) : 0
    const pct = r1(Math.min(100, w.pct + burn * age / 60000))
    const margin = stopAt - pct
    return {
      read: w.pct, kind: w.kind, pct, resetsAt: w.resetsAt, stopAt, reservePct, margin,
      stepsLeft: Math.max(0, margin / Math.max(E.stepUsd * k, 0.01)),
      forced: forcedUntil(w.kind, t) > 0,
    }
  })
  // 已强制继续的额度排在后面：提醒和提示条看的是还在守护的那个
  items.sort((a, b) => Number(a.forced) - Number(b.forced) || a.margin - b.margin)
  const first = items[0]
  return first ? { items, b: first } : null
}

type Hit = Item & { also: string[] }

function crossing(t: number): Hit | null {
  if (st.disabled || st.phase !== 'active') return null
  const over = (evaluate(t)?.items ?? []).filter((i) =>
    !i.forced && i.pct >= i.stopAt && !(i.resetsAt && i.resetsAt - t < NEAR_RESET_MS))
  if (!over.length) return null
  // 几个额度同时到了检查点：暂停到最晚重置的那个，免得前一个重置后马上又停
  const pick = over.reduce((a, b) => ((b.resetsAt || 0) > (a.resetsAt || 0) ? b : a))
  return { ...pick, also: over.filter((i) => i !== pick).map((i) => i.kind) }
}

function beginPause(b: Item & { also?: string[] }, t: number): string {
  st.phase = 'pausing'
  st.pause = { at: t, kind: b.kind, pct: b.pct, stopAt: b.stopAt, resetsAt: b.resetsAt, also: b.also?.length ? b.also : undefined }
  st.finalizeDue = false
  st.resumeSubmitted = false
  st.compactTries = 0
  st.compactedAt = undefined
  return `${TAG} ⏸ ${pauseLabel(st.pause)}，到检查点 ${r1(b.stopAt)}% 了：正在收尾，随后压缩会话并存档检查点`
}

// 强制继续只放过导致暂停的那种额度（直到它重置）；其他额度照常守护
function forceState(t: number): string {
  const kinds = new Set<string>()
  if (st.phase !== 'active' && st.pause) {
    kinds.add(st.pause.kind)
    for (const k of st.pause.also ?? []) kinds.add(k)
  } else {
    const ev = evaluate(t)
    for (const it of ev?.items ?? []) if (it.pct >= it.stopAt) kinds.add(it.kind)
    if (!kinds.size) kinds.add(ev?.b.kind ?? 'five_hour')
  }
  st.overrides = { ...(st.overrides ?? {}) }
  const parts: string[] = []
  for (const k of kinds) {
    const w = wins.find((x) => x.kind === k)
    const until = w?.resetsAt && w.resetsAt > t ? w.resetsAt
      : st.pause?.kind === k && st.pause.resetsAt > t ? st.pause.resetsAt
      : t + (WINDOW_MS[k] ?? 5 * 3600e3)
    st.overrides[k] = until
    parts.push(`${kindZh(k)}在 ${clock(until, t)} 之前`)
  }
  st.phase = 'active'
  st.finalizeDue = false
  st.compactPending = false
  return `${TAG} 已强制继续：${parts.join('、')}不再因它自动暂停；其他额度照常守护（真实额度用尽时客户端仍会停下）。`
}

const freshCkpt = () => !!st.checkpoint && !!st.pause && st.checkpoint.savedAt >= st.pause.at

// 额度重置后解除暂停，返回给模型的说明
function unpause(t: number): string {
  const p = st.pause
  const fresh = freshCkpt() && !!st.compactedAt
  st.phase = 'active'
  st.warned = {}
  st.finalizeDue = false
  st.compactPending = false
  st.compactQueuedAt = undefined
  // 已重置的额度不再“强制继续”，其他额度的强制继续保留
  st.overrides = Object.fromEntries(Object.entries(st.overrides ?? {}).filter(([, u]) => u > t))
  return `额度窗口已于 ${clock(p?.resetsAt, t)} 重置，暂停解除。`
    + (fresh ? '会话已在检查点压缩过，请按上面摘要末尾的检查点（尤其是「下一步」）继续之前的任务。' : '请继续之前的任务。')
}

// ───────────── 给 Claude 和你看的话 ─────────────

function pauseDeny(t: number): string {
  const p = st.pause as Pause
  return `${TAG} ⏸ 已到额度检查点：${pauseLabel(p)}（检查点 ${r1(p.stopAt)}%，${clock(p.resetsAt, t)} 重置）。`
    + '这次和之后的工具调用都会被拦截。\n请立刻停止推进任务：不要再调用工具，也不用写检查点，'
    + '用一两句话告诉用户停在哪里，然后结束本轮。守卫随后会压缩会话，压缩摘要里会自动生成检查点并存档；'
    + `额度重置后${settings.autoResume ? '会自动' : '用户发消息即可'}从检查点继续。`
}

function pausedDeny(t: number): string {
  const p = st.pause as Pause
  return `${TAG} 会话处于额度暂停中（${pauseLabel(p)}，${clock(p.resetsAt, t)} 重置），工具调用已被拦截。`
    + '不要继续执行任务，简短回复用户即可；用户可以输入 /quota force 强制继续。'
}

function warning(t: number): string | null {
  const ev = evaluate(t)
  if (!ev) return null
  const b = ev.b
  let lv: number | null = null
  for (const x of [30, 10]) if (b.stepsLeft <= x) lv = x
  if (lv === null) return null
  if (b.resetsAt && b.resetsAt - t < NEAR_RESET_MS) return null
  const key = `${b.kind}|${b.resetsAt}`
  st.warned = st.warned ?? {}
  if (st.warned[key] !== undefined && st.warned[key] <= lv) return null
  st.warned[key] = lv
  return `${TAG} ${kindZh(b.kind)}已用 ${b.pct}%（${clock(b.resetsAt, t)} 重置）。本会话的额度检查点是 ${r1(b.stopAt)}%，`
    + `按目前的实测消耗大约还能进行 ${Math.floor(b.stepsLeft)} 次模型调用。请判断剩余工作能否在检查点前完成：`
    + '能完成就继续，但避免不必要的大范围读取；完成不了就优先把工作推进到干净、可恢复的节点（不要留下改了一半的文件）。'
    + '到达检查点时守卫会拦截工具调用，随后压缩会话，摘要里会自动生成检查点。'
}

function statusText(t: number): string {
  const ev = evaluate(t)
  const phase = st.disabled ? '已关闭' : { active: '运行中', pausing: '正在收尾', paused: '已暂停' }[st.phase]
  const fs = Object.keys(st.overrides ?? {}).filter((k) => forcedUntil(k, t))
  const forced = fs.length ? `（强制继续：${fs.map((k) => `${kindZh(k)}至 ${clock(forcedUntil(k, t), t)}`).join('、')}）` : ''
  const lines = [`额度守卫 · 本会话：${phase}${forced}`]
  if (st.phase !== 'active' && st.pause) {
    lines.push(`· 暂停于 ${pauseLabel(st.pause)}（检查点 ${r1(st.pause.stopAt)}%），`
      + `${clock(st.pause.resetsAt, t)} 重置，还有 ${dur(st.pause.resetsAt - t)}`
      + `${st.compactPending ? '；等待压缩' : st.compactedAt ? '；会话已压缩' : ''}`)
    if (st.compactPending && st.compactError) {
      lines.push(`· 压缩已尝试 ${st.compactTries ?? 0} 次，引擎回复：${st.compactError}。会在回合结束时继续重试，也可以直接输入 /compact`)
    }
  }
  if (!ev) lines.push('· 还没有额度读数（下一次模型调用后就有）')
  for (const it of ev?.items ?? []) {
    const est = it.pct - it.read >= 0.5 ? `，按消耗速度估计现在约 ${it.pct}%` : ''
    lines.push(`· ${kindZh(it.kind)}：读数 ${it.read}%${est}（${clock(it.resetsAt, t)} 重置）→ 检查点 ${r1(it.stopAt)}%`
      + `（预留 ${r1(it.reservePct)}%），约还能 ${Math.floor(it.stepsLeft)} 次模型调用${it.forced ? '（已强制继续）' : ''}`)
  }
  const E = estimates()
  const stepSrc = E.stepN ? `实测 ${E.stepN} 次` : E.baseN ? `暂用同模型其他强度的 ${E.baseN} 次实测` : '尚未实测，先用估计值'
  const compSrc = E.compactN ? `实测 ${E.compactN} 次` : '尚未实测，先按一半命中缓存估计'
  lines.push(`· ${E.label}，上下文约 ${Math.round(ctxTokens / 1000)}K token：每次调用约 $${E.stepUsd.toFixed(3)}（${stepSrc}），`
    + `压缩约 $${E.compactUsd.toFixed(2)}（${compSrc}）`)
  const k5 = boundK('five_hour', cal.k.five_hour ?? 2.7)
  const k7 = boundK('seven_day', cal.k.seven_day ?? 0.35)
  const ap = activePeers(t)
  lines.push(`· 同时在跑的其他会话：${ap.length} 个`
    + (ap.length ? `（它们到检查点时的收尾和压缩约 $${ap.reduce((x, p) => x + p.reserveUsd, 0).toFixed(2)}，已计入预留）` : '')
    + `；装了守卫的会话累计花费 $${totalSpent().toFixed(2)}`)
  lines.push(`· 校准：5 小时额度 1% ≈ $${(1 / k5).toFixed(2)}，每周额度 1% ≈ $${(1 / k7).toFixed(2)}`
    + `（样本 ${(cal.n.five_hour ?? 0) + (cal.n.seven_day ?? 0)}；美元按 API 价格折算，不是实际扣费）`)
  lines.push(`· 检查点：${settings.stopAt === null ? '自动计算' : `固定 ${settings.stopAt}%`}；`
    + `重置后自动继续：${settings.autoResume ? '开' : '关'}；`
    + `手动 / 自动压缩时存档检查点：${settings.archive ? '开' : '关'}`)
  if (st.checkpoint?.file) lines.push(`· 最近检查点：${st.checkpoint.file}`)
  lines.push('命令：/quota [status | force | pause | resume | auto on|off | stop <百分比>|auto | archive on|off | off | on]')
  return lines.join('\n')
}

// 状态栏文字和提示条（AbovePrompt）
function view(t: number): { status: string | undefined; band: Band | null } {
  if (st.disabled) return { status: undefined, band: null }
  const f = wins.find((w) => w.kind === 'five_hour')
  const s7 = wins.find((w) => w.kind === 'seven_day')
  const ev = evaluate(t)
  const parts: string[] = []
  if (f) parts.push(`5h ${f.pct}%`)
  if (s7) parts.push(`7d ${s7.pct}%`)
  if (ev) parts.push(`检查点 ${r1(ev.b.stopAt)}%`)
  if (st.phase !== 'active') parts.push('⏸ 已暂停')
  const status = parts.length ? `额度守卫 ${parts.join(' · ')}` : undefined
  if (st.phase !== 'active' && st.pause) {
    const p = st.pause
    const stage = st.phase === 'pausing' ? '，正在收尾'
      : st.compactPending ? (st.compactError ? `，等回合空闲后压缩（已试 ${st.compactTries ?? 0} 次）` : '，正在压缩会话')
      : st.compactedAt ? (freshCkpt() ? '，会话已压缩、检查点已存档' : '，会话已压缩') : ''
    return {
      status,
      band: {
        level: 'paused',
        canForce: true,
        text: `⏸ 额度守卫：已在${pauseLabel(p)} 处暂停，${clock(p.resetsAt, t)} 重置（还有 ${dur(p.resetsAt - t)}）`
          + stage + `${settings.autoResume ? '，重置后自动继续' : '，重置后发消息即可继续'}`,
      },
    }
  }
  if (ev && ev.b.margin <= 10 && !ev.b.forced) {
    return {
      status,
      band: {
        level: 'warn',
        canForce: false,
        text: `⚠ 额度守卫：${kindZh(ev.b.kind)} ${ev.b.pct}%，检查点 ${r1(ev.b.stopAt)}%，约还能 ${Math.floor(ev.b.stepsLeft)} 次模型调用`,
      },
    }
  }
  return { status, band: null }
}

// ───────────── 压缩指令与检查点文件 ─────────────

function ckptInstructions(): string {
  return `${TAG} 请在摘要最后附一份检查点，用下面两行标记把它原样包起来（标记本身不要改动），`
    + '让压缩后的你或另一个会话能直接接着做。每一节都写具体：文件路径、命令、改到哪里、已经做的决定。\n'
    + CKPT_TEMPLATE
}

function pauseInstructions(t: number): string {
  const p = st.pause
  const why = p
    ? `本次压缩由额度守卫在额度检查点触发：${pauseLabel(p)}（检查点 ${r1(p.stopAt)}%），预计 ${clock(p.resetsAt, t)} 重置。`
    : '本次压缩由额度守卫触发。'
  return `${why}任务暂停在这里，检查点要写清楚停在哪一步、哪些地方改了一半、恢复后第一步做什么。\n\n${ckptInstructions()}`
}

const joinInstr = (a: string | undefined, b: string) => (a && a.trim() ? `${a.trim()}\n\n${b}` : b)

function checkpointFile(t: number): string {
  const d = new Date(t)
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
    + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `${home}/.claude/quota-guard/checkpoints/${stamp}-${sid.slice(0, 8)}.md`
}

function whyOf(trigger: string): string {
  const p = st.pause
  if (trigger === 'plugin' && p && st.phase !== 'active') {
    return `额度检查点暂停（${pauseLabel(p)}，检查点 ${r1(p.stopAt)}%，`
      + `${p.resetsAt ? new Date(p.resetsAt).toLocaleString() : '未知时间'} 重置）`
  }
  return trigger === 'manual' ? '手动压缩（/compact）' : trigger === 'auto' ? '自动压缩' : '压缩'
}

function checkpointDoc(text: string, t: number, cwd: string, why: string): string {
  return ['# 额度检查点', '', `- 时间：${new Date(t).toLocaleString()}`, `- 来源：${why}`,
    `- 目录：${cwd}`, `- 会话：${sid}`, '', text, ''].join('\n')
}

// ───────────── 注册 ─────────────

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    // 桌面客户端 / -p 这类非交互会话里引擎不让插件直接压缩：一开始就走排 /compact 的路
    if ((e as { isInteractive?: boolean }).isInteractive === false) compactViaCommand = true
    try {
      const s = (await $.store.get('settings')) as Partial<Settings> | undefined
      settings = { ...DEFAULT_SETTINGS, ...(s ?? {}) }
      // 5 小时额度和每周额度总是都守护
      settings.guard = Array.from(new Set([...DEFAULT_SETTINGS.guard, ...(settings.guard ?? [])]))
      const c = (await $.store.get('cal')) as Cal | undefined
      if (c && c.k) {
        cal = { k: { ...DEFAULT_K, ...c.k }, n: c.n ?? {}, obs: c.obs ?? {}, at: c.at ?? {} }
        for (const k of Object.keys(cal.k)) cal.k[k] = boundK(k, cal.k[k] as number)
      }
      const sp = (await $.store.get('steps')) as Record<string, StepStat> | undefined
      if (sp && typeof sp === 'object') steps = { ...sp }
      const cp = (await $.store.get('compacts')) as Record<string, CompactStat> | undefined
      if (cp && typeof cp === 'object') compacts = { ...cp }
      home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').replace(/\\/g, '/')
      const id = String(await $.session.id())
      adopt(id, (await $.store.get(`session:${id}`)) as SState | undefined)
      try { curModel = String(await $.session.model()) } catch { /* ignore */ }
      await $.command.register({
        name: 'quota',
        description: '额度守卫：查看额度与检查点，或 force / pause / resume / auto on|off / stop <百分比>|auto / archive on|off',
        argumentHint: '[status|force|pause|resume|auto on|off|stop N|archive on|off|off|on]',
      })
      const t0 = await $.clock.now()
      if (!ledgerKey) ledgerKey = `spend:${id.slice(0, 8)}:${t0}`
      absorb(await $.session.usage(), t0, 0)
      const v0 = view(t0)
      $.ui.status(v0.status)
      await update($, band, () => v0.band)
      lastShownAt = t0
    } catch { /* ignore */ }

    // 后台周期：存实测数据、暂停后压缩会话、到点自动继续、刷新显示
    ticker?.cancel?.()
    ticker = $.clock.every(10000, async () => {
      if (busy) return
      busy = true
      try {
        const t = await $.clock.now()
        const persist = async () => { if (sid) await $.store.set(sessionKey(), st) }
        // 共享账本：花费变了、忙闲变了，或每分钟一次心跳
        const active = turnRunning || t - lastStepAt < 3 * 60e3
        const newestAt = wins.reduce((m, w) => Math.max(m, w.at), 0)
        if (ledgerKey && (spent !== lastLedgerUsd || active !== lastLedgerActive || newestAt > lastLedgerWinsAt
          || t - lastLedgerAt > 60e3)) {
          const E = estimates()
          const mine: Peer = { sid, usd: spent, t, active, reserveUsd: 2 * E.stepUsd + E.compactUsd, wins }
          lastLedgerWinsAt = newestAt
          await $.store.set(ledgerKey, mine)
          peers[ledgerKey] = mine
          lastLedgerUsd = spent
          lastLedgerActive = active
          lastLedgerAt = t
        }
        if (t - lastPeerRead >= 10e3) {
          lastPeerRead = t
          const fresh: Record<string, Peer> = {}
          for (const key of await $.store.keys()) {
            if (!key.startsWith('spend:')) continue
            const p = (await $.store.get(key)) as Peer | undefined
            if (!p || typeof p.usd !== 'number' || typeof p.t !== 'number') continue
            if (t - p.t > PEER_TTL_MS && key !== ledgerKey) {
              await $.store.delete(key)
              continue
            }
            fresh[key] = p
          }
          if (ledgerKey && peers[ledgerKey]) fresh[ledgerKey] = peers[ledgerKey] as Peer
          peers = fresh
          // 其他会话刚拿到的读数比本会话的新：用它（同一个账号的额度是同一份）
          let moved = false
          for (const [k, p] of Object.entries(peers)) {
            if (k === ledgerKey || !Array.isArray(p.wins)) continue
            const ws = p.wins.filter((w) => w && typeof w.pct === 'number' && typeof w.at === 'number' && w.at <= t)
            if (mergeWins(ws)) moved = true
          }
          if (moved && turnRunning && st.phase === 'active') {
            const b = crossing(t)
            if (b) {
              $.ui.toast(beginPause(b, t), { timeoutMs: 8000 })
              await persist()
            }
          }
        }
        // 实测表：只写本会话改过的项并入存储里的版本，同时读回其他会话学到的项（至少每分钟一次）
        if (statsDirty || t - lastStatsRead >= 60e3) {
          statsDirty = false
          lastStatsRead = t
          const ks = [...dirtySteps]
          const kc = [...dirtyCompacts]
          dirtySteps.clear()
          dirtyCompacts.clear()
          const ss = { ...(((await $.store.get('steps')) as Record<string, StepStat> | undefined) ?? {}) }
          const cs = { ...(((await $.store.get('compacts')) as Record<string, CompactStat> | undefined) ?? {}) }
          for (const k of ks) if (steps[k]) ss[k] = steps[k] as StepStat
          for (const k of kc) if (compacts[k]) cs[k] = compacts[k] as CompactStat
          if (ks.length) await $.store.set('steps', ss)
          if (kc.length) await $.store.set('compacts', cs)
          steps = ss
          compacts = cs
        }
        // 收尾的回合结束了（或已经空闲、或等了 2 分钟）：转入暂停，准备压缩
        if (st.phase === 'pausing' && st.pause && (st.finalizeDue || !turnRunning || t - st.pause.at > 120000)) {
          st.phase = 'paused'
          st.finalizeDue = false
          st.compactPending = true
          st.compactTries = 0
          await persist()
        }
        if (cmdResult) {
          // 排队的 /compact 结束了：成功时 session.compact 钩子已经记下；失败就记原因，过几分钟再排
          const cr = cmdResult
          cmdResult = null
          if (cr.error && st.compactPending) {
            st.compactError = cr.error
            st.compactQueuedAt = undefined
            await persist()
          }
        }
        const compactDue = !turnRunning || t - (st.lastCompactTry ?? 0) >= 60e3
        if (st.phase === 'paused' && st.compactPending && st.pause?.resetsAt && t >= st.pause.resetsAt) {
          // 已经重置了：不再压缩
          st.compactPending = false
          st.compactQueuedAt = undefined
          await persist()
        } else if (st.phase === 'paused' && st.compactPending && compactViaCommand) {
          if (!turnRunning && !cmdInFlight && (!st.compactQueuedAt || t - st.compactQueuedAt >= QUEUE_RETRY_MS)) {
            st.lastCompactTry = t
            st.compactQueuedAt = t
            st.compactTries = (st.compactTries ?? 0) + 1
            await persist()
            const queuedAt = t
            cmdInFlight = true
            // 不等结果：/compact 要等会话空闲才跑，跑完会经过本 mod 的 session.compact 钩子
            $.command.run({ command: 'compact', args: pauseInstructions(t) }).then(
              () => {
                cmdInFlight = false
                cmdResult = { at: queuedAt }
              },
              (err: unknown) => {
                cmdInFlight = false
                cmdResult = { at: queuedAt, error: String((err as { message?: string })?.message ?? err).replace(/\s+/g, ' ').slice(0, 160) || '未知原因' }
              },
            )
          }
        } else if (st.phase === 'paused' && st.compactPending && compactDue) {
          st.lastCompactTry = t
          try {
            const seen = compactSeen
            const res = (await $.session.compact({ instructions: pauseInstructions(t) })) as Compacted
            const t2 = await $.clock.now()
            st.compactPending = false
            st.compactError = undefined
            st.compactedAt = t2
            if (res && res.skip) {
              $.ui.toast(`${TAG} 压缩被跳过：${res.skip}`)
            } else {
              if (compactSeen === seen) {
                // 这次压缩没经过本 mod 的 session.compact 钩子：在这里存档
                const text = ckptRecord(res?.messages)
                if (text) {
                  let file: string | undefined
                  if (home) {
                    let cwd = ''
                    try { cwd = await $.session.cwd() } catch { /* ignore */ }
                    try {
                      await $.fs.write(checkpointFile(t2), checkpointDoc(text, t2, cwd, whyOf('plugin')))
                      file = checkpointFile(t2)
                    } catch { /* ignore */ }
                  }
                  st.checkpoint = { text, file, savedAt: t2 }
                }
              }
              const saved = freshCkpt() && st.checkpoint?.file ? `，检查点已存档：${st.checkpoint.file}` : ''
              $.ui.toast(`${TAG} 会话已压缩${saved}。${clock(st.pause?.resetsAt, t2)} 重置后可继续`, { timeoutMs: 10000 })
            }
            await persist()
          } catch (err) {
            // 回合还在进行时（例如其他会话发来消息、后台任务结束的通知）会被拒绝：一直重试到额度重置
            const msg = String((err as { message?: string })?.message ?? err).replace(/\s+/g, ' ').slice(0, 160)
            if (isHeadlessRefusal(msg)) {
              // SDK 会话：改为排 /compact，下一次定时器就排
              compactViaCommand = true
              st.lastCompactTry = 0
            } else {
              st.compactTries = (st.compactTries ?? 0) + 1
              const first = st.compactError === undefined
              st.compactError = msg || '未知原因'
              if (first) $.ui.toast(`${TAG} 暂时压缩不了（${st.compactError}），会在回合空闲时重试`, { timeoutMs: 8000 })
            }
            await persist()
          }
        }
        // 额度重置几分钟后自动继续：先解除暂停（本 mod 自己发的消息不经过它的 prompt.submit 钩子），
        // 再发一条带检查点提示的消息
        if (st.phase === 'paused' && settings.autoResume && !st.resumeSubmitted && st.pause?.resetsAt
          && t >= st.pause.resetsAt + settings.resumeDelayMin * 60e3) {
          resumeText = `${RESUME_TEXT}${unpause(t)}`
          st.resumeSubmitted = true
          resumeTries = 0
          lastResumeTry = 0
          await persist()
          const v = view(t)
          $.ui.status(v.status)
          await update($, band, () => v.band)
        }
        if (resumeGaveUp) {
          resumeGaveUp = false
          $.ui.toast(`${TAG} 自动继续的消息没能发出去，请手动发一条消息继续`, { timeoutMs: 10000 })
        }
        if (resumeText && !resumeInFlight && !turnRunning && t - lastResumeTry >= 120e3) {
          const text = resumeText
          resumeInFlight = true
          lastResumeTry = t
          resumeTries += 1
          // 不等结果：这条消息开的回合跑完才会返回，等着会让定时器停摆
          $.prompt.submit({ text }).then(
            () => {
              resumeInFlight = false
              resumeText = null
            },
            () => {
              resumeInFlight = false
              if (resumeTries >= 3) {
                resumeText = null
                resumeGaveUp = true
              }
            },
          )
        }
        if (t - lastShownAt > 60000 || st.phase !== 'active') {
          const v = view(t)
          $.ui.status(v.status)
          await update($, band, () => v.band)
          lastShownAt = t
        }
      } catch { /* ignore */ } finally {
        busy = false
      }
    })
    return r
  })

  on('session.measure', async ($, e, next) => {
    try {
      const id = String(await $.session.id())
      if (id !== sid) adopt(id, (await $.store.get(`session:${id}`)) as SState | undefined)
      const t = await $.clock.now()
      const ch = absorb(e, t)
      if (ch.length) await $.store.set('cal', mergeCal((await $.store.get('cal')) as Cal | undefined, ch))
      const b = crossing(t)
      if (b) {
        $.ui.toast(beginPause(b, t), { timeoutMs: 8000 })
        await $.store.set(sessionKey(), st)
      }
      const v = view(t)
      $.ui.status(v.status)
      await update($, band, () => v.band)
      lastShownAt = t
    } catch { /* ignore */ }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) turnRunning = true
    return next(e)
  })

  // 每次模型请求：记下真实用量（输出含思考 token）、所用模型和推理强度
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    try {
      const u = r?.usage
      if (u) {
        const mdl = u.model || e.model || curModel
        spent += usdOf(u, mdl)
        lastStepAt = await $.clock.now()
        // 引擎只在额度跨过整数百分点时才发 session.measure：每次响应都用 session.usage() 确认一下读数还是新的，
        // 否则 92% 会一直被当成几分钟前的旧读数，按消耗速度外推出 96% 而提前暂停
        const ch = absorb(await $.session.usage(), lastStepAt, lastStepAt)
        if (ch.length) await $.store.set('cal', mergeCal((await $.store.get('cal')) as Cal | undefined, ch))
        if (e.agentId === undefined) {
          curModel = mdl
          curEffort = e.effort === undefined ? '' : String(e.effort)
          observeStep(u, mdl, curEffort)
        }
      }
    } catch { /* ignore */ }
    return r
  })

  on('tool.call', async ($, e, next) => {
    if (st.disabled) return next(e)
    const t = await $.clock.now()
    if (st.phase === 'active') {
      try {
        // session.usage() 给的是本会话最后一次响应时的读数：按那次响应的时间算，不当作“现在”的读数
        const ch = absorb(await $.session.usage(), t, lastStepAt)
        if (ch.length) await $.store.set('cal', mergeCal((await $.store.get('cal')) as Cal | undefined, ch))
      } catch { /* ignore */ }
      const b = crossing(t)
      if (b) {
        $.ui.toast(beginPause(b, t), { timeoutMs: 8000 })
        await $.store.set(sessionKey(), st)
        const v = view(t)
        $.ui.status(v.status)
        await update($, band, () => v.band)
      }
    }
    if (st.phase !== 'active') {
      if (ALLOW.has(e.tool)) return next(e)
      return { deny: st.phase === 'pausing' ? pauseDeny(t) : pausedDeny(t) }
    }
    const res = await next(e)
    if (e.agentId !== undefined || res.deny !== undefined) return res
    const warn = warning(t)
    if (!warn) return res
    await $.store.set(sessionKey(), st)
    const v = view(t)
    $.ui.status(v.status)
    await update($, band, () => v.band)
    return { ...res, context: [...(res.context ?? []), warn] }
  }).catch(($, e, next) => next(e)) // 守卫自身出错：放行

  // 暂停后的压缩放在回合结束时做：引擎只允许在回合之间压缩，在别的钩子或定时器里调用常被拒绝。
  // 这次没成功（例如紧接着又有消息开了新回合），定时器和下一次回合结束会接着试
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) {
      turnRunning = false
      try {
        const t = await $.clock.now()
        if (st.phase === 'pausing') {
          st.phase = 'paused'
          st.finalizeDue = false
          st.compactPending = true
          st.compactTries = 0
        }
        // SDK 会话里直接压缩必被拒绝：交给定时器排 /compact
        if (st.phase === 'paused' && st.compactPending && !compactViaCommand) {
          st.lastCompactTry = t
          try {
            const seen = compactSeen
            const res = (await $.session.compact({ instructions: pauseInstructions(t) })) as Compacted
            const t2 = await $.clock.now()
            st.compactPending = false
            st.compactError = undefined
            st.compactedAt = t2
            if (res && res.skip) {
              $.ui.toast(`${TAG} 压缩被跳过：${res.skip}`)
            } else {
              if (compactSeen === seen) {
                // 本 mod 发起的压缩不经过它自己的 session.compact 钩子：在这里存档
                const text = ckptRecord(res?.messages)
                if (text) {
                  let file: string | undefined
                  if (home) {
                    let cwd = ''
                    try { cwd = await $.session.cwd() } catch { /* ignore */ }
                    try {
                      await $.fs.write(checkpointFile(t2), checkpointDoc(text, t2, cwd, whyOf('plugin')))
                      file = checkpointFile(t2)
                    } catch { /* ignore */ }
                  }
                  st.checkpoint = { text, file, savedAt: t2 }
                }
              }
              const saved = freshCkpt() && st.checkpoint?.file ? `，检查点已存档：${st.checkpoint.file}` : ''
              $.ui.toast(`${TAG} 会话已压缩${saved}。${clock(st.pause?.resetsAt, t2)} 重置后可继续`, { timeoutMs: 10000 })
            }
          } catch (err) {
            const msg = String((err as { message?: string })?.message ?? err).replace(/\s+/g, ' ').slice(0, 160)
            if (isHeadlessRefusal(msg)) {
              compactViaCommand = true
              st.lastCompactTry = 0
            } else {
              st.compactTries = (st.compactTries ?? 0) + 1
              const first = st.compactError === undefined
              st.compactError = msg || '未知原因'
              if (first) $.ui.toast(`${TAG} 暂时压缩不了（${st.compactError}），会在回合空闲时重试`, { timeoutMs: 8000 })
            }
          }
        }
        if (sid) await $.store.set(sessionKey(), st)
        const v = view(t)
        $.ui.status(v.status)
        await update($, band, () => v.band)
        lastShownAt = t
      } catch { /* ignore */ }
    }
    return r
  })

  // 每次压缩（额度暂停、手动 /compact、自动压缩）：指令里加检查点模板，压缩后把摘要里的检查点存档
  on('session.compact', async ($, e, next) => {
    let input = e
    let wanted = false
    let pauseRun = false
    try {
      if (e.agentId === undefined && !st.disabled) {
        pauseRun = st.phase !== 'active' && e.trigger !== 'precompute'
        wanted = settings.archive || pauseRun
        // 只改指令。messages 不在展开里（引擎按需取），改写时要显式带上；拿不到列表就原样放行
        const messages = e.messages
        if (wanted && Array.isArray(messages) && !(e.instructions ?? '').includes(MARK_START)) {
          input = { ...e, messages, instructions: joinInstr(e.instructions, ckptInstructions()) }
        }
      }
    } catch { input = e }
    const r = await next(input)
    try {
      const res = r as Compacted
      if (e.agentId === undefined && res && !res.skip) {
        if (res.usage) {
          spent += usdOf(res.usage, curModel)
          observeCompact(res.usage, curModel)
        }
        if (e.trigger !== 'precompute') {
          compactSeen += 1
          if (res.tokensAfter) ctxTokens = res.tokensAfter
          if (pauseRun) {
            st.compactPending = false
            st.compactError = undefined
            st.compactQueuedAt = undefined
            st.compactedAt = await $.clock.now()
            if (st.phase === 'pausing') st.phase = 'paused'
            if (sid) await $.store.set(sessionKey(), st)
          }
          const text = wanted ? ckptRecord(res.messages) : null
          if (text) {
            const t = await $.clock.now()
            let file: string | undefined
            if (home) {
              let cwd = ''
              try { cwd = await $.session.cwd() } catch { /* ignore */ }
              try {
                await $.fs.write(checkpointFile(t), checkpointDoc(text, t, cwd, whyOf(e.trigger)))
                file = checkpointFile(t)
              } catch { /* ignore */ }
            }
            st.checkpoint = { text, file, savedAt: t }
            if (sid) await $.store.set(sessionKey(), st)
            if (!pauseRun && file) $.ui.toast(`${TAG} 压缩摘要里的检查点已存档：${file}`, { timeoutMs: 6000 })
            if (pauseRun) {
              const saved = file ? `，检查点已存档：${file}` : ''
              $.ui.toast(`${TAG} 会话已压缩${saved}。${clock(st.pause?.resetsAt, t)} 重置后可继续`, { timeoutMs: 10000 })
            }
          }
        }
      }
    } catch { /* ignore */ }
    return r
  }).catch(($, e, next) => next(e)) // 守卫自身出错：照常压缩（next 已调用过时只回放结果，不会再压缩一次）

  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    if (!e.isMeta && resumeText && !resumeInFlight) resumeText = null // 用户自己接着聊了：不用再自动发
    try {
      const id = String(await $.session.id())
      if (id !== sid) adopt(id, (await $.store.get(`session:${id}`)) as SState | undefined)
    } catch { /* ignore */ }
    if (st.disabled || st.phase === 'active' || !st.pause) return next(e)
    const t = await $.clock.now()
    const p = st.pause
    if (p.resetsAt && t >= p.resetsAt) {
      const ctx = `${TAG} ${unpause(t)}`
      resumeText = null // 用户自己发了消息：不用再自动发
      await $.store.set(sessionKey(), st)
      const v = view(t)
      $.ui.status(v.status)
      await update($, band, () => v.band)
      return next({ ...e, context: [...(e.context ?? []), ctx] })
    }
    if (e.isMeta) return next(e)
    return {
      drop: `⏸ 额度守卫：会话已在额度检查点暂停（${pauseLabel(p)}，预计 ${clock(p.resetsAt, t)} 重置，`
        + `还有 ${dur(p.resetsAt - t)}）。现在继续很快会撞上限额；如需强制继续，输入 /quota force。`,
    }
  }).catch(($, e, next) => next(e)) // 守卫自身出错：放行

  on('command.run', { command: 'quota' }, async ($, e) => {
    try {
      const id = String(await $.session.id())
      if (id !== sid) adopt(id, (await $.store.get(`session:${id}`)) as SState | undefined)
    } catch { /* ignore */ }
    const t = await $.clock.now()
    try { absorb(await $.session.usage(), t, 0) } catch { /* ignore */ }
    const [cmd = 'status', arg = ''] = String(e.args ?? '').trim().split(/\s+/)
    let text = statusText(t)
    if (cmd === 'force') {
      text = forceState(t)
    } else if (cmd === 'compact') {
      text = `${TAG} 斜杠命令里没法压缩（引擎不允许）。请直接输入 /compact：`
        + '守卫会在摘要里写检查点并存档，暂停中的话也会把会话标记为已压缩。'
    } else if (cmd === 'resume') {
      st.phase = 'active'
      st.finalizeDue = false
      st.compactPending = false
      text = `${TAG} 已解除暂停。`
    } else if (cmd === 'pause') {
      if (st.phase !== 'active') {
        text = `${TAG} 本会话已经处于暂停状态。`
      } else {
        const ev = evaluate(t)
        const b = ev?.b ?? { read: 0, kind: 'five_hour', pct: 0, resetsAt: 0, stopAt: 0, reservePct: 0, margin: 0, stepsLeft: 0, forced: false }
        beginPause(b, t)
        st.finalizeDue = true
        text = `${TAG} 已手动暂停：几秒内压缩会话，并把压缩摘要里的检查点存档。`
      }
    } else if (cmd === 'auto') {
      settings.autoResume = arg !== 'off'
      await $.store.set('settings', settings)
      text = `${TAG} 额度重置后自动继续：${settings.autoResume ? '开（客户端需保持打开）' : '关'}。`
    } else if (cmd === 'stop') {
      const v = Number(arg)
      settings.stopAt = arg === 'auto' || !arg || !Number.isFinite(v) ? null : clamp(v, 10, 100)
      await $.store.set('settings', settings)
      text = `${TAG} 检查点：${settings.stopAt === null ? '自动计算' : `固定在 ${settings.stopAt}%`}。`
    } else if (cmd === 'archive') {
      settings.archive = arg !== 'off'
      await $.store.set('settings', settings)
      text = `${TAG} 手动 / 自动压缩时在摘要里写检查点并存档：${settings.archive ? '开' : '关（额度暂停时照常存档）'}。`
    } else if (cmd === 'off' || cmd === 'on') {
      st.disabled = cmd === 'off'
      if (st.disabled) st.phase = 'active'
      text = `${TAG} 已在本会话${st.disabled ? '关闭' : '开启'}。`
    }
    await $.store.set(sessionKey(), st)
    const v = view(t)
    $.ui.status(v.status)
    await update($, band, () => v.band)
    return { text }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const b = (await read($, band)) as Band | null
    if (!b || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    if (!b.canForce) {
      return (
        <Box>
          <Text dimColor>{b.text}</Text>
        </Box>
      )
    }
    return (
      <Box>
        <Text>{b.text} </Text>
        <Button
          key="force"
          label="强制继续"
          onPress={async () => {
            const t = await $.clock.now()
            $.ui.toast(forceState(t))
            await $.store.set(sessionKey(), st)
            const v = view(t)
            $.ui.status(v.status)
            await update($, band, () => v.band)
          }}
        />
      </Box>
    )
  })
}
