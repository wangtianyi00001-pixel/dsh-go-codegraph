import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply, summarizeImpact } from '../lib/index.js'

/** 一个假的 codegraph 命令，覆盖 init / sync / status / explore / node / impact。 */
async function fakeCli() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cg-cli-'))
  const file = path.join(dir, 'codegraph')
  await writeFile(
    file,
    `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const cwd = args[1] || process.cwd()
if (args[0] === 'init') {
  fs.mkdirSync(path.join(cwd, '.codegraph'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.codegraph', 'codegraph.db'), '')
  console.log('Indexed 2 files')
} else if (args[0] === 'sync') {
  console.log('synced')
} else if (args[0] === 'status') {
  console.log(JSON.stringify({ initialized: true, projectPath: cwd, nodeCount: 42, edgeCount: 99, fileCount: 2, languages: ['javascript'], lastIndexed: '2026-12-05T00:00:00.000Z', version: '1.6.7', pendingChanges: { added: 0, modified: 0, removed: 0 } }))
} else if (args[0] === 'explore') {
  console.log('**Exploration: ' + args[1] + '**\\n\\nFound 2 symbols.')
} else if (args[0] === 'query') {
  console.log(JSON.stringify([{ node: { name: args[1], kind: 'function', filePath: 'lib/a.js', startLine: 3 }, score: 99 }]))
} else if (args[0] === 'node') {
  console.log('**' + args[1] + '** (function)\\n\\n**Location:** lib/a.js:3')
} else if (args[0] === 'impact') {
  console.log(JSON.stringify({ symbol: args[1], depth: 2, targets: [{ name: args[1] }], definitions: [{ affected: [
    { id: 'f1', name: args[1], kind: 'function', filePath: 'lib/a.js', startLine: 3 },
    { id: 'f2', name: 'apply', kind: 'function', filePath: 'lib/b.js', startLine: 9 },
    { id: 'file:test/a.test.mjs', name: 'a.test.mjs', kind: 'file', filePath: 'test/a.test.mjs', startLine: 1 },
  ] }] }))
} else {
  console.log('unknown')
}
`,
  )
  await chmod(file, 0o755)
  return file
}

function makeHost(command) {
  const tools = new Map()
  const stripHandlers = new Map()
  const tapHandlers = new Map()
  const panels = new Map()
  const ctx = {
    get() {
      return undefined
    },
    inject(_deps, cb) {
      cb({
        dshGo: {
          strip(id, fn) {
            stripHandlers.set(id, fn)
          },
          on(id, fn) {
            tapHandlers.set(id, fn)
          },
          panel(id, cfg) {
            panels.set(id, cfg)
          },
          refresh() {},
        },
      })
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }
  apply(ctx, { command })
  return { tools, stripHandlers, tapHandlers, panels }
}

test('注册四个工具，名字与参数形状稳定', async () => {
  const host = makeHost(await fakeCli())
  assert.deepEqual([...host.tools.keys()].sort(), [
    'codegraph_explore',
    'codegraph_impact',
    'codegraph_node',
    'codegraph_status',
  ])
  const explore = host.tools.get('codegraph_explore')
  assert.equal(explore.parameters.required[0], 'query')
  assert.equal(explore.parameters.properties.query.type, 'string')
  assert.ok(explore.description.includes('原始源码'))
  for (const tool of host.tools.values()) {
    assert.equal(tool.output.schema.required[0], 'text')
    const rendered = tool.output.render({}, { text: 'hi' })
    assert.deepEqual(rendered, [{ type: 'text', text: 'hi' }])
  }
})

test('explore：没有索引时先 init，再返回 explore 的 markdown', async () => {
  const cli = await fakeCli()
  const project = await mkdtemp(path.join(tmpdir(), 'cg-proj-'))
  await writeFile(path.join(project, 'a.js'), 'export const a = 1\n')
  const host = makeHost(cli)
  const tool = host.tools.get('codegraph_explore')
  const result = await tool.execute({ query: 'a 是什么', path: project }, { signal: undefined })
  assert.match(result.text, /Exploration: a 是什么/)
  const { existsSync } = await import('node:fs')
  assert.equal(existsSync(path.join(project, '.codegraph')), true)
})

test('status：返回节点/文件/语言概览', async () => {
  const host = makeHost(await fakeCli())
  const result = await host.tools.get('codegraph_status').execute({}, { signal: undefined })
  assert.match(result.text, /42 节点/)
  assert.match(result.text, /2 文件/)
})

test('impact：把 JSON 折成按文件分组的列表，并标出测试文件', async () => {
  const host = makeHost(await fakeCli())
  const result = await host.tools.get('codegraph_impact').execute({ symbol: 'buildView' }, { signal: undefined })
  assert.match(result.text, /影响面：buildView/)
  assert.match(result.text, /lib\/a\.js — buildView:3/)
  assert.match(result.text, /test\/a\.test\.mjs（测试）/)
})

test('node：符号不存在时给一句人话而不是抛错', async () => {
  const host = makeHost(await fakeCli())
  const result = await host.tools.get('codegraph_node').execute({ symbol: 'nope' }, { signal: undefined })
  assert.match(result.text, /nope/)
})

test('dsh-go：注册状态条与点按处理', async () => {
  const host = makeHost(await fakeCli())
  assert.equal(host.stripHandlers.has('cg-strip'), true)
  // 状态条带 panel，点它是打开面板；兜底动作挂在 on('codegraph')
  assert.equal(host.tapHandlers.has('codegraph'), true)
  const emissions = []
  const dispose = host.stripHandlers.get('cg-strip')({}, (payload) => emissions.push(payload))
  await new Promise((resolve) => setTimeout(resolve, 900))
  assert.equal(emissions.length >= 1, true)
  assert.match(emissions[0].text, /代码图谱/)
  dispose()
})

test('summarizeImpact：没有结构化数据时退回原始 JSON', () => {
  const out = summarizeImpact({ symbol: 'x', definitions: [] })
  assert.match(out, /影响面：x/)
})

test('dsh-go：注册面板，视图能画出来，动作可用', async () => {
  const host = makeHost(await fakeCli())
  const panel = host.panels.get('codegraph')
  assert.ok(panel, 'panel codegraph registered')
  const view = panel.view({ sessionId: 's1' }, { locale: 'zh-CN' })
  assert.equal(view.v, 2)
  assert.equal(view.type, 'stack')
  const flat = JSON.stringify(view)
  assert.match(flat, /代码图谱/)
  assert.match(flat, /"submit":"search"/)

  // 搜索走后台，立刻返回 refresh，结果是之后刷新的
  const scope = { sessionId: 's1' }
  const res = await panel.actions.search(scope, { value: { q: 'buildView' } })
  assert.deepEqual(res, { refresh: true })
  await new Promise((resolve) => setTimeout(resolve, 600))
  const after = panel.view(scope, { locale: 'zh-CN' })
  assert.match(JSON.stringify(after), /"copyNode"/)

  // 复制源码走 node 子命令
  const copied = await panel.actions.copyNode(scope, { value: { args: { name: 'buildView' } } })
  assert.match(copied.copy, /buildView/)

  // 面板数据带 q 与 summary
  const emitted = []
  panel.data(scope, (d) => emitted.push(d))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(typeof emitted[0].q, 'string')
  assert.match(emitted[0].summary, /42|—/)
})
