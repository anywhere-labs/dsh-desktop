# 钉钉回复子模块

回复链路在同一 WorkHub 包内按职责拆分为普通 JavaScript 模块；不使用独立 Git 子模块。静态模型提示词放在 `../prompts/`，由 `../prompt-loader.js` 读取。

```text
来信
  └─ queue.js
       └─ generation.js
            ├─ auto-ack.js：固定完成回执与确认类意图识别
            ├─ suggest.js：普通回复/确认分类模型调用
            └─ knowledge.js：知识检索与知识回复提示词
                 ↓
       recipients.js：收件人组织、会话和成员核验
                 ↓
       policy.js：来源、开关、@all、模型、证据、置信度等最终门禁
                 ↓
       scheduler.js：弹窗显示计时、自动发送排队与取消
                 ↓
       delivery.js：正文组合、@发送人、多段发送、AI 标记、幂等键与 DWS 投递

用户手动操作 ── actions.js ──┘
```

## 模块边界

- `queue.js`：自动建议队列和并发限制。
- `generation.js`：根据消息类型选择固定回执、上下文确认、知识回复或普通建议，并将结果写回服务记录。
- `policy.js`：无 I/O 的自动回复资格判定，返回稳定阻断原因；`service.js` 只提供来源状态和核验结果。
- `recipients.js`：通讯录与群成员核验；核验失败一律不授权。
- `scheduler.js`：弹窗显示后的两秒延迟、排队和人工介入取消。
- `delivery.js`：唯一的回复投递路径；自动与手动发送共用消息格式、AI 角标、幂等键及状态持久化。
- `actions.js`：自动回复设置、来源拒收、手动介入、手动发送、重新生成等控制动作。
- `service.js`：保留 Cordis/HTTP 生命周期、状态存储和 DWS/宿主适配；兼容性方法委托给这些模块，不重复实现业务判定。

## 不变量

1. `@all` 由 `policy.js` 明确阻止自动发送，手动发送仍通过统一投递路径。
2. 自动发送必须在生成后和每次实际投递前重新通过策略校验；手动介入会取消排队/生成中的自动发送。
3. 所有模型调用使用 `prompts/` 中独立 Markdown 提示词；用户消息与检索证据只作为动态数据传入。
4. 详细提示词索引见 `../prompts/INDEX.md`；专用无网络模块测试位于包级 `tests/reply-*.test.mjs`，主机集成回归位于 `tests/dingtalk-bridge-host.test.mjs`。
