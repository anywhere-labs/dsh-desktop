# DSH NEXT

[English](README.md) | 中文

基于 DeepSeek Harness **0.2.3-alpha.4** 的独立实验包。主窗口直接加载官方发布的 `@deepseek-ai/dsh-web-frontend`，复用官方 Web 应用、插件管理器和基本桌面样式；Next 添加系统托盘、桌面设置和工具、Profile、恢复、Agents Anywhere 手机远控、社区市场和 dshmarket。

## 开发与验证

在外层仓库根目录执行，使用 Node.js `^24.22.3`，以及 Corepack 提供的 Yarn 4.18.0：

```sh
git submodule update --init --recursive
corepack yarn install --immutable
corepack yarn check:next
corepack yarn dev
```

`check:next` 构建市场与 Next，执行类型检查、单元测试、官方前端与沙箱 preload 检查，以及临时目录中的真实 Host 检查，不打开图形应用。后者使用离线本地测试插件验证 pnpm、通过官方插件管理器完成的市场开关与卸载、鉴权、Profile 切换和恢复后启动，并清理测试进程与文件。额外的真实运行时检查覆盖原生 HTTP/WebSocket 访问限制、浏览器访问切换、损坏清单、独立安全模式、全局补丁修复与进程退出。

`dev`（或其别名 `dev:next`）是显式的图形启动命令，日常本地开发可用 `corepack yarn fast:dev`（或 `fast:dev:next`）跳过 `dshmarket` 与 Agents Anywhere 的刷新检查；启动稳定版请用 `corepack yarn dev:stable` / `fast:dev:stable`，Beta 版用 `corepack yarn dev:beta` / `fast:dev:beta`。缓存跳过未改动包可用 `corepack yarn fast:build`，已有构建可用 `corepack yarn start:next` 启动。`dev` 和 `start` 都会在壳启动前于 `.desktop-build/runtime` 下准备随包解释器载荷，与上游桌面端的开发启动器一致，因此开发运行中也有 Office 技能。和该启动器一样，它们只准备壳所运行 CPU 的那份载荷，打包时才会同时准备 macOS 两种 CPU 的载荷。首次启动会下载该 CPU 锁定的压缩包和 wheel。在 Windows 上，完整构建（`corepack yarn build`、`corepack yarn check:next`）和打包要求安装 **Visual Studio 2022 Build Tools**（“使用 C++ 的桌面开发”工作负载：`Microsoft.VisualStudio.Workload.VCTools`、x64 对应的 `Microsoft.VisualStudio.Component.VC.Tools.x86.x64` 或 arm64 对应的 `Microsoft.VisualStudio.Component.VC.Tools.ARM64`，以及 Windows 10/11 SDK），以编译 3 个 Node-API 8 共享纹理模块（`shared-texture-hop`、`shared-texture-ingress`、`frame-forwarding`，缓存于 `.desktop-build/textures-cache/`）供原生 Office 只读预览使用；macOS 上则使用 Xcode Command Line Tools 的 `clang++`。本地执行 `dev` / `fast:dev` 时，如工具链存在会自动编译并缓存这些原生模块，缺失时则输出警告并回退到 PDF 和表格预览继续启动（Windows 上缺少 `.NET 10 SDK` 时也会跳过官方 Computer Use helper 继续启动）。Electron 二进制尚未缓存时会下载。需要额外检查真实 Electron Node 模式时，先完成构建，再运行：

```sh
corepack yarn workspace dsh-desktop-next verify:host:electron
```

此检查不打开 Electron 窗口。主窗口呈现、原生对话框和真实手机连接仍需手动验收。

CI 还会在 Linux 中运行 `xvfb-run --auto-servernum corepack yarn workspace dsh-desktop-next verify:protocol --no-sandbox`。此独立测试使用真实 Electron 渲染进程、自定义协议和临时 Host，在关闭普通浏览器访问时验证市场源操作，并拒绝其他页面来源的请求。它不属于跨平台的 `check:next` 命令；关闭沙箱的参数仅用于这个隔离的 CI 进程。

同一 Linux/Xvfb 环境中的 `verify:sidebar-browser --no-sandbox` 使用同时返回 `frame-ancestors 'none'` 和 `X-Frame-Options: DENY` 的本地测试页，验证 iframe 被拦截、凭租约挂载的真实访客页成功加载、访客自身的安全设置、应用 Cookie 与 preload 隔离、原生历史、伪造租约被拒、工作区分区隔离，以及释放后的清理。跨平台的 `verify:window-controls` 则通过模拟原生接口检查官方工具栏、分栏缩放、弹窗遮挡、标签切换与关闭，并验证普通 Web 客户端仍使用 iframe。

macOS 侧栏和标题栏回归检查会用临时数据目录，在无界面的 Chromium 中运行官方前端的 Desktop 启动分支。测试使用与 Next 相同的入口文档，通过模拟的 preload 接口提供真实 Host 注入，并断言已进入 Desktop 传输模式；随后验证选择工作区之前与创建真实空白会话之后的官方顶栏，首页及插件列表／详情页可重新展开侧栏，以及官方的 `data-window-drag` 行。调整窗口大小或收起侧栏后，会话顶栏应保留拖动区域；弹窗 Portal 和交互控件继续遵循官方的拖动排除规则。测试还会打开官方设置中的“桌面设置”分区，验证设置和 Profile 操作，并在没有 Host 依赖时渲染独立恢复窗口的实际构建产物。这些浏览器检查使用模拟的原生 IPC。构建后，首次安装测试浏览器并运行：

```sh
corepack yarn workspace dsh-desktop-next exec playwright install chromium
corepack yarn workspace dsh-desktop-next verify:window-controls
corepack yarn workspace dsh-desktop-next verify:onboarding
```

设置 `DSH_NEXT_TEST_BROWSER_CHANNEL=chrome` 可使用已安装的 Google Chrome。截图保存在 `dsh-desktop-next/.desktop-next/verification/`。macOS 原生窗口拖动仍需手工验证。Next 使用官方前端的窗口拖动区域归属、交互控件排除规则、弹窗 Portal 几何布局和 Electron 拖动区域重算监听器。会话顶栏和插件页顶栏各自持有拖动区域；官方框架把侧栏和新会话控件放在 macOS 红黄绿按钮旁。Next 不增加标题行拖动覆盖、固定标题带、侧栏控件定位或弹窗／全屏拖动覆盖。唯一的例外是这些行下方滚动区里的内容：Chromium 收集拖动区域时不按滚动容器裁剪，滚到行下面的控件会把自己的整个盒子从行里减掉。`src/client/styles.ts` 去掉这些盒子以及插件页顶栏收起后未绘制的部分，`verify:window-controls` 对每一行都带一组只用官方规则的对照。

## 应用图标资源

`build/app-icon.icon` 是可编辑的 Icon Composer 工程：浅瓷（Porcelain）鲸尾图案，即浅瓷渐变背景上的钴蓝描边 `whale-cobalt.svg`，并保留 NEXT 徽标布局。在安装了 Xcode 27 和 Icon Composer 的 Mac 上，从仓库根目录运行 `corepack yarn icons:export --channel next`，可更新 `build/app-icon.png`、Windows 使用的 `build/app-icon.ico`、Linux 图标集 `build/icons/`、原生编译生成的 `build/app-icon.icns`、开发运行的 Dock 图标 `build/app-icon-mac.png` 和 `assets/` 中的托盘图。这些文件需与 `build/app-icon.resources.json` 一起提交；`corepack yarn icons:check` 可在任何系统中无界面验证。

Next 的 macOS 打包与 Stable、Beta 一样，直接使用分层 `.icon` 源工程编译 `Assets.car`。PNG Dock 图标仅用于未打包的开发运行；Windows 和 Linux 窗口分别使用 ICO 与 PNG 导出资源。

Linux 图标集按 hicolor 主题的尺寸，从 16 到 512 像素每档一张 PNG。Debian 包和 AppImage 把每张装进对应的 `hicolor/<size>x<size>/apps` 目录，桌面环境在这里查找桌面条目的 `Icon=dsh-desktop-next`；该主题没有 1024 像素目录，只有一张 1024 像素的 PNG 会让启动器和任务栏找不到图标。`corepack yarn icons:export --channel next --linux` 只从已提交的 `build/app-icon.png` 重新生成这组图标，无需 Xcode。

托盘图从同一鲸尾图层裁出：`assets/tray-iconTemplate.png` 及其 `@2x` 图是由 macOS 菜单栏自动着色的模板图；`assets/tray-icon-blue.png` 及其 1.25x、1.5x、2x 图保留 `#3563BF` 描边色，供 Windows 和 Linux 使用。

`build/classic/` 保留 Next 换用鲸尾之前的 DeepSeek 鲸鱼图标，用户可以切换回它。其中的 `app-icon.icon` 是原先的工程，原样恢复；`icons:export` 为它生成除 Linux 图标集以外同样的导出文件，记录在 `build/classic/app-icon.resources.json` 中，并把 Stable 的托盘图原样复制到 `assets/classic/`。对默认的鲸尾图标，它还导出 Icon Composer 的深色（Dark）版本：`build/app-icon-dark.png` 和 `build/app-icon-dark.ico`；经典工程本身就是系统深色背景，深色版本与原图完全相同，因此不单独导出。两套图标各有一张 128 像素的 `app-icon-preview.png`，默认图标另有 `app-icon-preview-dark.png`，桌面设置和设置向导按页面的深浅色主题显示它们；`--linux` 也会重新生成这些缩略图。

