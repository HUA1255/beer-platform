// 选题：状态为「选题」的文章列表、新建选题、把素材放进选题。
//   GET  /api/beer/topics                         → { topics }
//   POST /api/beer/topics/articles { title, why?, materials?, skipMissing? }
//        → 201 { path, title, status, materials, skipped }
//        skipMissing=true 时对不上的素材跳过并在 skipped 里列出；否则任一条对不上就 400、不建。
//        why 非空时写在正文标题下面一行引用「为什么值得写」。
//   POST /api/beer/topics/materials { path, materials }        → { path, materials }
//
// 每天的选题简报（#13）在 #92 停用，换成「未知之境」（unknown.js）；`内容库/选题简报/` 下的旧文件不动，
// 搜索仍能搜到，在选题分页里不再显示。
// 新建文章复用 articles.js 的 createArticle / readArticles；素材读写复用 materials.js 的 listMaterialEntries。
import { HttpError, reply } from '../http/router.js'
import { parseFrontmatter, readNote, saveNote } from './library.js'
import { articleIndexPath, createArticle, readArticles } from './articles.js'
import { listMaterialEntries, MATERIALS_FOLDER } from './materials.js'

export const TOPIC_STATUS = '选题'
/** 素材文件夹里的说明 / 配置文件，不算素材条目。 */
const RESERVED_MATERIALS = new Set(['标签表', '说明'])

export function register(router, ctx) {
  router.get('/topics', async () => getTopics(ctx))
  router.post('/topics/articles', async req => {
    const body = (await req.json()) ?? {}
    return reply(201, await createTopicArticle(ctx, body))
  })
  router.post('/topics/materials', async req => {
    const body = (await req.json()) ?? {}
    return addMaterialsToTopic(ctx, body.path, body.materials)
  })
}

// ---- 选题列表 ----

async function getTopics(ctx) {
  return { topics: await readArticles(ctx, { status: TOPIC_STATUS }) }
}

function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

// ---- 建选题与放素材 ----

/**
 * 新建「选题」文章：正文是 `# 标题`（有 why 时下面加一行引用），frontmatter 写素材链接。
 * skipMissing=true 时对不上的素材跳过（模型给的引用可能是笔记或不存在的条目），不让整个选题建不出来。
 */
async function createTopicArticle(ctx, body) {
  const skipped = []
  const materials = await resolveMaterials(ctx, body.materials, body.skipMissing === true ? skipped : null)
  const why = oneLine(body.why).slice(0, 500)
  const created = await createArticle(ctx, body.title)
  if (materials.length || why) {
    const note = await readNote(ctx, created.path)
    let content = materials.length ? withMaterials(note.content, materials) : note.content
    if (why) content = content.replace(/\n*$/, '') + `\n\n> 为什么值得写：${why}\n`
    const saved = await saveNote(ctx, created.path, content, note.version)
    if (saved.conflict) throw new HttpError(409, 'edit_conflict', '这篇文章刚建好就被别处改过，没有写入素材')
  }
  return {
    path: created.path,
    title: created.title,
    status: created.status,
    materials,
    skipped,
  }
}

/** 把多选素材合并进已有「选题」文章；正文和其余 frontmatter 逐字不变。 */
async function addMaterialsToTopic(ctx, rawPath, rawMaterials) {
  const path = articleIndexPath(rawPath)
  let note
  try {
    note = await readNote(ctx, path)
  } catch (e) {
    if (e.code === 'not_found') throw new HttpError(404, 'not_found', '库里没有这篇文章')
    throw e
  }
  const status = parseFrontmatter(note.content).attributes['状态'] ?? ''
  if (status !== TOPIC_STATUS) {
    throw new HttpError(409, 'article_not_topic', '只有状态为「选题」的文章才能放素材')
  }
  const materials = await resolveMaterials(ctx, rawMaterials)
  if (!materials.length) throw new HttpError(400, 'materials_invalid', 'materials 至少要有一条素材')
  return { path, materials: await writeArticleMaterials(ctx, path, materials, note) }
}

/** 读出文章、合并 素材: 块并保存；返回合并后的素材目标列表。 */
async function writeArticleMaterials(ctx, path, materials, prefetched = null) {
  const note = prefetched ?? await readNote(ctx, path)
  const content = withMaterials(note.content, materials)
  if (content !== note.content) {
    const saved = await saveNote(ctx, path, content, note.version)
    if (saved.conflict) throw new HttpError(409, 'edit_conflict', '这篇文章在你打开之后被别处改过，没有保存素材')
  }
  return readMaterialTargets(content)
}

/**
 * 合并 素材: 字段：只替换这一个块（没有就插在 frontmatter 结尾前），
 * 正文和其他属性逐字不动；保留文件原来的换行风格。
 */
