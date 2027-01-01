// 官方 DSH 入口。面板接口、宿主工具和后台任务使用同一份业务上下文。
import { createBeerContext, createBeerHandler, API_PREFIX } from './app.js'
import { sendJson } from './http/router.js'
import { keychainStore } from './secrets.js'
import { Config } from './config.js'
import { registerTools } from './tools.js'
import { registerSkills } from './skills.js'
import { startScheduleAutomation } from './schedule-automation.js'
import { startManagedReceiving } from './modules/managed-tasks.js'
import { startDevWebUrl } from './dev-web-url.js'


export const name = 'beer'
export const inject = ['webServer', 'connection']
export { Config }

export function apply(ctx, config) {
  const context = createBeerContext({ config, secrets: keychainStore(config.keychainService) })
  const handle = createBeerHandler({ context })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler: (req, res, peer) => {
      // WebServer 已验证请求来源和凭据。Beer 只接受宿主传递的、仍有效的本机所有者。
      if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted !== false) {
        return sendJson(res, 403, { error: { code: 'unauthorized', message: '需要认证' } })
      }
      return handle(req, res)
    },
  }))

  ctx.inject(['tools', 'workingDirectory', 'sandboxPolicy'], scope => registerTools(scope, context))
  ctx.inject(['skills'], registerSkills)
  ctx.effect(() => startScheduleAutomation(context))
  ctx.effect(() => startManagedReceiving(context).stop)
  ctx.effect(() => startDevWebUrl({ root: config.root, ctx }))
}
