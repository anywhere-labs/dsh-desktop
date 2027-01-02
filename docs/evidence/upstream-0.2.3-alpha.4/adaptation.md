# DSH 0.2.3-alpha.4 桌面适配

Beta 2.0.24-beta.4 和 Next 2.0.25-next 使用上游提交 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`（`dsh-v0.2.3-alpha.4`）生成的 436 个运行时包。Stable 继续使用 0.2.1-rc.3。三个通道共同升级到 dshmarket 1.86.1。Agents Anywhere 桥接包从官方 main 的 `9f0d47637583fcac817ad8bddd37ca16b53e6d2a` 重建。[上游发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)

## 按 release 逐条对照

以下按官方发布说明的顺序列出全部 62 项。「直接采用」指该条行为由固定版本的官方包提供。同一个包里为其他桌面功能保留的补丁，另计入末尾的补丁清单。

### 新增功能（2 项）

| # | 上游条目 | 我们的适配 |
| --- | --- | --- |
| 1 | 新增 Environment 插件（实验性），可通过 SSH 让工具在远端主机上遵循沙箱策略运行 | **接入官方包、加入「Beta 插件」分组并补齐 Electron 跨端互通与远端目录浏览体验**。Beta 和 Next 随应用提供 `@deepseek-ai/dsh-client-ui-environment`，在 `src/upstream-family-labels.ts` 声明 `OFFICIAL_ENVIRONMENT_BUNDLE` 并加入 `BETA_PLUGIN_BUNDLES`（顺序为 OAR 子智能体、环境、IM 机器人、侧边会话，共 4 项）。在 `dsh-client-ui-plugin-manager` 补丁中放行被桌面 `plugins.group` 声明的 bundle 跳过上游 `HIDDEN_BUNDLES` 过滤（不进入官方扩展/更多列表），主列表「Beta 插件」默认直接展示最多 4 张卡片（超过 4 项才显示「更多 >」），卡片直接复用官方 `PackageCard` 样式（保留官方多语言标题「环境」/「Environment」、实验标签、开关和详情页）。另外针对实测问题补充 3 项最小补丁：<br>1. `patches/dsh-environment@0.2.3-alpha.4.patch`：Electron 44 内置 Chromium V8 15.2 的 `v8.serialize()` 输出格式版本 16（`[0xFF, 0x10]`），而远端独立 Node 24/26 最高仅反序列化版本 15；仅在宿主侧 `lib/index.js` 将版本头 `16 -> 15`（不改动 `lib/daemon.js`，保持与官方 CLI 远端缓存哈希一致），并由 `scripts/environment-electron-v8-compat.test.mjs` 做真实 Electron ↔ 独立 Node 端到端回归测试。<br>2. `patches/dsh-client-ui-environment@0.2.3-alpha.4.patch`：首次打开远端环境目录框时（以及已选远端目录失效时），若本机 `startDirectory` 在远端不存在（`environmentOption/not-a-directory`），自动回退到远端 `capabilities.cwd` 默认主目录而不再先弹空白报错；显式输入不存在的路径或远端不可达仍如实报错。<br>3. `patches/dsh-client-ui-directory-picker-browse@0.2.3-alpha.4.patch`：优化目录框路径搜索——即使初始视图为空输入 `/wo` 也会触发父目录自动扫描（防抖缩至 150 ms）；支持前缀优先 + 子串匹配与无斜杠的当前目录筛选；支持 `Tab` 补全最佳匹配目录、`Enter` 命中唯一匹配直接进入（输入过快尚未扫描完时回退列父目录并过滤展示），由 `scripts/directory-browser-search-compat.test.mjs` 回归覆盖。 |
| 2 | 新增会话续跑插件（实验性），可在重启后自动或显式确认被中断需要继续的会话 | **接入官方包**。Beta 和 Next 随应用提供 `@deepseek-ai/dsh-session-auto-resume`，默认关闭，可在「插件 → 实验性插件 → 更多」中开启。 |

### 体验优化（12 项）

| # | 上游条目 | 我们的适配 |
| --- | --- | --- |
| 1 | 工作区菜单新增「归档所有会话」 | 直接采用官方工作区菜单实现。 |
| 2 | 改善多会话、多重试、多历史图片时的启动与会话加载速度，以及插件页加载速度 | **直接采用，迁移插件页补丁与测试**。同步适配上游 `PluginManagerPage` 的 `useCallback` 回调记忆化：`dsh-client-ui-plugin-manager` 补丁在 `openPackage` / `backFromPackage` 的依赖列表中加入 `openGroup`、更新 `EnableSwitch` 的 `onSetEnabled: setEnabled` 锚点，并同步更新 `plugin-detail-navigation.spec.ts` 的 `useCallback`/`useMemo` stub 与回调签名。同时适配 `readPluginInventory(ctx, metaOf)` 新增的必填 `metaOf` 参数（`src/host/official-diagnostics.ts` 传入 `() => undefined` 以保持零元数据读取开销）。 |
| 3 | 改善右侧栏标签切换、会话面板开合与输入区调整流畅度 | 直接采用官方前端性能优化。 |
| 4 | IM QQ 机器人适配器支持合并转发及附件解析，并改进媒体消息发送与拒发提示 | **随应用内置直接采用**。Beta 和 Next 随应用内置 `@deepseek-ai/dsh-im-bundle@0.2.3-alpha.4`（默认关闭，可在「Beta 插件」中一键开启），自动携带更新后的 QQ 适配器。 |
| 5 | IM 添加 Telegram 适配器 | **完整接入官方机器人管理流程（Host 平台注册 + 原生界面补丁）**。<br>1. **随应用内置 IM 与 Telegram 套件**：将 `@deepseek-ai/dsh-im-bundle` 从按需安装迁入 `optionalBundles`，并与 `@deepseek-ai/dsh-im-telegram-store@0.2.3-alpha.4`、`@deepseek-ai/cordis-plugin-im-adapter-telegram@4.0.1-alpha.3` 一同打包（避免 Profile 本地安装导致的 `@deepseek-ai/cordis-plugin-im-core` 双实例 `Symbol`/`instanceof` 失效，同时使 `dsh-client-ui-im-connector` 补丁生效）；旧 Profile 若曾按需安装过 `@deepseek-ai/dsh-im-bundle`，`src/profiles.ts` 启动时自动离线移除冗余副本并保留用户启用状态。<br>2. **Host 侧平台桥接**：新增 `src/host/im-telegram.ts`（在 `cordis.patch.yml` 声明 `desktop-im-telegram` 并加入 `isolate: { http: im }` 隔离域）。IM 组合包关闭时无静态 `inject` 依赖（`pending: 0`）；启用且上游尚未内置 `telegram` 平台时自动挂载 `dsh-im-telegram-store` 并通过 `imConnector.registerPlatform('telegram', ...)` 注册平台——强制 `appId` 为纯数字 Bot ID（防完整 Token 写入明文配置）、将 MTProto `apiHash`/`apiId` 加密缓存于 `ctx.credentials` 以支持单独轮换 Bot Token，并通过 `im-http` 调用 Telegram `getMe` 执行就绪检查（上游未来自带 `telegram` 平台时自动让位）。<br>3. **原生机器人界面补丁**：新增 `patches/dsh-client-ui-im-connector@0.2.3-alpha.4.patch`（Telegram 品牌图标、8 语言文案、`AddBotDialog` 跳过扫码直接填写 Bot Token / MTProto API ID / API Hash 与可选允许用户 ID、`EditBotDialog` 编辑 API ID 与允许用户 ID、`SecretDialog` 轮换 Bot Token 并校验所属 Bot ID / 可选更新 API Hash）与 `patches/dsh-im-bundle@0.2.3-alpha.4.patch`（8 语言卡片简介同步说明支持 Telegram）。*注：上游 `cordis-plugin-im-adapter-telegram` 当前通过 MTProto 直连 TCP，暂未提供代理配置项。* |
| 6 | IM 添加机器人管理，可扫码创建或绑定飞书 / Lark、QQ 机器人 | **全面对齐并复用官方管理界面，移除桌面自建面板**。官方 `dsh-im-bundle` 在 `0.2.3-alpha.4` 移除了静态 `im-feishu` / `im-qq` 行，改为动态 `im-connector` + `@deepseek-ai/dsh-client-ui-im-connector`（侧栏 `im-bots` 页面、扫码创建/绑定、访问规则、每机器人独立 dispatcher 会话、就绪检查、轮换密钥，以及占用了 `plugins.bundle.config` 槽位 `@deepseek-ai/dsh-im-bundle` 的 `BundleSummary`）。为此：<br>1. 删除桌面自建 IM 管理 UI、配置读写路由与旧凭据门控（`src/client/im-settings.tsx`、`src/im-settings.ts`、`src/im-options.ts`、`src/im-credentials.ts`、`src/host/im-settings.ts` 的 HTTP 路由、`src/profiles.ts` 的 `im-feishu`/`im-qq` 门控、`.dshIm*` 样式），避免与官方 `plugins.bundle.config` 槽位冲突。<br>2. 将 `@deepseek-ai/dsh-im-bundle` 随应用内置为可选组合包并保留在「Beta 插件」分组中（带官方「实验性」标签与官方 8 语言元数据/`icon.svg`），同时在官方「机器人」页直接补齐 Telegram 机器人的创建、编辑、密钥轮换与就绪检查。<br>3. 仅将 `<p>` 包裹斜杠命令的兼容回退（`parseImCommand` / `installImCommandFallback`）抽离至精简的 `src/host/im-command-fallback.ts` 保留，以继续弥补上游 `im` `parseCommand` 未解包 QQ/Lark 段落包裹命令的问题。 |
| 7 | 改进工作步骤中的 PTC 工具展示 | 直接采用官方工作步骤与折叠摘要视图。 |
| 8 | 优化桌面端 Office 原生预览纹理同步开销 | **重建共享纹理原生模块与桥接代码**。Beta 和 Next 构建时从 `0.2.3-alpha.4` 上游源码重新编译 `shared-texture`（包含新增的 `import-cache.ts` 及更新后的 `presenter.ts` / `transfer.ts` / `ingress*.cc`），`#desktop-textures/{main,preload,host}` 公共接口保持兼容。 |
| 9 | DeepSeek 账号和 DeepSeek API 的模型选择器不再列出 Off 推理等级 | 直接采用官方模型目录与选择器实现。 |
| 10 | 回复消息中指向目录的 Markdown 链接会在侧栏打开目录 | 直接采用官方 Markdown 链接与侧栏目录跳转实现。 |
| 11 | 会话面板收起时在胶囊处显示正在进行的工作 | 直接采用官方会话面板胶囊视图。 |
| 12 | 优化 Forge 文件增删与评审页状态栏视觉布局 | 直接采用官方 Forge 视图样式。 |

