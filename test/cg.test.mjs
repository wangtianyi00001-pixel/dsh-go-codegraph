import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  clampInt,
  describeStatus,
  excludeFromGit,
  fmtCount,
  looksUninitialized,
  parseStatus,
  stripTextOf,
  truncateOutput,
} from '../lib/cg.js'

test('fmtCount：万级缩写成 k，百万级缩写成 m', () => {
  assert.equal(fmtCount(183), '183')
  assert.equal(fmtCount(1234), '1.2k')
  assert.equal(fmtCount(12_000), '12k')
  assert.equal(fmtCount(2_400_000), '2.4m')
  assert.equal(fmtCount(Number.NaN), '—')
})

test('clampInt：越界与非法值都收敛', () => {
  assert.equal(clampInt(6, 1, 20, 3), 6)
  assert.equal(clampInt(0, 1, 20, 3), 1)
  assert.equal(clampInt(99, 1, 20, 3), 20)
  assert.equal(clampInt('x', 1, 20, 3), 3)
  assert.equal(clampInt(undefined, 1, 20, 3), 3)
})

test('parseStatus：只认 JSON 对象', () => {
  assert.deepEqual(parseStatus('{"initialized":true,"nodeCount":9}'), { initialized: true, nodeCount: 9 })
  assert.equal(parseStatus('✗ CodeGraph not initialized'), null)
  assert.equal(parseStatus(''), null)
  assert.equal(parseStatus('[]'), null)
})

test('stripTextOf：状态条文案不超过 24 字，未索引时给出可读提示', () => {
  const text = stripTextOf({ initialized: true, nodeCount: 183, fileCount: 13 })
  assert.equal(text, '代码图谱 183 符号')
  assert.ok(text.length <= 24)
  assert.equal(stripTextOf(null), '代码图谱 · 未索引')
  assert.equal(stripTextOf({ initialized: false }), '代码图谱 · 未索引')
  assert.equal(stripTextOf({ initialized: true }), '代码图谱 · 已索引')
})

test('describeStatus：概览包含节点数、语言与待同步改动', () => {
  const out = describeStatus(
    {
      initialized: true,
      projectPath: '/p',
      nodeCount: 183,
      edgeCount: 561,
      fileCount: 13,
      languages: ['javascript', 'yaml'],
      lastIndexed: '2026-12-05T02:08:08.743Z',
      version: '1.6.7',
      pendingChanges: { added: 1, modified: 2, removed: 0 },
    },
    '/p',
  )
  assert.match(out, /183 节点 \/ 561 边 \/ 13 文件/)
  assert.match(out, /javascript, yaml/)
  assert.match(out, /待同步：\+1 ~2 -0/)
})

test('looksUninitialized：识别 CLI 的未初始化提示', () => {
  assert.equal(looksUninitialized('✗ CodeGraph not initialized in /tmp/x'), true)
  assert.equal(looksUninitialized('**buildView** (function)'), false)
})

test('truncateOutput：超长才截断，并说明截掉了多少', () => {
  assert.equal(truncateOutput('abc', 10), 'abc')
  const cut = truncateOutput('x'.repeat(40), 10)
  assert.ok(cut.startsWith('x'.repeat(10)))
  assert.match(cut, /已截断 30 字符/)
})

test('excludeFromGit：只写 .git/info/exclude，且重复调用不重复写', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cg-git-'))
  await mkdir(path.join(dir, '.git', 'info'), { recursive: true })
  assert.equal(await excludeFromGit(dir), true)
  assert.equal(await excludeFromGit(dir), true)
  const exclude = await readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8')
  assert.equal(exclude.split('\n').filter((line) => line.trim() === '.codegraph/').length, 1)
})

test('excludeFromGit：不是 git 仓库就什么都不做', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cg-plain-'))
  await writeFile(path.join(dir, 'a.js'), 'export const a = 1\n')
  assert.equal(await excludeFromGit(dir), false)
})

test('同步日志：记录触发来源，路径走 DSH_HOME', async () => {
  const os = await import('node:os')
  const { mkdtemp, readFile } = await import('node:fs/promises')
  const path = await import('node:path')
  const home = await mkdtemp(path.join(os.tmpdir(), 'cg-log-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { appendSyncLog, syncLogPath } = await import('../lib/cg.js')
    await appendSyncLog({ trigger: 'panel:sync', cwd: '/x', ms: 12, ok: true })
    await appendSyncLog({ trigger: 'tool:explore', cwd: '/x', ms: 8, ok: false, reason: 'boom' })
    const lines = (await readFile(syncLogPath(), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0])
    assert.equal(first.trigger, 'panel:sync')
    assert.equal(first.ok, true)
    assert.ok(first.at)
    assert.match(syncLogPath(), /cache\/dsh-go-codegraph\/sync\.log$/)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})
