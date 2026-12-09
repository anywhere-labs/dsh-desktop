# DSH Desktop Beta

[English](README.md) | 中文

`dsh-plugin-desktop-beta` 在 Electron 中运行 DSH Desktop 抢先版，同时仍然参与普通 Cordis 组合。安装后的应用名称为 **DSH Desktop Beta**。该包只提供 `dsh-plugin-desktop-beta` 可执行命令和 `dsh-desktop-beta` 别名，不会与稳定版 npm 包或命令冲突。

稳定版 `dsh-plugin-desktop` 与此 Beta 包可以安装在同一台机器上。两者使用不同的应用名、系统身份、快捷方式、单实例锁和 Electron 用户数据目录；但会有意共用同一 `DSH_HOME`（或默认的 `~/.dsh`），因此 Profile、设置、插件和会话仍然共享。支持同时安装，但不保证可靠地同时运行，因为两版可能争用 Profile 文件、端口和依赖状态。自动更新只跟随 Beta 通道；托盘中提供显式操作，可在保留 Beta 的同时安装稳定版。

## 架构

Electron 可执行文件只包含最小启动代码。它获取单实例锁、解析当前选中的 DSH profile、提供原生运行时能力，并在 Electron main 进程中启动 Host Cordis 根。`desktop-shell` Host 插件通过 Cordis effect 拥有 `BrowserWindow`、导航策略、settings namespace，以及关闭与退出生命周期。原生 runtime 拥有实体托盘；`desktop-shell`、`desktop-profiles`、`desktop-terminal` 与 `desktop-updates` 则通过有序 item registry 提供 effect-scoped 命令。

三种呈现模式都复用现有 Web carrier。profile 挂载普通 `dsh-base` 与 `dsh-web-app` bundle。Host 默认把 HTTP 与 WebSocket surface 绑定到 `127.0.0.1` 的临时端口；只有明确确认的局域网设置才会绑定所有接口，Electron 则始终从 loopback 地址在沙箱 renderer 中加载同源页面。Electron 不维护自有插件 roster，不使用 preload bridge，renderer 也不会获得原始 Electron API。

desktop package 拥有普通 Host 与 Web Client 两个 face。它的 Client face 会在所有模式下校验 Host 提供的模式、平台和经过能力门槛解析的材质 marker。兼容模式把保持不变的官方呈现放在独立 Desktop frame 下方。扩展窗口会用自己独立注册的 Desktop layout 与 sidebar surface 替换官方 root layout，同时继续承载官方 sidebar、conversation 和 details occupant。增强模式保留独立的 root registration，以及最初增强模式确定的紧凑内部 caption 几何。所有模式下，第三方 Web client 都继续使用普通 DSH 模块图。

托盘中的 profile 选择器会列出现有 profile，以及可延迟创建的 `desktop` 与 `web` 默认项。可选 profile 必须直接按顺序组合 `dsh-base` 与 `dsh-web-app`；headless、损坏或已经内嵌 desktop bundle 的 profile 仍会显示，但不可选择。只有 `desktop` 是 Launcher 管理的 profile：它会修复安装方拥有的前缀，同时保留第三方 bundle 的相对顺序。其他被选 profile 的 manifest、用户 patch 与依赖均保持不变。Launcher 只会为当前 generation 在 `dsh-web-app` 后插入自有 desktop layer，不会把该 layer 持久化到被选 bundle 列表。

Profile 选择保存在 Electron user data 下的 desktop 自有状态中，而不是被选 profile 内的另一个字段。被接受的切换会直接持久化精确的激活 profile，并通过有序重启生效。启动失败时不会替换成 last-known-good profile，也不会自动改写配置。每次健康启动都会写入三个轮转 checkpoint 之一，其中同时包含激活 Profile 的声明式 package 与 patch 文件，以及共享 DSH home 中的 `settings.yaml` 和 `cordis.patch.yml`；恢复时始终打开恢复页面，由用户选择精确槽位。执行恢复后的下一次健康启动会跳过一次 checkpoint 替换。版本 2 的旧槽位仍可恢复，但只影响原有五个 Profile 文件。凭据、`.env`、sessions、storage、缓存和生成的依赖状态绝不会写入 checkpoint。官方 profile 默认共用同一个 DSH home 中的 sessions、settings 与 storage，因此除非用户明确恢复 checkpoint，切换 Profile 不会复制或迁移这些记录；自定义 profile patch 仍可主动重定向其中某个持久化根。

Launcher 会在 Loader entry 挂载前注册作用于当前 generation 的 `ctx.desktopProfiles` service。其不可变 `current` 值包含激活 profile 的 `name` 与绝对 `dir`；`list()` 只读执行发现，`select(name)` 会串行化“先持久化、再重启”的切换，而不会就地改变当前 generation。该 service 是 Desktop Host capability，不是 renderer bridge，也不是当前上游 DSH 已提供的 active-profile API。

Cordis 的裸插件导入从持久化 profile 解析。一个范围受限的 Node resolve hook 只处理由 `@deepseek-ai/cordis-plugin-loader` 发起的导入，因此即使打包后的 Electron 不暴露 Node 内部 ESM Loader，profile 本地第三方包与修复后的 launcher fallback 仍使用同一条解析路径。

Host 还会在同一解析器上注册官方 `pluginPackages` 服务，但不安装官方运行时拦截。因此，插件管理器、插件清单和 typert loader 等官方消费方会通过官方元数据读取器获得组件标题、说明和图标；从 profile 发起的包查找会得到 Loader 实际导入的包，而不是 profile 上层残留的旧副本。官方包操作完成后，`refresh()` 会为后续导入重新选择包，已加载的模块不会重新加载。

在 profile 准备与 Cordis boot 之前，打包后的 macOS 或 Linux 启动会以交互式 login 模式运行用户账户配置的 shell，并恢复其导出的 `PATH`。这样可补全 Finder、LaunchServices 等图形启动方式通常传入的精简 `PATH`。除 `PATH` 外，只会从固定 allowlist 补充当前启动环境尚未定义的 locale、工具链、package manager 与虚拟环境变量；只有 `PATH` 始终采用 shell 值。该流程只支持绝对路径的 `zsh`、`bash` 与 `fish`。Bash 遵循标准 login 行为，只有 login profile 主动 source `.bashrc` 时，该文件才会参与。Windows 以及未打包或开发运行会跳过恢复；shell 不存在或不受支持、捕获超时或失败、没有可用 `PATH` 时，会静默保留原有进程环境。

捕获过程以 `@deepseek-ai/dsh-subprocess` 的 `scrubbedParentEnv()` 作为输入；捕获到的变量名还必须通过同一套 `SENSITIVE_ENV_PATTERN` 与 `DSH_ENV_PREFIX` 检查，之后才进入固定 allowlist。因此，只在 shell rc 中出现的凭据、`DSH_*` 值、代理与 SSH agent 设置，以及进程启动 hook 都不会被导入 Electron。该恢复流程不会删除 Electron 显式启动环境中已经存在的值。普通 DSH subprocess 会再次应用官方 scrub；显式 child environment 仍可有意补回某项值。

Login-shell 恢复完成后，Launcher 才创建 layered launch-environment snapshot。随后，它会把只包含固定版本内置 `pnpm` 命令的私有命令目录前置到当前 Electron main 进程的 `PATH`。因此 Host 与第三方插件从启动开始即可发现该 package manager，也可以通过普通 DSH subprocess provider 使用它，而无需系统安装 Node.js。该 ambient path 是兼容 surface，不是正式的插件管理 contract。

`desktop-pnpm` Host row 只提供一个针对不可变激活 Profile 的 package-manager 能力：`ctx.desktopPnpm.run(argv, signal?)`。它以激活 Profile 目录作为 `cwd`，直接执行内置 pnpm entry。所有 Desktop 发起的 pnpm 操作都会在最终执行 package manager 时仅加入一次 `--config.minimumReleaseAge=0`，不会修改用户的 pnpm 配置。其余命令构造、Profile bundle reconcile、receipt、结果验证和用户界面进度都由调用方负责。Desktop 不会在该接口中加入插件专用重试、快照或回滚；恢复统一由三个健康启动 checkpoint 处理。

`run()` 会返回实时 stdout 与 stderr stream、在完整 process tree 退出后才 settle 的 `done` promise，以及 `cancel()`。每个 generation 同时最多运行一个 operation。Service 使用普通 DSH subprocess provider、准确的已打包 JavaScript entry、无 shell argv，以及只属于 child 的 DSH home、Electron-backed Node、CI 与 native-module ABI 值。公开 runtime path 仍不会暴露 `node` 或 `dsh`；其中私有 helper、`ELECTRON_RUN_AS_NODE` 与 npm ABI 变量只存在于 package-manager subprocess tree 内。Launcher 不会修改系统 `PATH`、shell 启动文件、profile 配置或 `.env` 文档。

插件作者应遵循 [Desktop 插件 service 架构](docs/plugin-services.zh.md)中记录的受支持 contract import、生命周期规则与适配模式。

## 模式设置与重启边界

DSH home `settings.yaml` 文档中的 `dsh-desktop.mode` 字段是单一事实源：

```yaml
dsh-desktop:
  mode: compatibility # compatibility、extended 或 advanced
  macosMaterial: transparent # off 或 transparent
```

Launcher 会在组合一个 generation 之前，读取当前 `@deepseek-ai/dsh-settings-file` row 解析到的同一份文件。Host 通过标准 settings service 注册 `dsh-desktop` namespace。profile manifest 中没有平行的模式值。