在 macOS 上，这一选项更改运行中的应用在程序坞和菜单栏中的图标；已签名的应用包在访达、通知以及应用未运行时的程序坞里仍显示默认图标。Windows 和 Linux 的安装包没有签名，应用在这两个平台改得更彻底。在 Windows 上，应用把这次安装的快捷方式指向所选的 ICO，范围包括两处桌面、两处开始菜单以及任务栏和开始菜单的固定项：只处理以应用名称开头、启动本程序、且仍显示应用自身图标的 `.lnk` 文件，并且每次启动都重新应用一次，因为安装程序会重建快捷方式。为所有用户安装的快捷方式需要管理员权限，保持默认，程序文件本身也是如此。在 Linux 上，应用把安装包的桌面入口复制到 `~/.local/share/applications`，`Icon` 设为所选图片，`TryExec` 设为本程序（卸载安装包后菜单会忽略这份副本），并加上 `X-DSH-Desktop-App-Icon` 标记；选回默认图标时删除副本，没有标记的副本属于用户自己，保持不动；AppImage 只更改窗口和托盘。系统使用深色主题时，窗口、快捷方式和桌面入口显示深色版本，与 macOS 处理分层图标的方式一致：Windows 以任务栏和开始菜单的主题为准，Linux 以应用所跟随的主题为准。托盘图保持不变。安全模式显示默认图标，也不改动快捷方式和桌面入口。

## 使用

在官方主界面中打开 **设置 → 桌面设置**。页面分为四个标签页：**通用**（窗口外观和应用图标、通知、后台运行、系统权限、设置向导和应用更新）、**Profile 与数据**（Profile 和数据目录）、**浏览器与局域网**（浏览器和局域网访问）以及**诊断与恢复**（诊断级别、开发者工具、插件服务（Host）启动时限和恢复助手）。“浏览器与局域网”页提示插件市场和远程控制设置已移至插件页面；点击“前往插件页面”会关闭设置弹窗，并在同一主窗口打开插件页。托盘的 **设置…** 和 `CmdOrCtrl+,` 会唤起主窗口，打开同一个官方设置弹窗，不再创建独立设置窗口。恢复和 Profile 工具保留现有窗口。Host 启动失败时，设置快捷入口会打开恢复助手。切换 Profile 会先保存选择，等待原 Host 退出后完整重启应用；更改端口仅重启 Host，两者都会中断当前任务。浏览器和局域网访问开关即时生效，无需重启。

- **托盘与后台运行：** 沿用原桌面版的常用项顺序：打开主窗口、重新加载界面、退出并重启、打开 DSH 终端、导出诊断、进入／退出安全模式、Profile 选择与新建。另保留桌面设置和恢复助手入口；原生菜单跟随应用内语言。开启后台运行且托盘可用时，关闭主窗口不会停止 Host 和远控连接。退出、退出并重启和安装更新前，与官方桌面端一样先询问运行中的 Host 会中断什么，只有任务正在运行或已加载的会话设有定时任务时，才用官方措辞弹出确认；自带警告对话框的重启以及系统关机、注销不会重复询问。明确退出或重启应用时，先隐藏已有窗口，再等待 HTTPS 入口与 Host 清理完成，最后退出或重新启动应用；仅重启 Host 时保留主窗口。系统托盘不可用时，关闭主窗口会退出应用，避免留下无法重新打开的进程。
- **侧边栏浏览器：** 桌面应用复用官方浏览器工具栏，由隔离的 Electron `WebContentsView` 承载网页。GitHub 等禁止 iframe 嵌入的网站按顶层页面加载，保留 CSP 与 `X-Frame-Options`。前进、后退与地址栏跟随真实导航。视图跟随分栏尺寸和缩放，避让调整宽度的拖动区域，在弹窗或其他分栏遮挡时隐藏，并随标签关闭或渲染器退出而释放。每个标签使用临时会话，不含应用 preload、应用 Cookie、Node 接口、下载或自动授权。普通 Web 客户端继续使用官方 iframe。
- **DeepSeek 充值与用量：** 与官方桌面端一致，官方账号插件的充值和用量入口（首次引导的额度页、额度不足提示以及**设置 → 账号与余额**）会在主窗口上叠加一个 Electron `WebContentsView` 打开 DeepSeek 开放平台页面。Host 经私有 IPC 把已登录账号的开放平台凭证交给主进程；只有该页面自己的沙箱 preload 在开放平台域名下才能拿到 token。支付等外部链接在系统浏览器中打开。每个账号使用独立的存储分区，页面关闭和应用退出时都会清除其中的登录数据（cookie、IndexedDB、缓存和 service worker）。
- **文件操作：** 官方图片和文件右键菜单提供**复制图片**、**下载**和**另存为…**，由只接受主应用页面的原生文件操作实现。**下载**在 Downloads 目录中预留不重名的文件名，**另存为…**在该目录打开原生保存对话框；完成后返回目标路径，菜单提示可通过现有的 Host 路径打开 API 显示文件。两者都使用 Chromium URL 下载，并通过私有 URL fragment 与会话日志导出等普通 Chromium 下载互不干扰。`DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS` 限定 Chromium 创建下载前的启动期限（300000 毫秒），不限制原生保存对话框的停留时间；网络错误中断的下载会立即失败，不会等待恢复。复制跨域图片时，主进程在内存会话中通过 Chromium 网络栈读取，因此与显示该图片的窗口一样遵循系统代理和证书。这些读取不携带凭据，逐次校验重定向，拒绝应用 Host 及其回环别名，在主框架导航时终止，并使用 `DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS`（30000 毫秒）与 `DSH_DESKTOP_IMAGE_READ_MAX_BYTES`（67108864 字节）。随后渲染进程把图片转换为 PNG 并写入 Clipboard API。
- **文件拖拽：** 从对话或文档预览中拖出图片时，与官方桌面端一样通过 Electron 原生拖拽交付文件；只有主应用页面可以准备或开始拖拽。会话可读取的工作区图片直接出借原文件：Host 通过其文件系统服务授权，并经私有 Host IPC 通道返回路径、大小和 SHA-256，渲染进程因此从不提供路径；主进程在拖拽开始前再次校验摘要并确认文件未变。其他图片以及 Host 不出借的工作区文件会复制到私有临时目录，总计不超过 64 MiB；已交付的副本保留 60 秒供接收方读取，应用退出时删除全部副本。服务器未发送 CORS 头的跨域图片仍使用 Chromium 自身的图片拖拽。
- **桌面设置：** 应用图标、后台运行、macOS 透明材质、本机和局域网访问、日志级别、插件服务（Host）启动时限，以及用户回合完成／失败时的独立通知开关。后台任务不发送通知。沿用原桌面版的分组卡片、Profile 选择和通知开关；开关与材质即时保存。官方设置顶部提供终端和重启菜单，包含重新加载界面、重启应用和重启到恢复模式。与原桌面版保持一致，Windows 不提供材质选项，始终使用不透明窗口；旧的 Acrylic 或 Mica 偏好按关闭读取。通知还需系统授权，仅在主窗口未聚焦时显示。成功通知以本轮用户消息为标题、AI 最后一条可见回复为正文，过长内容会截断；失败通知显示通用状态，子代理和自动回合不发送通知。
- **插件服务（Host）启动时限：** 插件服务需在时限内就绪，否则停止启动并打开恢复助手。默认 120 秒；“桌面设置 → 诊断与恢复”和恢复助手的“快速恢复”页可选 60、120、180、300、600 秒或“不限时”，下次启动插件服务时生效。手动写入的 60 到 600 之间的整数秒同样有效。选择不限时后会一直等待插件服务就绪；插件服务退出或报错时仍会打开恢复助手，托盘和应用菜单也始终可以打开恢复助手、进入安全模式或退出。时限超过 60 秒（包括不限时）时，启动满 1 分钟仍未就绪会发一次系统通知，列出仍在加载的插件并说明恢复助手的入口；就绪、失败或停止后撤回通知。安全模式固定使用 60 秒。
- **Profile：** 首次启动和隔离的安全模式默认使用 `desktop`。已有的选择继续保留，包括此前名为 `default` 的 Profile；不会重命名或覆盖已有目录。支持新建、切换、打开目录或移除未使用的 Profile。托盘的新建入口直接聚焦名称，创建后可切换；损坏的清单或缺少 Next bundle 的 Profile 标为不可用，切换当前 Profile 不会重复重启。移除操作将文件移入恢复备份目录，当前 Profile 和 `desktop` 不可移除。Profile 分别保存插件依赖、激活列表和补丁；会话、设置和凭据仍按上游规则在同一个 Next home 内共享，不提供账号或数据隔离。
- **首次引导：** 先按桌面端自己的 Profile 完成记录或主动重新打开请求判断是否显示桌面设置。需要引导时，在启动 Host 之前先打开轻量独立欢迎窗口，展示 Next 六步引导流程：欢迎、插件市场、远程控制、Computer Use（Next，含现有系统权限弹窗）、浏览器访问、恢复说明。欢迎页提供应用图标选项；与其他选项不同，它选中即保存并生效，跳过引导也会保留。返回保留草稿；完成时保存 Profile 功能、浏览器访问设置和 Computer Use provider，最后记录完成，随后按所选配置一次性启动 Host 并打开主窗口；跳过保留原配置并启动 Host。主窗口打开后，通过续接槽展示 DeepSeek 账号登录引导卡片（完成引导后），随后交由官方按账号、API Key 和官方进度独立判断是否显示账号引导；两者不代替对方完成或重置记录。未完成的引导下次继续，已完成的 Profile 不自动重复（修复 Profile 会重置这些选择，修复后会再次引导），安全模式和恢复模式绕过桌面引导。“桌面设置 → 通用 → 设置向导”可确认重启并带入当前配置。
- **插件市场：** 新 Profile 默认不启用插件市场。官方**插件**页顶部的开关可启用或停用上次在当前页面选择的市场；没有选择记录时默认启用 `dsh-community-market`。也可直接选择 `dsh-community-market` 或 `dshmarket`。选项复用旧版桌面的名称、说明和仓库链接。选择一个市场时，官方插件管理器会在同一次操作中停用另一个，并保留已安装的插件。社区市场保留侧边栏入口；dshmarket 保留**设置 → 插件市场**入口。社区市场沿用发现、来源管理、安装预览、确认安装、启用/停用开关和卸载流程。包操作通过官方插件管理器执行，无需重启即可生效；macOS 和 Windows 也支持市场中的终端入口。
- **手机远控：** 在**插件**页顶部通过独立开关启用 `@agents-anywhere/dsh-bridge-next`（默认关闭）。开关左侧的齿轮打开现有手机连接弹窗，也可从侧边栏进入；启用后齿轮才可使用。AA 使用默认状态目录（`~/.agents-anywhere/dsh-bridge-next`），与 Stable/Beta 及其他 Next Profile 共享登录、设备绑定和 Connector 设置。启用状态仍按 Profile 保存；切换 Profile 会停止旧 Host 和其中的远控连接。旧版 Next 生成的逐 Profile 状态目录覆盖会在下次 Host 启动时移除。原状态目录保留，不自动合并凭据；只在旧隔离目录中登录过的用户可能需要重新登录。多个版本同时运行时，仍受 AA 的共享状态所有权检查约束。
- **桌面工具：** 打开数据、Profile 和日志目录，刷新界面，打开开发者工具，导出诊断，以及打开 macOS/Windows 终端。终端提供当前安装的 `dsh`、`pnpm` 和基于 Electron 的 `node`，其中 `dsh` 的插件命令始终使用内置 pnpm，与终端 `PATH` 解析到哪个 `pnpm` 无关；应用处于安全模式时，终端仍选择原 Profile。

