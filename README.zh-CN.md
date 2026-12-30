[English](README.md) | **简体中文**

# dsh-codex-sessions

在 DSH Web 界面里管理**本机**的 Codex 会话，并让 DSH Agent 通过工具并行调度多个 Codex 会话。

仓库：<https://github.com/lllszzz/dsh-codex-sessions>

## 功能

| 入口 | 内容 |
|---|---|
| 左侧栏 **Codex 会话** | 会话列表、搜索、状态、分层的对话转录（用户消息 / Codex 回答 / 可折叠执行过程）、实时输出、发送/追问、新建会话、中断、审批、广播 |
| 工具 `codex_session_list` | 列出本机 Codex 会话（完整 thread id、标题、cwd、模型、状态） |
| 工具 `codex_session_read` | 读取会话最近若干轮、实时输出与待审批提示；默认保留所有用户/回答消息，`full=true` 可取完整执行过程 |
| 工具 `codex_session_send` | 向一个或多个会话并发发送消息；`waitMs` 可等待并取回结果 |
| 工具 `codex_session_start` | 在指定目录新建 Codex 会话并发送第一条消息 |
| 工具 `codex_session_wait` | 等待一个或多个会话结束当前轮次并返回最新回复 |
| 工具 `codex_session_interrupt` | 中断会话当前正在运行的轮次 |

审批提示只能由用户在页面的 Approve 卡片中处理，工具不会代替用户批准任何 Codex 操作。

## 安装

需要 DSH Web profile（本插件声明 `engines.dsh: ^0.4.0-rc.2`，Node.js >= 22.19）以及 PATH 上已登录的 `codex` CLI。

### 通过 DSH 导入（推荐）

DSH 的 **Plugins → Add plugin → Install third-party plugin** 原生支持 npm 包、Git 仓库和本地目录。本插件未发布到 npm，直接填 GitHub 仓库地址即可：

1. 打开 DSH 的 **Plugins** 页面。
2. 点击 **Add plugin**（添加插件）→ **Install third-party plugin**。
3. 来源填入：

   ```text
   https://github.com/lllszzz/dsh-codex-sessions
   ```

4. 安装并启用（enabled），然后刷新 DSH 页面；左侧栏会出现 **Codex 会话**。

等价的命令行安装（已在一个全新的隔离 profile 中验证过从 GitHub 拉取、加入 bundle 并生效）：

```bash
dsh plugin --profile web add -w https://github.com/lllszzz/dsh-codex-sessions
```

### 本地开发安装

从仓库克隆后以本地目录方式安装：

```bash
git clone https://github.com/lllszzz/dsh-codex-sessions.git
cd dsh-codex-sessions
dsh plugin --profile web add -w file:"$(pwd)"
```

也可以在 DSH **Plugins → Add plugin** 中选择这个本地目录。安装后刷新页面，左侧栏会出现 **Codex 会话**。

## 使用

### 页面

1. 点击左侧栏 **Codex 会话**。
2. 左侧列表选择会话，右侧查看转录与实时输出：你的消息显示在右侧高亮气泡中，Codex 的最终回答单独高亮显示；思考、命令、文件变更、工具调用和中间进度收在可展开的「执行过程」分组里（有回答时默认折叠，运行中默认展开，点标题可切换）。底部输入框发送新消息（Enter 发送，Shift+Enter 换行；Ctrl/Cmd+Enter 也可发送）。
   如果记录被部分省略，转录顶部会出现「加载完整记录」按钮；点击后会加载最近 100 轮并尽可能显示全部执行过程（上限 5000 项）。
3. 正在运行时可点 **中断**。
4. 勾选两个及以上会话后，右侧进入**并行派发**视图：填写一条指令并发送到所有选中会话；下方显示每个会话的结果与状态。
5. 点 **新建会话**，填写工作目录和第一条消息即可启动新的 Codex 会话。
6. 有 Codex 审批请求时，会话顶部会出现审批卡片：**允许一次**、**本会话内允许**、**拒绝**。这是用户专属操作。

### 让 DSH Agent 并行调度

对 DSH 说，例如：

> 用 Codex 会话并行检查三个模块：先列出会话，分别给 A、B、C 发任务，等待它们完成，再把结果汇总并互相追问。

Agent 会先用 `codex_session_list` 发现会话，用 `codex_session_send` 的 `targets` 并发派发（可带 `waitMs`），再用 `codex_session_read` / `codex_session_wait` 收集结果，并用后续 `codex_session_send` 在会话之间转发结论，实现互相配合。给每个会话的 brief 应自包含；需要共享中间产物时，建议约定同一个文件路径或目录。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖 `codex-sessions` 行的 `config`：