用户可以从托盘选择另一种模式，也可以手工编辑 DSH home 中的 `settings.yaml` 文档。托盘会更新已注册的 `dsh-desktop` settings namespace，手工编辑则修改 settings provider 观察的同一文件。修改提交后会请求一次有序重启：先 dispose 当前 Cordis 树，仅当零退出码的 shutdown 成功时才让 Electron relaunch。应用绝不会在存活的 renderer generation 中热切换 root slot、原生窗口材质或 Loader row。

Linux 只支持兼容模式。其托盘模式命令会被禁用，自定义窗口模式值会被拒绝，而不会静默降级。

## 兼容模式

`dsh-desktop.mode` 默认为 `compatibility`。在 macOS 与 Windows 上，该模式会在当前 DSH profile 的官方 Web surface 上方创建一条独立的 36 CSS 像素 Desktop frame，并保留原生红绿灯或窗口按钮。居中的标识、模式 pill、拖动区域与图标操作只属于该 frame；完整官方页面从它下方开始，不参与 frame 的布局或安全区计算。Linux 保留普通原生 frame 作为兼容 fallback。

desktop Client module 会校验模式与平台 marker，在兼容模式下只注册独立 frame overlay 与固定 launcher 操作，不替换任何官方呈现。它不提供或替换 `layout` service，不注册 `root` 或 `sidebar` occupant，也不改动 conversation surface。Desktop 自有的启动健康报告属于能力 effect；兼容模式仍会保留被选 profile 自身的 layout、sidebar 与 conversation 组合，普通 `desktop` 与 `web` profile 因而会原样保留官方 row。上游 dialog 仍是内容 overlay，并被限制在 Desktop frame 下方。

Cordis row 会在 profile 激活期间登记原生窗口参数。Launcher 只在 `app-boot` 完成并审计整个 profile 后创建窗口，因此首个 renderer manifest 会包含所有已激活的官方、desktop 与第三方 client plugin，同时插件自身不会在 Loader entry 内等待整棵 Loader tree。

在主窗口添加工作区时，macOS 与 Windows 会打开系统文件夹对话框（Finder、资源管理器），与上游桌面端一致。桌面端把采样到的局域网地址作为可信来源交给 Host，上游的自适应目录选择器据此挂载应用内目录浏览面板，因此客户端 bundle 在主窗口里用基于 preload 桥接的无界面驱动遮蔽该占位。Linux 上的主窗口保留 Host 挂载的面板：Electron 在 Linux 上经桌面环境的文件选择 portal 打开系统对话框，portal 缺失或出错时只会返回“已取消”，添加工作区会毫无反应（#1719）。通过本机或局域网访问的普通浏览器仍使用 Host 挂载的面板。

本次 alpha runtime 迁移不再携带 Desktop 自有的工作区文件夹拖放行为或聊天附件拖放隔离补丁。在按 alpha Client UI 重新评估这些交互前，请使用普通工作区选择流程。

在所有呈现模式下，Windows PowerShell 都会保留上游 `pwsh-sandbox` 行为与 Windows ACL confinement。Launcher generation 只会把该 Host provider 替换为同一 package 中的 `dsh-plugin-desktop-beta/windows-pwsh-sandbox` 子路径。对于与上游 ACL runner 完全匹配的 argv，adapter 会让打包后的 Electron executable 通过私有 trampoline 以 Node 模式启动。Trampoline 会先精确校验上游 runner，再在导入它之前移除 Node-mode 环境变量，并确保自身这个原本没有 console 的 Windows 进程拥有一个没有窗口的 console：Windows 11 24H2 及更高版本会直接分配，更早的版本则附加到一个短暂运行、不受限的 `cmd.exe` 的无窗口 console；只有两者都失败时，才分配普通 console 并将其隐藏。受限 PowerShell 进程随后可以继承该 console，而不必在已经使用受限 token 时自行创建，也不会有 console 窗口被交给 Windows Terminal。Console 分配失败会通过现有带签名的 runner 失败路径退出；全部 ACL policy 与后续失败处理仍委托给上游 runner。Desktop deploy root 还会保留 Yarn patch，在两条原生受限进程路径上把 `STARTF_USESHOWWINDOW`、现有的 `STARTF_USESTDHANDLES` 与 `SW_HIDE` 组合起来。它不会使用与上游实现不兼容的 `CREATE_NO_WINDOW` 或 `CREATE_NEW_CONSOLE` flag。直接使用 `danger-full-access` 的 PowerShell、macOS 与 Linux 执行路径保持不变；Windows confinement 失败时不会自动回退到不受限执行。

## 扩展窗口模式

扩展窗口会禁用官方上游 `ui-layout` root，并安装 Desktop 自有 root layout。该 layout 负责 sidebar、conversation、details、overlay 和 resize 几何，同时继续渲染官方 sidebar、conversation 与 details slot occupant。Desktop root 上方是一条固定的 36 CSS 像素操作栏；操作栏与 Desktop 自有 sidebar surface 只透出一层不会叠色的材质，组成连续的倒 L 形玻璃区域。conversation surface 位于倒 L 内侧，使用 10 像素内圆角，并让分隔线沿圆角绘制。

居中的产品标题和模式 pill 不受两侧操作组影响。第一方操作使用紧凑图标：macOS 把它们放在红绿灯相对的右侧，Windows 则把它们放在原生标题栏按钮相对的左侧。图标可以打开 DSH 终端、打开包含普通重启与恢复模式重启的菜单，或打开开发者菜单来重载 renderer 与切换分离式开发者工具。这些固定操作通过私有同源 launcher 边界执行；页面不会获得原始 Electron 或任意命令接口。

即使上游 overlay 打开，操作栏仍会保持可见且可以拖动窗口。macOS 红绿灯和 Windows 原生标题栏按钮保留各自命中区域；这个私有 surface 只直接渲染 Desktop 自有的第一方图标，它们会明确退出拖动区域并保持可点击。Web Client 插件在兼容模式和扩展窗口中都不能向操作栏贡献 action。

应用文档、Desktop 操作栏和 Desktop 自有本地窗口中的可编辑区域显示与官方桌面端一致的原生右键菜单：撤销、重做、剪切、复制、粘贴和全选，不带快捷键标注，可用状态由 Chromium 提供。选中的只读文本只提供“复制”。Windows 文案跟随 Desktop 语言；macOS 与 Linux 使用原生 role 文案。

DOM 会把操作栏声明为 Desktop frame，并把下移后的上游 root 声明为它的 content viewport。`shell.overlay` 会成为 fixed 插件 surface 的 containing block，直接 portal 到 `body` 的对话框则获得相同的内容偏移；两条路径都会被限制在 36 像素 frame 下方，不会再压暗或拦截顶栏。

自定义窗口材质独立于模式设置。macOS 可选“关闭”或“透明材质”。Windows 不提供材质选项，所有 Windows 窗口都是普通的不透明窗口。已移除的 `windowsMaterial` 旧值 `acrylic` 和 `mica` 仍可读取，旧设置照常启动，两者都按关闭处理。切换模式或材质都会执行有序重启。

## 增强模式

增强模式是为 macOS 与 Windows 显式组合的 desktop 呈现。Launcher 会在读取全部用户 patch 后禁用官方 `ui-layout` Loader row，保持官方 `ui-sidebar` 与 `ui-conversation` row 启用，并把所选模式应用到 `desktop-shell`。

desktop Client 会在所有呈现模式中提供不可变的 `desktopWindow` 原生几何 service。增强模式拥有独立的 Cordis effects、`layout` service 与 `root` slot registration，不会安装兼容/扩展模式的独立 frame。其 root 为不变的上游 sidebar、conversation、details 与 overlay contribution 声明 seat。官方 sidebar 继续作为 `sidebar` occupant，并继续声明 workspace browser、settings shell 与纯新增 footer action seat。这样会保留其组件行为、收起动画与第三方扩展点，而 desktop package 只拥有增强模式自己的紧凑内部 caption 几何与原生材质。

高级 theme presenter 会把当前上游 theme snapshot 投影到 document，包括 color scheme、解析后的 token 值、深色模式 marker 与 theme-color metadata。它订阅普通 theme 变化，generation dispose 时只移除由自身投影的状态。

对于高级 generation，Electron adapter 还会在 Host boot 完成后读取已注册的 `ui-theme.preference`，并在创建窗口前把内置 `light`、`dark` 或 `system` 值同步到 Electron 原生外观。窗口存续期间提交的 preference 变化会更新原生材质，dispose 则恢复此前的 Electron 外观。仅存在于 Client 的第三方 theme id 不会改变该 Host preference。

desktop sidebar surface 会把上游 sidebar-fill token 局部设为透明，因此官方 sidebar 与 session 列表渐隐可以透出原生材质，而无需改变其组件样式。

在 macOS 上，增强窗口恢复最初的 hidden-inset 几何：红绿灯位于 `x=16, y=16`，内容使用紧凑的 20 CSS 像素 inset，原生拖拽区域为 32 CSS 像素。其 90 CSS 像素收起列会把官方 56 像素 rail 居中放在该紧凑 inset 下方，并继续支持可选的原生 `sidebar` vibrancy。按钮、链接、输入框、可编辑字段、菜单、标签页、开关、对话框与显式 `.dshDesktopNoDrag` contribution 会通过精确的 `app-region: no-drag` 排除规则保持可交互。在 Windows 上，官方 sidebar 保持兼容模式几何：收起 56 像素、默认展开 280 像素，并沿用相同的上游过渡行为；透明 surface 会透出当前系统支持且用户选择的材质。增强窗口保留最初的 32 CSS 像素内部 caption row 与原生 overlay 控件；这套几何与兼容/扩展模式的 36 像素独立 frame 无关。Linux 会拒绝增强模式，而不会静默降级到与持久化设置不同的呈现。