市场、远程控制和 Computer Use（Next）位于普通插件列表上方，并与列表的内容宽度对齐。远程控制和 Computer Use（Next）上下排列，设置齿轮位于各自开关左侧。两个市场和远控 bundle 不再重复显示为普通插件卡片。开关仍调用官方管理器，选择保存在当前 Profile 中；已有 Profile 如果同时开启了两个市场，会提示用户选择其中一个。两个市场安装的 bundle 插件仍在普通列表中管理，可继续启用、停用和卸载。dshmarket 自己的插件停用逻辑保持原样。旧 `desktop-next.features.json` 中的选择只迁移一次到 `package.json`，以后启动遵循官方管理器的设置。

侧边栏扩展入口复用原桌面的底部布局：多个入口纵向排列在设置上方，数量较多时在限定高度内滚动，保留工作区列表空间。

**自动化任务**位于官方“插件”分组，沿用上游插图、实验性标记、原生启用开关和组件详情。它是可选插件，默认关闭。Next 保留现有的 Schedule 选择及其旧版 Profile 迁移，不另设独立的“定时任务”卡片。

**Beta 插件。** 在「插件 → Beta 插件 → 更多」中，OAR 子智能体随应用提供，默认关闭。IM 即时通讯与侧栏对话（`/side`）按需安装，点击右侧「安装」可安装与当前 DSH 匹配的版本，安装后通过同一位置的开关启停。Office 只读预览随应用提供，默认关闭。在「插件 → 实验性插件 → 更多」中启用后，它也会出现在插件主列表中。macOS 和 Windows 通过 Electron 共享纹理桥显示原生 Office 预览。Linux 或 GPU 不支持时使用现有的 PDF 和表格预览。官方连接器可在「实验性插件」中开启「连接器」后管理。

**OAR 子智能体。** **插件**页在「Beta 插件」中首先列出 OAR 子智能体。它的开关默认关闭，打开后启用官方 `@deepseek-ai/dsh-experimental-subagent-oar` 提供方。Next 将它作为可选组合包随安装提供，组合方式与提供方 README 的示例一致，只有 Claude Code 的权限模式不同：Codex 以 `-c sandbox_mode="workspace-write"` 启动，Claude Code 以 `--permission-mode acceptEdits --permission-prompts none` 启动，两者都能修改任务目录里的文件。其他需要确认的操作（例如大多数 shell 命令），Claude Code 一律拒绝，除非它自己的设置已预先放行（`permissions.allow`）；示例中的 `dontAsk` 会让它只能读。模型通过 `subagent_oar` 工具把一个独立文本任务交给其中之一。每个任务都使用本机已安装的 Codex 或 Claude Code 命令行，以及该命令行自己的登录和设置，因此请先安装并登录。这些进程在 DSH 的命令沙箱之外运行，它们自身的审批请求也不会转到 DSH 界面。点卡片标题会打开官方插件页，列出该组合包的三行。在这个页面上，每个提供方行的「配置」入口会打开它的启动选项：Claude Code 可选只读、可改文件（默认）、自动审核或完全放行；Codex 可选只读、可写工作区（默认）或不限制。保存后，官方配置编辑器把选择记录到当前 Profile 的补丁里并重启这一行，之后委派的任务按新设置启动；重新选回默认会删除这条覆盖。这一行必须在运行才能修改。该版本以普通包发布这个提供方；`patches/dsh-experimental-subagent-oar@<version>.patch` 在安装时为已安装的包加上组合包声明。

**发布版默认隐藏的官方插件。** DSH 0.2.2 把 LiveShare、Ralph 和会话搜索标为默认不列出，官方插件管理器要等 Profile 启用它们后才会显示。Next 通过版本限定的补丁（`patches/dsh-experimental-liveshare@<version>.patch` 以及 Ralph、会话搜索对应的补丁）在**插件**页像其他可选组合包一样列出它们。包里没有 `meta.detail` 文档时，插件详情页在中文界面显示中文 README 译本（例如 `README.zh.md` 或 `README_CN.md`），在其他语言界面显示英文译本（例如 `README.en.md`），都没有时才回退到 `README.md`（`patches/dsh-plugin-detail@<version>.patch`）。

**更新后的按需插件。** 官方 Codex、Claude Code 子智能体和「连接器」页的官方连接器按需安装到 Profile，版本锁定为安装它们时的 DSH 版本。它们依赖的 DSH 包由 pnpm 放在 Profile 的 `node_modules` 顶层，运行时解析会优先使用这些副本，而不是安装包自带的。更新到其他 DSH 版本后，核心插件会因此加载旧副本，子智能体工具随之消失，或者 Host 无法启动；这些插件本身也不再匹配新版本。因此，Next 在 Host 解析 Profile 之前，用内置 pnpm 离线移除为其他版本安装的按需插件，效果与在**插件**页移除相同，并在日志中写明移除了哪些。之后可从对应的插件页面重新安装当前版本。移除失败只记录日志，Host 照常启动，下次启动时重试。

**插件页返回位置。** 在**插件**页从插件详情、组件详情或「更多」页返回时，列表、「更多」页或标签页会回到离开时滚动到的位置。官方页面的所有视图共用一个滚动容器，不为每个视图记录位置，所以返回后列表会回到顶部。打开新页面时仍从顶部显示。该行为由 `patches/dsh-client-ui-plugin-manager@<version>.patch` 加入。

**侧边栏固定状态。** 侧边栏显示哪些导航项、哪些收进「更多」，重启后仍会保留。官方侧边栏只把这些选择保存在内存里；`patches/dsh-client-ui-sidebar@<version>.patch` 借助官方 store 的 localStorage 持久化，把它们保存在 Desktop 自己的键 `dsh-desktop.sidebar.panel-pins` 下。窗口存储位于数据目录中，所以所有 Profile 共用这些选择；通过浏览器访问打开的浏览器各自保存。存储的值如果不是导航项 id 列表，就会被丢弃，所有导航项重新显示。

### 浏览器与局域网访问

浏览器访问默认关闭。启用本机访问后可获得经过认证的本机登录链接；启用局域网访问后，另设 HTTPS/WSS 入口，Host 仍只绑定 `127.0.0.1`。端口默认为 `0`，由系统自动分配。访问开关无需重启 Host。关闭浏览器访问也会断开已有的浏览器 WebSocket，而原生窗口连接和正在运行的任务继续保留。更改端口需要重启 Host；局域网地址在启动时读取，切换网络后需要重启。

设置页显示完整的本机登录地址，并为每个局域网地址单独显示一条 HTTPS 登录地址，包含浏览器登录 `token`。每行可以打开或复制该行的完整地址。登录链接通过校验发送方的原生 IPC 单独读取，不进入通用运行状态或诊断导出。设置页还可导出本机的公共 CA 证书。在其他设备上信任该证书前，请核对 SHA-256 指纹。登录链接可授予访问权限，只应与可信设备共享。CA 私钥由系统安全存储加密；安全存储或可用局域网地址缺失时，HTTPS 入口保持关闭，界面显示原因。原生窗口的访问凭据不会进入登录链接，局域网入口也会移除这类凭据。

### 无桌面环境的 Linux

在既没有 `DISPLAY` 也没有 `WAYLAND_DISPLAY` 的 Linux 上（例如服务器或 SSH 会话），应用会在初始化界面之前，改用 Chromium 的 headless 平台（`--ozone-platform=headless`）重新启动自己。因此直接运行 `dsh-desktop-next` 会继续运行，不再因 "Missing X server" 退出。在有显示的环境里自行加上 `--ozone-platform=headless`，也按同样方式启动。这样启动时运行当前选中的 Profile，不建托盘、不开窗口、不弹原生对话框：

- 跳过首次设置，效果与设置页的**跳过**相同，远程控制、插件市场和电脑操作都保持关闭。
- 自动打开浏览器访问并保存。访问范围只限本机，除非用户之前已允许局域网访问。Host 就绪后，终端会打印登录链接，以及从其他电脑转发端口用的 `ssh -L` 命令。链接带有 Host 的登录凭据，请勿分享。每次 Host 启动都会打印新链接，已经登录过的浏览器保持登录。再运行一次命令：已在运行的实例如果是在无桌面环境中启动的，会在它自己的终端或服务日志里再打印一次链接；如果它运行在桌面上，链接在它的设置里。登录 DeepSeek 账号时打印登录页链接，不打开浏览器。
- 在浏览器中可通过**设置 → 服务设置**经认证的同源 Host 路由（兼容子路径反向代理）管理运行中的服务：以页内确认弹窗完成 Profile 新建、切换与移除，只读查看数据目录和当前 Profile 目录，锁定开启的浏览器访问、局域网 HTTPS 开关与浏览器下载 CA 证书，刷新页面及重启插件服务或整个应用，调整诊断级别与 Host 启动时限，浏览器直接下载诊断 JSON，以及浏览器内检查更新与查看发布页。窗口外观、托盘、系统权限、本地目录打开、开发者工具和恢复助手等桌面专用功能不会暴露给普通浏览器。
- 数据目录与上次不同时，直接使用本次目录并给出提示。用 Ctrl+C 或服务管理器停止时，不再询问正在运行的任务；Host 插件请求重启时，直接重启 Host，不再询问。出错时打印原因、日志文件和故障报告，以状态码 1 退出，不打开恢复助手。安全模式没有浏览器访问，会直接退出。

