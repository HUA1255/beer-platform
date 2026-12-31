// 模拟另一个宿主在读取服务设置后暂停，等本窗口收到 401 后才写回。
import { once } from 'node:events'
import { join } from 'node:path'
import { withProfileLock } from '../../src/directory-lock.js'
import { createStateStore } from '../../src/state.js'

const [root] = await once(process, 'message')
const state = createStateStore(root)
await withProfileLock(join(root, 'services-lock'), async () => {
  const current = await state.get('services')
  process.send('locked')
  await once(process, 'message')
  await state.set('services', { ...current, web: { enabled: false } })
}, () => { throw Error('未取得测试锁') })
process.disconnect()
