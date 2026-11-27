import { expect, mock, test } from 'claude-code/testing'

const NOW = Date.parse('2026-11-17T10:00:00Z')
const RESET = NOW + 2 * 3600e3
const RESET_ISO = new Date(RESET).toISOString()

const CKPT_BODY = '## 任务目标\n给额度守卫加实测用量，并把检查点并进压缩。\n## 下一步（按顺序，可以直接执行）\n1. 跑 claude plugin test'
const SUMMARY = [
  'This session is being continued from a previous conversation that ran out of context.',
  '1. Primary Request and Intent: 给额度守卫加实测用量。',
  '<<<QUOTA_CHECKPOINT>>>',
  CKPT_BODY,
  '<<<END_QUOTA_CHECKPOINT>>>',
].join('\n')

const limits = (pct: number) => [{ kind: 'five_hour', percentUsed: pct, resetsAt: RESET_ISO }]
const WEEK_RESET = NOW + 3 * 864e5
const both = (h: number, w: number, r5 = RESET) => [
  { kind: 'five_hour', percentUsed: h, resetsAt: new Date(r5).toISOString() },
  { kind: 'seven_day', percentUsed: w, resetsAt: new Date(WEEK_RESET).toISOString() },
]

// 引擎这一侧：每个 hook 代表引擎本身，记下 mod 交给它的东西
function world(on: any, pct: number | any[], seed?: Record<string, unknown>) {
  let lim = Array.isArray(pct) ? pct : limits(pct)
  // 共享存储：自己实现一份，测试里可以模拟其他会话往里写
  const db = new Map<string, string>(Object.entries(seed ?? {}).map(([k, v]) => [k, JSON.stringify(v)]))
  const clone = (k: string) => (db.has(k) ? JSON.parse(db.get(k) as string) : undefined)
  on('store.get', (_: any, e: any) => ({ value: clone(e.key) }))
  on('store.set', (_: any, e: any) => {
    db.set(e.key, JSON.stringify(e.value))
    return { value: undefined }
  })
  on('store.delete', (_: any, e: any) => {
    db.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...db.keys()] }))
  const put = (k: string, v: unknown) => { db.set(k, JSON.stringify(v)) }
  const get = (k: string) => clone(k)
  mock.env(on, { USERPROFILE: 'C:\\Users\\me' })
  const clock = mock.clock(on, { now: NOW })
  const writes: string[] = []
  const compacts: any[] = []
  const toasts: string[] = []
  const prompts: any[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abcd1234-5678-90ab' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: 'C:/proj' }))
  on('session.usage', () => ({
    value: { startedAt: NOW - 3600e3, context: { tokens: 400000 }, rateLimits: lim, cost: { usd: 10 } },
  }))
  on('command.register', () => ({ value: { command: 'quota' } }))
  on('fs.write', (_: any, e: any) => {
    writes.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_: any, e: any) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  let failLeft = 0
  let headless = false
  const queued: string[] = []
  on('command.run', { command: 'compact' }, (_: any, e: any) => {
    queued.push(e.args)
    return { text: '' }
  })
  on('session.compact', (_: any, e: any) => {
    if (headless && e.trigger !== 'manual') {
      throw new Error('quota-guard: $.session.compact: not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt); catch it and carry on')
    }
    if (failLeft > 0) {
      failLeft--
      throw new Error('a turn is running')
    }
    compacts.push(e)
    return {
      messages: [{ role: 'user', text: SUMMARY, toolUses: [] }],
      tokensBefore: 400000,
      tokensAfter: 20000,
      usage: { input_tokens: 2000, output_tokens: 9000, cache_read_input_tokens: 398000, cache_creation_input_tokens: 0 },
    }
  })
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('tool.call', () => ({ result: {} }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '已停下。' }))
  on('prompt.submit', (_: any, e: any) => {
    prompts.push(e)
    return { text: e.text, context: e.context ?? [] }
  })
  const setLimits = (l: any[]) => { lim = l }
  const failCompacts = (n: number) => { failLeft = n }
  const setHeadless = (b: boolean) => { headless = b }
  return { clock, writes, compacts, toasts, prompts, setLimits, failCompacts, put, get, setHeadless, queued }
}

