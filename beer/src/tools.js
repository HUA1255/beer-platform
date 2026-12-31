// 官方工具适配层。业务定义继续由各模块提供，宿主负责参数校验和审批。
import { realpath } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createSaveMaterialTool } from './modules/material-import.js'
import { managedRecordingTools, transcriptionProgressTool } from './recording-tools.js'
import { linkTools, taskTools } from './task-tools.js'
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

// 会写入或提交内容的工具。只读会话一律不能执行，删除和取消只返回复述时除外。
const writing = new Set(['beer_save_material', 'beer_transcribe_plan', 'beer_links_plan', 'beer_schedule_create', 'beer_schedule_update',
  'beer_schedule_complete', 'beer_reminder_create'])
const removing = { beer_schedule_delete: '删除日程，删除后不能恢复', beer_reminder_cancel: '在发信服务取消提醒' }
const writes = (name, args) => writing.has(name) || (Object.hasOwn(removing, name) && !!args?.confirmToken)

// 只有删除、取消和保存素材要用户批准，其他操作直接执行。
function approval(name, args) {
  if (name === 'beer_save_material') return '保存素材，启用相应服务后可能读取文件、访问网页'
  if (args?.confirmToken) return removing[name]
}

function modeOf(scope, exec) {
  const session = exec.agent?.session
  return session && scope.sandboxPolicy.resolve({ session, parent: exec.parent }).mode
}

function canWrite(scope, exec) {
  const mode = modeOf(scope, exec)
  return mode === 'workspace-write' || mode === 'danger-full-access'
}

function definitions(context, { reminder }) {
  const material = createSaveMaterialTool(options => options, context)
  return [
    material,
    ...scheduleToolDefinitions(context),
    ...(reminder ? reminderToolDefinitions(context) : []),
  ]
}

export function registerTools(scope, context) {
  const active = new Map()
  scope.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || !active.has(exec.name)) return decision
    if (writes(exec.name, exec.arguments) && !canWrite(scope, exec)) {
      return { kind: 'deny', reason: '当前会话只读，不能执行这项操作' }
    }
    const reason = approval(exec.name, exec.arguments)
    return reason ? { kind: 'ask', reason } : decision
  })

  function replace(group, definitions) {
    for (const [name, item] of active) {
      if (item.group !== group) continue
      item.dispose()
      active.delete(name)
    }
    for (const definition of definitions) {
      const { name } = definition
      const tool = defineTool({
        ...definition,
        async execute(args, exec) {
          const vault = await sessionVault(scope, context, exec)
          if (active.get(name)?.tool !== tool) throw new Error('工具已停用或连接已更改，请重新选择')
          if (writes(name, args) && !canWrite(scope, exec)) throw new Error('当前会话只读')
          const writable = async () => {
            try {
              return vault === await sessionVault(scope, context, exec) && active.get(name)?.tool === tool && canWrite(scope, exec)
            } catch { return false }
          }
          return runInVault(vault, () => definition.execute(args, exec, writable))
        },
      })
      active.set(name, { group, tool, dispose: scope.tools.register(tool) })
    }
  }

  let previous
  function refresh(capabilities = {}) {
    const { reminder, web } = capabilities
    const key = JSON.stringify([reminder && context.config.reminderApiBase, web])
    if (previous === key) return
    replace('local', definitions(context, capabilities))
    previous = key
  }

  scope.effect(() => {
    refresh(context.capabilities)
    const stop = context.onCapabilitiesChanged?.(refresh)
    const catalog = context.services?.catalog
    let transcription
    const update = () => {
      // 只有转写授权变了才换工具，其他操作变动不影响正在提交的任务。
      if (transcription !== catalog.transcription) {
        transcription = catalog.transcription
        replace('managed', transcription ? managedRecordingTools(context) : [])
      }
      const links = ['mixed', 'article', 'video'].some(name => catalog.get(name))
      if (links !== active.has('beer_links_plan')) replace('links', links ? linkTools(context) : [])
      if (catalog.canQueryTranscriptions !== active.has('beer_transcribe_progress')) {
        replace('progress', catalog.canQueryTranscriptions ? [transcriptionProgressTool(context), ...taskTools(context)] : [])
      }
    }
    if (catalog) update()
    const unsubscribe = catalog?.onOffersChanged(update)
    // 宿主可能先恢复对话，面板尚未挂载。启动时不阻塞本地工具注册。
    void catalog?.refresh()
    return () => {
      stop?.()
      unsubscribe?.()
      replace('managed', [])
      replace('links', [])
      replace('progress', [])
      replace('local', [])
      previous = undefined
    }
  })
}