### 问题修复（26 项）

| # | 上游条目 | 我们的适配 |
| --- | --- | --- |
| 1 | DeepSeek Messages 收到无效工具参数时改为重试请求 | 直接采用官方模型适配层修复。 |
| 2 | 修复窄屏侧栏抽屉完全打开后插件浮层被截断 | 直接采用官方布局与弹层修复。 |
| 3 | 修复错误诊断遗漏嵌套错误堆栈并标记无堆栈错误 | 直接采用官方诊断格式化修复。 |
| 4 | 修复 `$` 金额误排公式与未闭合 `$$` 破坏后续正文 | 直接采用官方 Markdown 数学公式解析修复。 |
| 5 | 修复 Web 客户端弱网断线后停在重连状态 | 直接采用官方客户端重连修复。 |
| 6 | 改善 LiveShare 读者打开分享的速度 | 直接采用官方 LiveShare 优化；桌面仅保留默认可见补丁。 |
| 7 | 修复展开插件安装详情后「立即启用」按钮被挤出可视区域 | 直接采用官方 `InstallDialog` 布局修复。 |
| 8 | 修复移动端侧栏终端部分中文输入法空格与标点未送达 | 直接采用官方终端输入修复（局域网移动浏览器访问受益）。 |
| 9 | 修复 PTC 未处理异步异常导致进程退出、保留变量丢失 | 直接采用官方 PTC worker 异常隔离修复。 |
| 10 | 恢复/派生会话或持久 PTC 环境失效时先重建变量与句柄 | 直接采用官方 PTC 状态恢复机制。 |
| 11 | 修复导入对话续聊后轨迹页与时间条排序错乱 | 直接采用官方轨迹与时间条排序修复。 |
| 12 | 修复 Web 提问卡片提交带「推荐」后缀选项时写入后缀 | 直接采用官方提问卡片提交修复。 |
| 13 | 修复 macOS 桌面版非激活窗口首次点击只激活不执行操作 | **同步上游桌面主进程配置**。在 `dsh-plugin-desktop-beta/src/main.ts` 和 `dsh-desktop-next/src/main.ts` 的 macOS `BrowserWindow` 选项中新增 `acceptFirstMouse: true`。 |
| 14 | 修复无消息文本的工具取消原因显示 `[object Object]` | 直接采用官方错误消息修复（报告 `tool call aborted`）。 |
| 15 | 改进 Forge 窄侧栏与桌面端布局、PR 状态/创建确认与过期讨论 | 直接采用官方 Forge 客户端实现。 |
| 16 | 修复 pi-ai 路由将网关转发的上游错误误判为不可重试 | 直接采用官方 `dsh-llm-pi-ai` 修复。 |
| 17 | 修复本地子智能体失败或被停止时父智能体缺少具体原因 | 直接采用官方子智能体结算通知修复。 |
| 18 | 改进自定义 MCP 服务器界面（增删入口与完整测试结果） | 直接采用官方连接器界面。 |
| 19 | 持久 PTC 程序在会话工作区变化后重建环境、不沿用旧权限 | 直接采用官方 PTC 工作区变更处理。 |
| 20 | 修复 LiveShare 观看者页面无法显示本地 Markdown 图片 | 直接采用官方 LiveShare 图片代理修复。 |
| 21 | 修复对话运行时状态行随回复一起被选中复制 | 直接采用官方回复样式与选区修复。 |
| 22 | 修正 pi-ai 模型关闭思考的推理档位 | 直接采用官方 pi-ai 推理配置修复。 |
| 23 | 修复输入框引用旁换行发送后消失与多组引用粘连 | 直接采用官方输入框草稿序列化修复（保留 `dsh-client-ui-conversation` 非字符串草稿容错补丁）。 |
| 24 | 修复选中助手消息最后一段时无法引用 | 直接采用官方选区引用修复。 |
| 25 | 修复局域网 HTTP 访问时右键复制链接/路径提示失败 | 直接采用官方剪贴板回退修复。 |
| 26 | 修复 HTTP 流式请求在 GET/HEAD 时仍附带 body 导致失败 | 直接采用官方 HTTP 客户端修复。 |

