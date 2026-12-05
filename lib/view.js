/**
 * 面板视图：只从一份只读状态渲染，不碰全局变量，方便单测。
 *
 * state = {
 *   q: 上次搜索的词,
 *   results: [{ name, kind, filePath, startLine }],
 *   status: codegraph status --json 的结果或 null,
 *   error: 一句人话或 '',
 *   updatedAt: 'MM-DD HH:mm',
 * }
 */
import { fmtCount } from './cg.js'

/** `codegraph query --json` 的数组 → 扁平行。 */
export function normalizeQueryResult(json) {
  const list = Array.isArray(json) ? json : []
  const rows = []
  for (const item of list) {
    const node = item?.node ?? item
    if (!node || typeof node !== 'object') continue
    const name = String(node.name ?? '').trim()
    if (!name) continue
    rows.push({
      name,
      kind: String(node.kind ?? 'symbol'),
      filePath: String(node.filePath ?? ''),
      startLine: Number.isFinite(node.startLine) ? node.startLine : null,
      score: Number.isFinite(item?.score) ? item.score : null,
    })
    if (rows.length >= 30) break
  }
  return rows
}

function tsLabel(iso) {
  if (!iso) return '暂无'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '暂无'
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function panelDataOf(state) {
  return {
    q: state.q || '',
    updatedAt: tsLabel(state.status?.lastIndexed),
    summary: state.status?.initialized === false ? '未索引' : fmtCount(state.status?.nodeCount),
  }
}

export function buildPanelView(state, caps) {
  const zh = !caps?.locale || String(caps.locale).startsWith('zh')
  const status = state.status
  const initialized = Boolean(status && status.initialized !== false)
  const results = Array.isArray(state.results) ? state.results.slice(0, 12) : []

  const metrics = {
    type: 'row',
    children: [
      { type: 'metric', label: zh ? '节点' : 'Nodes', value: initialized ? fmtCount(status.nodeCount) : '—' },
      { type: 'metric', label: zh ? '文件' : 'Files', value: initialized ? fmtCount(status.fileCount) : '—' },
      { type: 'metric', label: zh ? '索引时间' : 'Indexed', value: { $: 'data.updatedAt' }, caption: zh ? '本地快照' : 'local' },
    ],
  }

  const notices = []
  if (state.error) notices.push({ type: 'callout', tone: 'warn', text: state.error })
  if (!initialized) {
    notices.push({
      type: 'callout',
      tone: 'info',
      text: zh ? '这个项目还没有索引：搜一次，或者点「同步」，会顺手建好。' : 'Not indexed yet. A search or sync builds it.',
    })
  }

  const form = {
    type: 'form',
    submit: 'search',
    submitLabel: zh ? '查找' : 'Search',
    children: [
      {
        type: 'textField',
        label: zh ? '符号或文件' : 'Symbol or file',
        bind: 'data.q',
        placeholder: zh ? '例如 scopeKey' : 'e.g. scopeKey',
        maxLength: 120,
      },
    ],
  }

  const body = []
  if (results.length) {
    body.push({
      type: 'list',
      items: results.map((row) => ({
        title: row.name,
        subtitle: `${row.kind} · ${row.filePath}${row.startLine ? `:${row.startLine}` : ''}`,
        action: { id: 'copyNode', args: { name: row.name } },
      })),
    })
  } else if (state.q) {
    body.push({
      type: 'text',
      tone: 'muted',
      text: zh ? `没找到和「${state.q}」匹配的符号` : `No symbol matches “${state.q}”`,
    })
  } else {
    body.push({
      type: 'text',
      tone: 'muted',
      text: zh ? '搜一个函数名或类名，点结果就能把它的源码复制走。' : 'Search a function or class; tap a hit to copy its source.',
    })
  }

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: zh ? '代码图谱' : 'Code Graph',
    style: { card: 'surface', padding: 'M', gap: 'M' },
    children: [
      metrics,
      ...notices,
      form,
      ...body,
      {
        type: 'actions',
        items: [
          { label: zh ? '同步' : 'Sync', action: 'sync', icon: 'refresh' },
          { label: zh ? '复制概览' : 'Copy', action: 'copyStatus', icon: 'copy' },
        ],
      },
    ],
  }
}
