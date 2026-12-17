# DSH Web Companion

面向 Linux amd64 上已安装的 DSH Desktop 2.0.19。此附加包启动独立的 `web-workhub` Profile，不修改默认 `web` 或 `desktop`。Copilot 由独立 `dsh-web-copilot` 插件提供，复用现有 DSH 凭据服务和 GitHub 设备码授权；WorkHub 复用现有 Host 和 Web 客户端。钉钉消息桥在此 Profile 中默认关闭，不会接管 Desktop 的自动回复。WorkHub 的同步功能需要主机可调用已登录的 `dws`；包不携带账户、设备凭据或个人数据。不要同时运行多个实例指向同一份 WorkHub 数据库。

## 启动

解压到自己可写的固定目录，停止占用相同端口的旧 `dsh web`，再在主机运行 `sh dsh-web-companion/launch.sh`。可附加一个自选端口，默认 43121。保持进程运行，在访问设备用 SSH 本地端口转发（两端保持同一端口），打开终端输出的完整地址；不要公开这个地址或将服务绑定到局域网。

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:43121:127.0.0.1:43121 USER@HOST
```

Copilot 在「设置 → 模型 → 添加模型提供方 → github-copilot」；选择后向下滚动，通过「使用 GitHub 登录」授权。WorkHub 在左侧栏，使用 `web-workhub/workhub/data.db`，不会自动导入旧 WorkHub 数据库。若需要完全独立的 DSH 数据目录，在运行 `launch.sh` 时显式设置 `DSH_HOME`；在使用现有 DSH Home 时，账户和会话等可能仍由 DSH 共享。

## 网页中登录钉钉

确保启动 Web Companion 的用户在 `PATH` 上能找到支持 `--device` 的 `dws`。进入「WorkHub → 数据管理 → 重新登录 / 切换组织」；点「打开授权页面」，按钉钉提示提交网页显示的设备码。回到 WorkHub 等连接状态刷新。这个授权不需要临时 SSH 端口，也不启用钉钉消息桥或自动回复。设备码只用于本次授权，不要转发。

## 重新构建

安装仓库依赖后，通过 Node 运行 `node web-companion/build.mjs`；脚本会先构建独立的 `dsh-web-copilot` 工作区插件，再打包 Companion，产物在 `.build/`。需要运行浏览器冒烟验证时，对新包执行 `node web-companion/smoke.mjs <archive>`；脚本在临时 HOME 中模拟 Linux Documents 目录，不改现有 Profile。不需要重打 Desktop 安装包。此附加包依赖 2.0.19 的 DSH Web 接口，升级 Desktop 后应重新验证。更新时停止进程，在原目录解压新包，保留原路径上的 Profile 符号链接。