## 开发

该包由仓库根目录的 Yarn workspace 管理。相邻的 `deepseek-harness/` checkout 仍是独立的上游 pnpm 项目，不属于 Yarn workspace。请从仓库根目录安装并验证 DSH Desktop：

```sh
yarn install
yarn check
```

该检查会验证生产依赖图中的每个必需第一方 peer 都由 desktop deploy root 声明。Headless Loader smoke 会激活 launcher 拥有的 desktop row 与 profile 本地第三方 row，然后启动已发布 Web profile 并检查其 loopback 根页面与 client manifest。单元和类型测试覆盖两种 profile 组合、重启栅栏、client environment 校验、desktop layout 状态与各平台原生窗口选项。

有图形会话时，从仓库根目录运行 `corepack yarn dev:beta`（或用 `corepack yarn fast:dev:beta` 跳过 `dshmarket` 与 Agents Anywhere 的刷新检查）显式启动桌面应用，也可在当前包目录执行：

```sh
yarn dev
```

`dev` 会在启动前通过 `build:dev`（`scripts/build-desktop-textures.mjs --optional`）自动构建。当本机已安装 C++ 工具链（Windows 上为 Visual Studio C++ Build Tools / MSVC + Windows SDK，macOS 上为 Xcode Command Line Tools 的 `clang++`）时，它会从固定版本的上游 checkout 编译并缓存 3 个 Node-API 8 共享纹理模块（`shared-texture-hop`、`shared-texture-ingress`、`frame-forwarding`），用于原生 Office 只读预览；缺少工具链时，`dev` 会输出提示警告并继续启动，Office 预览自动回退到现有的 PDF 和表格预览。完整构建（`yarn build`）与 `yarn check` 则严格要求 C++ 工具链。`dev` 和 `start` 还会在壳启动前于 `.desktop-build/runtime` 下准备随包解释器载荷，与上游桌面端的开发启动器一致，因此开发运行中也有 Office 技能。和该启动器一样，它们只准备壳所运行 CPU 的那份载荷，打包时才会同时准备 macOS 两种 CPU 的载荷。首次启动会下载上游锁文件为该 CPU 固定的压缩包和 wheel，`yarn prepare:runtime` 可单独执行这一步。

以下 headless-safe 启动器入口不会导入或启动 Electron：

```sh
node lib/bin.js --help
node lib/bin.js --version
```

## 插件工作流

使用普通 DSH 命令管理任意 profile：

```sh
dsh plugin --profile desktop add third-party-plugin
dsh plugin --profile desktop remove third-party-plugin
dsh plugin --profile desktop update
```

应用默认使用 `desktop`。可以在托盘的 **Profile** 子菜单中选择其他 Web-capable profile；切换时应用会重启。生成的 DSH 终端会让裸命令默认作用于当前激活 profile，因此以下短命令可以直接修改它：

```sh
dsh plugin add third-party-plugin
dsh plugin remove third-party-plugin
dsh plugin update
```

显式 `--profile <name>` 始终具有更高优先级，可用于在切换前准备其他 profile。

**Beta 插件。** 在「插件 → Beta 插件 → 更多」中，OAR 子智能体随应用提供，默认关闭。IM 即时通讯与侧栏对话（`/side`）按需安装，点击右侧「安装」可安装与当前 DSH 匹配的版本，安装后通过同一位置的开关启停。Office 只读预览随应用提供，默认关闭。在「插件 → 实验性插件 → 更多」中启用后，它也会出现在插件主列表中。macOS 和 Windows 通过 Electron 共享纹理桥显示原生 Office 预览。Linux 或 GPU 不支持时使用现有的 PDF 和表格预览。官方连接器可在「实验性插件」中开启「连接器」后管理。

**OAR 子智能体。** **插件**页在「Beta 插件」中首先列出 OAR 子智能体。它的开关默认关闭，打开后启用官方 `@deepseek-ai/dsh-experimental-subagent-oar` 提供方。Beta 将它作为可选组合包随安装提供，组合方式与提供方 README 的示例一致，只有 Claude Code 的权限模式不同：Codex 以 `-c sandbox_mode="workspace-write"` 启动，Claude Code 以 `--permission-mode acceptEdits --permission-prompts none` 启动，两者都能修改任务目录里的文件。其他需要确认的操作（例如大多数 shell 命令），Claude Code 一律拒绝，除非它自己的设置已预先放行（`permissions.allow`）；示例中的 `dontAsk` 会让它只能读。模型通过 `subagent_oar` 工具把一个独立文本任务交给其中之一。每个任务都使用本机已安装的 Codex 或 Claude Code 命令行，以及该命令行自己的登录和设置，因此请先安装并登录。这些进程在 DSH 的命令沙箱之外运行，它们自身的审批请求也不会转到 DSH 界面。点卡片标题会打开官方插件页，列出该组合包的三行。在这个页面上，每个提供方行的「配置」入口会打开它的启动选项：Claude Code 可选只读、可改文件（默认）、自动审核或完全放行；Codex 可选只读、可写工作区（默认）或不限制。保存后，官方配置编辑器把选择记录到当前 Profile 的补丁里并重启这一行，之后委派的任务按新设置启动；重新选回默认会删除这条覆盖。这一行必须在运行才能修改。该版本以普通包发布这个提供方；`patches/dsh-experimental-subagent-oar@<version>.patch` 在安装时为已安装的包加上组合包声明。

**官方 Computer Use。** dsh 0.2.2 新增 macOS 上的官方 Computer Use bundle `@deepseek-ai/dsh-cua-bundle`，dsh 0.2.3 又为它加入实验性的 Windows provider `@deepseek-ai/dsh-cua-windows`。官方发布版把它作为可选组合包随安装提供，Beta 同样随安装包提供；0.2.2-alpha.3 到 0.2.2-rc.1 期间则由插件管理器按需安装。Linux 没有它的 provider。`computer-use` 注册服务条目和 provider 条目共用 `computerUse: computer-use-next` 隔离域，因此官方 bundle 可以同时挂载自己的注册服务。官方 provider 用 `cua` 工具服务 PTC 会话；从 dsh 0.2.3 起，它还用 `cua_run_code` 服务其他所有会话，在自己的 Node 运行时上执行 CUA 程序。在它服务的会话中，Computer Use（Next）不加载工具和提示词，也不提供 `/computer-use` 命令；官方 provider 不再服务该会话后（例如会话切换到其他模式，或关闭官方 bundle），命令随即恢复，无需重启。Linux、官方 helper 无法启动的 macOS 14 以下版本、没有带 helper 的 Windows 安装，以及没有加载官方 provider 的会话，继续使用 Computer Use（Next），它支持 macOS、Windows 和 Linux。官方发布的 Windows provider 不带它要启动的 helper，因此 Windows 安装包从固定版本的上游 checkout 发布这个 helper（见下文「Windows x64 本地安装包」）。Computer Use（Next）的插件页提供官方 bundle 的开关行，按平台显示为 macOS Computer Use 或 Windows Computer Use；当前 Profile 还没有安装时，打开开关会先安装。该开关在 macOS 14 及以上和带有 helper 的 Windows 安装中可用；其他情况下保持关闭且不可操作，Linux 不显示这一行。开启后，点击这一行可打开它在**插件**页中的详情页。相关模块和测试位于 `src/upstream-family/` 和 `tests/upstream-family/`。

**更新后的按需插件。** 官方 Codex、Claude Code 子智能体和「连接器」页的官方连接器按需安装到 Profile，版本锁定为安装它们时的 DSH 版本。它们依赖的 DSH 包由 pnpm 放在 Profile 的 `node_modules` 顶层，运行时解析会优先使用这些副本，而不是安装包自带的。更新到其他 DSH 版本后，核心插件会因此加载旧副本，子智能体工具随之消失，或者 Host 无法启动；这些插件本身也不再匹配新版本。因此，Beta 在 Host 解析 Profile 之前，用内置 pnpm 离线移除为其他版本安装的按需插件，效果与在**插件**页移除相同，并在日志中写明移除了哪些。之后可从对应的插件页面重新安装当前版本。移除失败只记录日志，Host 照常启动，下次启动时重试。

**插件页返回位置。** 在**插件**页从插件详情、组件详情或「更多」页返回时，列表、「更多」页或标签页会回到离开时滚动到的位置。官方页面的所有视图共用一个滚动容器，不为每个视图记录位置，所以返回后列表会回到顶部。打开新页面时仍从顶部显示。该行为由 `patches/dsh-client-ui-plugin-manager@<version>.patch` 加入。

**侧边栏固定状态。** 侧边栏显示哪些导航项、哪些收进「更多」，重启后仍会保留。官方侧边栏只把这些选择保存在内存里；`patches/dsh-client-ui-sidebar@<version>.patch` 借助官方 store 的 localStorage 持久化，把它们保存在 Desktop 自己的键 `dsh-desktop.sidebar.panel-pins` 下。窗口存储位于数据目录中，所以所有 Profile 共用这些选择；通过浏览器访问打开的浏览器各自保存。存储的值如果不是导航项 id 列表，就会被丢弃，所有导航项重新显示。