以 root 运行时，Chromium 在这些代码运行之前就要求加 `--no-sandbox`。系统不允许非特权用户命名空间时，沙箱还要求 `chrome-sandbox` 归 root 所有并带 setuid 位（tar.gz 安装可执行 `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`），否则同样需要加 `--no-sandbox`。

### 原生权限与 Computer Use

Computer Use（Next）旁的齿轮，以及**设置 → 桌面设置 → 通用 → 授权设置**，都使用应用内授权弹窗，复用官方 Modal、Button 和 StateDot 组件。弹窗显示屏幕录制、macOS 辅助功能和麦克风的权限状态。打开弹窗时只查询权限；用户点击按钮后才请求系统授权或打开对应的系统隐私设置。macOS 系统设置中的权限变更可能需要重启应用。macOS 对屏幕录制和辅助功能没有“尚未询问”状态：两者在授权出现前都显示为未授权并保持可请求，屏幕录制的请求就是首次截屏尝试触发的系统弹窗；弹窗会说明开启屏幕录制后 macOS 会要求重新打开应用，以及系统设置中仍显示开启的辅助功能条目属于更早一次构建的签名，需要移除后重新添加。Windows 麦克风限制提供隐私设置入口；平台不支持的状态查询返回 `unknown`，不假定已经授权。

Next 向原生客户端插件和 Host 插件提供 Cordis 服务 `desktopPermissions`。从 `dsh-desktop-next/permissions` 导入类型，并注入 `desktopPermissions`；普通浏览器客户端没有此服务。方法为 `query(permission)`、`request(permission)` 和 `openSettings(permission)`，权限名称包括 `microphone`、`screen`、`accessibility`。结果包含 `status`、`canRequest` 和 `canOpenSettings`。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from 'dsh-desktop-next/permissions'

export const inject = ['desktopPermissions']

// 从原生客户端插件的“录音”按钮中直接调用。
export async function record(ctx: Context) {
  const state = await ctx.desktopPermissions.request('microphone')
  if (state.status === 'denied' || state.status === 'restricted') return
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  // 将流交给录音器；结束录音时停止所有 track。
  return stream
}
```

客户端请求必须由当前前台窗口中的用户操作触发。Host 请求不能模拟用户点击：它会在主窗口显示授权弹窗，并返回当前系统状态，插件应在用户授权后重新查询。在前端挂载前发出的原生设置请求会保留，待界面就绪后交付。Host IPC 关联请求与响应，设置超时，并在卸载时拒绝尚未完成的请求。每次查询都会重新读取系统状态。

屏幕共享应在用户点击“共享”时直接调用 `navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })`。macOS 15 及以上使用 Electron 的系统选择器，其余系统使用原生菜单选择来源，不自动选择屏幕。系统选择器的单次共享授权可能不同于全局屏幕录制权限。权限服务本身不录制媒体，屏幕共享也不授予电脑输入控制能力。打包 Next 时保留产品自己的 `NSMicrophoneUsageDescription`，主应用和 Helper 签名直接使用固定上游 checkout 中的 `apps/desktop/scripts/macos-entitlements.plist`。语音输入通过 `getUserMedia` 触发 Chromium/macOS 的录音授权，语音插件旁不再提供额外权限按钮。

Computer Use（Next）是桌面端自带的电脑操作，基于内置的官方 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native`，**默认停用**。在**插件**页顶部的 Computer Use（Next）分区中启用，并查看实际加载状态。入口复用官方插件槽位、开关和插件管理服务；Profile 条目 ID 为 `computer-use-cua-driver-native`。操作和截图沿用现有对话工具卡片及图片附件；理解截图需要模型路由声明支持图片输入。开关左侧的齿轮打开授权弹窗。默认情况下，会话运行 `/computer-use` 后才加载其工具和提示词，`/computer-use off` 将其移除；也可在其插件页改为在所有会话中常驻。

**官方 Computer Use。** dsh 0.2.2 新增 macOS 上的官方 Computer Use bundle `@deepseek-ai/dsh-cua-bundle`，dsh 0.2.3 又为它加入实验性的 Windows provider `@deepseek-ai/dsh-cua-windows`。官方发布版把它作为可选组合包随安装提供，Next 同样随安装包提供；0.2.2-alpha.3 到 0.2.2-rc.1 期间则由插件管理器按需安装。Linux 没有它的 provider。`computer-use` 注册服务条目和 provider 条目共用 `computerUse: computer-use-next` 隔离域，因此官方 bundle 可以同时挂载自己的注册服务。官方 provider 用 `cua` 工具服务 PTC 会话；从 dsh 0.2.3 起，它还用 `cua_run_code` 服务其他所有会话，在自己的 Node 运行时上执行 CUA 程序。在它服务的会话中，Computer Use（Next）不加载工具和提示词，也不提供 `/computer-use` 命令；官方 provider 不再服务该会话后（例如会话切换到其他模式，或关闭官方 bundle），命令随即恢复，无需重启。Linux、官方 helper 无法启动的 macOS 14 以下版本、没有带 helper 的 Windows 安装，以及没有加载官方 provider 的会话，继续使用 Computer Use（Next），它支持 macOS、Windows 和 Linux。官方发布的 Windows provider 不带它要启动的 helper，因此 Windows 安装包从固定版本的上游 checkout 发布这个 helper（见下文「打包与更新」）。Computer Use（Next）的插件页提供官方 bundle 的开关行，按平台显示为 macOS Computer Use 或 Windows Computer Use；当前 Profile 还没有安装时，打开开关会先安装。该开关在 macOS 14 及以上和带有 helper 的 Windows 安装中可用；其他情况下保持关闭且不可操作，Linux 不显示这一行。开启后，点击这一行可打开它在**插件**页中的详情页。

版本限定的 Yarn 补丁位于 `patches/dsh-experimental-computer-use-cua-driver-native@<version>.patch`。存在 `desktopPermissions` 时，`check_permissions` 通过桌面服务查询权限；`prompt: true` 为缺失的权限打开授权弹窗，再以 `prompt: false` 由驱动执行只读检查。驱动始终报告其实际权限，不根据桌面返回值假定授权成功。没有桌面服务时保留上游行为。固定的 `@trycua/cua-driver@0.28.0` 二进制、操作工具、图片处理和关闭流程保持上游实现。只能注册一个 provider，但这不会自动串行化多个会话对同一桌面的操作。

单元测试对安装后的补丁插件使用模拟原生 SDK。可选的原生验证要求 SDK 支持当前平台，会加载并关闭真实插件，不发送输入、不截图：

```sh
corepack yarn workspace dsh-desktop-next verify:host --computer-use
```

可选的 `verify:window-controls --computer-use` 检查还会在无窗口 Chromium 中通过官方前端启用和停用真实驱动，不调用电脑操作工具。原生系统授权和实际电脑操作仍需手动验收。

### 恢复

独立恢复助手在没有 Host 运行时也能显示启动错误和近期日志，提供重试、切换 Profile、导出诊断、安全模式、修复、回滚和退出。从设置顶部选择“重启到恢复模式”时，应用先完整停止后台服务，再重新启动并只打开恢复助手；选择“启动或重试”前不加载当前 Profile 和插件。恢复助手始终显示打开它的那次故障；之后某项操作失败时，只显示“操作未完成”提示，不替换该原因。

启动时打开的恢复助手按系统首选语言的顺序选择受支持的中文或英文，无需等待 Host 加载语言设置。主界面可用后，原生控件继续跟随设置中选择的语言。

- **安全模式：** 使用独立的临时 home 和随应用提供的 bundle 启动官方界面，不载入原有凭据，并关闭远控、市场和浏览器访问。原始数据与配置保持不变。退出安全模式后返回原 Profile，并移除临时环境；在临时环境中创建的内容不会保留。
- **修复 Profile：** 位于“快速恢复”页。先把清单、Profile 补丁和功能开关备份到 `home/recovery/`，再按上游 Desktop 的插件恢复方式（`sanitizeProfile`）修复：Profile 补丁原地改名为 `cordis.patch.yml.bak-<时间>`，只保留 Web 模板的 bundle。因此其他插件（包括官方可选插件）都会停用，补丁中的设置（如界面语言、对话显示）恢复默认。远控和市场关闭。损坏的 `package.json` 会先被替换，原始内容保留在备份中。已安装的插件文件、清单中的其他字段、共享会话和凭据会保留。修复后会弹窗显示备份位置，应用随后重启并进入桌面引导；官方引导的进度保存在补丁中，因此之后也会再次出现。同一页的“撤销上次修复”可恢复这份备份，直到之后又进行了其他恢复。
- **回滚 Profile：** 先备份当前文件、校验备份摘要，再恢复最近一次成功启动 Host 时的配置。范围为 `package.json`、`cordis.patch.yml` 和 Next 功能开关，不包含已安装插件的版本或共享数据。
- **全局补丁修复：** 单独备份并停用 home 级 `cordis.patch.yml`，会影响所有 Next Profile。修复 Profile 不会自动改动全局补丁。