### 其他变更（22 项）

| # | 上游条目 | 我们的适配 |
| --- | --- | --- |
| 1 | 拆分 `dsh-session` 至 `SessionStore` / `SessionData`，弃用 `Session.create` 等接口 | **同步依赖与测试代码**。在 Beta、Next、`dsh-agent-bridge` 中新增 `@deepseek-ai/dsh-session-store`、`@deepseek-ai/dsh-session-data`、`@deepseek-ai/dsh-session-data-persisted` 依赖；迁移 Beta/Next 的 `computer-use-command.spec.ts`、`file-drag-resource.spec.ts`、`official-computer-use.spec.ts` 至 `SessionStore` + `ArraySessionData` + `prepare/enter/announce`；在 `dsh-agent-bridge/tests/fixtures/host.ts` 中改用 `SessionStore` 并挂载 `PersistedSessionDataService`。 |
| 2 | 调整 React 模块加载方式，支持替换注入实现 | **接入官方包**。Beta 和 Next 新增 `@deepseek-ai/dsh-client-ui-react` 依赖，由官方 Web 入口按上游默认加载。 |
| 3 | 构建支持 TypeScript 6 / TypeScript 7 / tsrs 切换，默认保持 TypeScript 6 | 上游构建系统变更；本仓库与上游构建均继续使用 TypeScript 6。 |
| 4 | 升级 pi-ai 至 1.8.0（Gemini `xhigh`、目录与请求默认值更新） | **升级补丁与根解析**。同步上游 `patches/@earendil-works__pi-ai@1.8.0.patch` 至 `patches/pi-ai@1.8.0.patch`，删除旧 `pi-ai@1.3.0.patch`；更新根 `package.json` `resolutions` 为 `@earendil-works/pi-ai@1.8.0` 与 `@earendil-works/pi-coding-agent@^1.8.0`。`pi-ai-streaming-compat.test.mjs` 验证通过。 |
| 5 | 官方桌面版新增远程配置获取与持久缓存 | 属于上游 `@deepseek-ai/dsh-desktop-host` 私有行；本产品使用自有的桌面偏好与发布通道架构，暂不挂载上游远程配置行。 |
| 6 | 会话日志不再随模型请求发往未经明确允许的第三方网关 | 直接采用官方请求头/日志策略。 |
| 7 | 调整会话日志上报格式和属性（默认每批合并为一条记录） | 直接采用官方遥测上报实现（Desktop 默认仍禁用上游产品遥测行）。 |
| 8 | 调整 Cordis 服务访问错误的生成方式 | 随 `@deepseek-ai/cordis` `4.2.0-alpha.3`、`cosmokit` `1.10.0-alpha.3`、`schemastery` `3.20.0-alpha.3` 升级交付；已检查全仓无依赖旧错误栈结构的代码。 |
| 9 | 调整 Cordis `ctx.emit()` 事件分发（全部执行后抛 `AggregateError`，异步拒绝记日志） | 随 Cordis `4.2.0-alpha.3` 升级，全部桌面、社区市场、Tokens Anywhere、Agent Bridge 单元测试与 Host 冒烟验证通过。 |
| 10 | 调整 HMR 机制：仅从已求值的模块读取插件 | 直接采用官方 HMR 实现。 |
| 11 | 添加 `dsh-upgrade-plugin` 技能 | 随 `@deepseek-ai/dsh-agent-preset` 打包并在 `asarUnpack` 中解压，直接可用。 |
| 12 | 侧边会话（实验性）支持从主会话进度派生、面板重开并移除嵌套 | **按需安装 + 桌面右侧栏「开始」入口补充**。`@deepseek-ai/dsh-client-ui-sidechat` 在「Beta 插件」中指向 `0.2.3-alpha.4`；在桌面端客户端（`src/client/sidechat-guide.tsx`）监听侧栏对话插件加载，当上游未自带引导入口时在右侧栏「开始」页自动补充「侧栏对话」卡片（`order: 70`，位于「会话数据诊断」与「更多工具」之间），点击通过 `remote.sidechat.fork` 派生子对话并原位替换「开始」页签，失败时保留「开始」页并弹出相同多语言提示；插件关闭或上游未来自带引导入口时自动撤回。 |
| 13 | Computer Use 原生辅助程序随发布产物打包并优化体积（Windows 切换为 `net48`） | **适配 Windows 辅助程序构建与校验**。上游 `CuaWindows.csproj` 从 `net10.0-windows10.0.19041` 切换为 `.NET Framework 4.8`（`net48`），不再生成 `dsh-cua-windows.runtimeconfig.json` 与 `dsh-cua-windows.deps.json`。更新 `scripts/upstream-family/cua-windows-native.ts`（`BUILD_FORMAT = 'dsh-desktop-cua-windows-2'`、`HELPER_FILES = ['dsh-cua-windows.exe']`）及 `tests/upstream-family/cua-windows-native.spec.ts`。 |
| 14 | Computer Use 改进键鼠输入与窗口控制（后台输入、默认不抢占系统键鼠、用户操作抑制） | 直接采用官方 `dsh-cua-bundle` / `dsh-cua-macos` / `dsh-cua-windows` 实现。 |
| 15 | Computer Use 改进多桌面/最小化/受遮挡窗口行为并更新应用授权协议 | 直接采用官方 Computer Use 实现与授权协议。 |
| 16 | Computer Use 在对话历史中显示可读操作名/图标并支持展开截图 | 直接采用官方前端渲染实现。 |
| 17 | 调整模型目录与默认模型初始化接口（从 `sessionController` 迁至 `modelController`） | **迁移 `dsh-agent-bridge`**。更新 `dsh-agent-bridge/src/host/dsh-host.ts` 优先读取 `ctx.get('modelController')?.catalog()` 并保留 `controller.modelCatalog()` 兼容回退（维持 0.2.2 兼容）；更新 `ModelCatalog` / `ModelCatalogModel` 类型导入来源至 `@deepseek-ai/dsh-api-settings-controller`；在测试宿主 `tests/fixtures/host.ts` 挂载 `ModelController`。 |
| 18 | 工具定义新增可选 `environment` 声明 | 直接采用官方 `@deepseek-ai/dsh-tools` 接口；桌面自有工具无需修改。 |
| 19 | 添加对话用户操作扩展槽 | 直接采用官方槽位契约。 |
| 20 | 调整目录选择器：新增常驻 `directory.browser` Factory 与 `__DSH_DIRECTORY_PICKER_BACKEND__` 通告 | **验证桌面占用器并更新 Chromium 门禁断言**。`src/client/directory-picker.ts` 在 `priority: -1` 占用三个 `directoryFlow` 槽位，不受上游常驻 Factory 影响。同步更新 `scripts/verify-window-controls.mjs`，改为断言两个 Factory 均已注册且 Host 通过 `__DSH_DIRECTORY_PICKER_BACKEND__` 通告 `{ kind: 'browse' }`。 |
| 21 | 迁移消息反馈逻辑至会话投影维护 | 直接采用官方会话投影实现。 |
| 22 | 官方桌面版更新设置新增正式版、开发版、每日构建版渠道 | **沿用本产品发布渠道**。本产品继续通过自有的 Stable、Beta、Next 通道与 GitHub/R2 发布机制更新。 |