| 键 | 默认 | 说明 |
|---|---|---|
| `codexPath` | `codex` | stdio 回退时使用的 Codex CLI；裸命令名走 PATH（daemon 模式不启动它） |
| `maxSessions` | `100` | 会话列表上限（1–100；Codex 列表单页上限） |
| `readTurns` | `20` | 页面/工具默认读取的最近轮数（1–100） |
| `requestTimeoutMs` | `30000` | 单次 app-server RPC 超时（1s–120s） |
| `defaultCwd` | 启动 DSH 时的工作目录 | 「新建会话」和工作目录解析的默认值 |

## 数据与权限

- Host 端优先连接本机 Codex daemon 的 Unix WebSocket 控制端口（`~/.codex/app-server-control/app-server-control.sock`），这样能直接管理 Codex TUI/其他客户端正在运行的会话；daemon 不可用时才回退为自启 `codex app-server --listen stdio://` 子进程。两种方式都继承当前用户的 `CODEX_HOME` 与 Codex 登录，不读取、不保存、不打印凭据。
- `/codex-sessions/api/*` 路由要求 DSH 登录，并且只允许 `owner` principal；POST 只接受 `application/json`，并校验同源 `Origin`。
- 插件不自动审批、不绕过 Codex 沙箱/权限策略；审批决策只来自用户在页面上的点击。
- 插件只管理本机 Codex 会话；可以新建会话，但不提供删除、归档或修改 Codex 配置，也不连接远端 Codex 主机。

## 已知限制

- 优先通过共享 Codex daemon 访问会话，因此通常可以读取、追加消息/steer 或中断 Codex TUI 正在运行的会话。若 daemon 不在运行、插件回退到自启 `codex app-server`，而目标会话仍被其他 Codex 进程持有写锁，恢复/发送可能返回 busy；此时请改用正在运行的 Codex daemon，或先结束该会话。
- 默认转录最多保留 300 项：**用户消息和 Codex 回答永远保留**；较早的执行过程（思考/命令/工具调用）可能被省略，页面会显示省略提示和「加载完整记录」按钮。全量加载上限为最近 100 轮、最多 5000 项；更早的内容或单条超长输出仍可能被截断，可到 Codex 原会话查看。工具 `codex_session_read` 默认 16k 字符，需要更多请增大 `maxChars`/`turns` 或设置 `full=true`。
- 审批卡片覆盖当前连接收到的 Codex 命令/文件变更/权限审批请求。工具向用户提问、MCP elicitation 等复杂交互会被立即拒绝并以错误结束，不会挂起 Codex 轮次。
- 页面实时性依赖轮询（列表 2.5s、当前会话 1.2s），不是逐 token 推送；流式文本在轮询间隔内更新。
- 待审批提示只在打开「Codex 会话」页面时显示；Agent 工具的结果会提示存在待审批请求，但不会弹出系统级通知。
- 会话列表每次最多显示最新 100 个会话；更早的会话可在 Codex 原客户端中查看。
- 不提供跨历史会话的全文搜索，只按标题、预览、cwd、模型和 id 过滤。

## 开发与验证

```bash
npm run check          # node --check for runtime and test files
npm test               # host harness + manager tests + client tests (no Codex process needed)
npm run test:live      # real local Codex daemon/stdio smoke; creates and deletes scratch threads
```

`tests/client-static.mjs` 使用轻量 React/DOM 模拟环境测试状态与交互逻辑，不等同于浏览器渲染验证；当前环境无法截图或打开鉴权页面，视觉、真实键盘/焦点与桌面标题栏间距仍需在浏览器中确认。

内部接口契约在 [CONTRACT.md](./CONTRACT.md)，协议探测记录在 [notes/PROTOCOL.md](./notes/PROTOCOL.md)。

## 仓库结构

```text
index.js                Host 插件：HTTP 路由、Agent 工具、配置与错误映射
client.js               Web UI：侧边栏入口 + React 面板（无构建步骤）
lib/codex-manager.js    Codex app-server 管理：线程、轮次、实时输出、审批
lib/ws-unix-client.js   无依赖 WebSocket-over-Unix 客户端（连接共享 daemon）
cordis.patch.yml        DSH bundle patch（安装时插入插件行）
locale/                 插件页标题与描述（zh / en）
icon.svg                插件图标
tests/                  离线单测、模拟 UI 测试、真实集成 smoke
notes/                  协议探测、UX 评审与开发记录（历史快照）
CONTRACT.md             内部分层、接口与数据形状契约
```

## License

MIT，见 [LICENSE](./LICENSE)。