const start = ($: any) => $.session.start({ cwd: 'C:/proj', surface: 'desktop', isInteractive: true })

// 注：测试工具自己发起的压缩不带消息列表（keys 只有 instructions），任何 session.compact 钩子调用
// next() 都会被它判为无效而跳过，所以手动 / 自动压缩时改写指令的那条路径要在真实会话里验证。
// 下面的暂停流程走的是定时器自己发起的压缩，指令和存档都能在这里验证。

test('每次调用的实测用量按模型和推理强度分别统计', async ($: any, on: any) => {
  world(on, 40)
  on('turn.step', async function* (_: any, e: any) {
    return {
      turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn',
      usage: {
        model: 'claude-opus-5-5', input_tokens: 500, output_tokens: 6000,
        cache_read_input_tokens: 300000, cache_creation_input_tokens: 4000,
      },
    }
  })
  await start($)
  for (let i = 0; i < 3; i++) {
    const s = $.turn.step({ turnId: 't1', index: i, model: 'claude-opus-5-5', effort: 'max', messageCount: 10 })
    for await (const _chunk of s) { /* 读完整个流 */ }
    await s.result
  }
  const r = await $.command.run({ command: 'quota', args: '' })

  expect(r.text).toContain('opus-5-5 · max')
  expect(r.text).toContain('实测 3 次')
  // 6000 输出 ×$20/M + 4000 写缓存 ×$8/M + 500 输入 ×$4/M = $0.154；重读 40 万上下文 ×$0.2/M = $0.08
  expect(r.text).toContain('每次调用约 $0.234')
})

test('到检查点：拦工具、回合结束后压缩存档；重置前拦消息，重置后带上下文继续', async ($: any, on: any) => {
  const w = world(on, 50)
  await start($)
  await $.turn.start({ text: '继续做', turnId: 't1' })
  await $.session.measure({ context: { tokens: 400000 }, rateLimits: limits(97), changed: ['rateLimits'] })

  const denied = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(denied)).toContain('不用写检查点')

  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '已停下。', text: '已停下。' })
  await w.clock.advance(10000)

  expect(w.compacts.length).toBe(1)
  expect(w.compacts[0].instructions).toContain('额度检查点触发')
  expect(w.compacts[0].instructions.split('<<<QUOTA_CHECKPOINT>>>').length).toBe(2)
  expect(w.writes.length).toBe(1)
  // 引擎会把路径换成 Windows 的反斜杠
  expect(w.writes[0]).toContain('quota-guard')
  expect(w.writes[0]).toContain('checkpoints')
  expect(w.writes[0]).toContain('-abcd1234.md')
  expect(w.writes[0]).toContain('额度检查点暂停')
  expect(w.writes[0]).toContain('给额度守卫加实测用量，并把检查点并进压缩。')
  expect(w.writes[0]).not.toContain('Primary Request')

  const early = await $.prompt.submit({ text: '继续' })
  expect(early.drop).toContain('/quota force')
  expect(w.prompts.length).toBe(0)

  await w.clock.set(RESET + 60000)
  const later = await $.prompt.submit({ text: '继续' })
  expect(later.drop).toBeUndefined()
  expect(JSON.stringify(w.prompts[0]?.context)).toContain('摘要末尾的检查点')
})

