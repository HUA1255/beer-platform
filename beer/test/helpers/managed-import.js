// 与父进程共用临时资料库和测试凭据，受控退出，故意不执行清理或释放锁。
import { once } from 'node:events'
import { createBeerContext } from '../../src/app.js'
import { fakeSecrets } from './beer.js'

const [{ root, credentials, mock, scope, row, point }] = await once(process, 'message')
const ctx = createBeerContext({
  config: { root }, secrets: fakeSecrets(credentials), now: () => new Date(Date.UTC(2030, 0, 2, 0, 0, 5)),
  fetch: async url => {
    if (url.endsWith('/identity')) return Response.json(mock.identity)
    if (url.endsWith('/result')) return Response.json(mock.result)
    if (url.endsWith('/content')) return new Response(mock.data[mock.result.artifacts[0].id])
    if (url.endsWith('/ack') && point === '确认中') process.exit(70)
    throw new Error('意外请求')
  },
})
if (point === '发布后') ctx.state.set = async () => process.exit(70)
await ctx.services.deliveries.receive(scope, row)
process.disconnect()
