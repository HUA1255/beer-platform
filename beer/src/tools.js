// 官方工具适配层。业务定义继续由各模块提供，宿主负责参数校验和审批。
import { realpath } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createSaveMaterialTool } from './modules/material-import.js'
import { recordingToolDefinitions } from './recording-tools.js'
import { reminderToolDefinitions } from './modules/reminders.js'
import { scheduleToolDefinitions } from './modules/schedule-tools.js'
import { resolveVault, runInVault } from './modules/vault.js'

async function sessionVault(scope, context, exec) {
  const session = exec.agent?.session
  if (!session) throw new Error('请在 Beer 工作区的会话里调用')
  if (exec.host || scope.workingDirectory.host(session)) throw new Error('Beer 仅支持本机工作区')
  const vault = await resolveVault(context)
  const cwd = scope.workingDirectory.get(session)
  if (!cwd || await realpath(cwd) !== await realpath(vault)) {
    throw new Error('会话工作区与当前资料库不符，请在 Beer 重新打开对话')
  }
  return vault
}

// 复述与最终操作分开。确认码证明内容匹配，不能替代 DSH 的单次批准。
function operation(name, args) {
  if (name === 'beer_save_material') return '保存素材，启用相应服务后可能读取文件、访问网页或提交链接'
  if (name === 'beer_transcribe_submit') return '将本机录音或视频上传到已配置的 Home'
  if (!args?.confirmToken) return
  if (name.startsWith('beer_schedule_')) return '修改日程，已启用邮件提醒时可能同步到发信服务'
  if (name.startsWith('beer_reminder_')) return '在发信服务创建或取消提醒'
}

function canWrite(scope, exec) {
  const session = exec.agent?.session
  if (!session) return false
  const { mode } = scope.sandboxPolicy.resolve({ session, parent: exec.parent })
  return mode === 'workspace-write' || mode === 'danger-full-access'
}

function definitions(context, { home, reminder, web }) {
  const material = createSaveMaterialTool(options => options, context)
  if (!home || !web) {
    material.description = [
      '把用户指定的文字、图片、PDF 或链接保存到当前 Beer 资料库。空库可不传标签。',
      home ? '支持的平台链接交给 Home 处理。' : '未启用 Home，不要承诺转录或远程采集。',
      web ? '普通链接允许抓取网页。' : '未启用网页采集，普通链接只保存网址。',
    ].join('')
  }
  return [
    material,
    ...scheduleToolDefinitions(context),
    ...(home ? recordingToolDefinitions(context) : []),
    ...(reminder ? reminderToolDefinitions(context) : []),
  ]
}

export function registerTools(scope, context) {
  const active = new Map()
  scope.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || !active.has(exec.name)) return decision
    const reason = operation(exec.name, exec.arguments)
    if (!reason) return decision
    if (!canWrite(scope, exec)) return { kind: 'deny', reason: '当前会话只读，不能执行这项操作' }
    return { kind: 'ask', reason }
  })

  function clear() {
    for (const { dispose } of active.values()) dispose()
    active.clear()
  }

  let previous
  function refresh(capabilities = {}) {
    const { home, reminder, web } = capabilities
    const key = JSON.stringify([home && context.config.homeApiBase, reminder && context.config.reminderApiBase, web])
    if (previous === key) return
    // DSH 借用只读定义。地址或能力改变时重新注册，让宿主拒绝旧一轮模型已声明的动作。
    clear()
    for (const definition of definitions(context, capabilities)) {
      const { name } = definition
      const tool = defineTool({
        ...definition,
        async execute(args, exec) {
          const vault = await sessionVault(scope, context, exec)
          if (active.get(name)?.tool !== tool) throw new Error('工具已停用或连接已更改，请重新选择')
          if (operation(name, args) && !canWrite(scope, exec)) throw new Error('当前会话只读')
          return runInVault(vault, () => definition.execute(args, exec))
        },
      })
      active.set(name, { tool, dispose: scope.tools.register(tool) })
    }
    previous = key
  }

  scope.effect(() => {
    refresh(context.capabilities)
    const stop = context.onCapabilitiesChanged?.(refresh)
    return () => {
      stop?.()
      clear()
    }
  })
}
