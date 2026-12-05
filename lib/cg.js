/**
 * codegraph CLI 的薄封装。
 *
 * 这里只做四件事：找到可执行文件、跑一次命令、解析 `status --json`、把
 * 输出裁剪到工具能接受的长度。所有解析函数都是纯函数，方便单测。
 */
import { execFile } from 'node:child_process'
import { access, appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_COMMAND = 'codegraph'
export const DEFAULT_TIMEOUT_MS = 120_000
export const STATUS_TIMEOUT_MS = 20_000
/** 距上次同步超过这么久才再同步一次，避免每次调用都付 2 秒。 */
export const SYNC_TTL_MS = 2 * 60_000
/** 单次工具输出上限（字符），超过就截断并附一行说明。 */
export const MAX_OUTPUT_CHARS = 48_000

export const INDEX_DIR = '.codegraph'

export function indexPath(cwd) {
  return path.join(cwd, INDEX_DIR)
}

export async function hasIndex(cwd) {
  // 只看目录不够：init 中断时会留下一个只有 .gitignore 的空目录，
  // 之后每次调用都会以为「已经建好」而跳过重建。
  try {
    await access(path.join(indexPath(cwd), 'codegraph.db'))
    return true
  } catch {
    return false
  }
}

/** 把任意数值收敛到整数区间；不可解析时用默认值。 */
export function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 183 → "183"，1234 → "1.2k"，2_400_000 → "2.4m"。 */
export function fmtCount(n) {
  if (!Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}m`
  if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(n))
}

/**
 * 跑一次 codegraph。永不抛错：超时、命令缺失、非零退出都折进返回值，
 * 由调用方决定怎么描述，工具层再把它们变成人话。
 */
export function runCli(command, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, signal, env } = {}) {
  const bin = typeof command === 'string' && command.trim() ? command.trim() : DEFAULT_COMMAND
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        signal,
        env: { ...process.env, CODEGRAPH_TELEMETRY: '0', ...(env || {}) },
      },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error?.killed) || error?.code === 'ETIMEDOUT'
        resolve({
          ok: !error,
          code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          timedOut,
          missing: error?.code === 'ENOENT',
        })
      },
    )
  })
}

/** `status --json` 的输出解析；不是 JSON 就返回 null。 */
export function parseStatus(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** 未初始化时 CLI 会在 stdout 打印 "✗ CodeGraph not initialized in …"。 */
export function looksUninitialized(text) {
  return /not initialized/i.test(String(text ?? ''))
}

/** 一句能放进状态条（≤24 字）的摘要。 */
export function stripTextOf(status) {
  if (!status) return '代码图谱 · 未索引'
  if (status.initialized === false) return '代码图谱 · 未索引'
  const nodes = Number(status.nodeCount)
  const files = Number(status.fileCount)
  if (!Number.isFinite(nodes)) return '代码图谱 · 已索引'
  return `代码图谱 ${fmtCount(nodes)} 符号`
}

/** 面板/工具里给人看的索引概览。 */
export function describeStatus(status, cwd) {
  if (!status || status.initialized === false) {
    return `项目 ${cwd} 还没有索引。调用 codegraph_status 或任一 codegraph 工具会自动建立。`
  }
  const lines = [
    `项目：${status.projectPath || cwd}`,
    `索引：${fmtCount(status.nodeCount)} 节点 / ${fmtCount(status.edgeCount)} 边 / ${fmtCount(status.fileCount)} 文件`,
    `语言：${Array.isArray(status.languages) && status.languages.length ? status.languages.join(', ') : '—'}`,
    `索引时间：${status.lastIndexed || '—'}`,
    `版本：${status.version || '—'}`,
  ]
  const pending = status.pendingChanges
  if (pending && (pending.added || pending.modified || pending.removed)) {
    lines.push(`待同步：+${pending.added || 0} ~${pending.modified || 0} -${pending.removed || 0}`)
  }
  return lines.join('\n')
}

/** 截断超长输出，保留开头（explore 的结论在最前面）。 */
export function truncateOutput(text, maxChars = MAX_OUTPUT_CHARS) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  return `${s.slice(0, maxChars)}\n\n…（输出过长，已截断 ${s.length - maxChars} 字符；可缩小 query 或加 maxFiles）`
}

/**
 * 索引建立后把 `.codegraph/` 写进 `.git/info/exclude`，避免污染用户仓库的
 * `git status`。只改本地 exclude，不动 `.gitignore`。
 */
export async function excludeFromGit(cwd) {
  const gitDir = path.join(cwd, '.git')
  try {
    await access(gitDir)
  } catch {
    return false
  }
  const file = path.join(gitDir, 'info', 'exclude')
  try {
    const current = await readFile(file, 'utf8').catch(() => '')
    if (current.split('\n').some((line) => line.trim() === `${INDEX_DIR}/` || line.trim() === INDEX_DIR)) return true
    await appendFile(file, `${current.endsWith('\n') || !current ? '' : '\n'}${INDEX_DIR}/\n`)
    return true
  } catch {
    return false
  }
}


/** 同步日志：记下每次同步是谁触发的，用于解释「索引时间自己走了」。 */
export function syncLogPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'cache', 'dsh-go-codegraph', 'sync.log')
}

export async function appendSyncLog(entry) {
  const file = syncLogPath()
  try {
    await mkdir(path.dirname(file), { recursive: true })
    const info = await stat(file).catch(() => null)
    if (info && info.size > 512 * 1024) await rename(file, `${file}.1`)
    await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
  } catch {
    /* 日志写失败不影响主流程 */
  }
}
