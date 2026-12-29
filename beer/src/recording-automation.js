import { syncRecordings } from './modules/recordings.js'

// 面板和工具不轮询入库。接管本库和当前 Home 后由宿主启动一个后台任务。
export function startRecordingAutomation(context) {
  let timer
  let running
  let controller

  function refresh(capabilities) {
    clearInterval(timer)
    controller?.abort()
    if (!capabilities.autoSyncRecordings) return
    controller = new AbortController()
    const { signal } = controller
    const tick = () => {
      if (running || signal.aborted) return
      running = syncRecordings(context, { signal })
        .catch(() => {
          if (!signal.aborted) console.error('[beer] 自动取回未完成，请在录音分页手动取回检查详情')
        })
        .finally(() => { running = undefined })
    }
    timer = setInterval(tick, 30_000)
    timer.unref?.()
    tick()
  }

  refresh(context.capabilities)
  const unsubscribe = context.onCapabilitiesChanged(refresh)
  return () => {
    unsubscribe()
    clearInterval(timer)
    controller?.abort()
    return running
  }
}
