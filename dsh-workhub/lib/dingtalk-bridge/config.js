import Schema from '@deepseek-ai/schemastery'

/**
 * WorkHub 内的钉钉连接配置（在 DSH 设置面板 → 插件 → WorkHub 中可视化编辑）。
 * WorkHub 消息中心的「自动回复」开关会实时覆盖 autoReply 并持久化到 state.json。
 */
export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(true)
    .description('启用钉钉消息自动化：开启后会挂载 dws 事件监听并实时接收消息。'),

  dwsPath: Schema.string()
    .default('dws')
    .description('dws CLI 路径。默认使用 PATH 中的 dws，也可填绝对路径（如 E:\\app\\node\\dws.cmd）。'),

  dwsRegistry: Schema.string()
    .default('https://registry.npmjs.org/')
    .description('安装 dws 时使用的 npm 源（只在点击「安装 dws」时生效，可用国内镜像加速）。'),

  profiles: Schema.array(Schema.string())
    .default([])
    .description('要监听的组织 profile（形如 corpId:userId）。留空表示自动监听当前登录的组织。'),

  listenDirect: Schema.boolean()
    .default(true)
    .description('接收私信（单聊）消息。'),

  listenGroupAt: Schema.boolean()
    .default(true)
    .description('接收群聊中 @ 我的消息。'),

  listenGroupAll: Schema.boolean()
    .default(false)
    .description('接收群聊 @全体成员通知。为识别 @all 会订阅全部群消息，但仅保存、弹窗和处理明确包含 @all 标记的消息。 / Receive group @all notices. Detection subscribes to all group messages locally, but only clear @all messages are stored, shown, or processed.'),

  autoReply: Schema.boolean()
    .default(false)
    .description('「自动回复」开关的初始状态。页面顶部开关可实时切换，切换后立即持久化。'),

  allowUnverifiedAutoReply: Schema.boolean()
    .default(false)
    .description('仅在用户明确授权后启用：允许已批准模型依据有效知识证据生成的高置信回复发送给未核验/组织外收件人。仍受知识证据、置信度、人工判断、消息来源和发件人拦截约束。 / Explicit authorization only: allow high-confidence, evidence-grounded replies from the approved model to reach unverified/external recipients. Evidence, confidence, human-review, source, and sender gates still apply.'),

  autoSuggest: Schema.boolean()
    .default(true)
    .description('收到消息后自动调用模型生成建议回复（关闭后需手动点「生成建议」）。'),

  acknowledgementReplies: Schema.boolean()
    .default(true)
    .description('在文档检索前识别明确的确认、收悉、理解场景，并仅建议固定短句；不适用于事实问题或模糊场景。 / Detect clear acknowledgement, receipt, and understanding scenarios before document retrieval; use fixed short replies only, never for factual questions or ambiguity.'),

  autoAckCompletion: Schema.boolean()
    .default(false)
    .description('对群 @ 中明确完成/授权确认或文件评审通知按固定规则回复「收到」；默认要求组织成员核验，只有 allowUnverifiedAutoReply 明确授权后才允许发给未核验对象。此项不启用一般模型自动回复。 / Deterministically reply “收到” to clear group @ completion, approval, or document-review notices. Recipient verification is required by default; unverified recipients are allowed only when allowUnverifiedAutoReply is explicitly authorized. This does not enable general model auto-reply.'),

  minConfidence: Schema.number()
    .min(0)
    .max(1)
    .default(0.72)
    .description('自动回复的置信度阈值。模型自评低于该值、或认为需要人工判断时，改为弹框等待确认。'),

  contextMessages: Schema.number()
    .min(1)
    .max(20)
    .default(5)
    .description(
      '【已合并到 windowMessages】喂给模型的同来源历史条数。现在始终等于滑动窗口大小（窗口多大就喂多少条），填这个值不会生效，保留仅为兼容旧配置。要调上下文长度请改 windowMessages 或用收件箱顶部的「上下文窗口」下拉框。',
    ),

  windowMessages: Schema.number()
    .min(2)
    .max(20)
    .default(5)
    .description(
      '每个消息来源（私信按发送人、群 @ 按群）各自维护的滑动窗口长度，同时也是喂给模型的上下文条数。窗口只保留最近 N 条消息（含我的回复），新消息进来自动挤掉最早一条；AI 生成建议时只看本来源窗口里的内容，避免不同来源串味、也避免上下文过长。默认 5 条，范围 2–20。',
    ),

  remoteContext: Schema.boolean()
    .default(true)
    .description('生成建议回复前，先从钉钉拉取该会话最新消息作为上下文（更完整的对话历史）。关闭则只用 WorkHub 本地收到的消息。'),

  remoteContextLimit: Schema.number()
    .min(0)
    .max(30)
    .default(10)
    .description('从钉钉拉取的历史消息条数（默认 10 条最新消息）。0 表示不拉取。'),

  imageRecognition: Schema.boolean()
    .default(true)
    .description('识别消息里的图片：自动下载图片，并在模型支持视觉时一并交给模型分析（需模型本身支持图片输入）。'),

  imageMax: Schema.number()
    .min(1)
    .max(4)
    .default(2)
    .description('单条消息最多下载并分析几张图片。'),

  replyPrefix: Schema.string()
    .default('')
    .description('自动回复正文前缀，例如「[AI] 」。留空表示不加。'),

  groupReplyAt: Schema.boolean()
    .default(true)
    .description(
      '群 @ 消息回复时，先在正文里 @ 回发送人，保证「谁 @ 我，我就 @ 谁」。关闭后群回复只引用发送人的话、不再 @ 他。',
    ),

  multiSend: Schema.boolean()
    .default(true)
    .description(
      '允许一次回复拆成多条消息依次发出（例如对方说「给我发 10 条消息试试」）。关闭后永远只发一条，多条内容会用换行合成一条。',
    ),

  multiSendMax: Schema.number()
    .min(1)
    .max(10)
    .default(5)
    .description('一次最多连续发几条消息（1–10，默认 5）。模型最多拆这么多条，人工输入按换行拆分也受此限制。'),

  multiSendDelayMs: Schema.number()
    .min(100)
    .max(5000)
    .default(600)
    .description('连续发送多条消息时，两条之间的间隔毫秒数（100–5000，默认 600）。间隔太小容易被钉钉限频。'),

  notifyModal: Schema.boolean()
    .default(true)
    .description('在 DSH 屏幕中央弹出 @我、私信与 @all 新消息正文，并展示建议或发送结果。 / Show the full content, suggestion, and send result for @me, direct, and @all messages in a centered DSH popup.'),

  maxInbox: Schema.number()
    .min(20)
    .max(500)
    .default(120)
    .description('页面最多保留的消息条数，超出后丢弃最旧的记录。'),

  suggestProvider: Schema.string()
    .default('')
    .description('兼容旧配置字段；WorkHub 实际 provider 固定为 github-copilot。'),

  suggestModel: Schema.string()
    .default('')
    .description('兼容旧配置字段；WorkHub 实际模型固定为 gpt-6-luna。'),

  suggestReasoningEffort: Schema.string()
    .default('')
    .description('推理强度（可选：low / medium / high）。留空使用模型默认值。'),

  suggestTimeoutMs: Schema.number()
    .min(5000)
    .max(180000)
    .default(30000)
    .description('单次生成建议回复的超时时间（毫秒）。'),

  knowledgeEnabled: Schema.boolean()
    .default(false)
    .description('启用文档模式 / Enable document-backed replies.'),

  knowledgeAutoReplyCorpId: Schema.string()
    .default('')
    .description('内部自动回复的钉钉组织 ID。设置后仅允许核验通过的员工私聊与内部群 @，取代会话名单 / DingTalk organization ID; when set, verified employee DMs and internal group mentions replace the conversation list.'),

  knowledgeAutoReplyConversations: Schema.array(Schema.string())
    .default([])
    .description('允许自动发送文档答复的会话键（从消息卡片复制；留空只生成草稿） / Allowed conversation keys for automatic document replies (copy from a message; empty is draft-only).'),

  knowledgeRoot: Schema.string()
    .default('/home/fate/code/FateDocs')
    .description('知识库绝对路径 / Absolute knowledge base path.'),

  knowledgeWholeLibrary: Schema.boolean()
    .default(false)
    .description('索引知识库整个文档树，且所有建议必须先检索文档 / Index the entire document tree and require retrieval for all generated replies.'),

  knowledgeQaSynthesis: Schema.boolean()
    .default(false)
    .description('证据充分且无完整原文时，先写入所属项目的钉钉QA，再生成可发送答复 / Save grounded synthesized Q&A under its project before making it sendable.'),

  knowledgeDirectories: Schema.array(Schema.string())
    .default([])
    .description('允许检索的相对子目录（留空不读取） / Allowed relative subdirectories (empty reads nothing).'),

  knowledgeApprovedModel: Schema.string()
    .default('')
    .description('显式授权接收文档片段的 provider/model；留空不传输 / Authorize this exact provider/model to receive excerpts; empty sends nothing.'),

  dryRun: Schema.boolean()
    .default(false)
    .description('演练模式：只预览将要发送的内容（dws --dry-run），不会真正把消息发到钉钉。用于联调与演示。'),

  loginMode: Schema.string()
    .default('loopback')
    .description(
      '钉钉授权方式。loopback（默认）= 本机浏览器授权，点开授权页扫码即可，不需要输入任何授权码；device = 设备流，显示二维码 + 授权码，适合无浏览器的远程环境。',
    ),

  loginReset: Schema.boolean()
    .default(true)
    .description(
      '每次授权前先退出已登录的组织（dws auth logout），只保留本次新授权的组织，避免重复授权累积出多个被监听的组织。设为 false 则保留已有登录、只追加新组织。',
    ),
})