### 仓库开发脚本、Beta 插件展示优化与额外内部重构适配

除上述 62 项发布说明条目外，本次一并完成以下仓库与界面调整：

0. **根开发脚本调整**：`corepack yarn dev` 改为启动 Next（`dsh-desktop-next`，保留 `dev:next` 作为别名），新增 `corepack yarn dev:stable` 启动稳定版（`dsh-plugin-desktop`），`corepack yarn dev:beta` 保持不变。
1. **「Beta 插件」分组展示与官方卡片样式对齐**：在 `dsh-client-ui-plugin-manager` 补丁中调整桌面分组行为——主列表默认直接展示最多 4 项（已启用项在溢出时优先靠前），仅当分组内超过 4 个插件时才显示「更多 >」入口；同时**移除此前自绘的「安装」按钮覆盖**，完全复用官方 `PackageCard`（未安装的按需插件如侧栏对话显示官方「未安装」标签 + 开关，打开开关由官方控制器拉起安装弹窗并自动启用，与 Codex / Claude Code 子智能体保持一致；随应用内置的 OAR 子智能体、环境、IM 机器人显示官方「实验性」标签 + 开关）。
2. **`desktop-files-remote`（`workspaceFiles` 与 `nativeOpen` 拆分）**：同步更新 `src/upstream-family/file-drag-resource.ts` 与 `tests/upstream-family/file-drag-resource.spec.ts` 改用 `ctx.get('workspaceFiles').scopeOf(...)`（新增 `@deepseek-ai/dsh-api-workspace-files` 依赖）；同时移除 `dsh-agent-bridge/tests/fixtures/host.ts` 中已失效的 `SessionController({ nativeOpen: false })` 配置。
3. **`dsh-util-bwrap` 从 `dsh-sandbox-local` 拆分**：上游将 Bubblewrap 挂载参数构建迁至 `@deepseek-ai/dsh-util-bwrap`。在 `client-seams.mjs` 中将 Linux AppImage `/tmp` 运行器只读绑定补丁迁移至新增的 `patches/dsh-util-bwrap@0.2.3-alpha.4.patch`，`dsh-sandbox-local` 仅保留 Windows ACL 私有临时目录重建补丁。
4. **`dsh-fs-local` 委托 `@deepseek-ai/dsh-util-file-operations`**：重基 `patches/dsh-fs-local@0.2.3-alpha.4.patch`，在 `localFileOperation` 的 `resolve` / `lstat` 入口及 `LocalFileSystem.processPathFromHostPath` 保留 `#1419` Windows 盘符路径规范化，并更新 `tests/workspace-file-drive-path-win32.spec.ts` 使用完整 `LocalFileSystem` 构造。
5. **`readPluginInventory(ctx, metaOf)` 签名收紧**：更新 `src/host/official-diagnostics.ts` 与 `tests/official-inventory.spec.ts` 显式传入 `metaOf` 参数。

