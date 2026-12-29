import { submitFromPath, toolStatus, toolResult } from './modules/recordings.js'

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

/**
 * 三个录音工具的原始定义。执行只调用 recordings.js 导出的函数，不绕回 HTTP，也不自己碰家里接口。
 * 描述写清楚「什么时候调用、参数是什么」，对话里的 AI 靠它决定用哪个工具。
 */
export function recordingToolDefinitions(context) {
  return [
    {
      name: 'beer_transcribe_submit',
      description: '把一个本机音频或视频文件提交给家里的录音转录服务，返回录音编号和「上传 → 排队 → 转写 → 摘要 → 入库」五步状态。用户要求把某个录音转成文字、出逐字稿或摘要时调用；提交后用 beer_transcribe_status 查进度、beer_transcribe_result 取结果。',
      parameters: {
        filePath: {
          type: 'string',
          required: true,
          description: '本机音频或视频文件的绝对路径（必填）。支持 .m4a、.mp3、.wav、.mp4、.mov 等常见格式。',
        },
        filename: {
          type: 'string',
          description: '可选：家里保存和显示用的文件名（不含路径），默认用 filePath 的文件名。',
        },
      },
      output: { schema: { type: 'json' }, render: renderText },
      presentCall: present('提交转录'),
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        return submitFromPath(context, { filePath: args.filePath, filename: args.filename })
      },
    },
    {
      name: 'beer_transcribe_status',
      description: '查询家里转录任务的五步进度（上传 / 排队 / 转写 / 摘要 / 入库）、百分比和失败原因。提交后用户问「转写好了吗」、或需要确认卡在哪一步时调用。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '录音编号（必填），就是 beer_transcribe_submit 返回的 id。',
        },
      },
      output: { schema: { type: 'json' }, render: renderText },
      presentCall: present('查转录进度'),
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        return toolStatus(context, args.id)
      },
    },
    {
      name: 'beer_transcribe_result',
      description: '取回一条录音的转录结果：文字稿 markdown 全文和摘要。结果还没好时返回「还没转写完」，可以稍后再取。用户在转写完成后要文字稿、逐字稿或摘要时调用。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '录音编号（必填），就是 beer_transcribe_submit 返回的 id。',
        },
      },
      output: { schema: { type: 'json' }, render: renderText },
      presentCall: present('取转录结果'),
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        return toolResult(context, args.id)
      },
    },
  ]
}

/**
 * 注册三个转录工具。@deepseek-ai/dsh-tools 由宿主提供，用动态 import 拿，
 * 不写进 package.json；测试可以传第三个参数（假的 defineTool），不依赖宿主包。
 * @returns 注销函数，供插件卸载时调用。
 */
export async function registerRecordingTools(toolsCtx, context, defineTool) {
  const define = defineTool ?? (await import('@deepseek-ai/dsh-tools')).defineTool
  const disposers = recordingToolDefinitions(context).map(definition => toolsCtx.tools.register(define(definition)))
  return () => {
    for (const dispose of disposers) dispose()
  }
}