故障打开恢复助手时，Next 会把这次故障保存为 `home/logs/dsh-desktop-next-failure-<UTC 时间>-<阶段>.log`，供反馈问题时附上。报告包括恢复助手显示的故障、Host 自己报告的诊断或壳层错误的堆栈与 cause 链、启动信息，以及最近 64 KiB 可读日志；插件服务的故障还会在末尾附上壳层保留的插件服务 stderr（64 KiB）。插件服务因没人捕获的错误或拒绝而被官方 fail-loud 结束时，报告会完整重复它退出前打印的错误块。对这个错误块和 Host 自己报告的诊断，报告还会列出堆栈经过的包，以及其中第一个不由 DeepSeek Harness 发布的包，第三方插件通常就出现在这里。基础文件写好后还会追加最近的插件操作记录和渲染层采样，列出当时正在运行的动画、body 直属浮层和观察到的帧率。应用运行期间会在内存中保留最近一次采样，因此页面停止响应后写出的报告仍会给出最后一次采样的内容，以及当前无法采样的原因。这份每分钟一次的采样不列动画，因为页面留下的动画很多时，列出它们本身就会让页面卡顿；帧率、长任务、DOM 规模和浮层照常记录。Host 启动失败时，报告还包含 `util.inspect` 会省略的配置路径和启动条目，以及 DSH 0.2.2 为失败启动记录的插件状态和缺失服务。报告与日志一样经过脱敏，仅当前用户可读，保留最近 10 份。“快速恢复”页的“诊断报告”可在文件夹中定位该文件；未能保存时，该卡片改为提供“导出诊断信息”。

插件服务启动超时时，报告紧接在故障之后列出当时仍在加载的插件条目：条目 id、模块、阶段（导入、启动或停止）以及条目创建后的等待时长；`host.start.pending` 日志记录同一份列表，时限超过 60 秒时 1 分钟的提示也会以 `host.start.slow` 记录一次。列表来自 `host.cordis.patch.yml` 中的 `desktop-next-startup-entries` 插件行：插件服务要等 Loader 全部结束才就绪，这一行在启动期间读取 Loader 中尚未完成的条目，壳层通过私有 IPC 询问它，最多等待 3 秒。插件都已加载、插件服务仍在完成自身启动时，报告会写明这一点；插件服务没有应答或还没开始加载插件时，报告会写明原因。此时“快速恢复”页的“插件服务（Host）启动时限”卡片会说明这次超时和仍在加载的插件；选择更长的时限后点击“退出并重启”即可生效。

插件服务因桌面设置里固定的端口被其他程序占用而无法监听（`listen EADDRINUSE`，常见的是另一个正在运行的 DSH）时，“快速恢复”页会写明被占用的地址。安全模式以外，可以在这里把端口改为自动分配；下次启动时插件服务会选一个空闲端口，浏览器访问的地址也会随之变化。

与 DSH 0.2.2 的 Desktop 一样，Next 还会为这些报告保留近期插件操作：经官方插件管理器进行的安装、卸载、启用和停用（插件页、插件市场和社区市场都经由它），以及 dsh-market 通过桌面端 `desktopPnpm.runPlugin` 执行的插件命令。每条记录只包含操作、包名或插件条目、请求的精确版本、结果或退出码，以及观察到该操作的 Host 运行；其他包说明符可能包含路径或凭据，不会记录。记录保存在 `home/logs/plugin-operations/`，分两段，每段不超过 256 KiB。报告保存后，Worker 会在 500 毫秒内追加最多 100 条近期记录（不超过 64 KiB）；Host 故障的报告还会写明对应的 `host run`。这些记录只是上下文，不能证明故障原因：通过命令行或手动改文件做的修改不会记录，缺少记录也不代表没有改动。

备份保存在 `home/recovery/`。诊断导出为大小受限的 JSON，包含版本、状态和脱敏日志，不读取会话或凭据文件。日志仍可能包含本机路径和插件输出，分享前请检查。本地桌面日志保存在 `home/logs/desktop-next.log`，上限为 128 KiB。桌面设置独立保存在 `home/desktop-preferences.json`，不依赖 Host 设置服务。2.0.22 之后新增的设置（目前为插件服务启动时限和应用图标）另存于 `home/desktop-preferences-extra.json`：已发布的版本遇到前者中不认识的键会进入恢复，而它们不读取后者，因此降级后仍能启动，再次升级时设置还在。后者损坏或值无效时按默认值处理并记入日志，不会进入恢复；其中较新版本写入的键会原样保留。恢复助手修改时限时只改写后者，安全模式下改的也是原环境的这个文件；选择应用图标同样只改写后者。主窗口会按上次的位置、大小和最大化状态重新打开，记录在 `home/desktop-window-state.json`；删除该文件即可恢复默认大小。

开发和安装版的默认数据目录均为用户目录下的 `~/.dsh`，与 Stable 共用 Profile 和数据；Next 的选定 Profile、桌面偏好等仍使用各自命名的配置文件。Next 不使用现有 `DSH_HOME` 来选择数据目录。恢复出厂仍作用于当前整个数据目录，包括与 Stable 共用的数据。

数据目录按以下顺序确定，桌面设置的“数据目录”一行会标出当前目录的来源：

1. **应用内选择：** 在桌面设置或恢复助手中切换的目录。这项选择保存在系统应用数据目录下 `DSH NEXT/home/desktop-next-location.json`（开发运行时为 `.desktop-next/home/`），位置固定，不随环境变量移动；已有的手动选择继续有效。恢复助手中的“恢复默认”会删除这项选择。安装目录及其中的文件夹不能选作数据目录，因为更新会替换其中的文件，卸载会删除整个安装目录。
2. **`DSH_DESKTOP_NEXT_HOME`：** 没有应用内选择时使用的绝对路径。环境变量只在进程启动时读取，应用内重启（包括托盘的“退出并重启”）会沿用旧进程的环境。修改这个变量后，请完全退出 Next，再从开始菜单、程序坞或新打开的终端启动。
3. **默认目录：** 前两项都没有时使用 `~/.dsh`。

同一位置还记录上一次启动使用的目录。如果本次确定的目录与上次不同，而上次的目录中仍有 Next 数据或当前无法访问，Next 会在初始化之前询问：改用上次的目录（保存为应用内选择）、继续使用本次目录，或退出。通过桌面设置或恢复助手切换、恢复默认时不会出现这个询问。

桌面设置中的“备份”会暂停 Host，把当前数据目录复制到所选位置下一个带时间戳的新文件夹，完成后重新启动 Host。备份不包含 `electron-user-data` 中的窗口和浏览器缓存；目录内的链接会改为指向备份自身。备份本身就是一个可用的数据目录，需要时可以直接切换过去。重置数据目录之前请先备份，再在恢复助手中操作。

普通 Web Profile 无需在 `package.json` 中声明 `dsh-desktop-next`；Next 仅在自身 Host 启动和配置重组时提供该能力。已有的旧 Next Profile 会在备份清单后移除这个历史 bundle 条目，避免 Stable 或 CLI 打开同一 Profile 时载入 Next 能力。

### Windows 下以管理员身份启动

在部分 Windows 环境中，应用以管理员身份运行时，Chromium 沙箱无法创建 GPU 进程和渲染进程；不加处理的话，这样的启动约一秒后会无声退出。因此，打包版 Next 如果以拆分令牌中提权的一半启动（UAC 开启时），例如通过“以管理员身份运行”、管理员终端或提权的安装程序启动，会在启动任何子进程之前用桌面 shell 的普通令牌重新启动一次自身，做法与 Chromium 的 `base::win::RunDeElevated` 相同。重新启动的进程沿用原有参数和工作目录，环境变量按用户配置重新生成。如需保留有意的管理员启动，请加上 `--next-keep-elevated`。关闭 UAC 或使用内置 Administrator 账户时没有可以回到的普通令牌，这类启动会保持提权。

如果 Windows 上沙箱化的 GPU 进程或渲染进程仍然无法启动，Next 会显示原生对话框后退出，而不是直接消失。对话框按当前提权状态说明可能原因和取消“以管理员身份运行”的方法，给出 Chromium 沙箱错误码，并说明临时绕过参数 `--no-sandbox`：它会关闭所有页面的沙箱，包括侧边栏浏览器打开的网站。桌面日志以 `sandbox.launch-failed` 记录这次失败。

### Windows 下以低完整性级别启动

以低于 Medium 的完整性级别启动时，GPU 进程同样无法启动，而且重新启动也无济于事：Windows 启动程序时，进程的完整性级别不会高于程序文件标签的级别。Windows 沙箱会给每个工作区的整个目录树加上可继承的 Low 标签，所以如果工作区就是安装目录、包含安装目录或位于安装目录中，Next 自身也会被加上这个标签，之后的每次启动都会无声退出（#1564）。因此在 Windows 上，选择工作区文件夹时会拒绝这样的文件夹并说明原因；无论工作区是怎样添加的，Desktop 对 `@deepseek-ai/dsh-sandbox-windows-acl` 的补丁都会拒绝给与当前程序目录重叠的工作区授予写权限，相应的沙箱命令会带着这个原因失败。

如果 Next 仍以低于 Medium 的完整性级别启动，它会在启动任何子进程之前显示原生对话框并退出。程序文件带有 Low 标签时，对话框会给出标签来源的最上层文件夹，以及恢复 Medium 完整性的 `icacls … /setintegritylevel "(OI)(CI)Medium" /T /C /Q` 命令；否则说明 Next 是由低完整性进程启动的，例如在沙箱中运行的命令或终端。带 `--no-sandbox` 或 `--disable-gpu-sandbox` 启动时跳过这项检查，因为此时 GPU 进程不需要沙箱。

## 架构与来源

```text
官方 Web 前端 + 官方基础桌面适配
              │  dsh-app://app
       Next Electron 主进程
              │  认证 HTTP / WebSocket
       Electron Node 模式 Host
              │  上游共享 runProfile
       官方 Web bundles + Next bundle
              ├─ Community Market
              ├─ dshmarket
              └─ Agents Anywhere bridge
```

