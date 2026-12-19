// dsh-tool-gate — 会话级工具面闸门（host 半边，零 npm 依赖）
//
// 问题：第三方插件在 Host 层 `ctx.tools.register` 注册的工具对所有会话可见，
// 默认新会话一上来就是 4.5 万 tokens 的工具定义（cua-driver 55 个 + ego-browser
// 33 个 + card 7 个 + comfyui 4 个……）。
//
// 机制（DSH 官方 API，非 hack）：
//   · `agent.ctx.tools.restrict({ deny })` 在 **该 agent 的作用域**里隐藏全局工具，
//     不影响其它会话；源码 `packages/core/tools/src/index.ts:1105`。
//   · `agent/created` 在首次 prompt 组装之前派发（`packages/core/agent/src/index.ts`），
//     此时 restrict 一定赶得上第一轮。
//   · 先例：browser-use-runtime 的 MCP 掩码（mcp.ts:181，同样是 ctx.on('agent/created')）。
//
// 规则（默认值，可在 ~/.dsh/plugin-config/dsh-tool-gate.json 覆盖）：
//   card     —— 该会话在 ~/.dsh/card-summon/summons.json 有召唤记录才可见
//   comfyui  —— 会话 preset 含 "video" 才可见
//   desktop  —— cua_driver_native__* 默认隐藏
//   browser  —— ego_* 默认隐藏
//
// 开闸语义（用户要求：开了就不用关）：
//   · 四组各自一条独立的 restrict，互不牵连；开 browser 不会带出 desktop。
//   · `tool_gate({group, action:"enable"})` 只做加法，**没有 disable**。
//   · 已开的组按 session 持久化到 ~/.dsh/state/dsh-tool-gate/enabled.json，
//     DSH 重启后会话恢复时自动读回。
//   · 每轮 `agent/inbox/claimed` 补开 card / comfyui（只加不减）。
//
// 失败语义：
//   · 工具面和 restrict 失败一律 fail-open，不挡会话创建。
//   · 但失败**不静默**：写 ~/.dsh/state/dsh-tool-gate/diag-*.json 并 console.error，
//     便于重启后一眼定位「插件没加载 / 监听器没生效 / restrict 抛错」。
//   · 监听器用 `ctx.effect(() => ctx.on(...), label)` 包裹（本机 memguard 的可靠写法；
//     裸 ctx.on 在 apply 期可能落到会被丢弃的事件表上）。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = '@jipika/dsh-tool-gate'
/** 没有这条声明，apply 里访问 ctx.tools 会直接抛 "cannot get property \"tools\" without inject" */
export const inject = ['tools']

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CONFIG_PATH = join(HOME, 'plugin-config', 'dsh-tool-gate.json')
const SUMMONS_PATH = join(HOME, 'card-summon', 'summons.json')
const STATE_DIR = join(HOME, 'state', 'dsh-tool-gate')
const STATE_PATH = join(STATE_DIR, 'enabled.json')
/** 开闸记录保留 90 天，避免状态文件无界增长 */
const STATE_TTL_MS = 90 * 24 * 60 * 60 * 1000

/** 精确名单（按名匹配） */
const FIXED = {
  card: [
    'card_cast', 'card_local_scan', 'card_read', 'card_search',
    'card_status', 'card_summon', 'card_unsummon',
  ],
  comfyui: [
    'comfyui_workflow', 'comfyui_run', 'comfyui_object_info', 'comfyui_skill', 'comfyui_anima_library',
  ],
}

/** 前缀匹配（按插件命名空间整体收） */
const PREFIX = {
  desktop: 'cua_driver_native__',
  browser: 'ego_',
  workbuddy: 'wb_',
}

const GROUPS = ['card', 'comfyui', 'desktop', 'browser', 'workbuddy']

/** 永久隐藏、不提供开闸的工具（用户明确不要的；可用 config.hidden 覆盖） */
const HIDDEN_ALWAYS = ['x_search', 'zcode_quota']

