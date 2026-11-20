// 离线探针：不启动宿主，直接 import 插件并伪造 Context/Agent 验证行为。
// 跑法：~/.dsh/bin/node tests/probe.mjs
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'gate-probe-'))
process.env.DSH_HOME = home
mkdirSync(join(home, 'card-summon'), { recursive: true })
mkdirSync(join(home, 'plugin-config'), { recursive: true })

const { apply } = await import('../index.js')

let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name} ${detail}`) }
}

function makeCtx(toolNames, preset) {
  const handlers = {}
  const warns = []
  const ctx = {
    on(event, fn) { handlers[event] = fn },
    get(name) {
      if (name === 'agentPresets' && preset !== undefined) {
        return { composedPreset: () => preset }
      }
      return undefined
    },
    tools: { schemas: () => toolNames.map((name) => ({ name })) },
    logger: { warn: (...args) => warns.push(args.join(' ')) },
    effect(cb) { const d = cb(); return typeof d === 'function' ? d : () => {} },
  }
  return { ctx, handlers, warns }
}

function makeAgent(id) {
  const restricts = []
  const registered = []
  const live = new Set() // 当前仍然生效的 deny 组（disposer 被调用即移除）
  const agent = {
    id,
    ctx: {
      tools: {
        restrict(filter) {
          restricts.push(filter)
          const entry = { filter, done: false }
          const d = () => { entry.done = true; live.delete(entry.filter) }
          live.add(entry)
          return d
        },
        register(tool) { registered.push(tool); return () => {} },
      },
    },
  }
  return { agent, restricts, registered, live }
}

/** 当前实际仍在生效的 deny 工具名（= 模型看不到的工具） */
function deniedNow(live) {
  const out = new Set()
  for (const e of live) if (!e.done) for (const n of e.filter.deny ?? []) out.add(n)
  return out
}

const ALL = [
  'bash', 'read', 'tool_gate',
  'cua_driver_native__click', 'cua_driver_native__get_window_state',
  'ego_click', 'ego_snapshot',
  'card_summon', 'card_search', 'card_read',
  'comfyui_run', 'comfyui_workflow',
  'x_search', 'zcode_quota',
  'wb_summon', 'wb_experts_list',
]

// ── 场景 1：空白会话，无召唤记录，非视频模式 ──
{
  const { ctx, handlers, warns } = makeCtx(ALL, 'standard')
  apply(ctx, {})
  const { agent, restricts, registered, live } = makeAgent('session-blank')
  handlers['agent/created']({ agent })

  check('无召唤 → 5 组 + hidden 共 6 条 restrict', restricts.length === 6, `got ${restricts.length}`)
  const denied = deniedNow(live)
  check('deny 含 card_summon', denied.has('card_summon'))
  check('deny 含 comfyui_run', denied.has('comfyui_run'))
  check('deny 含 cua 前缀工具', denied.has('cua_driver_native__click'))
  check('deny 含 ego 前缀工具', denied.has('ego_click'))
  check('deny 不含核心工具 bash', !denied.has('bash'))
  check('deny 含 workbuddy 工具', denied.has('wb_summon'))
  check('x_search 被永久隐藏', denied.has('x_search'))
  check('zcode_quota 被永久隐藏', denied.has('zcode_quota'))
  check('注册了 tool_gate', registered.some((t) => t.name === 'tool_gate'))
  check('无 warn', warns.length === 0, warns.join(' | '))

  const tool = registered.find((t) => t.name === 'tool_gate')
  const out = tool.execute({ group: 'browser', action: 'enable' }, { agent })
  check('enable browser 返回工具名', /ego_click/.test(out.text), out.text)

  const after = deniedNow(live)
  check('开 browser 后 ego_* 可见', !after.has('ego_click'))
  check('开 browser 不带出 desktop（互不牵连）', after.has('cua_driver_native__click'))
  check('开 browser 不影响 card/comfyui', after.has('card_summon') && after.has('comfyui_run'))

  const wbOut = tool.execute({ group: 'workbuddy', action: 'enable' }, { agent })
  check('enable workbuddy 返回 wb_ 工具', /wb_summon/.test(wbOut.text), wbOut.text)
  check('x_search 仍被隐藏（不可开闸）', deniedNow(live).has('x_search'))
  check('zcode_quota 仍被隐藏（不可开闸）', deniedNow(live).has('zcode_quota'))

  const status = tool.execute({ group: 'browser', action: 'status' }, { agent })
  check('status 报告 browser visible', /browser: visible/.test(status.text), status.text)

  // 持久化：同一 session 重新 install（模拟重启恢复）
  const again = makeAgent('session-blank')
  handlers['agent/created']({ agent: again.agent })
  const afterRestart = deniedNow(again.live)
  check('重启读回：browser 仍可见', !afterRestart.has('ego_click'))
  check('重启读回：desktop 仍隐藏', afterRestart.has('cua_driver_native__click'))
  check('重启读回：restrict 数 = 4（3 组 + hidden）', again.restricts.length === 4, `got ${again.restricts.length}`)

  // 会话隔离：另一会话不受影响
  const other = makeAgent('session-other')
  handlers['agent/created']({ agent: other.agent })
  const otherDenied = deniedNow(other.live)
  check('其它会话 ego 仍隐藏', otherDenied.has('ego_click'))
}

// ── 场景 2：有召唤记录的会话 → card 不 deny ──
{
  writeFileSync(join(home, 'card-summon', 'summons.json'), JSON.stringify({
    'session-summoned': { fullPath: 'x/y', name: 'Y', at: '2026-10-20T00:00:00Z' },
  }))
  const { ctx, handlers } = makeCtx(ALL, 'standard')
  apply(ctx, {})
  const { agent, restricts, live } = makeAgent('session-summoned')
  handlers['agent/created']({ agent })
  const denied = deniedNow(live)
  check('有召唤 → card 组不 deny', !denied.has('card_summon'), JSON.stringify([...denied]))
  check('有召唤 → 其余 4 组仍 deny + hidden', restricts.length === 5, `got ${restricts.length}`)
}

// ── 场景 3：video 模式 → comfyui 不 deny ──
{
  const { ctx, handlers } = makeCtx(ALL, 'video')
  apply(ctx, {})
  const { agent, restricts, live } = makeAgent('session-video')
  handlers['agent/created']({ agent })
  const denied = deniedNow(live)
  check('video 模式 → comfyui 不 deny', !denied.has('comfyui_run'))
  check('video 模式 → 仍 deny 4 组 + hidden', restricts.length === 5, `got ${restricts.length}`)
}

// ── 场景 4：无全局工具面 → fail-open ──
{
  const { ctx, handlers, warns } = makeCtx([], 'standard')
  apply(ctx, {})
  const { agent, restricts, registered } = makeAgent('session-empty')
  handlers['agent/created']({ agent })
  check('空工具面 → 不 restrict', restricts.length === 0)
  check('空工具面 → 不注册 tool_gate', registered.length === 0)
  check('空工具面 → 无 warn', warns.length === 0, warns.join(' | '))
}

// ── 场景 5：tool_gate 没有 disable 动作 ──
{
  const { ctx, handlers } = makeCtx(ALL, 'standard')
  apply(ctx, {})
  const { agent, registered } = makeAgent('session-nodisable')
  handlers['agent/created']({ agent })
  const tool = registered.find((t) => t.name === 'tool_gate')
  const actions = tool.parameters.properties.action.enum
  check('action 只有 enable/status', JSON.stringify(actions) === JSON.stringify(['enable', 'status']), JSON.stringify(actions))
}

// ── 场景 6：会话中途召唤卡 → 下一轮 refresh 自动补开（只加不减）──
{
  const summonsPath = join(home, 'card-summon', 'summons.json')
  writeFileSync(summonsPath, JSON.stringify({})) // 先清空，确保是「中途召唤」
  const { ctx, handlers } = makeCtx(ALL, 'standard')
  apply(ctx, {})
  const { agent, live } = makeAgent('session-late-summon')
  handlers['agent/created']({ agent })
  check('中途召唤前 card 隐藏', deniedNow(live).has('card_summon'))

  // 模拟用户在这个会话里点了召唤
  writeFileSync(summonsPath, JSON.stringify({
    'session-late-summon': { fullPath: 'x/y', name: 'Y', at: '2026-10-21T00:00:00Z' },
  }))
  handlers['agent/inbox/claimed']({ agent, message: {}, turn: 2 })
  check('中途召唤后 refresh 补开 card', !deniedNow(live).has('card_summon'))
  check('refresh 不动 desktop', deniedNow(live).has('cua_driver_native__click'))
  check('refresh 不动 browser', deniedNow(live).has('ego_click'))

  // 取消召唤：不回收（开了就不用关）
  writeFileSync(summonsPath, JSON.stringify({}))
  handlers['agent/inbox/claimed']({ agent, message: {}, turn: 3 })
  check('取消召唤后 card 仍可见（不回收）', !deniedNow(live).has('card_summon'))
}

// ── 场景 7：preset 变化 → 下一轮 refresh 补开 comfyui ──
{
  let preset = 'standard'
  const handlers = {}
  const ctx = {
    on(event, fn) { handlers[event] = fn },
    get(name) { return name === 'agentPresets' ? { composedPreset: () => preset } : undefined },
    tools: { schemas: () => ALL.map((name) => ({ name })) },
    logger: { warn() {} },
    effect(cb) { const d = cb(); return typeof d === 'function' ? d : () => {} },
  }
  apply(ctx, {})
  const { agent, live } = makeAgent('session-preset')
  handlers['agent/created']({ agent })
  check('standard 下 comfyui 隐藏', deniedNow(live).has('comfyui_run'))
  preset = 'video'
  handlers['agent/inbox/claimed']({ agent, message: {}, turn: 2 })
  check('切到 video 后 refresh 补开 comfyui', !deniedNow(live).has('comfyui_run'))
  check('refresh 不动 card/desktop/browser', deniedNow(live).has('card_summon') && deniedNow(live).has('cua_driver_native__click') && deniedNow(live).has('ego_click'))
}

console.log(`\n${pass} passed / ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