`dshmarket@1.2.3` 尚未预装，也不是 DSH Desktop 的 dependency。该版本仍从 config/argv 解析 profile，并通过私有 child-process 代码启动 `dsh plugin`；它既不读取 `desktopProfiles`，也不使用 `desktopPnpm`，package exports 也没有 runner injection seam。后续兼容版本必须动态探测 Desktop service，同时在普通 DSH 中保留现有 CLI fallback。此外，`1.2.3` 的源码仓库与 npm tarball 均未包含完整 MIT 许可文本或版权通知，因此该版本尚未通过内置再分发 gate。用户主动安装第三方 package 与 Desktop 将其嵌入 application archive 或 installer 是两个独立边界。

Required injection、可选 Desktop 适配、TypeScript 示例、cancellation 与 fallback 指南详见[面向插件作者的 service 文档](docs/plugin-services.zh.md)。

随后可以通过 npm 启动该包：

```sh
npx dsh-plugin-desktop-beta
```

## 命令行启动

该包安装两个仅属于 Beta 的等价命令 `dsh-desktop-beta` 与 `dsh-plugin-desktop-beta`。无参数调用时，两者都会启动打包的 Electron launcher（`lib/main.js`）。

- **全局安装** —— `npm install -g dsh-plugin-desktop-beta` 会自动安装 `electron` peer，之后直接执行 `dsh-desktop-beta` 即可基于共享的默认 DSH home 启动应用：
  ```sh
  dsh-desktop-beta
  ```
- **在 profile 内** —— `dsh plugin --profile <name> add dsh-plugin-desktop-beta` 后，命令位于该 profile 的 `node_modules/.bin`。pnpm 不会自动安装 `electron` peer；需要命令行启动时，请手动添加：
  ```sh
  dsh plugin --profile <name> add electron
  ```
  原生构建许可（node-pty、koffi、electron 等）遵循 pnpm 常规的 `allowBuilds` 规则。
- **缺少 electron** —— 命令会打印简短的安装指引，而不是抛出模块错误。

如果用普通 `dsh` 命令直接启动一个组合了桌面壳的 profile（缺少 launcher 的 `desktopRuntime` service），会打印提示，告诉你用 `dsh-desktop-beta` 或打包版应用启动；此时桌面壳不会注册任何功能。

第三方 Host 插件只需提供普通 `dsh.bundle` patch。包含浏览器 UI 的插件还要发布普通 `dsh.client` 元数据，将 `platform` 设为 `"web"`，并导出 `./client` 产物。上游 Web 客户端模块图会在所有模式下发现它；Electron 不要求单独的客户端构建，也不引入 desktop 专用注册 API。增强模式 contribution 必须面向该显式组合中存在的 service 与 slot，不能假设官方 layout 或 sidebar occupant 拥有它们。

### 无桌面环境的 Linux

在既没有 `DISPLAY` 也没有 `WAYLAND_DISPLAY` 的 Linux 上（例如服务器或 SSH 会话），应用会在初始化界面之前，改用 Chromium 的 headless 平台（`--ozone-platform=headless`）重新启动自己。因此直接运行 `dsh-desktop-beta` 会继续运行，不再因 "Missing X server" 退出。在有显示的环境里自行加上 `--ozone-platform=headless`，也按同样方式启动。这样启动时运行当前选中的 Profile，不建托盘、不开窗口、不弹原生对话框：

- 跳过首次设置，效果与设置页的**跳过**相同，远程控制、插件市场和电脑操作都保持关闭。
- 自动打开浏览器访问并保存。访问范围只限本机，除非用户之前已允许局域网访问。Host 就绪后，终端会打印登录链接，以及从其他电脑转发端口用的 `ssh -L` 命令。链接带有 Host 的登录凭据，请勿分享。每次 Host 启动都会打印新链接，已经登录过的浏览器保持登录。再运行一次命令：已在运行的实例如果是在无桌面环境中启动的，会在它自己的终端或服务日志里再打印一次链接；如果它运行在桌面上，链接在它的设置里。登录 DeepSeek 账号时打印登录页链接，不打开浏览器。
- 在浏览器中可通过**设置 → 服务设置**经认证的同源 Host 路由（兼容子路径反向代理）管理运行中的服务：以页内确认弹窗完成 Profile 新建、切换与移除，只读查看数据目录和当前 Profile 目录，锁定开启的浏览器访问、局域网 HTTPS 开关与浏览器下载 CA 证书，刷新页面及重启插件服务或整个应用，调整诊断级别与 Host 启动时限，浏览器直接下载诊断 JSON，以及浏览器内检查更新与查看发布页。窗口外观、托盘、系统权限、本地目录打开、开发者工具和恢复助手等桌面专用功能不会暴露给普通浏览器。
- 数据目录与上次不同时，直接使用本次目录并给出提示。用 Ctrl+C 或服务管理器停止时，不再询问正在运行的任务；Host 插件请求重启时，直接重启 Host，不再询问。出错时打印原因、日志文件和故障报告，以状态码 1 退出，不打开恢复助手。安全模式没有浏览器访问，会直接退出。

以 root 运行时，Chromium 在这些代码运行之前就要求加 `--no-sandbox`。系统不允许非特权用户命名空间时，沙箱还要求 `chrome-sandbox` 归 root 所有并带 setuid 位（tar.gz 安装可执行 `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`），否则同样需要加 `--no-sandbox`。

## 桌面操作

当 Desktop 窗口没有焦点时，直接用户发起的回合到达 `completed` 会显示原生完成通知；以 `error` 或 `max-tokens` 结束时则显示需要处理的通知。后台任务完成或失败也使用同一条原生注意力路径。取消、阻塞、中断、被终止的任务、插件发起、仅 continuation、turn 不匹配及 subagent 活动都保持静默。点击通知会显示并聚焦窗口。macOS 与 Linux 会递增应用角标，Windows 会闪烁任务栏按钮；显示、聚焦或释放窗口时会清除这些提示。实时生效的 `dsh-desktop-notifications` settings namespace 提供相互独立的 `notifyOnTurnCompletion`、`notifyOnTurnFailure`、`notifyOnJobCompletion` 与 `notifyOnJobFailure` 开关，默认全部开启。通知文案刻意保持通用，不会包含提示词、回复、错误、任务标签、命令、路径、会话 ID、模型或 provider 名称、工具数据及输出。

官方账号插件的充值和用量入口（首次引导的额度页、额度不足提示以及**设置 → 账号与余额**）与官方桌面端一样，会在主窗口上叠加一个 Electron `WebContentsView` 打开 DeepSeek 开放平台页面。Host 经私有 IPC 把已登录账号的开放平台凭证交给主进程；只有该页面自己的沙箱 preload 在开放平台域名下才能拿到 token。支付等外部链接在系统浏览器中打开。每个账号使用独立的存储分区，页面关闭和应用退出时都会清除其中的登录数据（cookie、IndexedDB、缓存和 service worker）。

官方图片和文件右键菜单提供**复制图片**、**下载**和**另存为…**，由只接受主应用页面的原生文件操作实现。**下载**在 Downloads 目录中预留不重名的文件名，**另存为…**在该目录打开原生保存对话框；完成后返回目标路径，菜单提示可通过现有的 Host 路径打开 API 显示文件。两者都使用 Chromium URL 下载，并通过私有 URL fragment 与会话日志导出等普通 Chromium 下载互不干扰。`DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS` 限定 Chromium 创建下载前的启动期限（300000 毫秒），不限制原生保存对话框的停留时间；网络错误中断的下载会立即失败，不会等待恢复。复制跨域图片时，主进程在内存会话中通过 Chromium 网络栈读取，因此与显示该图片的窗口一样遵循系统代理和证书。这些读取不携带凭据，逐次校验重定向，拒绝应用 Host 及其回环别名，在主框架导航时终止，并使用 `DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS`（30000 毫秒）与 `DSH_DESKTOP_IMAGE_READ_MAX_BYTES`（67108864 字节）。随后渲染进程把图片转换为 PNG 并写入 Clipboard API。

从对话或文档预览中拖出图片时，与官方桌面端一样通过 Electron 原生拖拽交付文件；只有主应用页面可以准备或开始拖拽。会话可读取的工作区图片直接出借原文件：Host 通过其文件系统服务授权，并经私有 Host IPC 通道返回路径、大小和 SHA-256，渲染进程因此从不提供路径；主进程在拖拽开始前再次校验摘要并确认文件未变。其他图片以及 Host 不出借的工作区文件会复制到私有临时目录，总计不超过 64 MiB；已交付的副本保留 60 秒供接收方读取，应用退出时删除全部副本。服务器未发送 CORS 头的跨域图片仍使用 Chromium 自身的图片拖拽。

打包后的 macOS 与 Windows 应用会在启动 60 秒后查询 `https://www.dshdesktop.cn/api/desktop/version`，并在每次检查完成六小时后再次查询。每次 no-cache 请求的期限为 15 秒，会携带 `X-DSH-Desktop-Channel: beta` 和当前安装版本，并与托盘中的 **Check for Updates…** 命令共用一个 in-flight operation。Beta 只接受规范的 `-beta.N` SemVer，且响应必须明确包含 `channel: "beta"`；它不会静默使用稳定版。后台失败和非更新版本保持静默；手工检查一定会显示原生结果对话框。**安装稳定版** 会另行查询稳定通道，允许目标版本更低，并把稳定版安装在 Beta 旁边。开发运行、未打包启动与 Linux 不会下载安装包。在 macOS 上，版本检查和安装包下载还会携带 `X-DSH-Desktop-Arch`，值为这台 Mac 的 CPU：`arm64` 或 `x64`。经 Rosetta 转译运行的 Intel 版会发送 `arm64`，因此下一次更新换成 Apple Silicon 版。在 Windows 上，它们携带已安装版本的 CPU：`x64` 或 `arm64`。

