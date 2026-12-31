// 研究短文的本地允许列表。目录不能指定组件、行为、路径或脚本。
import { isDeepStrictEqual } from 'node:util'

export const essayOperation = 'research.essay'
export const outputs = ['essay.md', 'references.json']
export const disclosures = destination => [
  { material: '写作方向、避重标题和检索网页内容', destination },
  { material: '模型生成的检索词', destination: 'Tavily' },
  { material: '搜索结果网址', destination: '搜索结果对应的公开网站' },
]

export function essayOf(operations, targets, modelDestination) {
  const item = operations.find(o => o.id === essayOperation && o.major === 1)
  if (!item && !operations.some(o => o.id === essayOperation)) return { summary: { state: 'unauthorized' } }
  if (item?.state === 'unavailable') return { summary: { state: 'unavailable' } }
  const destination = item?.data_use?.[0]?.destination
  const allowed = item?.delivery_targets
  if (!modelDestination(destination) || !Array.isArray(allowed) || !allowed.length ||
      allowed.length !== new Set(allowed).size || !allowed.every(value => targets.includes(value)) ||
      typeof item.offer_revision !== 'string' || !/^[a-f0-9]{64}$/.test(item.offer_revision) ||
      !isDeepStrictEqual(item, {
        id: essayOperation, major: 1, title: '研究短文', state: 'ready', approval: 'per_run', offer_revision: item.offer_revision,
        delivery_targets: allowed, input: { kind: 'essay.prompt', max_chars: 200 },
        options: [{ id: 'avoid_titles', type: 'string_list', max_items: 100 }],
        data_use: disclosures(destination), required_outputs: outputs, optional_outputs: [],
      })) return { summary: { state: 'unsupported' } }
  const delivery_targets = Object.freeze(allowed.toSorted())
  const offer = Object.freeze({ id: essayOperation, major: 1, offer_revision: item.offer_revision, destination, delivery_targets })
  return { offer, summary: { state: 'ready', targets: delivery_targets, destination,
    uses: item.data_use.map(use => use.destination) } }
}

// 引用作为结构化文本读取。正文只保留 64 KiB 预览，引用文件单独设硬上限。
const maxReferences = 256 * 1024
export const isEssay = manifest => manifest.source.kind === 'essay.prompt'

export function validateEssay({ source, artifacts, missing }, invalid) {
  const body = artifacts.find(a => a.role === 'essay.md')
  const refs = artifacts.find(a => a.role === 'references.json')
  if (!isDeepStrictEqual(source, { kind: 'essay.prompt' }) || missing.length || artifacts.length !== 2 ||
      body?.media_type !== 'text/markdown' || refs?.media_type !== 'application/json' || refs.bytes > maxReferences) invalid()
  return { kind: 'essay.prompt' }
}

export async function readReferences(stream, invalid) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let data = '', size = 0, meta
  try {
    for await (const chunk of stream) {
      size += chunk.length
      if (size > maxReferences) invalid()
      data += decoder.decode(chunk, { stream: true })
    }
    meta = JSON.parse(data + decoder.decode())
  } catch { invalid() }
  if (typeof meta?.title !== 'string' || !meta.title.trim() ||
      !Array.isArray(meta.references) || !meta.references.length || Object.keys(meta).length !== 2) invalid()
  for (const [i, ref] of meta.references.entries()) {
    if (ref?.n !== i + 1 || Object.keys(ref).some(key =>
      !['n', 'title', 'url', 'site', 'author', 'published_at', 'accessed_at'].includes(key)) ||
      ['title', 'url', 'site', 'accessed_at'].some(key => typeof ref[key] !== 'string') ||
      ['author', 'published_at'].some(key => ref[key] != null && typeof ref[key] !== 'string') ||
      !/^https?:\/\/[^/?#]+/i.test(ref.url) || /[\s<>\\\x00-\x1f\x7f]/.test(ref.url) ||
      ref.url.split('/')[2].includes('@') || !URL.canParse(ref.url)) invalid()
  }
  return meta
}

// 只扫描 ASCII 的 [数字]。跨块保存当前编号，首引必须从 1 连续递增，之后可重复。
export async function* checkCitations(stream, count, invalid) {
  let seen = 0, digits
  for await (const bytes of stream) {
    for (const value of bytes) {
      if (value === 91) digits = ''
      else if (digits !== undefined) {
        if (value >= 48 && value <= 57) {
          if (digits.length <= 8) digits += String.fromCharCode(value)
          continue
        }
        if (value === 93 && digits) {
          const n = Number(digits)
          if (digits.startsWith('0') || n > count || n > seen + 1) invalid()
          seen = Math.max(n, seen)
        }
        digits = undefined
      }
    }
    yield bytes
  }
  if (seen !== count) invalid()
}