test('每周额度到检查点也一样暂停压缩；强制继续只放过每周额度，5 小时额度照常守护', async ($: any, on: any) => {
  const w = world(on, both(40, 50))
  await start($)
  await $.turn.start({ text: '继续做', turnId: 't1' })
  w.setLimits(both(40, 98))
  await $.session.measure({ context: { tokens: 400000 }, rateLimits: both(40, 98), changed: ['rateLimits'] })

  const denied = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(denied)).toContain('每周额度 98%')

  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '已停下。', text: '已停下。' })
  await w.clock.advance(10000)
  expect(w.compacts.length).toBe(1)
  expect(w.compacts[0].instructions).toContain('每周额度 98%')
  expect(w.writes.length).toBe(1)
  expect(w.writes[0]).toContain('每周额度')

  // 5 小时额度重置了也不放行：要等每周额度重置
  await w.clock.set(RESET + 60000)
  w.setLimits(both(0, 98, RESET + 5 * 3600e3))
  const early = await $.prompt.submit({ text: '继续' })
  expect(early.drop).toContain('每周额度')
  expect(early.drop).toContain('2 天')

  const f = await $.command.run({ command: 'quota', args: 'force' })
  expect(f.text).toContain('每周额度在')
  expect(f.text).not.toContain('5 小时额度在')
  const ok = await $.prompt.submit({ text: '继续' })
  expect(ok.drop).toBeUndefined()

  // 之后 5 小时额度到检查点，照样暂停
  await $.turn.start({ text: '继续', turnId: 't2' })
  w.setLimits(both(97, 99, RESET + 5 * 3600e3))
  await $.session.measure({ context: { tokens: 400000 }, rateLimits: both(97, 99, RESET + 5 * 3600e3), changed: ['rateLimits'] })
  const denied2 = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(denied2)).toContain('5 小时额度 97%')
})

// 一次主线程模型调用：6000 输出 + 4000 写缓存 + 500 输入 + 30 万缓存读取 ≈ $0.214
function stepStub(on: any) {
  on('turn.step', async function* (_: any, e: any) {
    return {
      turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn',
      usage: {
        model: 'claude-opus-5-5', input_tokens: 500, output_tokens: 6000,
        cache_read_input_tokens: 300000, cache_creation_input_tokens: 4000,
      },
    }
  })
}
async function runStep($: any, i: number) {
  const s = $.turn.step({ turnId: 't1', index: i, model: 'claude-opus-5-5', effort: 'high', messageCount: 10 })
  for await (const _chunk of s) { /* 读完整个流 */ }
  await s.result
}
const measure = ($: any, l: any[]) =>
  $.session.measure({ context: { tokens: 400000 }, rateLimits: l, changed: ['rateLimits'] })

test('网页端等不在账本里的消耗持续一阵：已校准的系数每小时最多变 2 倍，检查点不会被压到 60%', async ($: any, on: any) => {
  const w = world(on, 30, { cal: { k: { five_hour: 2.7, seven_day: 0.35 }, n: { five_hour: 20, seven_day: 5 } } })
  stepStub(on)
  await start($)
  await measure($, limits(30))
  for (let i = 1; i <= 8; i++) {
    await w.clock.advance(120000)
    await runStep($, i)
    // 其他会话（或网页端）也在用：每两分钟涨 3 个百分点，本会话只花了约 $0.21
    w.setLimits(limits(30 + 3 * i))
    await measure($, limits(30 + 3 * i))
  }
  const r = await $.command.run({ command: 'quota', args: '' })
  // 16 分钟里系数最多变 2^(16/60) ≈ 1.2 倍：1% 仍约 $0.3（原来 $0.37）
  expect(r.text).toContain('5 小时额度 1% ≈ $0.3')
  expect(r.text).not.toContain('检查点 60%')
  const t = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(t)).not.toContain('⏸')
})

test('其他会话的花费和收尾预留来自共享账本', async ($: any, on: any) => {
  const w = world(on, 40, {
    'spend:peer0001:1': { sid: 'peer0001-x', usd: 4, t: NOW, active: true, reserveUsd: 1.5 },
    'spend:old00001:1': { sid: 'old00001-x', usd: 9, t: NOW - 9 * 864e5, active: false, reserveUsd: 1 },
  })
  stepStub(on)
  await start($)
  await measure($, limits(40))
  await w.clock.advance(10000) // 定时器读到其他会话的账本：花了 $4，正在跑；过期的账本被清掉
  await runStep($, 0)
  w.setLimits(limits(52))
  await measure($, limits(52))
  const r = await $.command.run({ command: 'quota', args: '' })
  expect(r.text).toContain('其他会话：1 个')
  expect(r.text).toContain('$1.50')
  // 12 个百分点 ÷ 所有会话花的 $4.21（不是只算本会话的 $0.21）；首次校准直接用观测
  expect(r.text).toContain('5 小时额度 1% ≈ $0.35')
})

