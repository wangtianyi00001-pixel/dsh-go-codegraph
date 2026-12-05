/**
 * dsh-codegraph：把 codegraph 的本地代码知识图谱接进 DSH。
 *
 * 两条腿：
 *   1. 给 agent 四个工具（explore / node / impact / status），首次调用会为
 *      当前会话工作区自动建索引，之后每次按 TTL 同步一次。
 *   2. 给 dsh-go 一条输入框上方的状态条，显示当前项目的索引规模，点一下强制同步。
 *
 * 所有上游失败都变成工具结果里的一句话，不抛给桥接，也不让模型看到堆栈。
 */
import {
  appendSyncLog,
  syncLogPath,
  DEFAULT_COMMAND,
  STATUS_TIMEOUT_MS,
  SYNC_TTL_MS,
  clampInt,
  describeStatus,
  excludeFromGit,
  hasIndex,
  looksUninitialized,
  parseStatus,
  runCli,
  stripTextOf,
  truncateOutput,
} from './cg.js'
import { buildPanelView, normalizeQueryResult, panelDataOf } from './view.js'

export const name = 'dsh-codegraph'

/** 工具注册要等 tools 服务就绪；dshGo 在 apply 里可选注入。 */
export const inject = ['tools']

const INIT_TIMEOUT_MS = 170_000
const EXPLORE_TIMEOUT_MS = 120_000

function firstLine(text) {
  return String(text ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? ''
}

/** 工具结果的统一形状：一段 markdown 文本。 */
function textTool(name, description, parameters, timeoutMs, execute) {
  return {
    name,
    description,
    parameters,
    timeoutMs,
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Markdown 结果或一句错误说明。' } },
        required: ['text'],
        additionalProperties: false,
      },
      render(_args, value) {
        const text = typeof value?.text === 'string' ? value.text : ''
        return [{ type: 'text', text }]
      },
    },
    execute,
  }
}

const PATH_PARAM = {
  type: 'string',
  description: '项目路径；省略时用当前会话的工作目录，通常不用写。',
}

