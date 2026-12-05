# 🗺️ dsh-go-codegraph

> **0.1.2** 🧾 同步日志 + 面板即时刷新：动作触发的同步/复制会广播给所有面板订阅者，`索引时间` 点完当场变，不用划开重进。

**给 DSH 装一张本地代码图谱**：让 agent 一次拿到「真实源码 + 调用链 + 改动影响面」，少读几十个文件。

> 🧬 图谱引擎来自 **[codegraph](https://github.com/colbymchenry/codegraph)**（Rust + tree-sitter，20 种语言，本地 SQLite，100% 离线）。
> 🪨 另一条「少读文件」的路子是 **[caveman](https://github.com/JuliusBrussee/caveman)**——把工具输出压短；它和代码图谱不冲突，可以一起用。

## ✨ 它给你什么

**给 agent 四个工具**（模型自己会挑）：

| 🛠️ 工具 | 🎯 用途 |
|---|---|
| `codegraph_explore` | 一次拿到相关符号的真实源码、调用链、影响面 |
| `codegraph_node` | 已知符号名时，看它的源码和谁在调用 |
| `codegraph_impact` | 改一个符号会波及哪些函数/文件/测试 |
| `codegraph_status` | 索引状态：节点/文件数、索引时间、待同步改动 |

**给手机一张脸**：

- 📊 输入框上方一条状态条：`代码图谱 280 符号`（只在数字变化时更新）
- 🔍 点开是面板：索引概览 + 符号搜索，点结果直接把源码复制走
- 🔄 「同步」增量更新，「复制概览」把状态复制出来

## 📦 需要什么

- Node ≥ 22.5
- codegraph 命令行在 `PATH` 上：

```sh
npm i -g @colbymchenry/codegraph
codegraph --version   # 1.6.7
```

Linux（x64 / arm64）、macOS、Windows 都有预编译二进制，手机上也能跑（本项目就是在 arm64 手机上验证的）。

## 🚀 装

```sh
cp -r dsh-go-codegraph "$DSH_HOME/dsh-go/plugins/dsh-go-codegraph"
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/dsh-go-codegraph"
```

装完重启一次引擎（设置 → 引擎 → 重启引擎），状态条与面板才会出现；`lib/` 改动后同样需要重启。

## 🧠 索引是怎么管的

- 🏗️ 第一次调用任一工具：项目里没有 `.codegraph/` 就先 `codegraph init`
- 🔁 之后距上次同步超过 2 分钟会 `codegraph sync`；失败不让工具失败，只在结果末尾注明「基于上次索引」
- 🙈 建完把 `.codegraph/` 写进 `.git/info/exclude`（只改本地，不动 `.gitignore`）
- ✂️ 想排除大目录（比如 `deepinfer/`）：在项目根放 `codegraph.json`：

```json
{ "exclude": ["deepinfer/"] }
```

## 🧾 同步日志

每次同步都会往 `$DSH_HOME/cache/dsh-go-codegraph/sync.log` 追加一行 JSON：

```json
{"at":"2026-12-05T08:00:00.000Z","trigger":"panel:sync","cwd":"/root/workspace","ms":1832,"ok":true}
```

`trigger` 只有四种：`panel:sync`（面板点同步）、`tool:explore|node|impact|status`（工具调用前的 TTL 补同步）、`init`（首次建索引）。
所以「索引时间自己走了」时，看这个文件就能知道是谁触发的。面板上的「同步日志」按钮会复制它的路径。

## ⚙️ 配置

| 🔧 键 | 默认 | 说明 |
|---|---|---|
| `command` | `codegraph` | 可执行文件路径；不在 `PATH` 上时写绝对路径 |
| `autoIndex` | `true` | 关掉后不自动建索引，只提示 |
| `maxOutputChars` | `48000` | 单次工具输出上限，超出截断 |

## ⚠️ 已知限制

- 只读当前会话工作目录对应的项目；monorepo 子包要显式传 `path`
- 同步是「距上次 2 分钟才做一次」，不是实时
- 输出上限 48 KB，超长截断（explore 的结论在最前面）
- 依赖 codegraph 的 CLI；插件只调用它，不内嵌二进制

## 🔗 链接

- 🧬 上游引擎：[colbymchenry/codegraph](https://github.com/colbymchenry/codegraph)
- 🪨 相关项目：[caveman](https://github.com/JuliusBrussee/caveman)

## 📄 License

MIT

> 名字里的 `go` 是为了和 npm 上已有的 `dsh-codegraph`（另一个 MCP 方案）区分开。