test('窗口几分钟内就重置时不暂停', async ($: any, on: any) => {
  const soon = [{ kind: 'five_hour', percentUsed: 97, resetsAt: new Date(NOW + 3 * 60e3).toISOString() }]
  const w = world(on, soon)
  await start($)
  await $.turn.start({ text: '继续做', turnId: 't1' })
  await measure($, soon)
  const t = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(t)).not.toContain('⏸')
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '好了。', text: '好了。' })
  await w.clock.advance(10000)
  expect(w.compacts.length).toBe(0)
})

test('压缩被拒绝时一直重试并说明原因，不会试 30 次就悄悄放弃', async ($: any, on: any) => {
  const w = world(on, 50)
  await start($)
  await $.turn.start({ text: '继续做', turnId: 't1' })
  w.setLimits(limits(97))
  await measure($, limits(97))
  w.failCompacts(40) // 其他会话的消息、后台任务的通知不停地开新回合
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '已停下。', text: '已停下。' })
  await w.clock.advance(10000)
  expect(w.compacts.length).toBe(0)
  const s1 = await $.command.run({ command: 'quota', args: '' })
  expect(s1.text).toContain('引擎回复')
  expect(w.toasts.join('')).toContain('暂时压缩不了')
  for (let i = 0; i < 45; i++) await w.clock.advance(10000)
  expect(w.compacts.length).toBe(1)
  expect(w.writes.length).toBe(1)
  const s2 = await $.command.run({ command: 'quota', args: '' })
  expect(s2.text).toContain('会话已压缩')
  expect(s2.text).not.toContain('引擎回复')
})

test('收尾的回合一结束就压缩，不等定时器', async ($: any, on: any) => {
  const w = world(on, 50)
  await start($)
  await $.turn.start({ text: '继续做', turnId: 't1' })
  w.setLimits(limits(97))
  await measure($, limits(97))
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '已停下。', text: '已停下。' })
  expect(w.compacts.length).toBe(1)
  expect(w.compacts[0].instructions).toContain('额度检查点触发')
  expect(w.writes.length).toBe(1)
  await w.clock.advance(30000)
  expect(w.compacts.length).toBe(1) // 定时器不会再压缩一次
})

test('其他会话拿到的读数更新：用最新的那个，回合进行中到点就暂停', async ($: any, on: any) => {
  const w = world(on, 50, {
    'spend:peer0001:1': {
      sid: 'peer0001-x', usd: 1, t: NOW + 5000, active: true, reserveUsd: 0,
      wins: [{ kind: 'five_hour', pct: 97, resetsAt: RESET, at: NOW + 5000 }],
    },
  })
  await start($)
  await $.turn.start({ text: '继续做', turnId: 't1' })
  await measure($, limits(50)) // 本会话自己的读数还是 50%
  await w.clock.advance(10000) // 定时器读到其他会话 5 秒前的读数：97%
  const denied = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(denied)).toContain('5 小时额度 97%')
})

test('读数滞后时按消耗速度推算现在的用量', async ($: any, on: any) => {
  const w = world(on, 80)
  await start($)
  await $.turn.start({ turnId: 't1', text: '干活' }) // 本会话正在跑
  await measure($, limits(80))
  await w.clock.advance(120000)
  w.setLimits(limits(86))
  await measure($, limits(86)) // 两分钟涨了 6 个百分点：按至少 3 分钟的跨度算，每分钟 2%
  await w.clock.advance(120000) // 之后两分钟没有新读数
  const r = await $.command.run({ command: 'quota', args: '' })
  expect(r.text).toContain('读数 86%，按消耗速度估计现在约 90%')
})

test('读数停在同一个整数百分点时，每次响应都确认读数是新的，不会外推出虚高的用量而提前暂停', async ($: any, on: any) => {
  const w = world(on, 87)
  on('turn.step', async function* (_: any, e: any) {
    return {
      turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use',
      usage: { model: 'claude-opus-5-5', input_tokens: 500, output_tokens: 800, cache_read_input_tokens: 100000, cache_creation_input_tokens: 2000 },
    }
  })
  await start($)
  await $.turn.start({ turnId: 't1', text: '干活' })
  await measure($, limits(87))
  await w.clock.advance(5 * 60e3)
  w.setLimits(limits(92))
  await measure($, limits(92)) // 5 分钟涨了 5 个百分点：每分钟 1%
  // 之后 6 分钟一直在调用模型，但用量没跨过下一个整数，引擎不再发 session.measure
  for (let i = 0; i < 6; i++) {
    await w.clock.advance(60e3)
    const s = $.turn.step({ turnId: 't1', index: i, model: 'claude-opus-5-5', effort: 'high', messageCount: 10 })
    for await (const _chunk of s) { /* 读完整个流 */ }
    await s.result
  }
  const r = await $.command.run({ command: 'quota', args: '' })
  expect(r.text).toContain('读数 92%')
  expect(r.text).not.toContain('估计现在约 9')
  const ok = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(ok)).not.toContain('暂停')
})