export function apply(ctx, config = {}) {
  const command = typeof config?.command === 'string' && config.command.trim() ? config.command.trim() : DEFAULT_COMMAND
  const autoIndex = config?.autoIndex !== false
  const maxOutputChars = clampInt(config?.maxOutputChars, 4_000, 200_000, 48_000)
  /** cwd -> 上次同步完成时间 */
  const lastSync = new Map()

  async function sessionCwd(exec) {
    const agent = exec?.agent
    try {
      const workingDirectory = ctx.get('workingDirectory')
      if (agent && workingDirectory && typeof workingDirectory.ensure === 'function') {
        return await workingDirectory.ensure(agent, exec.signal)
      }
    } catch {
      /* 拿不到会话目录就用进程目录 */
    }
    return process.cwd()
  }

  function cwdArg(args) {
    return typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : ''
  }

  async function ensureIndex(cwd, exec) {
    if (await hasIndex(cwd)) return { ok: true, created: false }
    const initStarted = Date.now()
    if (!autoIndex) return { ok: false, created: false, reason: `项目 ${cwd} 还没有索引，且插件关闭了自动建索引` }
    const run = await runCli(command, ['init', cwd, '-y'], { cwd, timeoutMs: INIT_TIMEOUT_MS, signal: exec?.signal })
    if (!run.ok || run.timedOut) {
      const why = run.missing
        ? '没找到 codegraph 命令，请先安装：npm i -g @colbymchenry/codegraph'
        : firstLine(run.stderr) || firstLine(run.stdout) || 'init 失败'
      return { ok: false, created: false, reason: why }
    }
    // init 偶尔会留下一个只有 .gitignore 的空目录；确认数据库真的落地，不行再来一次。
    if (!(await hasIndex(cwd))) {
      const retry = await runCli(command, ['init', cwd, '-y'], { cwd, timeoutMs: INIT_TIMEOUT_MS, signal: exec?.signal })
      if (!(await hasIndex(cwd))) {
        return {
          ok: false,
          created: false,
          reason: firstLine(retry.stderr) || firstLine(retry.stdout) || 'init 没有产出索引数据库',
        }
      }
    }
    await excludeFromGit(cwd)
    lastSync.set(cwd, Date.now())
    void appendSyncLog({ trigger: 'init', cwd, ms: Date.now() - initStarted, ok: true, created: true })
    return { ok: true, created: true }
  }

  async function syncIfStale(cwd, exec, trigger = 'tool') {
    const at = lastSync.get(cwd) ?? 0
    if (Date.now() - at < SYNC_TTL_MS) return { ok: true, skipped: true }
    const started = Date.now()
    const run = await runCli(command, ['sync', cwd, '--quiet'], { cwd, timeoutMs: 20_000, signal: exec?.signal })
    lastSync.set(cwd, Date.now())
    const ms = Date.now() - started
    if (run.ok) {
      void appendSyncLog({ trigger, cwd, ms, ok: true })
      return { ok: true, skipped: false }
    }
    const reason = run.timedOut ? '同步超时' : firstLine(run.stderr) || '同步失败'
    void appendSyncLog({ trigger, cwd, ms, ok: false, reason })
    return { ok: false, skipped: false, reason }
  }

  /** 统一的前置：定位目录 → 必要时建索引 → 必要时同步。 */
  async function prepare(exec, args, options = {}) {
    const explicit = cwdArg(args)
    const cwd = explicit || (await sessionCwd(exec))
    if (options.skipIndex && explicit) return { cwd, sync: null }
    const index = await ensureIndex(cwd, exec)
    if (!index.ok) return { cwd, error: index.reason }
    const sync = await syncIfStale(cwd, exec, options.trigger || 'tool')
    return { cwd, indexCreated: index.created, sync }
  }

  ctx.tools.register(
    textTool(
      'codegraph_explore',
      [
        '从本地代码知识图谱回答一个关于代码的问题：一次调用返回相关符号的**原始源码**、它们之间的**调用链**，以及**改动影响面**（哪些函数/测试会受影响）。',
        '任何「这块怎么工作 / X 是怎么到 Y 的 / 改这里会动到什么」的问题，先用它，别急着 grep + read：它比逐个读文件少几十倍的来回。',
        '查询用自然语言描述意图即可（英文效果最好，中文也能用）。项目没有索引时会自动建立（第一次可能等十几秒）。',
      ].join('\n'),
      {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要查的问题或区域，例如 "面板刷新数据的链路" 或 "how does auth token refresh work"。',
          },
          maxFiles: { type: 'integer', minimum: 1, maximum: 20, description: '结果里最多带几个文件的源码，默认 6。' },
          path: PATH_PARAM,
        },
        required: ['query'],
        additionalProperties: false,
      },
      EXPLORE_TIMEOUT_MS + INIT_TIMEOUT_MS,
      async (args, exec) => {
        const query = String(args?.query ?? '').trim()
        if (!query) return { text: '请给一个查询，例如 "面板怎么刷新数据"。' }
        const prepared = await prepare(exec, args, { trigger: 'tool:explore' })
        if (prepared.error) return { text: prepared.error }
        const maxFiles = clampInt(args?.maxFiles, 1, 20, 6)
        const run = await runCli(
          command,
          ['explore', query, '-p', prepared.cwd, '--max-files', String(maxFiles)],
          { cwd: prepared.cwd, timeoutMs: EXPLORE_TIMEOUT_MS, signal: exec.signal },
        )
        const out = String(run.stdout ?? '').trim()
        if (!out) {
          return { text: `codegraph explore 没有返回内容（${firstLine(run.stderr) || (run.timedOut ? '超时' : '空输出')}）。` }
        }
        const stale = prepared.sync && prepared.sync.ok === false ? `\n\n[codegraph] ${prepared.sync.reason}，结果基于上一次索引。` : ''
        return { text: truncateOutput(out, maxOutputChars) + stale }
      },
    ),
  )

  ctx.tools.register(
    textTool(
      'codegraph_node',
      '看一个符号（函数/类/方法）的**真实源码 + 谁在调用它**。已经知道符号名时用它，比 explore 更省。',
      {
        type: 'object',
        properties: {
          symbol: { type: 'string', description: '符号名（可带类名前缀）。' },
          path: PATH_PARAM,
        },
        required: ['symbol'],
        additionalProperties: false,
      },
      EXPLORE_TIMEOUT_MS + INIT_TIMEOUT_MS,
      async (args, exec) => {
        const symbol = String(args?.symbol ?? '').trim()
        if (!symbol) return { text: '请给一个符号名。' }
        const prepared = await prepare(exec, args, { trigger: 'tool:node' })
        if (prepared.error) return { text: prepared.error }
        const run = await runCli(command, ['node', symbol, '-p', prepared.cwd], {
          cwd: prepared.cwd,
          timeoutMs: EXPLORE_TIMEOUT_MS,
          signal: exec.signal,
        })
        const out = String(run.stdout ?? '').trim()
        if (!out || looksUninitialized(out)) {
          const why = firstLine(run.stderr) || '索引里没有这个符号'
          return { text: `没找到 "${symbol}"（${why}）。可以先 codegraph_explore 用自然语言找。` }
        }
        return { text: truncateOutput(out, maxOutputChars) }
      },
    ),
  )

  ctx.tools.register(
    textTool(
      'codegraph_impact',
      '查改动一个符号的**影响面**：沿调用链找出会被波及的函数、文件，以及覆盖到它的测试文件。改代码前用它决定要跑哪些测试。',
      {
        type: 'object',
        properties: {
          symbol: { type: 'string', description: '要改的符号名。' },
          depth: { type: 'integer', minimum: 1, maximum: 5, description: '调用链深度，默认 2。' },
          path: PATH_PARAM,
        },
        required: ['symbol'],
        additionalProperties: false,
      },
      EXPLORE_TIMEOUT_MS + INIT_TIMEOUT_MS,
      async (args, exec) => {
        const symbol = String(args?.symbol ?? '').trim()
        if (!symbol) return { text: '请给一个符号名。' }
        const prepared = await prepare(exec, args, { trigger: 'tool:impact' })
        if (prepared.error) return { text: prepared.error }
        const depth = clampInt(args?.depth, 1, 5, 2)
        const run = await runCli(
          command,
          ['impact', symbol, '-p', prepared.cwd, '--depth', String(depth), '--json'],
          { cwd: prepared.cwd, timeoutMs: EXPLORE_TIMEOUT_MS, signal: exec.signal },
        )
        const out = String(run.stdout ?? '').trim()
        let parsed = null
        try {
          parsed = out ? JSON.parse(out) : null
        } catch {
          parsed = null
        }
        if (!parsed) {
          const why = firstLine(run.stderr) || '输出不是 JSON'
          return { text: `没拿到影响面（${why}）。` }
        }
        return { text: truncateOutput(summarizeImpact(parsed), maxOutputChars) }
      },
    ),
  )

  ctx.tools.register(
    textTool(
      'codegraph_status',
      '看当前项目的代码图谱状态：建没建索引、多少节点/文件、什么时候索引的、有没有待同步的改动。在新的项目里第一次用 codegraph 工具前先看它；索引异常时也用它排查。',
      {
        type: 'object',
        properties: { path: PATH_PARAM },
        additionalProperties: false,
      },
      INIT_TIMEOUT_MS + STATUS_TIMEOUT_MS,
      async (args, exec) => {
        const prepared = await prepare(exec, args, { trigger: 'tool:status' })
        if (prepared.error) return { text: prepared.error }
        const run = await runCli(command, ['status', prepared.cwd, '--json'], {
          cwd: prepared.cwd,
          timeoutMs: STATUS_TIMEOUT_MS,
          signal: exec.signal,
        })
        const status = parseStatus(run.stdout)
        if (!status) {
          return { text: `读不到索引状态（${firstLine(run.stderr) || 'status 输出不是 JSON'}）。` }
        }
        const created = prepared.indexCreated ? '\n（刚刚为这个项目建立了索引）' : ''
        return { text: describeStatus(status, prepared.cwd) + created }
      },
    ),
  )

  /* ---------------- dsh-go：状态条 + 面板 ---------------- */

  function scopeKeyOf(scope) {
    if (!scope || typeof scope !== 'object') return '(global)'
    const keys = ['callId', 'messageId', 'sessionId', 'turnId'].filter(
      (k) => typeof scope[k] === 'string' && scope[k],
    )
    if (!keys.length) return '(global)'
    return keys
      .sort()
      .map((k) => `${k}=${encodeURIComponent(scope[k])}`)
      .join('&')
  }

  function scopeCwd(scope) {
    try {
      const sessionId = scope && typeof scope === 'object' ? scope.sessionId : undefined
      const agents = ctx.get('agents')
      const agent = sessionId && agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      const workingDirectory = ctx.get('workingDirectory')
      if (agent && workingDirectory && typeof workingDirectory.ensure === 'function') {
        return workingDirectory.ensure(agent).catch(() => process.cwd())
      }
    } catch {
      /* 老桥接没有这些服务 */
    }
    return Promise.resolve(process.cwd())
  }

  async function quickStripText(cwd) {
    if (!(await hasIndex(cwd))) return '代码图谱 · 未索引'
    const run = await runCli(command, ['status', cwd, '--json'], { cwd, timeoutMs: STATUS_TIMEOUT_MS })
    const status = parseStatus(run.stdout)
    return status ? stripTextOf(status) : '代码图谱 · 状态未知'
  }

  const panelEmitters = new Map()
  const skey = (scope) => ['callId', 'messageId', 'sessionId', 'turnId']
    .filter((k) => scope && typeof scope[k] === 'string' && scope[k])
    .sort()
    .map((k) => `${k}=${encodeURIComponent(scope[k])}`)
    .join('&') || '(global)'

  ctx.inject(['dshGo'], (host) => {
    const refreshPanel = (scope) => {
      try {
        host.dshGo.refresh?.('codegraph', scope)
      } catch {
        /* 老桥接没有 refresh */
      }
    }

    /* ---- 状态条：只在文字变化时推送，避免 45 秒闪一下 ---- */

    host.dshGo.strip('cg-strip', (scope, emit) => {
      let alive = true
      let timer = null
      let last = ''
      const push = async () => {
        const text = await quickStripText(await scopeCwd(scope))
        if (!alive || text === last) return
        last = text
        try {
          emit({ text, icon: 'chart', tone: text.includes('未索引') ? 'muted' : 'ok' })
        } catch {
          /* 订阅已断开 */
        }
      }
      void push()
      timer = setInterval(() => void push(), 45_000)
      timer.unref?.()
      return () => {
        alive = false
        if (timer) clearInterval(timer)
      }
    })

    /* ---- 面板：索引概览 + 符号搜索 + 复制源码 ---- */

    const states = new Map()

    function stateOf(scope) {
      const sk = scopeKeyOf(scope)
      let st = states.get(sk)
      if (!st) {
        st = { q: '', results: [], status: null, error: '' }
        states.set(sk, st)
      }
      return st
    }

    async function loadStatus(scope, st) {
      const cwd = await scopeCwd(scope)
      const run = await runCli(command, ['status', cwd, '--json'], { cwd, timeoutMs: STATUS_TIMEOUT_MS })
      const status = parseStatus(run.stdout)
      if (status) {
        st.status = status
        st.error = ''
      } else {
        st.error = `读不到索引状态（${firstLine(run.stderr) || '不是 JSON 输出'}）`
      }
      return st
    }

    async function runSearch(scope, st, q) {
      const cwd = await scopeCwd(scope)
      const index = await ensureIndex(cwd, { signal: undefined })
      if (!index.ok) {
        st.error = index.reason
        refreshPanel(scope)
        return
      }
      const run = await runCli(command, ['query', q, '-p', cwd, '--json', '--limit', '12'], {
        cwd,
        timeoutMs: 8_000,
      })
      let parsed = null
      try {
        parsed = run.stdout ? JSON.parse(run.stdout) : null
      } catch {
        parsed = null
      }
      if (!parsed) {
        st.error = `搜索失败（${firstLine(run.stderr) || (run.timedOut ? '超时' : '输出不是 JSON')}）`
      } else {
        st.results = normalizeQueryResult(parsed)
        st.error = ''
      }
      await loadStatus(scope, st)
      refreshPanel(scope)
    }

    function extractQuery(event) {
      const v = event?.value ?? event
      if (typeof v === 'string') return v.trim()
      if (v && typeof v === 'object') {
        const direct = v.q ?? v.data?.q ?? v.query
        if (typeof direct === 'string') return direct.trim()
      }
      return ''
    }

    // 动作拿到的 scope 与面板订阅的 scope 不一定带同样的键（session.tab vs chat.panel），
    // 所以刷新时对全部订阅者各推一次，别只按当前 scope 猜。
    const pushData = () => {
      for (const [key, entry] of panelEmitters) {
        try {
          entry.emit(panelDataOf(stateOf(entry.scope)))
        } catch {
          /* 订阅已断开 */
        }
        if (!panelEmitters.has(key)) break
      }
    }

    const rawActions = {
      search(scope, event) {
        const st = stateOf(scope)
        const q = extractQuery(event) || st.q
        if (!q) return { toast: '先输入要搜的符号' }
        st.q = q
        st.error = ''
        void runSearch(scope, st, q)
        return { refresh: true }
      },

      async copyNode(scope, event) {
        const name =
          (typeof event?.value?.args?.name === 'string' && event.value.args.name) ||
          (typeof event?.value?.name === 'string' && event.value.name) ||
          ''
        if (!name) return { toast: '没有选中符号' }
        const cwd = await scopeCwd(scope)
        const run = await runCli(command, ['node', name, '-p', cwd], { cwd, timeoutMs: 2_500 })
        const out = String(run.stdout ?? '').trim()
        if (!out) return { toast: run.timedOut ? '源码太大，换 codegraph_node 工具看' : '没拿到源码' }
        return { copy: out.slice(0, 8_000), toast: '源码已复制' }
      },

      sync(scope) {
        const st = stateOf(scope)
        void (async () => {
          const cwd = await scopeCwd(scope)
          const index = await ensureIndex(cwd, { signal: undefined })
          if (!index.ok) {
            st.error = index.reason
            refreshPanel(scope)
            return
          }
          lastSync.delete(cwd)
          await syncIfStale(cwd, { signal: undefined }, 'panel:sync')
          await loadStatus(scope, st)
          refreshPanel(scope)
          pushData(scope)
        })()
        return { toast: '正在同步…' }
      },

      async copyLog() {
        return { copy: syncLogPath(), toast: '同步日志路径已复制' }
      },

      async copyStatus(scope) {
        const st = stateOf(scope)
        // 优先用缓存，避免 CLI 往返把动作拖过 3 秒窗口；状态在后台刷新
        if (!st.status) await loadStatus(scope, st)
        const text = describeStatus(st.status, await scopeCwd(scope))
        void loadStatus(scope, st).then(() => {
          refreshPanel(scope)
          pushData(scope)
        })
        return { copy: text.slice(0, 8_000), toast: '概览已复制' }
      },
    }

    // 包一层：动作有没有被派发、叫什么名字，都落到同一份日志里
    const panelActions = {}
    for (const [name, fn] of Object.entries(rawActions)) {
      panelActions[name] = async (scope, event) => {
        const started = Date.now()
        try {
          const out = await fn(scope, event)
          void appendSyncLog({ trigger: `action:${name}`, cwd: '', ms: Date.now() - started, ok: true })
          return out
        } catch (e) {
          void appendSyncLog({ trigger: `action:${name}`, cwd: '', ms: Date.now() - started, ok: false, reason: String(e?.message || e).slice(0, 120) })
          throw e
        }
      }
    }

    host.dshGo.panel('codegraph', {
      view: (scope, caps) => buildPanelView(stateOf(scope), caps),
      data: (scope, emit) => {
        const st = stateOf(scope)
        let alive = true
        const push = () => {
          if (!alive) return
          try {
            emit(panelDataOf(st))
          } catch {
            /* 订阅已断开 */
          }
        }
        panelEmitters.set(skey(scope), { scope, emit })
        push()
        void loadStatus(scope, st).then(() => {
          push()
          refreshPanel(scope)
        })
        return () => {
          alive = false
          panelEmitters.delete(skey(scope))
          states.delete(scopeKeyOf(scope))
        }
      },
      actions: panelActions,
    })

    host.dshGo.on('codegraph', (scope, event) => {
      const action = event?.action ?? event?.value?.action
      if (typeof action === 'string' && panelActions[action]) return panelActions[action](scope, event)
      return panelActions.search(scope, event)
    })
  })
}

