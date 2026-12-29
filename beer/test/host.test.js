// 宿主接线：apply() 在 /api/beer 前缀上挂一个路由，并先过宿主的连接鉴权。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../src/index.js'
import { listen, call, makeTempDir } from './helpers/beer.js'

async function applyWithFakeHost(t, { peer = { principal: { kind: 'owner' }, signal: new AbortController().signal } } = {}) {
  const routes = []
  const disposers = []
  const injected = []
  const ctx = {
    effect: fn => { disposers.push(fn()) },
    inject: (deps, callback) => { injected.push({ deps, callback }) },
    webServer: { register: route => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } } },
    connection: {},
  }
  const root = await makeTempDir(t, 'beer-host-')
  plugin.apply(ctx, plugin.Config({ root }))
  assert.equal(routes.length, 1)
  const route = routes[0]
  const server = await listen(t, (req, res) => route.handler(req, res, peer))
  return { route, server, disposers, routes, injected }
}

test('插件声明：名字、必需服务、Schemastery 配置', () => {
  assert.equal(plugin.name, 'beer')
  assert.deepEqual(plugin.inject, ['webServer', 'connection'])
  assert.equal(typeof plugin.Config, 'function')
  assert.throws(() => plugin.Config({}), '缺少 root 时配置不合法')
})

test('宿主接线：/api/beer 前缀一条路由接住全部接口', async t => {
  const { route, server } = await applyWithFakeHost(t)

  assert.equal(route.auth, 'required')
  assert.deepEqual({ kind: route.kind, path: route.path }, { kind: 'prefix', path: '/api/beer' })
  const res = await call(server.url, 'GET', '/api/beer/vault')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { status: 'unset' })
})

test('宿主接线：没有宿主身份或非所有者不能改库位置', async t => {
  for (const peer of [null, {}, { principal: { kind: 'guest' }, signal: new AbortController().signal }]) {
    const { server } = await applyWithFakeHost(t, { peer })
    const res = await call(server.url, 'PUT', '/api/beer/vault', { path: '/' })
    assert.equal(res.status, 403)
    assert.equal(res.body.error.code, 'unauthorized')
  }
})

test('宿主接线：卸载时注销路由', async t => {
  const { disposers, routes } = await applyWithFakeHost(t)
  for (const dispose of disposers) dispose?.()
  assert.equal(routes.length, 0)
})

async function attachTools(t) {
  const host = await applyWithFakeHost(t)
  const tools = new Map()
  const listeners = {}
  const scope = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    workingDirectory: { get: session => session.header.cwd, host: session => session.host },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: session.mode }) },
    on: (event, cb) => { listeners[event] = cb },
    effect: fn => host.disposers.push(fn()),
  }
  for (const injection of host.injected.filter(item => item.deps.includes('tools'))) {
    const stop = await injection.callback(scope)
    if (typeof stop === 'function') host.disposers.push(stop)
  }
  const vault = await makeTempDir(t, 'beer-vault-', { '日程.md': '- [ ] 核对样稿 %%beer id=demo%%\n' })
  const api = (method, path, body) => call(host.server.url, method, '/api/beer' + path, body)
  assert.equal((await api('PUT', '/vault', { path: vault })).status, 200)
  const exec = { agent: { session: { header: { cwd: vault }, mode: 'workspace-write' } }, signal: new AbortController().signal }
  return { ...host, api, vault, tools, exec, listeners }
}

test('宿主接线：干净配置暴露六个本地工具，查日程与面板共享资料库，换库时拒绝旧会话', async t => {
  const { tools, exec, api } = await attachTools(t)
  assert.deepEqual([...tools.keys()].sort(), [
    'beer_save_material', 'beer_schedule_complete', 'beer_schedule_create',
    'beer_schedule_delete', 'beer_schedule_list', 'beer_schedule_update',
  ])
  const list = tools.get('beer_schedule_list')
  assert.equal(list.parameters.type, 'object')
  const args = { group: 'all' }
  const view = await list.execute(args, exec)
  assert.deepEqual(view.items.map(item => item.title), ['核对样稿'])
  assert.match(list.output.render(args, view)[0].text, /核对样稿/)
  await assert.rejects(list.execute({ group: 'invalid' }, exec))
  await assert.rejects(list.execute(args, { ...exec, host: { id: 'remote' } }), /本机/)
  await assert.rejects(list.execute(args, { ...exec, agent: undefined }), /会话/)
  await api('PUT', '/vault', { path: await makeTempDir(t, 'beer-other-') })
  await assert.rejects(list.execute(args, exec), /工作区/)
})

test('未知接口返回 404 JSON', async t => {
  const { server } = await applyWithFakeHost(t)
  const res = await call(server.url, 'GET', '/api/beer/nope')
  assert.equal(res.status, 404)
  assert.equal(res.body.error.code, 'not_found')
})