test('没有会话在跑时不按旧的消耗速度外推，提示条不会虚高', async ($: any, on: any) => {
  const w = world(on, 80)
  await start($)
  await measure($, limits(80))
  await w.clock.advance(120000)
  w.setLimits(limits(86))
  await measure($, limits(86)) // 刚才跑得很快：每分钟 2%
  await w.clock.advance(8 * 60e3) // 之后谁都没在跑（本会话空闲，账本里也没有在跑的会话）
  const r = await $.command.run({ command: 'quota', args: '' })
  expect(r.text).toContain('读数 86%（')
  expect(r.text).not.toContain('估计现在约')
})

test('本会话手里的旧读数不会盖掉其他会话更新的读数，消耗速度不会被算成每分钟几十个百分点', async ($: any, on: any) => {
  const w = world(on, 9) // 本会话最后一次响应时是 9%，之后一直在跑长时间的工具
  await start($)
  await measure($, limits(9))
  await $.turn.start({ text: '继续做', turnId: 't1' })
  await w.clock.advance(20 * 60e3)
  const peer = (pct: number, at: number) => w.put('spend:peer0001:1', {
    sid: 'peer0001-x', usd: 1, t: at, active: true, reserveUsd: 0,
    wins: [{ kind: 'five_hour', pct, resetsAt: RESET, at }],
  })
  await peer(48, NOW + 20 * 60e3)
  await w.clock.advance(10000)
  // 工具调用时读到的还是本会话那个 9% 的旧值
  const t1 = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(t1)).not.toContain('⏸')
  await w.clock.advance(110000)
  await peer(55, NOW + 22 * 60e3)
  await w.clock.advance(10000)
  const r = await $.command.run({ command: 'quota', args: '' })
  // 旧版：9% 当成最新读数，不到两分钟后变 55% → 每分钟二十几个百分点，检查点被压到 60%，推算用量 100%
  expect(r.text).not.toContain('检查点 60%')
  expect(r.text).not.toContain('100%')
  expect(r.text).toContain('55%')
  const t2 = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(t2)).not.toContain('⏸')
})

test('读数缺了百分比时不当成 0%', async ($: any, on: any) => {
  const w = world(on, 70)
  await start($)
  await measure($, limits(70))
  await w.clock.advance(60000)
  await measure($, [{ kind: 'five_hour', resetsAt: RESET_ISO }])
  await w.clock.advance(60000)
  await measure($, limits(72))
  const r = await $.command.run({ command: 'quota', args: '' })
  expect(r.text).not.toContain('检查点 60%')
  expect(r.text).toContain('72%')
})

test('桌面客户端（SDK 会话）不让插件直接压缩：改为排一条 /compact，跑完照样存档检查点', async ($: any, on: any) => {
  const w = world(on, 50)
  w.setHeadless(true)
  await $.session.start({ cwd: 'C:/proj', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: '继续做', turnId: 't1' })
  w.setLimits(limits(97))
  await measure($, limits(97))
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '已停下。', text: '已停下。' })
  expect(w.compacts.length).toBe(0)
  expect(w.toasts.join('')).not.toContain('暂时压缩不了') // 这不是要提示的失败
  await w.clock.advance(10000)
  expect(w.queued.length).toBe(1)
  expect(w.queued[0]).toContain('额度检查点触发')
  await w.clock.advance(60000)
  expect(w.queued.length).toBe(1) // 排着的还没跑：不重复排
  await w.clock.advance(130000)
  expect(w.queued.length).toBe(2) // 3 分钟还没压缩：再排一次
  // 引擎在会话空闲时跑这条 /compact
  await $.session.compact({ trigger: 'manual', instructions: w.queued[1], messages: [{ role: 'user', text: '之前的对话', toolUses: [] }] })
  expect(w.compacts.length).toBe(1)
  expect(w.writes.length).toBe(1)
  await w.clock.advance(5 * 60e3)
  expect(w.queued.length).toBe(2) // 压缩过了：不再排
  const s = await $.command.run({ command: 'quota', args: '' })
  expect(s.text).toContain('会话已压缩')
})