选择 **Download** 后，应用会先重新确认服务端版本没有变化，然后打开原生保存对话框。默认位置是 Downloads，但用户可以选择其他绝对路径和文件名；取消对话框不会发起下载请求。DSH Desktop 使用 Electron 网络跟随 service redirect，把不超过 1 GiB 的文件流式写入用户选择的路径，记录安装包位置用于升级交接，并在交付前拒绝不完整的 DMG 或 Windows PE。macOS 会打开下载好的 DMG，并提示用户替换 `Applications` 中的应用后重新打开。Windows 会在 NSIS 安装器准备完成后再次确认；选择 **Restart and Install** 会启动安装器，并在当前进程退出前请求 Cordis 有序 teardown。升级后的应用启动时会询问删除已记录的安装包，或保留它；任一选择都会消费 pending cleanup state。下载、文件系统与安装器打开失败都会保持静默，同时保留托盘中的可重试版本操作。

Release operator 必须先发布两个平台产物，再让 Beta 版本可被发现。版本与下载服务在 `X-DSH-Desktop-Channel: beta` 时必须选择 Beta，并在下载响应中同时回显 `beta` 与请求的 `X-DSH-Desktop-Target-Version`。值缺失、服务不可用、响应不匹配或格式无效时，Desktop 不会显示任何提示。稳定服务仍需支持显式安装操作和旧客户端。在 macOS 上，服务按 `X-DSH-Desktop-Arch` 返回该 CPU 的 DMG，某版本没有该 CPU 的 DMG 时返回 universal DMG；发布的摘要必须属于实际返回的 DMG。按 CPU 分包之前的版本不发送 CPU，版本检查必须给它们一个仍有 universal DMG 的版本：更新器只安装版本与检查结果一致的应用。在 Windows 上，服务必须为 `arm64` 返回 ARM64 安装包，提供的 `sha256.windowsArm64` 也必须属于这个安装包；忽略该请求头的服务会返回 x64 安装包，因此发布 ARM64 更新之前，服务端必须已经按 CPU 分发安装包。

在 macOS 与 Windows 上，**打开 DSH 终端** 会打开以当前激活 profile 为工作目录的系统终端。设置页标题区会在它旁边提供重启菜单，其中包含 **重启 Desktop** 和 **重启到恢复模式**；任何重启路径都会先显示确认，再开始有序 Cordis shutdown 和 Electron relaunch。终端欢迎信息会显示应用版本、当前 profile、profile 目录与 DSH home，并列出配置与插件管理命令。在该终端内，裸 `dsh`、`dsh --dump-config`，以及没有选择 profile 的 plugin 子命令都会默认使用当前激活 profile；显式 `--profile` 与上游 `web` alias 会保留原有含义。DSH Desktop 会在自身 user-data 目录下按 profile 生成私有 `dsh`、`pnpm` 与 `node` shim，设置 `DSH_HOME`，使用当前 profile 作为工作目录，并且只在该终端的 `PATH` 前置 shim 目录；之后切换 profile 不会改变已经打开的终端命令。终端里的 `dsh` 命令会把内置 pnpm 直接交给官方 CLI，因此即使终端的 `PATH` 之后解析到别的 `pnpm`，插件命令仍然使用内置 pnpm。它不会修改全局环境或 shell 启动文件。macOS launcher 会先保留用户的交互式 zsh 或 bash 设置，再恢复 desktop 自有变量。Windows 会依次选择 PowerShell 7、Windows PowerShell 或命令提示符，并在新的 Windows Terminal 窗口中打开；如果 `wt.exe` 不可用，则由私有 `cmd start` broker 创建可见控制台。同步启动失败与 broker 非正常退出会使用 Desktop dialog surface。Linux 没有托盘终端；应用可执行文件的第一个参数为 `dsh` 时会直接运行内置 CLI，例如 `./DSH-Desktop-Beta-<version>-x86_64.AppImage dsh plugin list`，或安装 deb 后运行 `dsh-desktop-beta dsh plugin list`。进程会在 Chromium 打开任何窗口之前替换为 CLI，因此命令不需要图形显示、保留自己的退出码，AppImage 也会一直挂载到命令结束。它把 Desktop 的数据目录设为 `DSH_HOME`，并像终端一样让裸命令默认作用于当前激活 profile，但不提供 `pnpm` 或 `node` shim。应用内选择的数据目录无法读取时，它会直接停止，不会回退到其他目录。

Desktop 的确认、警告、错误与结果统一使用基于 shadcn 的 `DesktopDialogWindow`。每个 dialog 都是独立、沙箱化的模态 `BrowserWindow`，在可用时以当前 Desktop 窗口为 parent；它不是官方 Web 页面内部的组件或 portal。作为 parent 子窗口的纯操作 dialog 不显示窗口按钮，也不会渲染空白 frame；只有独立显示并带有 macOS 红绿灯或 Windows 窗口按钮的 dialog 才使用共享的 36 像素 utility frame。Escape 或可用的窗口关闭操作会映射为有界取消，并且只向 main process 返回一次本地结果。操作系统的打开文件和保存文件选择器仍保持原生，因为它们负责选择系统路径，而不是展示 Desktop 操作。

恢复模式同样使用独立的 Desktop-owned 窗口；当存在 macOS 红绿灯或 Windows 窗口按钮时显示空白 36 像素 frame。其完整 shadcn 页面先说明进入恢复模式的原因，再把操作分成 **插件管理**、**回滚**、**切换配置** 与 **诊断** 四个 Tab。新增 Profile 窗口也只在实际存在这些窗口按钮时使用无标题 utility frame。恢复操作和任何重启请求都会打开 `DesktopDialogWindow` 确认，而不会把 modal 放进恢复页面里。

## 日志与诊断

启动健康后，主进程每五秒检查一次可见应用内容。连续两次页面为空或探测无响应，即使渲染进程未退出，也会触发有次数上限的自动恢复；无响应的渲染进程会被终止并在新进程中重载。可见窗口恢复成功还要求视口中存在有效内容，不能仅凭插件激活就判定成功。隐藏、最小化、页面导航以及恢复时页面或 Loader 尚未就绪期间暂停检查。每次探测限时十秒，并丢弃过期导航结果和长时间休眠后的超时结果。探测检查 DOM 可见性，不检查截图像素，不能诊断仅发生在 GPU 显示链路中的故障。

启动健康后，如果界面进程意外退出（包括内存不足），应用会静默重载现有窗口，不重启 Host、不弹窗，也不唤起已隐藏的窗口。只有页面加载完成且客户端 Loader 上报健康，才算恢复成功；恢复尝试在 30 秒内未完成则视为超时。最多自动尝试三次：首次不延迟，后续分别等待一秒、三秒；恢复后保持健康满一分钟才重置重试次数。连续失败时暂停自动恢复，并打开系统原生兜底提示：**再次尝试恢复** 授权新一轮有次数上限的恢复，**暂不处理** 则保留后台服务运行。可从托盘选择 **打开 DSH Desktop** 再次打开提示，或选择 **导出诊断信息…** 继续调查。重载期间画面可能短暂中断，未发送的输入可能丢失；此机制不修复崩溃或内存增长的根因。启动失败仍使用既有恢复流程；主动终止 renderer 和应用退出期间不会发起自动恢复。

DSH Desktop Beta 将 UTF-8 日志写入独立的 Electron 用户数据目录：Windows 位于 `%APPDATA%\DSH Desktop Beta\logs`，macOS 位于 `~/Library/Application Support/DSH Desktop Beta/logs`。完整日志使用 `dsh-YYYY-MM-DD.log`，warning 与 error 还会写入 `dsh-YYYY-MM-DD.error.log`。单文件达到 10 MiB 后轮转，启动时删除七天前的文件，整个目录保持在 200 MiB 以下。`dsh-desktop.logLevel` 设置控制详细程度，默认为 `info`。

在 macOS 与 Windows 上，从托盘选择 **导出诊断信息…**，应用会在相邻的 `diagnostics` 目录创建 ZIP，并在系统文件管理器中定位它。导出在 Electron 主线程之外执行，会在共享的 50 MiB evidence cap 内收集最近的自有日志和本地 Crashpad `.dmp`，并在存在时包含 `crash-evidence/active-run.json` 标记，同时加入 `system-info.txt`，只保留最新三份 ZIP。创建任何文件前，确认对话框会说明隐私边界。系统会脱敏可识别的凭据，但日志仍可能包含本地路径、工作区 ID、会话 ID、提示词、工具输出或第三方插件消息；crash dump 可能包含进程内存片段。分享诊断包前应先检查内容，公开上传时尤其如此。

故障打开恢复助手时，Beta 会把这次故障保存到数据目录（默认 `~/.dsh-beta`）下的 `logs/dsh-plugin-desktop-beta-failure-<UTC 时间>-<阶段>.log`，“快速恢复”页的 **诊断报告** 可在文件夹中定位该文件。与 DSH 0.2.2 的 Desktop 一样，Beta 还会为这些报告保留近期插件操作：经官方插件管理器进行的安装、卸载、启用和停用（插件页、插件市场和社区市场都经由它），以及 dsh-market 通过桌面端 `desktopPnpm.runPlugin` 执行的插件命令。每条记录只包含操作、包名或插件条目、请求的精确版本、结果或退出码，以及观察到该操作的 Host 运行；其他包说明符可能包含路径或凭据，不会记录。记录保存在 `logs/plugin-operations/`，分两段，每段不超过 256 KiB。报告保存后，Worker 会在 500 毫秒内追加最多 100 条近期记录（不超过 64 KiB）；Host 故障的报告还会写明对应的 `host run`。这些记录只是上下文，不能证明故障原因：通过命令行或手动改文件做的修改不会记录，缺少记录也不代表没有改动。