/** 把 impact --json 的树状结果折成 markdown 列表。 */
export function summarizeImpact(data) {
  const targets = Array.isArray(data?.targets) ? data.targets : []
  const definitions = Array.isArray(data?.definitions) ? data.definitions : []
  const affected = []
  for (const def of definitions) {
    for (const item of Array.isArray(def?.affected) ? def.affected : []) {
      if (!item || !item.name) continue
      if (!affected.some((x) => x.id === item.id)) affected.push(item)
    }
  }
  const files = new Set(affected.filter((x) => x.kind === 'file').map((x) => x.filePath))
  const tests = affected.filter((x) => x.kind === 'file' && /(^|[\\/])(test|tests|__tests__|spec)\b|\.(test|spec)\./.test(`${x.filePath}`))
  const lines = [
    `**影响面：${targets.map((t) => t?.name).filter(Boolean).join(' / ') || data?.symbol || '—'}**（深度 ${data?.depth ?? '—'}）`,
    '',
    `受影响 ${affected.filter((x) => x.kind !== 'file').length} 个符号 / ${files.size} 个文件${tests.length ? `，其中 ${tests.length} 个测试文件` : ''}`,
  ]
  const byFile = new Map()
  for (const item of affected) {
    const key = item.filePath || '—'
    if (!byFile.has(key)) byFile.set(key, [])
    byFile.get(key).push(item)
  }
  for (const [file, items] of byFile) {
    const names = items
      .filter((x) => x.kind !== 'file')
      .map((x) => `${x.name}${x.startLine ? `:${x.startLine}` : ''}`)
    const isTest = tests.some((t) => t.filePath === file)
    lines.push('', `- ${file}${isTest ? '（测试）' : ''}${names.length ? ` — ${names.join(', ')}` : ''}`)
  }
  return lines.join('\n')
}