/** 组的模型侧说明：打开后能做什么（tool_gate 的描述与返回值都用到） */
const GROUP_HINT = {
  desktop:
    'macOS GUI control through the CUA driver: accessibility trees, window screenshots, clicking/typing/dragging, app launch, clipboard, menu invocation. Use when the task needs to operate a native app or a real browser window.',
  browser:
    'ego-browser automation: navigate pages, snapshot the DOM, click/fill/select, screenshots, downloads/uploads, cookies and login import. Use for web tasks that need a real page renderer.',
  card:
    'Character-card tools: search/read/summon Chub or local cards and manage the current session card.',
  comfyui:
    'ComfyUI generation: list/run saved image/video workflows, inspect nodes, edit a workflow SKILL pack.',
  workbuddy:
    'WorkBuddy: list/read experts and expert teams, install connectors into this session, summon or dismiss an expert.',
}

/** 诊断落盘：单独文件、原子写，互不覆盖（boot / install / error / refresh / enable 各一份） */
function diag(name, payload) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const target = join(STATE_DIR, `diag-${name}.json`)
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({
      ...payload,
      pid: process.pid,
      at: new Date().toISOString(),
    }, null, 1))
    renameSync(tmp, target)
  } catch {
    /* 诊断自身失败不影响插件 */
  }
}