alpha.1 的无端口管道方案已被 alpha.2 的 WebServer 方案替代。本包使用真正的上游 WebServer，不实现模拟 HTTP 路由层。Host 仅绑定 `127.0.0.1`，默认由系统分配端口，以便与其他版本并行运行；可选的独立 TLS 入口负责局域网访问。主进程保管 Host cookie 和每次启动新生成的原生访问凭据。关闭浏览器访问时，普通 HTTP 和 WebSocket 请求都会被拒绝。只有主应用窗口运行在挂载了 `dsh-app://app` 的 `defaultSession` 中；辅助 shell 窗口（`dsh-app://shell`）、侧边栏浏览器、开放平台视图和登录弹窗各自运行在独立的 session 分区里，无法访问 `dsh-app://app`。与上游桌面端一致，`forwardWebRequest` 校验 `dsh-app://app` authority 和 `Origin` 头（放行导航、`<a download>` 与 blob-URL Worker 等不带 `Origin` 的请求），并在转发到本机回环 Host 时附加 Host cookie 与出站原生访问凭据。市场请求还需通过 Host 认证，写请求继续校验转换后的本机 HTTP 来源。

主界面使用官方前端产物，不复制聊天、设置或插件管理页面。macOS 窗口材质、平台标记、Windows 标题栏菜单与主题同步参考官方实现。主窗口与 shell 窗口中的可编辑区域显示官方的右键编辑菜单：撤销、重做、剪切、复制、粘贴和全选，不带快捷键标注，可用状态由 Chromium 提供，选中的只读文本只提供“复制”，Windows 文案跟随当前应用语言。Windows 原生窗口按钮是例外：按钮背景保持透明，只有图标颜色跟随主题，因此始终透出下方页面实际绘制的底色，包括官方全窗口的引导页与登录页。Next 通过官方的 `settings.section` 槽位添加“桌面”分区，通过 `settings.action` 添加顶部快捷操作。桌面分区直接复用 `dsh-plugin-desktop-beta` 的 `DesktopSettingsSection`、顶部操作和样式；恢复与 Profile 窗口复用原有 React 页面、窗口标题区和基础组件。Next 只适配状态与操作接口，并按能力隐藏未支持的功能，不维护另一套页面副本。共享组件改动同步到 Stable，保留两个版本原有的默认行为。应用 preload 同样安装官方的 `__DSH_HOST_PATHS__` 桥接（基于 Electron 的 `webUtils`）：拖入、选择或粘贴的、带有真实路径的文件和文件夹会以 `@path` 引用进入输入框而不是上传；官方输入框只有在该桥接存在时才接受拖入的文件夹。经过发送者校验的窄 IPC 接口只提供预定义的原生操作，普通浏览器不会获得原生 Desktop 接口。在主窗口添加工作区会直接打开系统文件夹对话框（macOS 为 Finder，Windows 为资源管理器），与上游桌面端一致：Next 启动时把采样到的局域网地址作为可信来源交给 Host，以便开启局域网访问时无需重启 Host，而上游的自适应目录选择器据此挂载应用内目录浏览面板，因此 Next 的客户端 bundle 在桌面窗口里用基于 preload 桥接的无界面驱动遮蔽该占位。Linux 上的主窗口保留该面板：Electron 在 Linux 上经桌面环境的文件选择 portal 打开系统对话框，portal 缺失或出错时只会返回“已取消”，添加工作区会毫无反应（#1719）。通过本机或局域网访问的普通浏览器仍使用 Host 挂载的面板。

Next 是正式的 Profile bundle，因此上游插件管理器重新组合配置时仍保留附加能力。版本限定的补丁从安装清单读取 `dsh.optionalBundles` 和 `dsh.exclusiveBundles`，并为发布版插件管理界面添加 `plugins.overview`、`plugins.bundle.hidden` 槽位。Next 通过槽位添加顶部设置并隐藏重复的 bundle 卡片；未声明互斥组的安装保持原管理器行为。dshmarket 的安装接口调用官方 `runPluginCommand`，使用 Next 当前 Profile、安装路径和内置 pnpm，不依赖系统 PATH 中的 pnpm。开发目录启动时，只为 Next 自身在 `home/profiles/node_modules` 建立一个受管链接；其他依赖由 alpha.2 的 runtime resolver 解析。所有上游运行时依赖来自发布包，不链接或改写 `deepseek-harness/` 源码。

[upstream-reference.json](upstream-reference.json) 记录参考提交和复制文件的原始摘要；仍沿用更早上游原件的副本会单独写明该原件的提交和版本。原始许可保存在 [LICENSE.upstream](LICENSE.upstream)。

## 当前边界

打包入口和 Next 自动更新客户端已接入；发布仍需生成并验证对应平台的安装包，再配置线上 Next 渠道。不迁移 Stable/Beta 数据。我们自己的增强／扩展窗口模式继续留待后续迁移。更新服务尚未发布 Next 时会显示暂时不可用，不会安装 Stable/Beta 包。增强窗口模式仍隐藏。Node/Electron 的无图形检查不代表跨平台安装包和视觉验收完成。

## 打包与更新

产品版本为 `2.0.22-next`。在仓库根目录运行：

```sh
corepack yarn package:dir:next
corepack yarn dist:mac-smoke:next
corepack yarn dist:mac:next
corepack yarn dist:win:next
```

打包复用 Beta 的目录构建、macOS DMG、签名公证预检和 Windows NSIS 流程；Windows 构建与打包遵循现有未签名策略，并需要 Visual Studio C++ Build Tools（MSVC + Windows SDK）编译 3 个原生 Office 预览共享纹理模块，以及像 Beta 一样用 .NET 10 SDK 发布官方 Windows Computer Use 的 helper。`dist:mac:next` 依次把 Apple Silicon、Intel 和 universal 三个 DMG 构建到 `dist/mac-release/`，即 `DSH-NEXT-<version>-arm64.dmg`、`-x64.dmg` 和 `-universal.dmg`；universal 版供按 CPU 分包之前的版本更新使用，因为这些版本的更新器不发送 CPU，`DSH_MAC_RELEASE_ARCHS` 可以只构建其中一部分。演练构建（用 `DSH_NEXT_BUILD_VERSION` 设置测试版本的构建）可以再加 `DSH_MAC_SKIP_NOTARIZATION=1`，只签名不公证：应用内更新器会安装它，因为更新器检查的是签名团队；从下载打开时 Gatekeeper 会拒绝它。其他构建设置这个变量会直接报错。`dist:mac-smoke:next` 默认构建 universal DMG，`DSH_MAC_SMOKE_ARCH` 可选 `arm64` 或 `x64`。Intel DMG 在 Apple Silicon 上要借助 Rosetta 运行最终检查，因此在这类机器上构建它需要安装 Rosetta。与上游桌面端一样，应用归档为 `app.asar`；原生模块、可执行文件、嵌套 bundle、随包 pnpm、AA 桥接的 Connector 工程、Node shim 和图标资源解包在归档旁，因为 Electron 的归档视图只服务自己的 `fs` 和 `dlopen`，子进程、shell 和 `nativeImage` 看不到它。Host、终端里的 `dsh` 命令和恢复助手的插件 CLI 都以 Electron 的 Node 模式从归档运行；Host 通过上游的模块钩子把 LibreOffice 引擎解析到解包副本，并通过 Next 自己的钩子把 agent preset 包的清单解析到解包副本，因为创造模式 preset 把该包的 `skills/` 作为 `skill-filesystem` 的自定义根目录挂载，Host 的文件系统服务用 `bigint` stat 列目录，而 Electron 的归档视图对归档内条目给不出 bigint 结果，并通过另一个 Next 钩子把 computer use 驱动的平台包解析到解包副本，因为驱动会把该包里的库路径交给系统加载器，而系统加载器不读取归档，并通过第三个 Next 钩子把徽章技能包解析到解包副本，因为该技能要模型从它宣告的目录取 `dsh-badge.png`，而 shell 和 Host 的文件系统服务都读不到归档内的文件，解包副本发出的模块请求按归档副本解析，所以它的依赖仍是共享实例；AA 桥接通过 Profile 覆盖层拿到解包后的 Connector 与 uv 路径，Profile 不再建立指向应用的文件系统链接，因为链接无法进入归档。打包后的 Host 保留 Electron 的归档视图，所以工作区里名为 `*.asar` 的文件会被当作归档读取，与上游桌面端一致。两个归档 fuse 与上游发布一样保持关闭。有一个文件出于兼容性留在归档之外：`Contents/Resources/app/package.json`，它是归档内清单的逐字节副本，作为 extra resource 复制进包，因为 2.0.14-next 到 2.0.17-next 随包发布的更新器校验下载的磁盘镜像时会在这个归档前的位置读取清单，缺失即拒绝整个镜像。Electron 先装载 `app.asar` 再找 `app`，所以这个副本不会改变启动的应用；`afterPack` 钩子、最终产物检查和 `verify-mac-release.ts` 要求 macOS 包带有它、与归档内清单及本次发布版本一致，且该目录不得再有其他内容。Windows 不带 `app` 目录，因为其更新器只读取安装器的版本资源。所有入口仅构建产物，不发布、不启动 GUI；正式发布仍须先通过 AA 最新构建和仓库检查。