插件服务（Host）需在启动时限内就绪，否则停止启动并打开恢复助手。默认 120 秒；“桌面设置 → 诊断与恢复”和恢复助手“快速恢复”页的“插件服务（Host）启动时限”卡片可选 60、120、180、300、600 秒或“不限时”，下次启动插件服务时生效，安全模式固定使用 60 秒。不限时会一直等待插件服务就绪；插件服务退出或报错时仍会打开恢复助手，托盘和应用菜单也始终提供恢复助手、安全模式和退出。时限超过 60 秒（包括不限时）时，启动满 1 分钟仍未就绪会发一次系统通知，列出仍在加载的插件并说明恢复助手的入口。超时打开恢复助手时，故障报告紧接在故障之后列出仍在加载的插件条目（条目 id、模块、阶段和已等待时长），日志以 `host.start.pending` 记录同一份列表；列表来自 `host.cordis.patch.yml` 中的 `desktop-next-startup-entries` 插件行，它在启动期间读取 Loader 中尚未完成的条目。“快速恢复”页的时限卡片也会说明这次超时和仍在加载的插件。该设置保存在数据目录的 `desktop-preferences-extra.json`，而不是 `desktop-preferences.json`：已发布的版本遇到后者中不认识的键会进入恢复，却不读取前者，因此降级后仍能启动。前者损坏或值无效时按默认值处理并记入日志。

## 原生生命周期

关闭窗口会隐藏窗口，Host Cordis 树继续运行。托盘可以重新打开窗口、选择激活 profile、打开隔离的 DSH 终端、检查 stable release、通过标准 settings namespace 更改模式，或请求显式退出。Profile 与模式切换都会先 dispose 当前 Cordis 树，再让 Electron relaunch。原生退出、`SIGINT` 与 `SIGTERM` 也会在退出前请求 dispose；超过五秒或收到重复请求时会强制完成最终退出。导航与重定向被限制在确切的 loopback origin；外部 HTTP、HTTPS 与邮件链接由操作系统打开；renderer 启用 `contextIsolation` 与 Chromium sandbox，并关闭 Node integration。

## 打包

Stable 与 Beta 在 Windows、macOS 和 Linux 上均关闭 ASAR。打包后的 Electron smoke 会通过本地文件系统后端验证随包 Cordis 技能。

与上游桌面端一样，安装包在应用旁携带 primary runtime，位于 `Contents/Resources/runtime`（Windows 与 Linux 为 `resources/runtime`）：上游锁文件固定的独立 Python 3.12 及 numpy、pandas、python-docx、python-pptx、openpyxl、Pillow、lxml、XlsxWriter，独立 Node，随包 pnpm，以及每份载荷旁的 Office 技能资源。macOS 安装包带自身 CPU 的载荷，`runtime/arm64` 或 `runtime/x64`，universal 应用两份都带，安装版壳按自身运行的 CPU 选择载荷；Windows 与 Linux 只带 `runtime/x64`。每个打包入口都会在运行各项 gate 之前执行 `scripts/prepare-runtime.ts`：把上游锁文件（`deepseek-harness/scripts/primary-runtime/lock.json`）固定的压缩包和 wheel 下载到 `.desktop-build/downloads`，在 `.desktop-build/runtime/<cpu>` 下组装每份载荷并按上游方式裁剪 NumPy 与 pandas 的测试套件，写入记录产品版本和载荷摘要的 `runtime.json`，校验整棵树，再执行本机能运行的载荷。随后每个 macOS 安装包把自身 CPU 的载荷从这棵树复制到 `.desktop-build/package-runtime`，由 extra resources 打进安装包，因此单 CPU 安装包不带其他 CPU 的载荷。签名的 macOS 发布版在运行 electron-builder 之前先给每个 Mach-O 载荷文件打上带 hardened runtime 和时间戳的 Developer ID 签名，与上游一致；`signIgnore` 阻止 electron-builder 重新签名，universal 合并规则则覆盖这些完全相同的载荷。`afterPack` 钩子、最终产物检查和挂载镜像的校验器会再次检查载荷。Host 挂载上游的 Office 组合：`load_workspace_dependencies` 工具首次使用时把载荷安装到 `<home>/dsh-runtimes/dsh-plugin-desktop-beta-primary-runtime`（按版本区分的目录，因为 Stable 与官方桌面端共用 `~/.dsh`，而该工具会替换清单不同的安装），以及 `office-docx`、`office-pptx`、`office-xlsx` 技能，它们由随包 Node 运行 LibreOffice Kit CLI。打包后的 Host 缺少载荷即失败；开发运行的 Host 在 `yarn prepare:runtime` 执行之前只记录警告并在没有 Office 的情况下启动。

`yarn package:dir` 为当前宿主平台创建未封装目录。如果应用目录缺少 desktop 更新与终端模块、DSH CLI bootstrap、内置 pnpm 入口或物理 deployment package，packaged-runtime gate 会拒绝该产物。Electron Builder 会把根 manifest、desktop runtime 与完整依赖树输出到 `resources/app/`（macOS 为 `Contents/Resources/app/`）；Host profile boot 与 CLI bootstrap 都会使用这棵物理树，因此 DSH profile fallback 的符号链接不会指向虚拟 ASAR 目录。

可编辑的图标工程位于 `build/app-icon.icon`：浅瓷（Porcelain）鲸尾图案，即浅瓷渐变背景上的钴蓝描边 `whale-cobalt.svg`，保留 BETA 徽标。macOS 打包直接把这个分层源工程编译为 `Assets.car`，并声明 `CFBundleIconName`；打包后的应用保留原生 Dock 图标。Apple 编译器同时生成 `build/app-icon.icns`，用于较旧的 macOS 和 DMG 卷图标。Composer 导出的 `build/app-icon.png` 是 Linux 窗口图标，并作为 Windows `build/app-icon.ico` 的来源；ICO 提供常用高 DPI 档位的精确帧，保留对应版本的图案，供应用程序、NSIS 安装器和卸载器使用。它同时生成 Linux 图标集 `build/icons/`：按 hicolor 主题的尺寸，从 16 到 512 像素每档一张 PNG，因为该主题没有 1024 像素目录。Debian 包和 AppImage 把每张装进对应的 `hicolor/<size>x<size>/apps` 目录，桌面环境在这里查找桌面条目的 `Icon=dsh-desktop-beta`。带内边距的 `build/app-icon-mac.png` 仅用于未打包的 Electron 开发运行，此时还没有编译后的应用包。

在 Icon Composer 保存工程后，在安装了 Xcode 27 和 Icon Composer 的 Mac 上，从仓库根目录运行 `corepack yarn icons:export --channel beta`。省略 `--channel` 可一起导出 Stable、Beta 和 Next。加上 `--linux` 则只从已提交的 PNG 重新生成 Beta 和 Next 的 Linux 图标集，无需 Xcode。请同时提交工程、所有导出资源和 `build/app-icon.resources.json`；`corepack yarn icons:check` 可在任何系统上检查资源是否过期或缺失，无需 Xcode。macOS 原生打包要求 Xcode 26 或更新版本；若 `xcode-select` 指向 Command Line Tools，请为打包命令设置 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`，导出脚本则会自动查找完整 Xcode 安装。

`icons:export` 从同一鲸尾图层裁出 `assets/` 中的托盘图：`tray-iconTemplate.png` 及其 `@2x` 图是由 macOS 菜单栏自动着色的模板图；`tray-icon-blue.png` 及其 1.25x、1.5x、2x 图保留 `#3563BF` 描边色，供 Windows 和 Linux 使用。资源记录同样覆盖这些托盘图，`icons:check` 也会拒绝过期的托盘图。

`build/classic/` 保留 Beta 换用鲸尾之前的 DeepSeek 鲸鱼图标。用户可以在桌面设置或设置向导第一页的 **应用图标** 中切换回它。其中的 `app-icon.icon` 是原先的工程，原样恢复；`icons:export` 为它生成除 Linux 图标集以外同样的导出文件，记录在 `build/classic/app-icon.resources.json` 中，并把 Stable 的托盘图原样复制到 `assets/classic/`。对默认的鲸尾图标，它还导出 Icon Composer 的深色（Dark）版本：`build/app-icon-dark.png` 和 `build/app-icon-dark.ico`；经典工程本身就是系统深色背景，深色版本与原图完全相同，因此不单独导出。两套图标各有一张 128 像素的 `app-icon-preview.png`，默认图标另有 `app-icon-preview-dark.png`，桌面设置和设置向导按页面的深浅色主题显示它们；`--linux` 也会重新生成这些缩略图。

在 macOS 上，这一选项更改运行中的应用在程序坞和菜单栏中的图标；已签名的应用包在访达、通知以及应用未运行时的程序坞里仍显示默认图标。Windows 和 Linux 的安装包没有签名，应用在这两个平台改得更彻底。在 Windows 上，应用把这次安装的快捷方式指向所选的 ICO，范围包括两处桌面、两处开始菜单以及任务栏和开始菜单的固定项：只处理以应用名称开头、启动本程序、且仍显示应用自身图标的 `.lnk` 文件，并且每次启动都重新应用一次，因为安装程序会重建快捷方式。为所有用户安装的快捷方式需要管理员权限，保持默认，程序文件本身也是如此。在 Linux 上，应用把安装包的桌面入口复制到 `~/.local/share/applications`，`Icon` 设为所选图片，`TryExec` 设为本程序（卸载安装包后菜单会忽略这份副本），并加上 `X-DSH-Desktop-App-Icon` 标记；选回默认图标时删除副本，没有标记的副本属于用户自己，保持不动；AppImage 只更改窗口和托盘。系统使用深色主题时，窗口、快捷方式和桌面入口显示深色版本，与 macOS 处理分层图标的方式一致：Windows 以任务栏和开始菜单的主题为准，Linux 以应用所跟随的主题为准。托盘图保持不变。安全模式显示默认图标，也不改动快捷方式和桌面入口。

