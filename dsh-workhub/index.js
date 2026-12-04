/**
 * WorkHub Host half.
 * M2–M5: storage + collectors + sync API + analytics + agent tools (read-mostly).
 */
import { createWorkHubRouter } from './lib/api.js'
import { registerWorkHubTools } from './lib/tools.js'
import { registerDingTalkBridgeHost } from './lib/dingtalk-bridge/register.js'

export { Config } from './lib/dingtalk-bridge/config.js'

// llm：DSH 的模型服务（模型目录 + 流式调用），AI 精修全部复用 DSH 配置，插件零模型配置
export const inject = ['webServer', 'tools', 'llm']

export function apply(ctx, config = {}) {
  // WorkHub owns the DingTalk host. Keep `enabled` profile-controlled so staged
  // cutovers can never register the same route/listener from two bundles.
  registerDingTalkBridgeHost(ctx, config)

  const router = createWorkHubRouter({ llm: ctx.llm, fateDocsRoot: config?.knowledgeRoot })
  // 默认模型服务动态绑定（存在则支持「跟随 DSH 默认」；服务缺失不影响插件其余功能）
  try {
    ctx.inject(['agentDefaultModel'], (child) => router.setDefaultModelSource?.(child.agentDefaultModel))
  } catch {}
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: router.prefix, handler: router.handler }))

  // Scheduled incremental sync (v2 §3.3): every 30 minutes; failures land in
  // sync_state and never throw out of the timer.
  ctx.effect(() => {
    const timer = setInterval(async () => {
      // 需要重新登录时跳过同步（避免每 30 分钟刷失败日志），只让 Watchdog 提示一次
      const health = await router.dws.getHealth().catch(() => null)
      if (health && health.refreshTokenValid === false) {
        await router.sync.runWatchdog().catch(() => {})
        return
      }
      await router.sync.run('all').catch(() => {})
      await router.sync.runWatchdog().catch(() => {})
    }, 30 * 60 * 1000)
    return () => clearInterval(timer)
  })

  // 自动周报草稿：每小时检查一次，周五 17 点后生成本周按人分区草稿（report.weeklyAuto 开关）
  ctx.effect(() => {
    const tick = async () => {
      try {
        const analysis = await router.weeklyDraft?.()
        if (analysis) {
          const title = analysis.payload?.title ?? '本周周报草稿'
          await router.notifySend?.(`WorkHub · ${title} 已生成，到报告页修改后提交`).catch(() => {})
        }
      } catch {}
    }
    void tick()
    const weeklyTimer = setInterval(tick, 60 * 60 * 1000)
    return () => clearInterval(weeklyTimer)
  })

  registerWorkHubTools(ctx, router)

  return () => {
    try { router.dispose?.() } catch {}
    router.db.close()
  }
}