test('宿主接线：注销后同一个 Peer 不再能查看库位置', async t => {
  const controller = new AbortController()
  const peer = { principal: { kind: 'owner' }, signal: controller.signal }
  const { server } = await applyWithFakeHost(t, { peer })
  assert.equal((await call(server.url, 'GET', '/api/beer/vault')).status, 200)
  controller.abort()
  assert.equal((await call(server.url, 'GET', '/api/beer/vault')).status, 403)
})

test('宿主权限：查询与预览无须写入批准，真正写入既要确认码也要宿主批准；拒绝不会被绕过', async t => {
  const { tools, exec, listeners, api } = await attachTools(t)
  const name = 'beer_schedule_create'
  const create = tools.get(name)
  const items = [{ title: '确认选题' }]
  const gate = (tool, args, kind = 'allow') => listeners['tools/pre-execute'](
    { ...exec, name: tool, definition: tools.get(tool), arguments: args },
    async () => ({ kind }),
  )
  assert.equal((await gate('beer_schedule_list', {})).kind, 'allow')
  assert.equal((await gate(name, { items })).kind, 'allow')
  const preview = await create.execute({ items }, exec)
  assert.ok(preview.confirmToken)
  assert.equal((await api('GET', '/schedule')).body.items.length, 1)
  const args = { items, confirmToken: preview.confirmToken }
  assert.equal((await gate(name, args)).kind, 'ask')
  assert.equal((await gate(name, args, 'deny')).kind, 'deny')
  assert.equal((await gate('beer_save_material', { title: '笔记', content: '初稿' })).kind, 'ask')
  exec.agent.session.mode = 'read-only'
  assert.equal((await gate(name, args)).kind, 'deny')
  await assert.rejects(create.execute(args, exec), /只读/)
  assert.equal((await api('GET', '/schedule')).body.items.length, 1)
  exec.agent.session.mode = 'workspace-write'
  await assert.rejects(create.execute({ ...args, confirmToken: 'invalid' }, exec), /确认码/)
  const saved = await create.execute(args, exec)
  assert.equal(saved.created[0].title, '确认选题')
  assert.deepEqual((await api('GET', '/schedule')).body.items.map(item => item.title).sort(), ['核对样稿', '确认选题'])
})

test('官方技能目录能发现四个工作流，用户和模型可用，正文保留审批和禁止擅自发送的规则', async t => {
  const { injected } = await applyWithFakeHost(t)
  const skills = new Map()
  const scope = {
    skills: {
      register(skill) {
        skills.set(skill.name, skill)
        return () => skills.delete(skill.name)
      },
    },
  }
  for (const { deps, callback } of injected) {
    if (deps.includes('skills')) await callback(scope)
  }
  assert.deepEqual([...skills.keys()].sort(), [
    'beer-daily-plan', 'beer-organize-materials', 'beer-weekly-review', 'beer-writing',
  ])
  for (const skill of skills.values()) {
    assert.deepEqual(skill.invocation, { userInvocable: true, modelInvocable: true })
    assert.match(skill.content, /审批/)
    assert.match(skill.content, /不得.*发送.*发布/)
  }
})

test('重复日程由单个宿主任务推进，须按资料库开启，停用或卸载后停止', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { server, disposers } = await applyWithFakeHost(t)
  const api = (method, path, body) => call(server.url, method, '/api/beer' + path, body)
  const path = '/settings/services/autoAdvanceSchedule'
  const fixture = { '日程.md': '- [ ] 08:00–09:00 周会 %%beer id=m%% 🔁 every week on Monday 📅 2026-01-05\n' }
  const vault = await makeTempDir(t, 'beer-vault-', fixture)
  const other = await makeTempDir(t, 'beer-other-', fixture)
  const select = vault => api('PUT', '/vault', { path: vault })
  const tick = () => t.mock.timers.tick(60_000)
  const pending = async () => (await api('GET', '/schedule')).body.pendingRecurrences.length
  await select(vault)
  tick()
  assert.equal(await pending(), 1)
  assert.equal((await api('PUT', path, { enabled: true, vaultPath: vault })).status, 200)
  for (let i = 0; i < 100 && await pending(); i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await pending(), 0)
  assert.equal((await api('GET', '/schedule')).body.done.length, 1)
  await select(other)
  tick()
  assert.equal(await pending(), 1)
  await select(vault)
  assert.equal((await api('GET', '/capabilities')).body.autoAdvanceSchedule, true)
  await api('PUT', path, { enabled: false, vaultPath: vault })
  assert.equal((await api('GET', '/capabilities')).body.autoAdvanceSchedule, false)
  for (const dispose of disposers) await dispose?.()
  tick()
})