## 补丁去留

按 `patches/` 下的上游运行时包名对比，从 `0.2.3-alpha.3` 的 **30 个** 变为 `0.2.3-alpha.4` 的 **36 个**（1 个为 `dsh-util-bwrap` 从 `dsh-sandbox-local` 拆分，3 个为 SSH 远端环境与目录框搜索补丁：`dsh-environment`、`dsh-client-ui-environment`、`dsh-client-ui-directory-picker-browse`，2 个为 IM Telegram 原生支持补丁：`dsh-im-bundle`、`dsh-client-ui-im-connector`）：

| 处置 | 涉及内容 |
| --- | --- |
| 原文沿用 16 个 | `dsh`、`dsh-api-session-controller`、`dsh-app-boot`、`dsh-experimental-computer-use-cua-driver-native`、`dsh-experimental-liveshare`、`dsh-experimental-ralph-bundle`、`dsh-experimental-session-search`、`dsh-host-directory-picker-browse`、`dsh-host-open-in-app`、`dsh-http-proxy`、`dsh-native-command`、`dsh-plugin-detail`、`dsh-pwsh-local`、`dsh-session-reference`、`dsh-storage-json`、`dsh-web-app`。仅更新补丁文件名中的版本。 |
| 迁移 14 个 + 新增 6 个 | 独立维护 3 个：`dsh-experimental-subagent-oar`、`dsh-fs-local`，以及新增的 `dsh-environment`（仅修改 `lib/index.js` 将 Electron 44 V8 15.2 的序列化版本头 `16 -> 15`，使 Electron Host 与独立 Node 24/26 远端守护进程互通，`lib/daemon.js` 保持原样）。<br>`client-seams.mjs` 生成 17 个：`dsh-client-ui-settings-account`、`dsh-official-bundles`（仅保留侧栏对话按需目录项，IM 迁为随应用内置）、`dsh-plugin-manager`、`dsh-client-ui-plugin-manager`（适配记忆化回调；放行桌面分组内 bundle 跳过 `HIDDEN_BUNDLES`；主列表默认展示最多 4 项并在超过 4 项时才显示「更多 >」；移除自绘「安装」按钮复用官方 `PackageCard` 开关样式；为 OAR 与 IM 机器人保留官方「实验性」标签）、`dsh-client-ui-sidebar`、`dsh-client-ui-conversation`、`dsh-experimental-inspector`、`dsh-sandbox-windows-acl`、`dsh-sandbox-local`（拆出 bwrap 后仅保留 Windows 临时目录重建）、`dsh-util-bwrap`（从 `dsh-sandbox-local` 拆出的 AppImage 只读绑定）、`dsh-experimental-client-ui-cot-translation`、`dsh-client-ui-schedule`、`dsh-client-ui-open-in-app`、`dsh-client-ui-environment`（首次打开远端目录框遇本地路径不存在时自动回退远端 `cwd`）、`dsh-client-ui-directory-picker-browse`（空视图输入路径自动扫描、前缀优先 + 子串匹配、裸相对筛选、`Tab` 补全与 `Enter` 唯一匹配直达）、`dsh-im-bundle`（8 语言描述补充 Telegram）、`dsh-client-ui-im-connector`（Telegram 图标、8 语言文案及添加/编辑/轮换密钥对话框原生支持）。 |
| 删除桌面自建 IM 面板 | 删除 `src/client/im-settings.tsx`、`src/im-settings.ts`、`src/im-options.ts`、`src/im-credentials.ts`、`src/host/im-settings.ts`、`tests/im-settings.spec.ts` 及 `.dshIm*` 样式与 `profiles.ts` 旧门控，对齐官方 `@deepseek-ai/dsh-client-ui-im-connector`；仅保留 `src/host/im-command-fallback.ts`（`<p>` 包裹斜杠命令兼容）。 |
| 第三方与市场补丁 | `patches/pi-ai@1.3.0.patch` 替换为上游 `patches/pi-ai@1.8.0.patch`；`patches/sensevoice-win-arm64.patch` 原文沿用；`.yarn/patches/dshmarket-desktop.patch` 验证兼容 `dshmarket 1.86.1`。Agents Anywhere 另从官方 main 重建。 |

