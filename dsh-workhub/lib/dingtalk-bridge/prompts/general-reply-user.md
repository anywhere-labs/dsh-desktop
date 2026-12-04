【消息来源】{{SOURCE}}
【发送人】{{SENDER}}
【时间】{{TIME}}
{{#if HAS_CONTEXT}}
【同一来源的近期上下文（从旧到新）】
{{CONTEXT_LINES}}
{{/if}}

【本次需要回复的消息】
{{MESSAGE}}
{{#if HAS_IMAGES}}
【图片】这条消息附带 {{IMAGE_COUNT}} 张图片，已随本请求一并提供，请直接看图理解内容后再回复。
{{/if}}
{{#if HAS_IMAGE_NOTE}}
【图片】{{IMAGE_NOTE}}
{{/if}}
请直接输出 JSON。