# 钉钉桥接提示词目录

这些 Markdown 文件是运行时提示词的唯一文本来源。`../prompt-loader.js` 只从本目录加载白名单文件；调用代码负责准备消息、历史、证据等动态数据，不重复内嵌提示词正文。

| 提示词 | 用途 | 调用模块 |
|---|---|---|
| `general-reply-system.md` | 普通回复的角色、边界、输出契约 | `../suggest.js` |
| `general-reply-user.md` | 普通回复的消息、发送人、上下文与图片输入模板 | `../suggest.js` |
| `acknowledgement-classifier-system.md` | 确认类回复意图判定 | `../suggest.js` |
| `acknowledgement-classifier-user.md` | 确认类判定的上下文输入模板 | `../suggest.js` |
| `knowledge-whole-library.md` | 全库知识回复、证据完整性和结构化输出约束 | `../knowledge.js` |
| `knowledge-scoped.md` | 指定目录知识回复 | `../knowledge.js` |
| `knowledge-repair.md` | 全库知识回复输出校验失败后的修复请求 | `../suggest.js` |
| `knowledge-repair-hints.md` | 各类输出校验错误对应的精确修复提示 | `../suggest.js` |
| `conversation-summary.md` | 会话知识整理（不是对外回复） | `../conversation-summarize.js` |

全库知识回复文档中的条件段由代码根据是否提供历史上下文、钉钉证据、文档检索问题和综合问答模式选择；条件段的自然语言仍保存在该提示词 Markdown 中。

确定性规则（例如完成通知识别、`@all` 手动发送、置信度与收件人核验）不是发给模型的提示词，分别由 `auto-ack.js`、`reply/policy.js` 和 `reply/recipients.js` 执行。模型提示词文档不能绕过这些代码门禁。