归档遵循上游桌面端的文件策略，而且载荷有两个彼此独立的来源，就像上游桌面端先准备 dsh 目录树、再交给 electron-builder 归档一样。每次运行 electron-builder 之前，`scripts/prepare-payload.ts` 都会物化 `.desktop-build/payload/`：壳文件；按 electron-builder 的方式转换过的应用清单，其中已套用来自 `DSH_NEXT_BUILD_VERSION` 的演练版本并移除仅构建使用的字段；以及按 Node 的解析方式从已安装目录树复制出的生产依赖闭包，复制时套用文件策略（source map、TypeScript 声明、构建缓存、包管理器元数据、其他平台和其他 CPU 的 LibreOffice 引擎与原生预构建文件），嵌套的 `node_modules` 保持安装器放置的位置，链接进来的 `dsh-community-market` 工作区按其发布文件列表复制，每个依赖的清单也按 electron-builder 的方式清理。随后准备步骤在载荷根目录封存 `desktop-runtime.json`：Next、dsh、Electron 与 pnpm 版本，平台及载荷所含原生文件的架构（macOS 安装包为其 CPU，universal 应用为两种 Darwin CPU，Windows 为 x64），每个直接依赖的共享包记录，以及每个文件的字节数、SHA-256、可执行位和 Mach-O 标记；描述文件写入后立即对照准备好的目录树校验。electron-builder 通过两个文件集把该目录原样归档，即载荷本身和它的根 `node_modules`（否则 electron-builder 会把后者排除在外）；它在 `beforeBuild` 中放弃自己的依赖收集，并按配置的模式解包原生模块、可执行文件和需经 shell 执行的文件。`afterPack` 钩子把组装好的归档及其解包文件当作这份安装的第二个副本打开：检查每个打包清单声明的依赖闭包都能解析，拒绝策略要求省略的任何条目以及留在归档内的原生代码或需经 shell 执行的文件，并要求归档逐字节内嵌准备步骤封存的描述文件、且与其清单完全一致，不一致时指出第一个有差异的文件。universal macOS 构建会对每个 CPU 各执行一次钩子，再对合并后的应用执行一次；三份归档都来自同一棵准备好的目录树，所以 universal 构建直接保留一份归档而不合并两份（`mergeASARs: false`）。合并只会改写一类载荷文件：@electron/universal 会解析应用里的每一个 `Info.plist`，包括解包文件中嵌套 bundle 的，注入归档完整性信息后重新序列化；这样的文件只有在准备树中的原件仍与其记录一致、且两者解析后除 `ElectronAsarIntegrity` 外内容完全相同时才被接受，构建日志会列出它们。所有产物构建完成后，再以同样的容忍规则加上代码签名容忍，把最终应用与归档内的描述文件比对，因为 electron-builder 在此之后才签名解包的 Mach-O 文件和嵌套 bundle，签名本身由 `verify-mac-release.ts` 验证；随后用打包好的 Electron 以 Node 模式从归档导入壳模块，并用私有数据目录从归档启动真实 Host，期间启用社区市场并执行一次诊断导出以运行其 worker 线程，若 Host 向普通浏览器暴露应用则判定失败。安装版启动时从归档内读取描述文件，并与自身版本、已安装的 `@deepseek-ai/dsh`、平台和 CPU 比对；不一致时打开恢复助手而不进入工作区。

与上游桌面端一样，安装包在归档之外携带 primary runtime，位于 `Contents/Resources/runtime`（Windows 为 `resources/runtime`）：上游锁文件固定的独立 Python 3.12 及 numpy、pandas、python-docx、python-pptx、openpyxl、Pillow、lxml、XlsxWriter，独立 Node，随包 pnpm，以及每份载荷旁的 Office 技能资源。macOS 安装包带自身 CPU 的载荷，`runtime/arm64/primary-runtime` 或 `runtime/x64/primary-runtime`，各自带有自己的 `office-skills`，universal 应用两份都带；安装版壳按自身运行的 CPU 选择载荷并交给 Host。Windows 只带 `runtime/x64`。每次运行 electron-builder 之前，`scripts/prepare-runtime.ts` 把上游锁文件（`deepseek-harness/scripts/primary-runtime/lock.json`）固定的压缩包和 wheel 下载到 `.desktop-build/downloads`，在 `.desktop-build/runtime/<cpu>` 下组装每份载荷并按上游方式裁剪 NumPy 与 pandas 的测试套件，写入记录产品版本和载荷摘要的 `runtime.json`，校验整棵树（清单的平台、CPU 和版本，Node 与 pnpm 入口，所声明 CPU 的 thin Mach-O 解释器，Office 检查器和技能），再执行本机能运行的载荷：本机 CPU 的那份，以及 Apple Silicon 主机装有 Rosetta 时的 Intel 那份。每个 macOS 安装包把自身 CPU 的载荷从这棵树复制到 `.desktop-build/package-runtime`，再由 electron-builder 作为 extra resources 原样复制，因此单 CPU 安装包不带其他 CPU 的载荷；`afterPack` 钩子和最终产物检查会再次校验，`verify-mac-release.ts` 则在挂载的镜像中运行本机载荷。`dev` 和 `start` 脚本在每次开发启动前准备这棵树，但只放壳所运行 CPU 的那份载荷，与上游桌面端的 `dev.ts` 只准备本机目标一致；`corepack yarn workspace dsh-desktop-next prepare:runtime` 可单独执行这一步。只有 `.desktop-build/runtime/<cpu>/primary-runtime` 存在时 Host 才挂载 Office 技能，因此无头 Host 检查可以在没有载荷时启动；打包后的 Host 则要求载荷存在，缺失即失败。

Host 挂载上游的 Office 组合：`load_workspace_dependencies` 工具首次使用时把本 CPU 的载荷安装到 `<home>/dsh-runtimes/dsh-next-primary-runtime`（Next 自己的目录，因为 Next 与官方桌面端共用 `~/.dsh`，而该工具会替换清单不同的安装），以及 `office-docx`、`office-pptx`、`office-xlsx` 技能，它们拿到随包 Node 和解包后的 LibreOffice Kit CLI。CLI 由这个独立 Node 运行，而它读不了归档，所以 `beforePack` 钩子把两个 CPU 的完整 Office 包闭包解包在归档旁，载荷审计也要求这些根目录在那里。

签名的 macOS 发布版在运行 electron-builder 之前先给载荷签名，与上游桌面端一致：每个 Mach-O 文件都获得带 hardened runtime、时间戳和逐文件标识符的 Developer ID 签名，安全时间戳请求失败的签名最多尝试三次；独立 Node 获得 V8 所需的 JIT 权限，x64 的 Node 额外获得 `com.apple.security.cs.allow-unsigned-executable-memory` 以便使用可执行代码页，包括在 Rosetta 下运行时；Python 及其扩展模块不带任何权限。`signIgnore` 阻止 electron-builder 用继承的应用权限重新签名载荷，universal 合并规则则让它们在两个 CPU 构建之间保持一致。没有这一步，Python 的 `.so` 扩展模块会保持未签名，因为 osx-sign 只签无扩展名的二进制、`.dylib` 和 `.node` 文件，而公证会拒绝未签名的 Mach-O 代码。通过 `MAC_CERT_P12_BASE64` 提供的 PKCS#12 证书会在这一步导入临时钥匙串；登录钥匙串中的身份直接使用。`verify-mac-release.ts` 在挂载的镜像中检查签名、权限策略和本机载荷的导入。

桌面设置和托盘均可检查更新。安装版启动后延迟检查，之后每 6 小时检查一次；只有用户点击下载才下载。托盘显示字节数或百分比，完成后点击“安装并重启”。安装前先隐藏窗口并停止 Host。macOS 校验 Next 身份、版本和签名团队，将已下载 DMG 中的应用封装为本地 ZIP，交给 Electron 的 Squirrel.Mac 原生更新器验证和替换；不会改写应用目录或降低签名要求。身份和版本校验读取挂载镜像中的 `Contents/Resources/app/package.json`，归档后的发布版正是为这一步保留了归档内清单的副本。Windows 校验 Next 安装器身份和版本，交接给 NSIS 静默更新并重新启动。开发运行只允许检查，不替换源码或 Electron 开发运行时。

服务契约沿用 AA landingpage：`GET https://www.dshdesktop.cn/api/desktop/version`，请求头 `X-DSH-Desktop-Channel: next` 和当前版本；安装标识只发给版本接口。下载使用 `/api/downloads/mac` 或 `/api/downloads/windows`，固定 `X-DSH-Desktop-Target-Version`。在 macOS 上，这两个请求还会携带 `X-DSH-Desktop-Arch: arm64` 或 `x64`，即这台 Mac 的 CPU；经 Rosetta 转译运行的 Intel 版发送 `arm64`，因此下一次更新换成 Apple Silicon 版。服务据此返回该 CPU 的 DMG，某版本没有该 CPU 的 DMG 时返回 universal DMG，提供的摘要也必须属于这个 DMG。在 Windows 上，这两个请求同样携带 `X-DSH-Desktop-Arch: x64` 或 `arm64`，即已安装版本的 CPU。服务必须为 `arm64` 返回 ARM64 安装包，提供的 `sha256.windowsArm64` 也必须属于这个安装包；忽略该请求头的服务会返回 x64 安装包，因此发布 ARM64 更新之前，服务端必须已经按 CPU 分发安装包。不发送 CPU 的客户端（按 CPU 分包之前的版本都是这样）必须拿到一个仍有 universal DMG 的版本，因为更新器只安装版本与检查结果一致的应用。跨存储重定向不携带这些请求头。仅接受 Next 版本，服务提供 SHA-256 时强制校验；错误、空渠道和旧版服务均不会显示“已是最新版本”。服务端必须部署 Next 通道支持并配置真实产物，且版本与包内版本一致（支持 `x.y.z-next` 和 `x.y.z-next.N`）。

安装包字节改由 Chromium 的 `net.request` 传输，而不再使用 `net.fetch`：在 `redirect: 'manual'` 下 Electron 的 fetch 会拒绝重定向并抛出 `Redirect was cancelled`，而不是把 3xx 响应交回来，因此服务端指向存储路径的 `302` 永远无法被跟随。新传输层每一跳单独发起一个请求，每一跳都用同一条 HTTPS 与默认端口规则校验，首跳之后不再携带发布选择头，安装包流量走非持久化会话分区，因此不携带任何应用 Cookie。macOS 与 Windows 的下载端点都会重定向到存储路径；只能接受直接 `200` 的客户端无法完成更新。

