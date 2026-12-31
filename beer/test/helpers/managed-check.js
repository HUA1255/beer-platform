// 与父进程共用临时 Profile 和 Web 钥匙串替身，在核验身份途中等待测试指令。
import '../../e2e/fake-keychain.mjs'
import { once } from 'node:events'
import { createBeerContext } from '../../src/app.js'
import { keychainStore } from '../../src/secrets.js'

const [config] = await once(process, 'message')
const { managed } = createBeerContext({
  config: { root: config.root }, secrets: keychainStore('beer-test'),
  now: () => new Date(config.time),
  async fetch(url) {
    if (!url.endsWith('/identity')) throw new Error('unexpected')
    process.send('identity')
    await once(process, 'message')
    return Response.json(config.identity)
  },
}).services
await managed.check(config.view)
process.disconnect()