test('额度重置几分钟后自动发一条继续的消息（默认开启），只发一次，不卡住定时器', async ($: any, on: any) => {
  const w = world(on, 50)
  w.setHeadless(true)
  await $.session.start({ cwd: 'C:/proj', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: '继续做', turnId: 't1' })
  w.setLimits(limits(97))
  await measure($, limits(97))
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '已停下。', text: '已停下。' })
  await w.clock.advance(10000)
  await $.session.compact({ trigger: 'manual', instructions: w.queued[0], messages: [{ role: 'user', text: '之前的对话', toolUses: [] }] })
  // 快到重置时间：还不发
  await w.clock.advance(RESET - NOW - 60000)
  expect(w.prompts.length).toBe(0)
  // 重置后 3 分钟：发一条继续的消息，带上检查点的上下文
  await w.clock.advance(4 * 60e3 + 10000)
  expect(w.prompts.length).toBe(1)
  expect(w.prompts[0].text).toContain('暂停解除')
  expect(w.prompts[0].text).toContain('摘要末尾的检查点')
  await w.clock.advance(10 * 60e3)
  expect(w.prompts.length).toBe(1)
  const s = await $.command.run({ command: 'quota', args: '' })
  expect(s.text).toContain('运行中')
})

test('不同模型、不同推理强度的会话：各自写实测表时只写自己改过的项，不冲掉别人学到的', async ($: any, on: any) => {
  const w = world(on, 40)
  stepStub(on)
  await start($)
  await measure($, limits(40))
  // 本会话启动之后，另一个用 Sonnet、低推理强度的会话学到了它的组合
  const sonnet = { extra: 0.01, out: 300, n: 7 }
  w.put('steps', { 'sonnet-5-5|low': sonnet })
  await runStep($, 1) // 本会话：Opus、高推理强度
  await w.clock.advance(10000)
  const s1 = w.get('steps')
  expect(s1['sonnet-5-5|low']).toEqual(sonnet)
  expect(s1['opus-5-5|high'].n).toBe(1)
  // 又过了一会儿，第三个会话学到了 Haiku；本会话再存一次也不会冲掉它
  const haiku = { extra: 0.002, out: 200, n: 4 }
  w.put('steps', { ...w.get('steps'), 'haiku-4-5|medium': haiku })
  await runStep($, 2)
  await w.clock.advance(10000)
  const s2 = w.get('steps')
  expect(s2['haiku-4-5|medium']).toEqual(haiku)
  expect(s2['sonnet-5-5|low']).toEqual(sonnet)
  expect(s2['opus-5-5|high'].n).toBe(2)
})

test('换了额度更小的订阅：系数放宽了上限，几小时内跟上，不会卡在旧上限', async ($: any, on: any) => {
  // 原来的账号：1% ≈ $0.37；新订阅额度小得多：1% ≈ $0.10（系数 10，超过旧上限 6）
  const w = world(on, 10, { cal: { k: { five_hour: 2.7, seven_day: 0.35 }, n: { five_hour: 40, seven_day: 5 } } })
  stepStub(on)
  await start($)
  await measure($, limits(10))
  let pct = 10
  for (let i = 1; i <= 18; i++) {
    await w.clock.advance(10 * 60e3)
    await runStep($, i) // 每次约 $0.214，在新订阅上推动约 2.1 个百分点
    pct = Math.round((pct + 2.14) * 10) / 10
    w.setLimits(limits(pct))
    await measure($, limits(pct))
  }
  const r = await $.command.run({ command: 'quota', args: '' })
  expect(r.text).toContain('5 小时额度 1% ≈ $0.10')
})
