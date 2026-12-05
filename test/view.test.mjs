import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPanelView, normalizeQueryResult, panelDataOf } from '../lib/view.js'

test('normalizeQueryResult：从 query --json 提取符号行并去噪', () => {
  const rows = normalizeQueryResult([
    { node: { name: 'buildView', kind: 'function', filePath: 'lib/view.js', startLine: 24 }, score: 99 },
    { node: { name: '  ', kind: 'function' } },
    { name: 'loose', kind: 'class', filePath: 'a.js', startLine: 1 },
    null,
  ])
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], { name: 'buildView', kind: 'function', filePath: 'lib/view.js', startLine: 24, score: 99 })
  assert.equal(rows[1].name, 'loose')
})

test('normalizeQueryResult：最多 30 行', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ node: { name: `f${i}`, kind: 'function' } }))
  assert.equal(normalizeQueryResult(many).length, 30)
  assert.equal(normalizeQueryResult(null).length, 0)
})

test('buildPanelView：有三个指标、搜索表单和空状态提示', () => {
  const view = buildPanelView(
    { q: '', results: [], status: { initialized: true, nodeCount: 6100, fileCount: 362, lastIndexed: '2026-12-05T02:16:59Z' }, error: '' },
    { locale: 'zh-CN' },
  )
  const flat = JSON.stringify(view)
  assert.equal(view.v, 2)
  assert.match(flat, /"type":"form"/)
  assert.match(flat, /"submit":"search"/)
  assert.match(flat, /"bind":"data.q"/)
  assert.match(flat, /6\.1k/)
  assert.match(flat, /搜一个函数名/)
})

test('buildPanelView：有结果时列成可点列表，点了复制源码', () => {
  const view = buildPanelView(
    { q: 'buildView', results: [{ name: 'buildView', kind: 'function', filePath: 'lib/view.js', startLine: 24 }], status: { initialized: true, nodeCount: 1, fileCount: 1 }, error: '' },
    { locale: 'en-US' },
  )
  const flat = JSON.stringify(view)
  assert.match(flat, /"copyNode"/)
  assert.match(flat, /lib\/view\.js:24/)
  assert.match(flat, /Code Graph/)
})

test('buildPanelView：没索引时给一条提示，搜索无结果时说人话', () => {
  const view = buildPanelView({ q: 'nope', results: [], status: { initialized: false }, error: '' }, { locale: 'zh-CN' })
  const flat = JSON.stringify(view)
  assert.match(flat, /还没有索引/)
  assert.match(flat, /没找到和「nope」匹配的符号/)
})

test('panelDataOf：绑定字段是固定形状', () => {
  const data = panelDataOf({ q: 'x', status: { initialized: true, nodeCount: 183, lastIndexed: '2026-12-05T02:08:08.743Z' } })
  assert.equal(data.q, 'x')
  assert.equal(data.summary, '183')
  assert.match(data.updatedAt, /^\d\d-\d\d \d\d:\d\d$/)
})