从 Finder 或 Dock 启动的打包版没有登录 shell 的导出变量。在任何 Host 启动之前，壳层像 Desktop 变体一样运行账户的登录 shell（zsh、bash、fish 或 sh），只把 `PATH`、locale 变量、`TZ` 和固定的一组工具链变量合并进自己的环境；凭据、`DSH_*` 值和进程启动钩子不会被导入。和官方桌面端一样，读到结束标记就算读完，所以启动文件放到后台的程序不会让读取一直挂着；读取时还会关掉 oh-my-zsh 的更新提示和 tmux 自启。这个 shell 失败时，依次再试 `/bin/zsh`、`/bin/bash` 和 `/bin/sh`，总共不超过 10 秒；都没有成功时保留继承的环境。当启动环境和登录 shell 都没有给出 locale 时，壳层按系统语言把 `LANG` 设为第一个已安装的 UTF-8 locale，和 Terminal.app 一样，这样 Host 的终端和工具子进程不会跑在 C locale 下，否则 `ls` 会把非 ASCII 文件名打印成 `?`。诊断日志以 `shell-environment.resolved` 记录结果。
## 运行日志与开发者日志

Next 在 `<数据目录>/logs/desktop-next.log` 保存可直接阅读的近期日志，在 `logs/desktop-next-YYYY-MM-DD.<分段>.jsonl` 保存结构化历史。历史按每天和每文件 10 MiB 轮转，保留七天，总量上限 200 MiB，新文件使用私有权限。启动、Host 退出和退出清理阶段不受日志级别过滤；运行标记用于识别上一次未正常结束的启动。错误和强退证据立即写入历史，其余记录约 200 毫秒批量追加一次。可读日志在内容变化期间最多每 5 秒重写一次，本次运行结束或使用“打开日志目录”时立即重写。Host 进程输出和插件 logger 消息按来源限量：与该来源近期某一行重复的行（不计数字）只写入一次，重复次数在该行首次出现 1 分钟后、再过 5 分钟后，以及之后仍在重复时每 15 分钟，写成一条 `<事件>.repeated` 记录，本次运行结束或写失败报告时立即写出；每个来源先可突发写入 200 行，之后每秒 20 行，超出的行数记在一条 `<事件>.dropped` 警告里。工具返回错误结果时记一条警告，工具抛出异常时才记为错误；取消工具或模型请求不算失败。日志写入失败不会阻止应用运行，诊断导出会报告存储故障或丢弃的记录数。

桌面设置“诊断与恢复”页的 **诊断级别** 决定日志记录哪些内容。默认的 **标准** 以很小的开销记录启动过程、故障和下文所述的健康状况；**开发者** 另外记录用于排查性能和插件问题的内容。切换无需重启 Host，并同时设定日志级别：标准为 `info`，开发者为 `debug`。两种级别都不记录聊天正文、提示词或工具的输入输出。

两种级别下，Next 都会用官方的读取接口记录哪些插件出了问题，以及插件的加载耗时：
- 插件服务就绪时，`host.plugins boot.summary` 列出本次启动中加载最慢的十个插件，每个从插件开始加载算到它进入下一状态，不含等待服务的时间，并写明计时的插件数和观察启动的总时长。
- 插件服务就绪时，以及插件管理操作或 dsh-market 插件命令结束 3 秒后，`host.plugins plugins.summary` 统计 Loader 的条目。已启用但失败（附诊断）、从未加载或仍在等待服务的条目各记一次，分别为 `plugin.failed`、`plugin.not-loaded`、`plugin.pending`；问题变化时再记一次，恢复正常时记为 `plugin.recovered`。
- Profile 跳过的已选 bundle 记为 `host.profile bundle.skipped`，并附原因。
- 插件服务被 fail-loud 结束时另记一条 `host.process fatal`，列出堆栈经过的包。
- 插件命令（例如 dsh-market 安装）失败时，以 `host.plugins command.output` 记录其 pnpm 输出的最后 4 KiB，并去掉终端颜色。副本在输出进入桌面端管道时取得，读取输出的一方收到的内容不变；取消的命令不记录。
- 在主窗口中，Next 客户端会报告崩溃的 slot 条目及注册它的插件、客户端 logger 的警告和错误及记录它们的 Loader 条目，以及没人捕获的错误和拒绝及其堆栈。这些 `renderer.client` 记录经当前文档的私有通道发送，每秒最多 50 条；客户端已报告内容的 console 副本不再重复记录。官方客户端不把 logger 写到任何地方，客户端插件在启动后出错，只有这些报告会记下来。

选择 **开发者** 级别后，Next 还会记录 Electron 命令、前端控制台、模型流式请求和 Host HTTP 请求，并每 30 秒记录一条 `memory.sample`：各 Chromium 进程的工作集、Windows 专用内存和 CPU，系统内存及 Windows 提交上限与可用提交量，以及 Host 的 `process.memoryUsage()`。样本只写入 JSONL 历史，每个进程一行紧凑数组，列名随每条记录一起保存。这一级别还会保留内核调试消息。记录包含启动标识、进程标识、来源和序号，操作共享关联标识并记录耗时，模型和工具事件可按会话和调用标识关联。新增模型、工具和网络事件只投影元数据，不记录提示词、工具参数与结果、HTTP 正文或认证头；已有插件日志和错误仍会保留，并进行规则脱敏。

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

两种级别下，Next 都在内存中保留最近 40 条内存样本（约 20 分钟）。主窗口渲染进程异常退出、其他 Chromium 子进程崩溃或被终止，或者 Host 在未被要求时退出（或在停止过程中以 Chromium 内存不足代码 `0xE0000008` 退出）时，Next 会把这些样本一次性写成一条 error 级别的 `memory.snapshot`，列出五秒内的全部触发原因，并在进入恢复模式或退出前落盘。样本只包含进程类型、进程标识、MB 数和 CPU，不包含命令行、路径或会话内容。可读日志只显示一行摘要，样本保存在 JSONL 历史中，因此会随诊断导出。

主窗口每加载一个文档，都会记录一条 `renderer.navigation`，写明由什么发起：`open`（Next 打开窗口）、`recovery`（渲染进程自动恢复）、`reload`（重新加载命令，或 Host 重启后替换文档）或 `page`（其他来源，例如页面脚本或插件重新加载文档），并记录是否由某个 frame 发起。界面挂载完成时，文档记录 `renderer.ready`；只有自动恢复加载的文档改为记录带尝试次数的 `renderer.recovery.healthy`。因此，没有 `renderer.recovery.*` 记录的重新加载不是自动恢复造成的。

**导出诊断** 会生成版本 3 的 JSON 包，包含应用及运行状态、近期日志、未完成操作、主窗口渲染层的有界采样（正在运行的动画及其目标元素、body 直属浮层，以及一秒内观察到的帧率与长任务）、本地崩溃转储的文件名、大小和时间（不含文件内容），以及最多 50 MiB 的历史证据。采样只记录元素名与选择器，不读取页面文本。导出在独立 Worker 中进行，超时期限为 60 秒，并报告未纳入的文件数；不会遍历 Profile、凭据或对话数据。

官方启动器没有挂载前的 Context 钩子，因此 Next 回放有限的日志缓冲、记录启动完成后的插件状态，并保留原始进程输出和致命错误；不在官方缓冲中的极早期调试日志无法补录。这是进程及应用日志，不包含操作系统系统调用追踪。Electron Crashpad 另在本地运行且不上传，Electron 进程或 Node 模式 Host 的原生崩溃会在 `electron-user-data/Crashpad` 中留下 minidump。

两种级别下，Next 也会记录 Host 和插件的健康状况。MCP 服务每次断线记录首次失败（附最后一次错误）、停止自动重连和恢复（`host.health mcp.*`）。缺少凭据、或在等用户完成 OAuth 授权的服务也按同样方式记录，并写明原因。失败的回合，或中途有模型请求失败的回合，记录一条 `host.health turn.summary`，写明失败请求数和最终失败代码，与结束该回合的错误（`host.agent agent.failed`）并列；失败请求本身只在开发者级别记录。每个结束的插件操作或插件命令记录其结果（`host.plugins operation.*`）。桌面端还会记录超过一分钟没有发来内存样本的 Host 及其恢复（`host.process heartbeat.*`），以及停止响应的主窗口及其恢复（`renderer window.*`）。

Host 每秒采样一次事件循环，对话回合或插件操作进行时改为每 250 毫秒一次。事件循环忙碌期间，采样迟到 500 毫秒（活动时 400 毫秒）即记为卡顿，因此 1.5 秒以上（活动时 650 毫秒以上）的卡顿一定会被记录。开发者级别下，活动时改为每 20 毫秒采样、阈值 100 毫秒，120 毫秒以上的卡顿即可被记录。事件循环空闲时的迟到（例如进程被挂起之后）不算卡顿。卡顿在现有的 30 秒内存推送时上报：先记 `host.health stall.started` 及延迟，恢复后记 `stall.recovered`，附最大延迟和持续的窗口数。延迟是下限：实际阻塞最多再长一个采样间隔。这次推送还把该窗口的事件循环利用率带进内存样本。与 Host 输出一样，这些记录重复时会折叠。它们不含提示词、工具参数或模型输出，也不会触发自动恢复。

插件清单通过官方 `readPluginInventory()` 获取实际启用状态和生命周期阶段。桌面端只把 Loader 交给它，因此它不会读取日志用不到的显示元数据（否则每次调用都要读每个插件的清单文件、语言包和图标）。清单只在固定时机读一次（Host 就绪、插件变更完成、切换到开发者级别时），从不按单个插件事件读取。可选的官方 Inspector 可用时，通过 `ctx.inspector.cordis.getTree()` 获取运行时来源、版本序号、连接状态和截断标记等元数据，桌面端不自行重建其拓扑。会话元数据使用官方 `session/event` 事件，保留原始事件类型、序号和时间，便于与 Session Log 对照。原始会话和聊天数据查看、NodeJS 调试及出站 fetch 抓取由官方开发者工具提供；桌面端保留操作耗时、进程/IPC 诊断、日志留存和诊断导出。开发者级别不会自动开启官方抓取工具，也不会将其原始正文复制到导出包。
