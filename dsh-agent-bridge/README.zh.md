# Agents Anywhere Agent Bridge for DSH

[English](README.md)

同时通过 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）与原生 [Anywhere Agent Protocol](https://github.com/anywhere-labs/anywhere-agent-protocol)（AAP v0.1），让应用、脚本和自动化工具使用 DeepSeek Harness（DSH）的会话、模型与工具。

这是一个 DSH 插件，以 npm 包 `@agents-anywhere/dsh-agent-bridge` 发布。它运行在 DSH 进程里，和 DSH Desktop 使用同一套会话：在外部客户端开始的对话会出现在 DSH Desktop 的侧边栏，DSH 里已有的对话也可以从客户端继续。它复用 DSH 的运行环境和配置，不需要单独的 profile，也不需要登录 Agents Anywhere。DSH Desktop 没有运行时，启动脚本可以自动启动它。

提供四种接入方式：

- **ACP / AAP v0.1 stdio（默认自动识别）**：支持 ACP 或 AAP 的应用和脚本直接运行同一启动脚本（`dsh-acp`），默认以 `--protocol auto` 按首帧自动识别 ACP JSON-RPC 或多路复用 AAP v0.1 NDJSON，也支持显式指定 `--protocol acp` 或 `--protocol aap`。
- **本机 RPC 客户端接口（MeshCall）**：程序通过 `@agents-anywhere/dsh-agent-bridge/client` 连接运行中的 DSH 私有本机 MeshCall 端点，打开 ACP 连接（`openAcpStream()` / `openAcpCall()`）或原生 AAP v0.1 客户端（`openAapClient()`，访问 `aap.v1.Agents` 与 `aap.v1.Sessions`），见[从其他程序连接](#从其他程序连接)。
- **可选的本机 WebSocket 与 HTTP+SSE（AAP v0.1）**：默认关闭（`aapLocalHttp: false`）以最小化本机端口暴露面；在插件配置中开启（`aapLocalHttp: true`，可选 `aapLocalPort`）或设置 `DSH_AGENT_BRIDGE_AAP_HTTP=1` 后，仅绑定 `127.0.0.1`，在端点记录中写入 `wsUrl` 与 `httpUrl`，并强制校验每实例 Bearer 令牌、回环 `Host` 头与非浏览器 `Origin` 头。

## 可以做什么

以下能力通过 ACP 提供。工具卡片、表单、计划和菜单等具体展示与交互取决于客户端的实现。

- 新建 DSH 会话，或打开 DSH 里已有的会话并显示历史；同一个会话可以同时在 DSH Desktop、Agents Anywhere 和多个客户端里使用，任何一边发的消息其他各边都会实时看到。
- 接收流式回复、思考过程和工具调用更新，包括文件差异、命令输出与退出码、读取的文件位置；客户端可以据此展示工具卡片。
- 选择模型、推理强度和权限；新会话在发送第一条消息前可以选择 Agent 模式；会话开始后可以开关计划模式。DSH 提供智能体团队时，模型菜单里的「启用智能体团队协作」也可以随时开关。
- DSH 请求批准操作时，客户端里出现「允许一次 / 拒绝」；Agent 用 `ask_user_question` 提问时，客户端里出现表单，不支持表单的客户端里出现选项列表。在 DSH Desktop 里也可以回答，先回答的生效。客户端打开会话时 DSH 已经在等的审批或提问，也会出现在客户端里。
- 接收 Agent 的待办清单和进度更新，用于展示计划或供脚本处理。
- 输入 `/` 使用 DSH 注册的命令和可直接调用的技能。
- 发送文字、图片（PNG、JPEG、WebP、GIF）、文件链接、客户端附带的选中内容和其他文件（和在 DSH Desktop 里添加的文件一样上传到 DSH）；随时取消正在执行的任务。
- 回复还没结束也可以继续发：和在 DSH Desktop 里回复期间按回车一样，后发的消息在 DSH 队列里等待，前一条结束后各自单独执行一轮。
- 支持插话扩展（`_session/steering`，Codex、Claude 的 ACP Agent 也用它）的客户端，可以在一轮进行中插话：和 DSH Desktop 的插话一样，内容在这一轮的下一步交给模型。没有在执行的一轮时，客户端会改为普通发送。
- 每一轮开始和结束时都会通知客户端，包括 DSH Desktop、其他客户端或子 Agent 的结果开启的轮次，客户端据此知道它们何时结束。
- Agent 把工作交给子 Agent 时，客户端里的这次请求会一直等到子 Agent 都完成、Agent 也回复了它们的结果才结束，和官方的 DSH ACP Agent 一样。
- 在客户端的历史里删除会话：DSH 会把它归档，之后可以在 DSH 里恢复。支持复制会话（fork）的客户端可以在会话的副本上继续，副本在 DSH 里是一个独立的会话。
- 客户端里配置的 MCP 服务器（stdio 和 HTTP）会挂到会话上，工具只属于这个会话，和官方的 DSH ACP Agent 一样；DSH 自己配置的 MCP 服务器在客户端的会话里同样能用。

## 安装

DSH 需要 0.2.2 或 0.2.3 版本线（`>=0.2.2-rc.1 <0.3.0-0 || >=0.2.3-alpha.1 <0.3.0-0`），自动化检查只覆盖 0.2.3-alpha.4。

- **DeepSeek Harness Desktop**：在左侧边栏打开「插件」→「添加插件」，填入包名 `@agents-anywhere/dsh-agent-bridge` 并安装，启用后重启。
- **命令行安装的 DSH**：以 `desktop` profile 为例：

  ```bash
  dsh plugin --profile desktop add @agents-anywhere/dsh-agent-bridge
  ```

DSH 加载插件后，会在本机写入一个启动脚本：

| 系统 | 启动脚本 |
| --- | --- |
| macOS、Linux | `~/.agents-anywhere/dsh-acp/bin/dsh-acp` |
| Windows | `%USERPROFILE%\.agents-anywhere\dsh-acp\bin\dsh-acp.cmd` |

启动脚本使用 DSH 自带的 Node.js 运行环境（DSH Desktop 也是），电脑上不需要另外安装 Node.js。DSH 每次加载插件都会重写它，DSH 升级或移动位置后不用手动修改。

## 原生 AAP v0.1 支持

在 100% 保留 ACP v1 兼容的基础上，插件直接在 DSH 官方 Session Controller 上原生实现 AAP v0.1（`aap.v1.Agents` 与 `aap.v1.Sessions`）：

- **统一快照与有界分页**：每条 `watch` 订阅首帧即返回完整 `Snapshot`，后续按主键整项幂等推送 `*_upsert`，并通过 `get_timeline` 配合 `max_turns` 上界与 `epoch` 连续性校验向上翻页。
- **级联选项与命令目录**：`inspect_context` 与 `set_selections` 暴露 DSH 的 `model`、`reasoning_effort`、`permission`、首轮前 `preset`、`plan_mode` 与 `agent_team` 选项以及斜杠命令和技能。
- **发送幂等与队列控制**：`sessions.send` 按 `client_msg_id` 对重试去重并统一广播单条 `UserItem`，同时返回真实 DSH 队列 ID，支持 `cancel_queued` 与 `promote_queued`（`steer` / `interrupt_and_send`）。
- **状态化交互与多态 Slots**：审批、`ask_user_question` 表单与 `plan_review` 统一投影到 `Snapshot.interactions`，任一在线客户端或 DSH Desktop 均可原子作答；子代理时间线（按需懒加载）、待办清单（`todos`）和计划文档（`plan`）以多态 Slot 暴露，子代理审批自动携带 `slot_id` 冒泡到主会话。
- **退订不中断与宿主路径附件**：取消订阅或断开 stdio / WebSocket / SSE 不会中断运行中的 DSH 轮次（需显式调用 `sessions.interrupt`）；本地图片与文件通过宿主路径引用，帧内零 Base64 膨胀。

## 接入 ACP 或 AAP 客户端

- **ACP 与 AAP stdio 客户端**：将上表中的启动脚本完整路径配置为客户端的 Agent 命令即可（默认按首帧自动识别 ACP / AAP v0.1）；如需显式锁定协议，可传入 `["--protocol", "aap"]` 或 `["--protocol", "acp"]`。

## 管理面板

在「插件 → Agent 接入」详情页的控制面板查看 ACP 与 AAP v0.1 就绪状态、复制 ACP 或 AAP stdio 连接命令、查看可选的本机 WebSocket / HTTP+SSE 端点地址，设置自动启动和等待超时（1–600 秒，默认 90 秒），以及检查、修复启动脚本。复制的诊断信息含本机路径、客户端信息、AAP 传输状态和会话标题，不含端点令牌或对话正文。检查不会启动 App；修复会刷新共享连接脚本，不改变默认应用选择。

连接数和会话数会实时更新，也可以点击「刷新」手动读取；同一会话被多个客户端连接时只计一次。面板目前不列出连接的客户端，复制的诊断信息里有各个客户端和它们的会话。实时更新中断时会显示提示并自动重连，刷新不会覆盖未保存的设置。

支持 ACP 草案 `session/set_title` 的客户端可以通过插件重命名 DSH 会话，保存后的标题会同步给已关联客户端。客户端仅修改本地显示名称时，不会更改 DSH 标题。

设置写入 ACP 目录的 `startup.json`，退出 DSH 后仍生效，同一启动脚本的编辑器共享。显式 `--no-start` 禁止自动启动，`--start-timeout` 覆盖保存的超时。已有实例优先复用；多个编辑器请求启动时串行协调。最近一次启动结果保存在 `last-start.json`。

## 连接与自动启动

客户端连接的是 DSH 进程里的插件。DSH Desktop 没有运行时，启动脚本会按默认应用设置启动 DSH，等插件就绪后再连接。Next/Beta 使用后台启动参数，较早的版本会忽略它并打开窗口。官方应用没有后台启动：在 Windows 上由资源管理器隐藏窗口启动，在 macOS 上会打开窗口。默认最多等 90 秒，可以用 `--start-timeout <秒>` 调整；不想自动启动时加上 `--no-start`。把这些参数填入客户端的启动参数配置中。

启动脚本跟着插件走：退出 DSH 时它会保留，留给下次自动启动；在 DSH 里停用或卸载插件时，它会被删除，客户端随后会提示找不到这个命令。如果另一个正在运行的 DSH 也加载了插件，启动脚本改由那个 DSH 使用，不会删除。

下面几种情况，启动脚本会说明原因并退出：

- 等到超时插件还没有就绪：通常是 DSH 当前的 Profile 没有启用插件，或者 DSH 正在首次设置、恢复或升级；
- 插件是在 DSH 没有运行时被移除的，启动脚本没来得及删除：重新安装插件后，DSH 会重新生成启动脚本；
- DSH 已卸载或移动：打开 DSH 后会重新生成启动脚本。

用 npm 安装的 DSH 命令行和 AppImage 版的 DSH 不会被自动启动，要先打开 DSH。退出 DSH 或卸载插件后，客户端里的连接会断开，重新打开对话即可。

## 排查问题

启动脚本可以直接在终端运行：

```bash
~/.agents-anywhere/dsh-acp/bin/dsh-acp --check
```

`--check` 连接正在运行的 DSH（不会启动 DSH），打印 DSH 版本、插件版本、审批和提问是否已经接通，以及对外声明的 AAP 传输元数据（`protocolVersion`、`services`，以及开启本机 HTTP/WS 时的 `wsUrl`/`httpUrl`）；`--protocol <auto|acp|aap>` 选择 stdio 协议模式（默认 `auto`，按首帧自动识别 ACP / AAP v0.1，也可显式锁定 `acp` 或 `aap`）；`--list` 列出可以连接的 DSH；同时运行多个 DSH 时，优先连接面板选择的默认应用，也可以用 `--instance <实例 ID>` 指定。`--version` 只显示插件版本。设置环境变量 `DSH_ACP_DEBUG=1` 后，连接过程的诊断信息会写到标准错误输出。

插件自身的日志在 DSH 的日志里，以 `agent-bridge` 开头。

## 使用说明与限制

- 新会话在发送第一条消息时才在 DSH 中创建，并归入工作目录对应的工作区；只建立 ACP 连接或请求新会话不会留下空会话。
- 客户端声明的 MCP 服务器在新会话发送第一条消息时、或打开已有会话时启动，客户端关闭会话或断开连接后停止；有服务器没能启动时，这条消息或打开会话的操作会报错并给出服务器名。stdio 服务器的命令必须写绝对路径，在会话的工作目录里运行；不支持已经弃用的 SSE 传输。
- 会话是共享的：客户端连着时，从 DSH Desktop 或其他客户端发给这个会话的消息也能用它声明的 MCP 工具。几个客户端声明同一个服务器（名称和配置都相同）时共用一个连接；一个会话里不能同时有两个同名但配置不同的服务器，后打开会话的客户端会收到错误。和 DSH 配置的服务器重名时，这个会话里用客户端声明的那个。挂上或卸下服务器会改变会话的工具列表，之后的第一轮不能复用之前的缓存。
- 不支持音频输入。客户端能否附带图片，在连接时按 DSH 的默认模型（新会话使用的模型）决定，之后不再变化：默认模型支持图片输入，才告诉客户端可以发图片；在会话里换成别的模型不影响这一点。修改默认模型后，要重新连接客户端。每条消息发送时，再按会话当前的模型检查：当前模型不支持图片输入时，带图片的消息直接报错，DSH 不会创建会话，也收不到这条消息；模型没有声明能接受哪些输入时交给 DSH 决定，和在 DSH Desktop 里一样会接收图片。
- 打开已有会话时只回放最近 1000 条消息，更早的历史请在 DSH 中查看。
- 客户端关闭会话或断开连接时，会取消由它发起、还没结束的任务，并撤回它排队的消息；DSH Desktop 或其他客户端发起的任务不受影响。
- 在客户端里删除会话时，先取消客户端自己在这个会话里的任务；DSH Desktop 或其他客户端还在运行的会话，不能在客户端里删除。
- 客户端的请求在等子 Agent 时，Agent 在这个会话里做的事都算这次请求的，包括回复从 DSH Desktop 发来的消息。在客户端里取消会立即返回，子 Agent 继续运行，和在 DSH Desktop 里点停止一样；关闭客户端也不会停止它们。
- 子 Agent 不会向人请求审批或提问：DSH 派出子 Agent 时把审批策略固定为 `never`，它需要审批的操作会被当场拒绝，在子 Agent 里调用 `ask_user_question` 也会报错，DSH Desktop 里同样看不到。只有会话权限是 `danger-full-access`（或实验性的 `auto`）时子 Agent 才会沿用，所以要在 Agent 派出子 Agent 之前选好权限。
- 回复进行中能不能继续发消息，取决于客户端；插件声明了客户端用来判断这一点的 `promptQueueing` 标记。前面的回复被取消或失败时，客户端排在后面的消息会被撤回，需要重新发送，因为这种情况下 DSH 不会接着处理队列。
- 客户端长时间不读取插件的输出（例如卡住）时，插件会断开这个连接，重新打开对话即可。
- 不支持表单的客户端把单选问题（包括计划评审）显示成选项列表；需要多选或填写文字的问题要到 DSH 中作答，对话里会提示。
- Windows 上的连接方式（命名管道）尚未经过实机验证。

## 数据与安全

- 所有通信只在本机进行，不经过 Agents Anywhere Server，也不需要账号。
- 插件只在当前用户可访问的位置监听：macOS、Linux 上是权限为私有的 Unix 套接字，Windows 上是命名管道。连接还要提供一个随机令牌，令牌保存在只有当前用户能读的文件里，每次 DSH 启动都会重新生成。
- 本机 AAP WebSocket 与 HTTP+SSE 传输默认关闭（`aapLocalHttp: false`）。显式开启后仅绑定 `127.0.0.1`，要求通过 `Authorization: Bearer <token>`（或 `X-AA-Token`）携带同一个每实例随机令牌，强制校验回环 `Host` 头与端口（防御 DNS rebinding），并拒绝携带浏览器 `Origin` 头的请求（防御跨站网页访问与 CSWSH）。
- 启动脚本和客户端接口在发送令牌之前，会先让对方证明自己持有这个令牌；证明不对的端点（例如 DSH 退出后被别的程序占用）会被跳过，令牌和对话内容不会交给它。
- 能运行启动脚本的本机用户，可以像在 DSH Desktop 里一样使用这台电脑上的所有 DSH 会话；这个用户通过客户端接口运行的程序也一样。
- 客户端声明的 stdio MCP 服务器由 DSH 以当前用户的身份启动，和 DSH 自己配置的 MCP 服务器一样不在 DSH 的沙箱里运行。

## 从其他程序连接

其他程序可以不经过启动脚本，直接通过插件的本机 RPC 连接正在运行的 DSH。这层 RPC 是有兼容约定的公开接口。包的 `client` 入口不依赖 DSH 运行时：它负责找到 DSH、核验端点身份证明，并打开 ACP 连接（`openAcpStream()` / `openAcpCall()`）或原生 AAP v0.1 客户端（`openAapClient()`，以及开启本机 HTTP/WS 时的 `openAapWebSocket()` / `openAapHttpSse()`）。

```ts
import { client } from '@agentclientprotocol/sdk'
import { connectDsh } from '@agents-anywhere/dsh-agent-bridge/client'

const dsh = await connectDsh()

// ACP v1
const acp = client({ name: 'my-tool' }).connect(dsh.openAcpStream())

// 在同一 MeshCall 连接上打开原生 AAP v0.1 客户端
const aap = dsh.openAapClient()
const { agents } = await aap.getAgents()
```

此接口连接运行中的 DSH，不会自动启动 Desktop。契约内容、兼容约定和完整的客户端接口见[技术说明](TECHNICAL.zh.md#本机-rpc)。

需要自动启动、但运行不了启动脚本的程序（例如在 Windows 上不经 shell 启动进程、因而运行不了 `.cmd` 的程序），可以读取启动脚本旁边的 `dsh-acp.json`：它写明了启动脚本运行的程序、参数和环境变量，照它直接启动即可，效果和运行启动脚本相同。格式见[技术说明](TECHNICAL.zh.md#端点记录与启动脚本)。

## 开发

源码构建、链接安装、协议说明和测试方式见[技术说明](TECHNICAL.zh.md)。

### 多应用与固定连接

Next、Beta 和官方桌面端共用 ACP 目录，但各自登记应用路径、版本、数据目录和 Profile。插件详情页的「首选项」和「启动配置」由整台机器共用；第一个登记的应用成为默认，之后打开其他应用不会改变选择。默认应用不可用时，优先选择仍可用的 Next/Beta。

连接顺序为默认应用、相同 Profile 目录的其他实例、其余运行实例。只有没有已知 DSH 在运行时才自动启动；应用已启动但插件未就绪时等待，不重复拉起。Next/Beta 使用后台启动参数（旧版仍需升级）。官方应用不传 Next 参数或强制新实例参数；在 Windows 上由资源管理器隐藏窗口启动，在 macOS 上会显示窗口。

固定某个编辑器时，保持 `command` 不变，在 `args` 填入 `["--app", "next"]`、`["--app", "beta"]`、`["--app", "official"]`，或从详情页复制应用 ID 参数。同类应用有多个安装或 Profile 时必须使用 ID。固定目标不会改连其他应用；其他 DSH 正在运行时也不会再开第二个，需要用户先退出或调整选择。

应用列表仅包含曾加载新版 ACP 插件且文件仍存在的登记。旧版插件未登记应用身份时，仍可作为运行实例连接；应先在各应用更新并加载一次插件，再配置默认应用。修复启动脚本不会改变默认选择。启动器原有 CLI 配置按应用保存数据目录和 Profile；无法确定归属的旧配置会要求重新保存，不猜测数据目录。