### WSL Linux 无界面检查

在 Windows 工作站上，WSL2 适合覆盖 Linux 无界面的 build、typecheck 和 unit test。请使用 WSL 内部安装的 Linux Node.js，不要使用 WSL 通过挂载的 Windows `PATH` 继承到的 Windows Node.js 或 Corepack shim。使用 `nvm` 时，每个 shell 先执行 `source ~/.nvm/nvm.sh`，再运行 Corepack 命令：

```bash
source ~/.nvm/nvm.sh
git submodule update --init --recursive
corepack yarn install --immutable
corepack yarn workspace dsh-plugin-desktop-beta typecheck
corepack yarn workspace dsh-plugin-desktop-beta test
corepack yarn build
```

从 `/mnt/<drive>` 运行命令是有效的，但会比放在 WSL 原生 ext4 文件系统中的 checkout 更慢。WSL 不能替代真实 Linux 桌面会话来验证托盘、窗口管理器、`.desktop` 集成或安装后 smoke test。

### Windows x64 本地安装包

请使用原生 Windows 电脑（x64 或 arm64），并安装 Git、Node `24.22.3`（或任意 `^24.22.3` 官方发行版，均已包含 Corepack）、**Visual Studio 2022 Build Tools**（或 Visual Studio）及 **“使用 C++ 的桌面开发”** 工作负载（包含 `Microsoft.VisualStudio.Workload.VCTools`、x64 所需的 `Microsoft.VisualStudio.Component.VC.Tools.x86.x64` 或 arm64 所需的 `Microsoft.VisualStudio.Component.VC.Tools.ARM64`，以及 Windows 10/11 SDK），以及 .NET 10 SDK。在全新检出的仓库根目录打开 PowerShell，然后执行：

```powershell
git submodule update --init --recursive
corepack.cmd yarn install --immutable
corepack.cmd yarn dist:win:beta
```

该流程仍不要求 Python，`node-pty` 也继续直接使用内置的 Node-API 二进制，而不会让 Electron Builder 从源码重新编译；**但完整构建（`yarn build`、`yarn check`）和 Windows 打包（`dist:win:beta` / `dist:win-portable:beta`）要求安装 Visual Studio C++ Build Tools（MSVC + Windows SDK）**，用于编译上游的 3 个 Node-API 8 共享纹理模块（`shared-texture-hop`、`shared-texture-ingress`、`frame-forwarding`，缓存于 `.desktop-build\textures-cache\`）以支持原生 Office 只读预览。本地没有安装 MSVC 时，可通过 `corepack.cmd yarn dev:beta` 或 `corepack.cmd yarn fast:dev:beta` 启动开发调试，脚本会给出警告并继续启动（Office 预览回退为 PDF 和表格预览）。

官方 Computer Use bundle 的 Windows provider 发布时不带 helper，这个 helper 由 .NET 10 SDK 发布（需要 `dotnet` 在 `PATH` 中）。每次构建 Windows 安装包时，先检查固定版本的上游 checkout 中的 `@deepseek-ai/dsh-cua-windows` 与安装包安装的版本一致，再在它的 `native/` 源码副本上运行 provider 自己的 `dotnet publish` 参数（锁定还原），把自包含的产物保存在 `.desktop-build/cua-windows/<cpu>/`，源码不变时直接复用，然后复制到 provider 的 `native/bin/win-<cpu>/`，该目录解包在归档旁。缺少 SDK 时打包失败。helper 会让安装后的应用增加约 200 MB。`afterPack` 钩子要求安装包只带本 CPU 的 helper 及其运行时文件；因为 Electron 不加载这些文件，它的库中允许出现与架构无关的 IL；最后启动一次 helper。开发启动时，有 SDK 才构建 helper，没有就不带 helper 启动。

`dist:win` 会拒绝非 Windows 或非 x64 宿主，先执行一组 Windows 可运行的 gate，其中包括 build、全部 TypeScript compiler face、打包与原生 shell 聚焦测试，以及 runtime-closure verifier；随后再构建 NSIS 安装向导，并校验生成的两个 PE 文件。完整跨平台 suite 仍由 CI 持有，因为其中部分 POSIX 执行测试不是 Windows 程序。安装向导支持当前用户安装或提升权限后的所有用户安装，可更改安装目录，会创建开始菜单与桌面快捷方式，并且卸载应用时保留 DSH 用户数据。版本 `2.0.5-beta.2` 会输出到 `dsh-plugin-desktop-beta\dist\DSH-Desktop-Beta-2.0.5-beta.2-x64-Setup.exe`；用于 smoke 测试的未封装程序仍位于 `dsh-plugin-desktop-beta\dist\win-unpacked\DSH Desktop Beta.exe`。

该本地命令会主动移除 Windows 证书变量，并设置 `signExecutable=false`。产物可以安装测试，但没有 Authenticode publisher，因此 Windows 可能显示 Unknown publisher 或 SmartScreen 警告。签名后的 Windows release、证书校验、安装器升级与卸载测试，以及原生 UI 和 sandbox smoke 仍是独立的发布 gate。

### Windows x64 绿色 ZIP 版

在原生 Windows x64 电脑上执行 `yarn dist:win-portable`，生成未签名的单文件绿色版：

```powershell
corepack.cmd yarn dist:win-portable
```

产物为 `dsh-plugin-desktop-beta\\dist\\DSH-Desktop-Beta-2.0.5-beta.2-x64-Portable.zip`。用户解压到任意可写目录后运行其中的 `DSH Desktop Beta.exe`，不需要安装器、管理员权限、开始菜单注册或卸载步骤。它仍会把 profile、日志和缓存写入 Windows 的 Beta 用户数据目录，因此这是便携分发方式，不是把数据完全封装在 exe 旁边的自包含沙箱。绿色 ZIP 不会交给 NSIS 自动更新流程，新版本需要手动替换并重新解压。本地构建没有签名，Windows 可能显示 Unknown publisher 或 SmartScreen 警告；签名后的绿色版仍属于正式发布 gate。

### macOS DMG 冒烟构建

`yarn dist:mac-smoke` 会在原生 macOS 宿主机上构建一个未签名 DMG：默认是 universal 应用，可在 Intel 和 Apple Silicon Mac 上原生运行；设置 `DSH_MAC_SMOKE_ARCH=arm64` 或 `x64` 时只构建该 CPU 的应用，并跳过 universal 合并。CI 的 pull request 构建 `arm64` 版。该命令拒绝非 macOS 宿主，并在打包前运行完整产品 gate：仓库布局与社区契约检查、Market 的 build 与 check，然后再运行 Desktop build、全部 TypeScript compiler face、完整 unit-test suite、runtime-closure 验证、CLI/Loader/profile headless smoke 与 license audit；其中包括对 macOS runner 上已安装的每种受支持 shell 执行真实 login-shell 测试。随后它会在不接触任何签名材料的情况下打包，挂载 DMG，并检查属性列表、主程序执行权限，确认主程序、归档载荷和解释器载荷恰好是该安装包的 CPU，并检查归档旁这些 CPU 的原生文件。该命令与 `dist:win` 的密钥纪律一致：剥离 Electron Builder 能识别的全部 macOS 签名与公证变量、设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`、关闭 notarization，且从不发布。产物没有 Developer ID 签名，因此 Gatekeeper 会在其他机器上拦截它；它的存在是为了让打包回归在人工发布之前就在 CI 中失败。签名并公证的正式发布仍是在持有凭证的 macOS 机器上执行 `yarn dist:mac`。它为每种 CPU 各构建一个 DMG，即 `DSH-Desktop-Beta-<version>-arm64.dmg` 和 `-x64.dmg`，另外构建 universal 的 `-universal.dmg`，供按 CPU 分包之前的版本更新使用，因为这些版本的更新器不发送 CPU。`DSH_MAC_RELEASE_ARCHS` 可以只构建其中一部分，取值为逗号分隔的 `arm64`、`x64` 和 `universal`。所有 DMG 写入 `dsh-plugin-desktop-beta/dist/mac-release/`，发布校验器会逐个挂载检查。演练构建（用 `DSH_BETA_BUILD_VERSION` 设置测试版本的构建）可以再加 `DSH_MAC_SKIP_NOTARIZATION=1`，只签名不公证：应用内更新器会安装它，因为更新器检查的是签名团队；从下载打开时 Gatekeeper 会拒绝它；发布校验器这时也不做 Gatekeeper 与 stapler 检查。其他构建设置这个变量会直接报错。

## 模型体验

无。desktop package 只改变应用组合与原生呈现，不增加任何模型可见的指令、工具、事件或请求字段。

#### KV Cache 影响

无。模型请求仍由同一套 DSH Host 与 client feature plugin 组装。

## 已知限制与暂缓事项