## 验证

已完成以下自动化验证（全部退出码 0）：

- 上游构建并打包 `0.2.3-alpha.4` 共 436 个运行时包，并通过 `sync-vendored-runtime --check`（Stable / Beta / Next）。
- `corepack yarn install --immutable && corepack yarn check` 全仓 headless 门禁通过：
  - `dsh-community-market`（13 个测试文件通过）
  - `@agents-anywhere/dsh-tokens-anywhere`（2 个测试文件通过）
  - `dsh-desktop-next`（构建、macOS arm64 共享纹理原生模块编译、typecheck、frontend 校验、168 个测试文件全通 + 1 个 Windows 专属跳过、真实 Host 冒烟通过，含启用 `@deepseek-ai/dsh-im-bundle` 全部 9 条插件行与 `desktop-im-telegram` `create`/`update`/`setSecret`/`remove` 实测）
  - `dsh-plugin-desktop-beta`（构建、frontend 校验、88 个变体测试文件全通）
  - `test:stable-shared`（36 个测试文件）、`dsh-community-fabric check`
  - `check:layout`（197 项根兼容性与契约测试含 `scripts/im-connector-telegram-ui-compat.test.mjs`、57 组 114 份双语文档校验、466 文件 Beta/Next 变体一致性校验、图标校验、布局校验全部通过）
  - `@agents-anywhere/dsh-agent-bridge`（构建、typecheck、154 项单元与真实 0.2.3-alpha.4 Host 集成测试通过，1 项 Windows 专属用例按平台跳过）