/** 读配置；坏文件按空配置处理（fail-open） */
function readConfig() {
  try {
    if (!existsSync(CONFIG_PATH)) return {}
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

/** 读开闸状态：{ sessionId: { groups: string[], at: ISO } } */
function readState() {
  try {
    if (!existsSync(STATE_PATH)) return {}
    const raw = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

/** 原子写开闸状态（tmp + rename），顺手清理过期 session 记录 */
function writeState(state) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const now = Date.now()
    const pruned = {}
    for (const [sid, entry] of Object.entries(state)) {
      const at = Date.parse(entry?.at ?? '')
      if (Number.isFinite(at) && now - at > STATE_TTL_MS) continue
      pruned[sid] = entry
    }
    const tmp = `${STATE_PATH}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(pruned, null, 1))
    renameSync(tmp, STATE_PATH)
  } catch {
    /* 状态写失败不影响本 turn 的工具面 */
  }
}

/** 该会话已开过的组（重启后读回） */
function enabledGroupsOf(sessionId) {
  try {
    const entry = readState()[String(sessionId)]
    const groups = Array.isArray(entry?.groups) ? entry.groups : []
    return groups.filter((g) => GROUPS.includes(g))
  } catch {
    return []
  }
}

/** 记一笔开闸（幂等；同一 turn 多次 enable 只会写同一条） */
function rememberEnabled(sessionId, group) {
  try {
    const state = readState()
    const sid = String(sessionId)
    const prev = Array.isArray(state[sid]?.groups) ? state[sid].groups : []
    state[sid] = { groups: [...new Set([...prev, group])], at: new Date().toISOString() }
    writeState(state)
  } catch {
    /* 记不住只影响重启后，不影响本次会话 */
  }
}

/** 该会话是否有召唤记录（summons.json 以 session id 为键，unsummon 会删键） */
function hasSummon(sessionId) {
  try {
    if (!existsSync(SUMMONS_PATH)) return false
    const store = JSON.parse(readFileSync(SUMMONS_PATH, 'utf8'))
    if (!store || typeof store !== 'object') return false
    const id = String(sessionId)
    // SessionId 可能是 "session-<uuid>" 也可能只是 uuid，两种都认
    const uuid = id.startsWith('session-') ? id.slice('session-'.length) : id
    return Boolean(store[id] || store[`session-${uuid}`] || store[uuid])
  } catch {
    return false
  }
}

/** 当前 agent 的 preset id（服务可能不在，软取） */
function presetOf(ctx, agent) {
  try {
    const svc = ctx.get('agentPresets')
    if (!svc || typeof svc.composedPreset !== 'function') return ''
    return String(svc.composedPreset(agent.ctx) ?? '')
  } catch {
    return ''
  }
}

/** 全局工具名快照（restrict 只接受已知全局名，未知名会抛错）
 * DSH 0.3.0 的 tools 服务已移除 `schemas()`，改为 `getAll()`；保留旧回退兼容。 */
function knownToolNames(ctx) {
  try {
    const tools = ctx.tools
    let list
    if (typeof tools?.getAll === 'function') list = tools.getAll()
    else if (typeof tools?.schemas === 'function') list = tools.schemas()
    else throw new Error('tools service exposes neither getAll() nor schemas()')
    const out = new Set()
    for (const item of list ?? []) {
      if (typeof item?.name === 'string' && item.name.length > 0) out.add(item.name)
    }
    return out
  } catch (error) {
    diag('error', { phase: 'schemas', message: String(error), stack: error?.stack })
    return new Set()
  }
}

/** 一组要 deny 的工具名（精确名单 + 前缀命名空间，只保留确实存在的） */
function denyNames(state, group) {
  const out = new Set()
  for (const n of FIXED[group] ?? []) if (state.known.has(n)) out.add(n)
  const prefix = PREFIX[group]
  if (prefix) for (const n of state.known) if (n.startsWith(prefix)) out.add(n)
  return [...out]
}

export function apply(ctx, config = {}) {
  /** sessionId -> { known, groups, disposers } */
  const gates = new Map()

  diag('boot', {
    phase: 'apply',
    hasTools: typeof ctx.tools?.getAll === 'function' || typeof ctx.tools?.schemas === 'function',
    hasEffect: typeof ctx.effect === 'function',
    hasOn: typeof ctx.on === 'function',
  })

  /** 给一组挂上 restrict（每组独立，互不牵连） */
  function applyDeny(agent, state, group) {
    const names = denyNames(state, group)
    if (names.length === 0) return
    try {
      state.disposers.set(group, agent.ctx.tools.restrict({ deny: names }))
    } catch (error) {
      diag('error', { phase: `deny:${group}`, session: String(agent.id), message: String(error), stack: error?.stack })
      console.error(`[dsh-tool-gate] deny ${group} failed: ${String(error)}`)
    }
  }

  /** 只撤销这一组的 restrict；其它组不受影响 */
  function liftDeny(state, group) {
    const dispose = state.disposers.get(group)
    if (dispose === undefined) return
    try {
      dispose()
    } catch (error) {
      diag('error', { phase: `lift:${group}`, message: String(error) })
    }
    state.disposers.delete(group)
  }

  function registerGateTool(agent, state) {
    const tool = {
      name: 'tool_gate',
      description:
        'Enable a hidden tool group for THIS session. Groups are hidden by default to keep the prompt small. '
        + 'Most tasks need none of them. Enable a group only when the task plainly requires that capability (automating a real web page, operating a native macOS app or window, character cards, image/video generation, WorkBuddy experts); never enable one "just in case" or to explore. '
        + 'Do not claim you lack browser or desktop access before checking this gate. '
        + 'Opening a group invalidates the prompt cache once, so decide at the very start of the task rather than mid-way. '
        + 'An enabled group stays on for this session and survives restarts; never try to turn it off. '
        + 'Groups: desktop (native macOS GUI control), browser (real web page automation), '
        + 'card (character cards), comfyui (image/video generation), workbuddy (WorkBuddy experts and connectors).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group: { type: 'string', enum: GROUPS, description: 'Which tool group to enable.' },
          action: {
            type: 'string',
            enum: ['enable', 'status'],
            description: 'enable shows the group for this session; status reports which groups are visible. Defaults to enable.',
          },
        },
        required: ['group'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      execute(args, exec) {
        const agentFromCall = exec?.agent
        if (agentFromCall === undefined) return { text: 'tool_gate: no calling agent' }
        const sid = String(agentFromCall.id)
        const live = gates.get(sid)
        if (live === undefined) return { text: 'tool_gate: this session has no gate state' }
        const group = String(args.group)
        const action = args.action ?? 'enable'
        if (!GROUPS.includes(group)) return { text: `tool_gate: unknown group "${group}"` }

        if (action === 'status') {
          const rows = GROUPS.map((g) => `- ${g}: ${live.groups[g] ? 'visible' : 'hidden'}`)
          return { text: `tool_gate status (session ${sid}):\n${rows.join('\n')}` }
        }

        // enable：只做加法，没有关闭动作
        if (live.groups[group]) return { text: `tool_gate: ${group} is already visible.` }
        liftDeny(live, group)
        live.groups[group] = true
        rememberEnabled(sid, group)
        diag('enable', { session: sid, group })
        const names = [...live.known].filter((n) =>
          (FIXED[group] ?? []).includes(n) || (PREFIX[group] ? n.startsWith(PREFIX[group]) : false))
        return {
          text: `tool_gate: ${group} enabled for this session (${names.length} tools).\n`
            + `${GROUP_HINT[group] ?? ''}\n`
            + `Available now: ${names.join(', ')}\n`
            + 'They appear on your next step. It stays enabled for this session; no need to turn it off.',
        }
      },
    }
    try {
      agent.ctx.tools.register(tool)
    } catch (error) {
      diag('error', { phase: 'register-tool', session: String(agent.id), message: String(error), stack: error?.stack })
      console.error(`[dsh-tool-gate] tool_gate registration failed: ${String(error)}`)
    }
  }

  function install(agent) {
    try {
      const sid = String(agent.id)
      const cfg = { ...readConfig(), ...(config ?? {}) }
      const preset = presetOf(ctx, agent)
      const known = knownToolNames(ctx)
      if (known.size === 0) {
        // 拿不到工具面 → fail-open，但要留下证据（这是最可疑的静默失败点）
        diag('install', { session: sid, known: 0, skipped: 'empty-tool-surface' })
        return
      }

      // 默认规则 → 再叠加「这个 session 之前开过的组」→ 最后配置强制覆盖
      const saved = new Set(enabledGroupsOf(sid))
      const groups = {
        card: typeof cfg.card === 'boolean' ? cfg.card : (hasSummon(sid) || saved.has('card')),
        comfyui: typeof cfg.comfyui === 'boolean' ? cfg.comfyui : (/video/i.test(preset) || saved.has('comfyui')),
        desktop: cfg.desktop === true || saved.has('desktop'),
        browser: cfg.browser === true || saved.has('browser'),
        workbuddy: cfg.workbuddy === true || saved.has('workbuddy'),
      }
      const state = { known, groups, disposers: new Map() }
      gates.set(sid, state)
      // 每组一条独立 restrict；已开的组不挂
      for (const group of GROUPS) if (!groups[group]) applyDeny(agent, state, group)
      // 永久隐藏项：不参与开闸，tool_gate 任何 action 都打不开；用 config.hidden 覆盖默认
      const hidden = (Array.isArray(cfg.hidden) ? cfg.hidden : HIDDEN_ALWAYS).filter((n) => known.has(n))
      if (hidden.length > 0) {
        try {
          state.disposers.set('__hidden__', agent.ctx.tools.restrict({ deny: hidden }))
        } catch (error) {
          diag('error', { phase: 'deny:hidden', message: String(error), stack: error?.stack })
        }
      }
      registerGateTool(agent, state)
      diag('install', {
        session: sid,
        known: known.size,
        preset,
        groups,
        denied: [...state.disposers.keys()],
      })
    } catch (error) {
      diag('error', { phase: 'install', session: String(agent?.id ?? '?'), message: String(error), stack: error?.stack })
      console.error(`[dsh-tool-gate] install failed: ${String(error)}`)
    }
  }

  /**
   * 每轮开始时补开「条件驱动」的两组（只加不减）：
   *   card    —— 会话中途召唤了角色卡 → 下一轮可见
   *   comfyui —— 热切换 preset → 下一轮可见
   * 不回收：用户口径是「开了就不用关」，任务中途掉工具比多留几个更糟。
   * 成本：每 turn 一次 summons.json 读取（本机 26KB / 0.16ms）。
   */
  function refresh(agent) {
    try {
      const sid = String(agent.id)
      const state = gates.get(sid)
      if (state === undefined) return
      const want = {
        card: hasSummon(sid),
        comfyui: /video/i.test(presetOf(ctx, agent)),
      }
      for (const group of ['card', 'comfyui']) {
        if (!want[group] || state.groups[group]) continue
        liftDeny(state, group)
        state.groups[group] = true
        diag('refresh', { session: sid, lifted: group })
      }
    } catch (error) {
      diag('error', { phase: 'refresh', message: String(error), stack: error?.stack })
    }
  }

  // 用 ctx.effect 包裹（memguard 同款写法）：apply 期裸 ctx.on 可能落在会被丢弃的事件表上
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => { install(agent) }), 'dsh-tool-gate: agent/created')
  ctx.effect(() => ctx.on('agent/inbox/claimed', ({ agent }) => { refresh(agent) }), 'dsh-tool-gate: agent/inbox/claimed')
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => { gates.delete(String(agent.id)) }), 'dsh-tool-gate: agent/disposed')
}
