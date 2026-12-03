# WorkHub · 钉钉个人工作台

[![npm](https://img.shields.io/npm/v/@ahao430/dsh-workhub?label=npm)](https://www.npmjs.com/package/@ahao430/dsh-workhub)
[![license](https://img.shields.io/npm/l/@ahao430/dsh-workhub)](LICENSE)
[![CI](https://github.com/ahao430/dsh-workhub/actions/workflows/ci.yml/badge.svg)](https://github.com/ahao430/dsh-workhub/actions/workflows/ci.yml)

WorkHub 使用本机 DWS CLI 汇总钉钉工作数据，以确定性统计查看工作节奏，并通过 AI 总结回溯工作记录来源。

> 钉钉记录工作，WorkHub 帮你梳理日程、待办、沟通与工作进展。

这是一个 **DeepSeek Harness（DSH）双端插件**：Host 侧负责数据采集、存储、分析与 Agent 工具；Client 侧以 React 面板形式嵌入 DSH Web UI。数据保存在本机 SQLite，不需要部署后端服务。

## 特性

**单一数据源：钉钉 DWS CLI**

| 数据范围 | 能力 |
| --- | --- |
| 钉钉（DWS CLI） | 待办、日志、AI 听记与会议纪要、会话注册表、按需采集的聊天消息、考勤打卡、日历日程 |

**核心能力**

- **工作驾驶舱**：查看今日打卡、钉钉工作事件、每日总结与待处理日程/待办/审批；按时间范围浏览事件趋势、手动项目投入与周期对比。
- **工作日历**：月视图和周视图；展示钉钉日程标记、考勤时段、工作事件及每日总结；点选日期查看钉钉会议纪要、待办和事件时间线。
- **钉钉事务整合**：在驾驶舱和日历集中查看日程、到期待办与待我审批；待办可在面板内完成，周报汇总待办与会议数据。
- **手动项目分析**：通过关键词和群聊绑定归集钉钉工作记录，查看关联日志、会议、待办、考勤与聊天数据，并可保存 AI 洞察；项目洞察支持逐条删除或清空当前项目的全部分析结果（不影响工作记录）。
- **聊天洞察**：选择会话并按需采集消息，查看发言统计、会话小结、行动项候选、未决问题与 AI 话题聚类。
- **钉钉消息自动化**：WorkHub 内置钉钉消息监听与处理服务，可在同一 WorkHub 中浏览私信和群 @、查看文档依据与回复建议；所有 WorkHub CLI 发送均带 AI 角标，手动发送点击后直接执行；DM、@我 与明确识别的 @all 消息会在 DSH 屏幕中央弹窗展示正文、建议和发送结果，并按置信度阈值自动发送；识别 @all 需要本地订阅全部群事件，但未命中明确全员标记的消息会在入箱前丢弃；已核验内部群 @ 的明确完成/授权确认或文件评审通知可按固定规则回复“收到”；不需要单独安装钉钉自动化插件。模型、知识库、发送对象及组织范围仍受 WorkHub 配置与安全门槛约束。
- **AI 对话**：基于本地工作数据回答问题；支持流式输出、停止生成，并可将回答写入日报或周报草稿。WorkHub 模型固定为 `github-copilot/gpt-6-luna`（OpenAI GPT-6 Luna），连接凭证由 DSH 配置提供。
- **工作效能**：查看活动热力图、时段分布与协作对象统计；活动统计不等同于工时或生产力。
- **智能报告**：规则版周报先刷新近期会话目录，再补采集报告周期内活跃群聊/私聊的全部标准消息页；按会话列出文本正文、按关键词归纳工作事项并合并重复待办标题计数，披露未采集/失败范围，不把待办标题当作已完成。媒体附件和线程回复不自动下载/补采集。也可在对话中请 Agent 起草；支持查看、导出 Markdown 与删除。
- **效率细节**：⌘K 页面命令面板、列表搜索、toast 提示、深浅色主题适配与插件更新检测。
- **Agent 工具**：WorkHub 工具提供工作数据查询、总结与分析；洞察和总结携带来源证据。

## 界面预览

> 截图由 `tests/screenshot.mjs` 使用合成示例数据渲染真实组件生成，不含真实组织或业务信息。

**项目分析**：按手动项目关键词和群聊绑定归集工作记录，查看指标、AI 洞察与关联工作项。

<img src="docs/screens/project-detail.png" width="900" alt="项目分析：指标卡、AI 洞察与关联工作项">

**聊天洞察**：查看会话小结、话题分组、行动项候选与未决问题。

<img src="docs/screens/chat-detail.png" width="900" alt="聊天洞察：会话小结和话题分组">

**钉钉消息中心**：收件箱、消息依据、回复建议与人工确认操作（仅合成示例数据）。

<img src="docs/screens/dingtalk-message-center.png" width="900" alt="钉钉消息中心：私信与群@收件箱、消息详情、文档依据和回复建议">

## 安装

需要先安装并登录 DWS CLI（`dws auth login`）。

从 npm 安装：

```bash
dsh plugin add @ahao430/dsh-workhub
```

本仓库是工作区目录形式的 DSH bundle（`package.json` 中 `dsh.bundle.patch` 与 `dsh.client`）。也可在 DSH 中调用 `plugin_manager` 的 `install_bundle`，将 `target` 指向本仓库目录，然后用 `set_plugin` 启用 `workhub`。刷新 DSH Web 页面后，左侧边栏会出现 WorkHub。

## 凭证过期

DWS access token 会自动续期。refresh token 过期或被撤销后：

- WorkHub「数据管理」会显示钉钉登录状态，并提供一键重新登录；
- 若浏览器无法弹出，也可在终端运行 `dws auth login`；
- 历史数据仍保存在本地，可以继续查看；重新登录后恢复增量同步。

## 数据与隐私

- 数据保存在 `$DSH_PROFILE_DIR/workhub/data.db`（未设置 `DSH_PROFILE_DIR` 时使用 `~/.dsh/workhub/data.db`），数据库为 SQLite `node:sqlite`。
- 聊天原文按需采集并按保留策略清理；总结与分析结论记录来源引用。
- WorkHub 通过本机 DWS CLI 访问钉钉，不复制或另行保存 DWS 内部 Token。
- 仓库内示例数据均为合成数据，不含真实组织信息。

## 目录结构

```
dsh-workhub/
├── index.js                  # Host 入口：webServer 路由 / Agent 工具 / 定时同步
├── client.js                 # Client 入口：面板、页面、设计系统
├── lib/
│   ├── dws-executor.js       # 唯一 spawn 出口（超时/并发/输出上限/JSON 容错）
│   ├── dws-client.js         # 钉钉命令封装（argv 白名单）
│   ├── collector/            # 钉钉采集器与同步管理
│   ├── storage/db.js         # SQLite schema、迁移、聚合查询
│   ├── time.js               # 时间预设/粒度/对比区间
│   ├── watchdog.js           # 规则引擎
│   ├── api.js                # 同源 HTTP API（只读 + 受控写）
│   └── tools.js              # Agent 工具注册
├── locale/                   # 插件展示元数据
└── tests/render-check.mjs    # 客户端渲染冒烟测试
```

## 开发

```bash
node --check client.js                  # 语法检查
node tests/render-check.mjs             # 渲染冒烟测试
node tests/manifest-check.mjs           # 发布物料检查（清单 / files / 本地化 / 截图）
node tests/screenshot.mjs               # 用合成数据生成 docs/screens/*.html
```

设计约定：

- 客户端只用 DSH 主题 token（`--dsw-alias-*`）做背景、边框与正文；强调色使用插件自有高对比色板，保证浅色/深色主题清晰。
- 钉钉调用集中经过 `DwsExecutor`，参数由白名单生成，禁止拼接 shell 字符串。
- 统计指标由 SQL 聚合产生，LLM 负责解释，结论带来源引用。

## 发布

日常提交由 `.github/workflows/ci.yml` 自动执行语法检查、渲染冒烟测试和物料检查。发版以 git tag 为发布标记：

```bash
# 1. 更新 package.json 版本，提交推送
git commit -am "chore: 0.2.0" && git push

# 2. 创建并推送版本标签
git tag v0.2.0 && git push origin v0.2.0
```

如需发布到 npm，本地执行 `npm publish --access public`（或按 tag 版本号恢复 Publish 工作流并配置 `NPM_TOKEN`）。

## 路线图

- [x] 钉钉日历与会议纪要、会话小结、周报/日报生成与导出
- [ ] 钉钉审批、文档/知识库、语音备忘
- [x] 面板内 AI 总结与聊天（复用 DSH 的 llm 服务）
- [ ] 团队视图与多用户部署

## License

MIT

<!-- update-banner-e2e -->