- 另行通过 `dsh-plugin-desktop-beta` `typecheck` 与真实 Host 冒烟（`verify-host.mjs`，236 条 Loader 记录中 204 条活跃、0 失败、0 pending；实测启用 `@deepseek-ai/dsh-im-bundle` 全部 9 条插件行与 Telegram 平台 CRUD、以及 `@deepseek-ai/dsh-client-ui-environment` 全部 4 条插件行正常活跃并顺利停用）。
- 另行通过 `dsh-desktop-next` 无头 Chromium 窗口控制与官方启动分支回归（`verify:window-controls`，含目录选择器新 Factory / `__DSH_DIRECTORY_PICKER_BACKEND__` 校验）。
- 另行通过 `corepack yarn aa:check`（三通道均为 `9f0d47637583`）与 `corepack yarn market:check`（三通道均为 `dshmarket 1.86.1`）。

以下验证**未执行**，需在实机或发布流程中完成：

- 真实飞书 / Lark、QQ 机器人扫码绑定，以及真实 Telegram BotFather Token + `my.telegram.org` MTProto `api_id`/`api_hash` 的在线连接与消息收发。
- SSH 远端 Environment 与重启后自动续跑的联机/实机体验验收。
- Windows 平台实际执行 `dotnet publish` 构建 `net48` 版 `dsh-cua-windows.exe` 及实机 Computer Use / Office 纹理预览验收。
- macOS / Windows / Linux 签名与公证安装包的打包与实机安装验收（含 macOS `acceptFirstMouse` 实机交互手感确认）。
