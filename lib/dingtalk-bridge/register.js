import { DingTalkBridgeService, ROUTE_PREFIX } from './service.js'

/** Register the WorkHub-owned DingTalk host service and its same-origin API. */
export function registerDingTalkBridgeHost(ctx, config = {}, Service = DingTalkBridgeService) {
  if (config.enabled === false) return null

  const service = new Service(ctx, config)
  ctx.effect(() => service.start(), 'workhub:dingtalk-bridge:service lifecycle')
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => service.handleHttp(ctx, req, res),
  }), 'workhub:dingtalk-bridge:http routes')
  return service
}
