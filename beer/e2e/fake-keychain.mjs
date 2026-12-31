// 预加载到宿主：把 /usr/bin/security 换成临时目录里的一个 JSON 文件，不碰真钥匙串。
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'

const file = process.env.BEER_E2E_KEYCHAIN
const SECURITY = '/usr/bin/security'
const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {})
const { execFile, spawn } = childProcess

childProcess.execFile = function (command, args, options, callback) {
  if (command !== SECURITY) return execFile.apply(this, arguments)
  const value = read()[args[args.indexOf('-a') + 1]]
  setImmediate(() => (value === undefined ? callback(Object.assign(Error('missing'), { code: 44 }), '') : callback(null, value + '\n')))
}
childProcess.spawn = function (command) {
  if (command !== SECURITY) return spawn.apply(this, arguments)
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough() })
  child.stdin.setEncoding('utf8')
  let line = ''
  child.stdin.on('data', chunk => { line += chunk })
  child.stdin.on('end', () => {
    // quoteArg 只转义双引号和反斜杠。完整消费每个参数，忽略值里的伪选项。
    const args = [...line.matchAll(/-([saw]) ("(?:[^"\\]|\\["\\])*")/g)]
    const fields = Object.fromEntries(args.map(([, key, value]) => [key, JSON.parse(value)]))
    if (fields.a === undefined || fields.w === undefined) return child.emit('close', 1)
    writeFileSync(file, JSON.stringify({ ...read(), [fields.a]: fields.w }))
    child.emit('close', 0)
  })
  return child
}
syncBuiltinESMExports()
