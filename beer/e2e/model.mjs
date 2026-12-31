import { createServer } from 'node:http'
import { once } from 'node:events'

// 本机 Messages API，只接收合成问答。测试点收起后才发第二段，避免靠定时器猜测生成进度。
export async function startModel() {
  const requests = []
  const stream = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    if (!req.url.startsWith('/v1/messages')) return res.end('{}')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (type, detail) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...detail }) + '\n\n')
    send('message_start', { message: {
      id: 'msg_beer_' + requests.length, type: 'message', role: 'assistant', model: 'deepseek-flash',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
    } })
    const last = JSON.stringify(body.messages.at(-1))
    let stop = 'end_turn'
    const call = (index, id, name, input) => {
      send('content_block_start', { index, content_block: { type: 'tool_use', id, name, input: {} } })
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } })
      send('content_block_stop', { index })
    }
    // DSH 0.4.1 起默认是智能体模式，模型只能直接调用 run_code，其余工具写在程序里调。
    const tool = (index, id, name, input) => (body.tools?.some(t => t.name === name) ? call(index, id, name, input)
      : call(index, id, 'run_code', { code: `inspect(await tools[${JSON.stringify(name)}](${JSON.stringify(input)}))`, description: name }))
    if (last.includes('请用每日计划查看日程')) {
      stop = 'tool_use'
      tool(0, 'call_beer_plan', 'skill', { name: 'beer-daily-plan' })
      tool(1, 'call_beer_schedule', 'beer_schedule_list', { group: 'all' })
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      const text = text => send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
      if (last.includes('call_beer_schedule')) text('日程查询结束')
      else {
        text('已收到草稿')
        await stream.promise
        text('，测试回复已完成。')
      }
      send('content_block_stop', { index: 0 })
    }
    send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 8 } })
    send('message_stop', {})
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port, requests, resume: stream.resolve,
    close() { stream.resolve(); server.close(); server.closeAllConnections() },
  }
}