- 添加或删除 profile bundle 后必须重启 DSH Desktop；Launcher 不监听 profile manifest。从托盘选择其他 profile 时会自动完成该重启。
- 切换兼容模式、扩展窗口或增强模式，或修改材质，按设计都会重启应用；存活的 generation 不会热切换 Loader row、slot 所有权或原生材质。
- Linux 不支持扩展窗口与增强模式。Linux 继续使用兼容呈现。
- macOS 与 Windows 托盘终端会提供私有 `dsh`、`pnpm` 与 `node` shim。除此之外，Host runtime 会在当前 Electron 进程的 `PATH` 中公开内置 `pnpm` 命令作为 ambient compatibility，并提供受管 `desktopPnpm` service；这些命令都不会加入系统 `PATH`。Linux 没有 desktop 终端，它的 `<应用> dsh …` 命令只运行内置 CLI。
- 在 Windows 上，ambient `pnpm` 命令与 lifecycle Node helper 是 `.cmd` shim。`desktopPnpm.run()` 会启动准确的已打包 pnpm entry，从而避免 manager process 的 shell lookup；上游 `dsh plugin`、PowerShell 与命令提示符则可通过 command interpreter 解析 ambient shim。第三方插件直接调用 Node `spawn('pnpm', { shell: false })`，或 lifecycle script 直接以 `shell: false` 执行其 `.cmd` `npm_node_execpath`，仍属于不可移植行为，应改用该 service 或 shell-aware 启动路径。
- `dshmarket@1.2.3` 仍是用户可选安装的第三方 package，而不是内置 marketplace。只有重新审计的版本同时消费可选 Desktop service、保留普通 DSH fallback，并包含再分发所需的完整 license notice 后，才会重新评估预装。
- 更新交接只验证下载容器，不验证 publisher 身份。macOS 仍要求用户从已打开的 DMG 替换应用；Windows 会运行已下载的 NSIS 安装器，但本地 `dist:win` 产物没有签名。签名产物、Authenticode/publisher 校验、SmartScreen 信誉与原生升级测试仍是发布 gate。
- 共享 carrier 使用 HTTP 与 WebSocket，而不是 Electron IPC；默认只绑定 loopback，并支持经过明确确认的全接口局域网监听。替换 carrier 需要上游 DSH 提供 transport 扩展点，不属于该独立包的范围。
- Beta 使用固定官方 release 源码构建的 DSH `0.1.6-alpha.2` 运行时分发包；桌面构建解析这些包接口，不直接链接源码 checkout。历史会话由上游迁移到 V3，自动转换旧 PTC 事件和 `code` 预设引用并保留原日志，桌面端不再生成预设别名。旧运行时无法读取 V3 会话。扩展和增强模式接入右侧 Sidebar 的文档预览、分栏和全屏，并通过 keyed `main` 槽位支持独立于会话选择的全局插件面板。
- `package:dir` 是用于 smoke 的未封装产物。`dist:win` 会额外生成未签名的 NSIS 测试安装包，但不会建立 Authenticode 身份或 SmartScreen 信誉。安装与升级行为、原生通知与终端、Windows ACL sandbox，以及每台目标机器上的原生材质外观仍属于目标平台验证边界。

### 诊断级别

在桌面设置的“诊断与恢复”页选择 **诊断级别**。默认的 **标准** 以很小的开销记录启动过程、故障和下文所述的健康状况；**开发者** 另外记录用于排查性能和插件问题的内容。修改立即生效，并同时设定日志级别（标准为 `info`，开发者为 `debug`），日志级别同时控制内核文件日志和开发者记录。开发者级别下追加结构化元数据：Cordis 来源、序号与插件 ID，插件状态，Agent turn/step，模型流的耗时、结果与分块数，工具执行与错误码，重试决策，Host ↔ Electron IPC，HTTP 路由/状态/耗时，Host 标准输出/错误输出，以及桌面界面控制台。每次启动包含 runId，各进程包含 pid 和记录序号，各操作包含 operationId。

开发者级别还会把插件服务记录到各个环节：
- 每个插件的状态变化及每次加载的耗时（`host.plugins plugin.state`），服务的注册和移除及提供该服务的 Loader 条目（`service.changed`），传给运行中插件的配置变更及其耗时（`host.loader entry.patched`），被移除的条目（`entry.removed`），以及 HMR 的文件变更和重载（`host.hmr`）。插件服务就绪前这些只计数，计数并入启动摘要；
- 有事件的每个 30 秒窗口记一条 `host.dispatch dispatch.summary`，按事件名统计分发次数，并列出最频繁的 15 个；
- 模型请求的首包耗时（`firstChunkMs`），失败尝试的服务商状态码、重试等待和请求标识，以及每次重试决策的耗时（含退避等待）；
- 每次工具调用从权限检查到结果的全过程，记为 `host.tools call.result`：等待决定的时间（含用户审批）、决定结果、结果审查耗时和总耗时；
- 子代理运行和工作流的标识、结果和耗时（`host.subagent`、`host.workflow`），不记录工作流名称、代理标签、阶段标题或工作流旁白；
- 子进程的可执行文件名和进程标识，以及退出状态和耗时（`host.subprocess`），不记录参数；启动失败时记录错误代码；
- MCP 服务的每次状态变化，包括重连（`host.mcp status`）；
- `/api` 下每个 Host HTTP 请求的 RPC 端点（`rpc`），不记录查询参数；
- 主窗口中客户端 logger 的 info 和 debug 消息，记为 `renderer.client.log`，在故障上报的额度之外每秒最多 100 条；以及有长帧时每 30 秒一条摘要，汇总 Long Animation Frames API 报告的超过 50 毫秒的动画帧，并写明最长脚本的入口、来源和函数（`renderer.frames long-frames`）。

逐个插件的状态变化、插件快照和服务注册只写入 JSONL 历史（失败的插件除外），以免每次启动的数百条记录把启动过程本身挤出可读日志。每个开发者采集器对每个事件只做常数量的工作：只读事件自身的参数，状态有上限，从不按单个事件读取插件清单、Loader 条目或文件系统。这些采集器只在开发者级别安装，切回标准即移除。

追踪不主动采集提示词、模型输出、工具参数/结果、HTTP/IPC 正文或请求头；错误链、进程输出与控制台文本仍可能含插件自行输出的信息，沿用脱敏、长度上限与界面速率限制。切回标准仍保留错误和原有生命周期日志。Electron 与独立 Host 的日志分别写入现有 logs、logs/host，继续按单文件 10 MiB、每目录 200 MiB 和 7 天轮转；“导出诊断信息”继续生成 ZIP，包含这些日志和原有崩溃证据。未新增操作系统内核或网络抓包。

两种级别下，Beta 也会记录 Host 和插件的健康状况。插件服务就绪时，`host.plugins boot.summary` 列出本次启动中加载最慢的十个插件，每个从插件开始加载算到它进入下一状态，不含等待服务的时间。插件命令（例如 dsh-market 安装）失败时，以 `host.plugins command.output` 记录其 pnpm 输出的最后 4 KiB，并去掉终端颜色；副本在输出进入桌面端管道时取得，读取输出的一方收到的内容不变，取消的命令不记录。MCP 服务每次断线记录首次失败（附最后一次错误）、停止自动重连和恢复（`host.health mcp.*`）。缺少凭据、或在等用户完成 OAuth 授权的服务也按同样方式记录，并写明原因。失败的回合，或中途有模型请求失败的回合，记录一条 `host.health turn.summary`，写明失败请求数和最终失败代码，与结束该回合的错误（`host.agent agent.failed`）并列；失败请求本身只在开发者级别记录。每个结束的插件操作或插件命令记录其结果（`host.plugins operation.*`）。桌面端还会记录超过一分钟没有发来内存样本的 Host 及其恢复（`host.process heartbeat.*`），以及停止响应的主窗口及其恢复（`renderer window.*`）。

Host 每秒采样一次事件循环，对话回合或插件操作进行时改为每 250 毫秒一次。事件循环忙碌期间，采样迟到 500 毫秒（活动时 400 毫秒）即记为卡顿，因此 1.5 秒以上（活动时 650 毫秒以上）的卡顿一定会被记录。开发者级别下，活动时改为每 20 毫秒采样、阈值 100 毫秒，120 毫秒以上的卡顿即可被记录。事件循环空闲时的迟到（例如进程被挂起之后）不算卡顿。卡顿在现有的 30 秒内存推送时上报：先记 `host.health stall.started` 及延迟，恢复后记 `stall.recovered`，附最大延迟和持续的窗口数。延迟是下限：实际阻塞最多再长一个采样间隔。这次推送还把该窗口的事件循环利用率带进内存样本。与 Host 输出一样，这些记录重复时会折叠。它们不含提示词、工具参数或模型输出，也不会触发自动恢复。

插件清单通过官方 `readPluginInventory()` 获取实际启用状态和生命周期阶段。桌面端只把 Loader 交给它，因此它不会读取日志用不到的显示元数据（否则每次调用都要读每个插件的清单文件、语言包和图标）。清单只在固定时机读一次（Host 就绪、插件变更完成、切换到开发者级别时），从不按单个插件事件读取。可选的官方 Inspector 可用时，通过 `ctx.inspector.cordis.getTree()` 获取运行时来源、版本序号、连接状态和截断标记等元数据，桌面端不自行重建其拓扑。会话元数据使用官方 `session/event` 事件，保留原始事件类型、序号和时间，便于与 Session Log 对照。原始会话和聊天数据查看、NodeJS 调试及出站 fetch 抓取由官方开发者工具提供；桌面端保留操作耗时、进程/IPC 诊断、日志留存和诊断导出。开发者级别不会自动开启官方抓取工具，也不会将其原始正文复制到导出包。
