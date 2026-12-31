import { summaryArgument, summaryChoice } from './task-tools.js'
import { submitFromConversation, conversationProgress } from './modules/managed-transcriptions.js'

/** tool 的输出统一是 { text } 对象，render 只把这段文本交给模型。 */
function renderText(_args, value) {
  const text = value && typeof value === 'object' && typeof value.text === 'string'
    ? value.text
    : JSON.stringify(value)
  return [{ type: 'text', text }]
}

function present(title) {
  return args => ({ card: 'generic', kind: 'other', title, rawInput: args })
}

export function managedRecordingTools(context) {
  const { catalog } = context.services
  const offer = catalog.transcription
  return [{
    name: 'beer_transcribe_options',
    description: '查看当前托管 Home 录音转写的文件大小限制和收件目标。不会上传文件。',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderText },
    presentCall: present('查看托管录音转写条件'),
    async execute(_args, exec) {
      exec.signal?.throwIfAborted()
      await catalog.refresh()
      if (catalog.transcription !== offer) throw new Error('工具已停用或授权已更改，请重新选择')
      return { text: '录音和视频转写上限 ' + offer.input.max_bytes + ' 字节，支持 ' + offer.input.formats.join('、') + '。可选收件目标 ' +
        offer.delivery_targets.join('、') + (offer.archive ? '，另存入' + offer.archive.destination : '') + '。可选字幕' + (catalog.get('summary') ? '和摘要' : '') + '。' }
    },
  }, {
    name: 'beer_transcribe_plan',
    description: '把一个录音或视频文件交给托管 Home 转写，可同时要摘要。调用后直接提交，不用用户再确认，完成后自动存进素材库，进度在任务中心看。只处理用户指定的文件，不要重复调用。',
    parameters: {
      filePath: { type: 'string', required: true, description: '当前资料库中的相对路径，或本机文件的绝对路径。支持的格式见 beer_transcribe_options。' },
      target: { type: 'string', required: true, description: '从 beer_transcribe_options 选择的收件目标。' },
      subtitles: { type: 'boolean', description: '是否同时要字幕文件，默认是。' },
      summary: summaryArgument,
    },
    output: { schema: { type: 'json' }, render: renderText },
    presentCall: present('转写录音或视频'),
    async execute(args, exec, writable) {
      exec.signal?.throwIfAborted()
      return submitFromConversation(context, { ...args, summary: summaryChoice(context, args.summary) }, writable, offer)
    },
  }]
}

export function transcriptionProgressTool(context) {
  return {
    name: 'beer_transcribe_progress',
    description: '按任务中心显示的托管转写请求号查询本库任务进度。',
    parameters: { id: { type: 'string', required: true, description: '托管转写请求号。' } },
    output: { schema: { type: 'json' }, render: renderText },
    presentCall: present('查看转写进度'),
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      return conversationProgress(context, args.id)
    },
  }
}
