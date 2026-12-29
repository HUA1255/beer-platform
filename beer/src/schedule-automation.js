import { rollOverEndedRecurring } from './modules/schedule.js'
import { resolveVault, runInVault } from './modules/vault.js'

// 只有选定库的接管开关有效。读取 API 永远不推进日程，多个面板共用这个任务。
export function startScheduleAutomation(context) {
  let timer
  let running
  let stopped = false

  async function advance(snapshot) {
    const current = () => !stopped && snapshot === context.capabilities
    if (!current()) return
    const vault = await resolveVault(context)
    if (current()) await runInVault(vault, () => rollOverEndedRecurring(context, current))
  }

  function refresh(snapshot) {
    clearInterval(timer)
    if (!snapshot?.autoAdvanceSchedule) return
    const tick = () => {
      if (running) return
      running = advance(snapshot)
        .catch(() => console.error('[beer] 重复日程未能推进，请检查资料库和写入权限'))
        .finally(() => { running = undefined })
    }
    timer = setInterval(tick, 60_000)
    timer.unref?.()
    tick()
  }

  refresh(context.capabilities)
  const stop = context.onCapabilitiesChanged?.(refresh)
  return () => {
    stopped = true
    clearInterval(timer)
    stop?.()
    return running
  }
}