export function withMaterials(content, materials) {
  const raw = String(content)
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.split(/\r?\n/)
  if (lines[0] !== '---') throw new HttpError(409, 'frontmatter_missing', '这篇文章开头没有属性区（frontmatter），没有写入素材')
  const end = lines.indexOf('---', 1)
  if (end < 0) throw new HttpError(409, 'frontmatter_missing', '这篇文章开头没有属性区（frontmatter），没有写入素材')

  const block = materialBlockOf(lines, end)
  const merged = uniqueTargets([...block.targets, ...materials])
  const replacement = ['素材:', ...merged.map(target => `  - "[[${target}]]"`)]
  if (block.index < 0) lines.splice(end, 0, ...replacement)
  else lines.splice(block.index, block.count, ...replacement)
  return lines.join(eol)
}

function materialBlockOf(lines, end) {
  for (let i = 1; i < end; i++) {
    const m = /^素材\s*:(.*)$/.exec(lines[i])
    if (!m) continue
    const inline = m[1].trim()
    if (inline) return { index: i, count: 1, targets: parseInlineMaterials(inline) }
    const targets = []
    let count = 1
    for (let j = i + 1; j < end && /^\s*-\s+/.test(lines[j]); j++) {
      targets.push(...parseInlineMaterials(lines[j].replace(/^\s*-\s+/, '')))
      count++
    }
    return { index: i, count, targets: uniqueTargets(targets) }
  }
  return { index: -1, count: 0, targets: [] }
}

function parseInlineMaterials(text) {
  const value = String(text).trim()
  if (!value) return []
  if (value.startsWith('[') && value.endsWith(']')) {
    return value.slice(1, -1).split(',').map(item => targetOf(stripQuotes(item))).filter(Boolean)
  }
  const wiki = [...value.matchAll(/\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/g)].map(m => m[1].trim())
  if (wiki.length) return wiki
  return value.split(/[、,，]/).map(item => targetOf(stripQuotes(item))).filter(Boolean)
}

function stripQuotes(value) {
  const text = String(value).trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1)
  }
  return text
}

function readMaterialTargets(content) {
  const raw = String(content)
  const lines = raw.split(/\r?\n/)
  if (lines[0] !== '---') return []
  const end = lines.indexOf('---', 1)
  if (end < 0) return []
  return materialBlockOf(lines, end).targets
}

/**
 * 校验并规范化一组素材：接受素材条目路径（`内容库/素材/<条目>`、`<条目>/index.md`、
 * `<条目>.md` 或 `[[…]]` 链接），也接受素材标题（模型给的是「路径或标题」）。
 * 不认识的素材 → 400 material_missing；传了 skipped 数组时改为记进 skipped 并跳过。
 * 返回去重后的库内条目路径（不带 .md）。
 */
async function resolveMaterials(ctx, raw, skipped = null) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new HttpError(400, 'materials_invalid', 'materials 必须是素材路径或标题组成的数组')
  if (raw.length > 50) throw new HttpError(400, 'materials_invalid', '一次最多放 50 条素材')
  let entries = null
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw new HttpError(400, 'materials_invalid', 'materials 里每项都必须是素材路径或标题')
    const text = item.trim()
    if (text.includes('/')) {
      const target = await materialEntryTarget(ctx, text)
      if (target) addTarget(out, target)
      else if (skipped) skipped.push(text)
      else throw new HttpError(400, 'material_missing', `素材「${text}」不在库里，没有写入`)
      continue
    }
    entries ??= await listMaterialEntries(ctx)
    const match = entries.find(entry => entry.title === text)
      ?? entries.find(entry => entry.title.includes(text) || text.includes(entry.title))
    if (match) addTarget(out, targetOf(match.path))
    else if (skipped) skipped.push(text)
    else throw new HttpError(400, 'material_missing', `没有标题是「${text}」的素材，没有写入`)
  }
  return out
}

/** 把输入换成真实存在的素材条目路径；不是素材文件夹里的、找不到的都返回 null。 */
async function materialEntryTarget(ctx, raw) {
  const target = targetOf(raw)
  if (!target.startsWith(MATERIALS_FOLDER + '/')) return null
  if (target.split('/').some(segment => !segment || segment === '.' || segment === '..')) return null
  const name = target.slice(MATERIALS_FOLDER.length + 1)
  if (!name || RESERVED_MATERIALS.has(name)) return null
  if (await noteExists(ctx, `${target}/index.md`) || await noteExists(ctx, `${target}.md`)) return target
  return null
}

async function noteExists(ctx, path) {
  try {
    await readNote(ctx, path)
    return true
  } catch (e) {
    if (e.code === 'not_found') return false
    throw e
  }
}

/** 库内路径 → `[[链接]]` 里的目标：去掉 `/index.md` 和 `.md`，统一用库根相对路径。 */
function targetOf(raw) {
  let text = String(raw ?? '').trim()
  const wiki = /^\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]$/.exec(text)
  if (wiki) text = wiki[1].trim()
  return text.replace(/\/+$/, '').replace(/\/index\.md$/i, '').replace(/\.md$/i, '')
}

function uniqueTargets(targets) {
  const out = []
  for (const target of targets) addTarget(out, target)
  return out
}

function addTarget(out, target) {
  const value = targetOf(target)
  if (value && !out.includes(value)) out.push(value)
}
