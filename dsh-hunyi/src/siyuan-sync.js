/**
 * 从思源笔记的固定目录/工具表识别 tools 与 projects，预览并确认后同步到 MemPalace：
 * - tools：读取固定路径的「个人工具总管」AttributeView（已结构化字段）；
 * - projects：读取固定项目目录（默认 /项目）的直接子文档，降级提取名称/状态/摘要/下一步/卡点；
 * - 写入 hunyi/tools 与 hunyi/projects 时只替换带 `来源：思源` 的受管条目，保留手工条目；
 * - 预览 → 确认 → 备份 → 写入 → 读回 → 回执；不修改思源笔记本身。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { confirmAction } from './confirm.js'
import { uniqueBackupPath, writePrivateFile } from './fs-util.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { parseToolJson, writeReceipt } from './init.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'
import { resolveDrawerKey } from './seeds.js'
import { findSiyuanKernel, siyuanPaths } from './siyuan.js'
import {
  SIYUAN_TOOLS_ROOT,
  SIYUAN_TOOL_INDEX_HPATH,
  TOOL_FIELDS,
  applySiyuanToolDocs,
  planSiyuanToolDocs,
  toolCategory,
  toolDocHpath,
} from './siyuan-tools.js'

export class SyncError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'SyncError'
  }
}

export const SIYUAN_SYNC_SOURCES = Object.freeze({
  toolRegistryPaths: ['/概念笔记(N)/归档/工具旧稿/个人工具总管'],
  projectDirs: ['/项目'],
  projectArchiveDirs: ['/项目/归档'],
  principlePaths: [
    '/主题知识(K)/我的/个人素养与思维方法培养/格言',
    '/主题知识(K)/我的/个人素养与思维方法培养/为人处事的准则',
    '/主题知识(K)/我的/个人素养与思维方法培养',
    '/主题知识(K)/我的/个人素养与思维方法培养/笔记目录结构设计',
  ],
})

export function loadSyncSourcesConfig(options = {}) {
  const dshHome = options.dshHome || resolveDshHome(options.env)
  const file = path.join(hunyiStateDir(dshHome), 'sync-sources.json')
  let fromFile = {}
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object') fromFile = parsed
    } catch {
      throw new SyncError(`同步来源配置无法解析：${file}`)
    }
  }
  const pick = (cliValues, fileKey, defaults) => {
    if (Array.isArray(cliValues) && cliValues.length > 0) return cliValues
    const fileValues = fromFile[fileKey]
    if (Array.isArray(fileValues) && fileValues.length > 0) return fileValues.filter((v) => typeof v === 'string' && v.trim())
    return defaults
  }
  return {
    toolRegistryPaths: pick(options.toolPaths, 'toolRegistryPaths', SIYUAN_SYNC_SOURCES.toolRegistryPaths),
    projectDirs: pick(options.projectDirs, 'projectDirs', SIYUAN_SYNC_SOURCES.projectDirs),
    projectArchiveDirs: pick(options.projectArchiveDirs, 'projectArchiveDirs', SIYUAN_SYNC_SOURCES.projectArchiveDirs),
    principlePaths: pick(options.principlePaths, 'principlePaths', SIYUAN_SYNC_SOURCES.principlePaths),
  }
}

const PROJECT_FIELDS = ['名称', '状态', '立项理由', '下一步', '卡点', '最近更新']
const PRINCIPLE_FIELDS = ['原文', '出处', '可操作表述', '偏离信号', '适用复查点']

const PRINCIPLE_REVIEW_POINTS = {
  '/主题知识(K)/我的/个人素养与思维方法培养/格言': '新建项目 / 项目更新 / 周回顾',
  '/主题知识(K)/我的/个人素养与思维方法培养/为人处事的准则': '新建项目 / 项目更新',
  '/主题知识(K)/我的/个人素养与思维方法培养': '周回顾',
  '/主题知识(K)/我的/个人素养与思维方法培养/笔记目录结构设计': '项目更新 / 周回顾',
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** LIKE 前缀字面量：只转义目录名中的 \、% 与 _，保留末尾通配符，配合 ESCAPE '\' 使用。 */
function sqlLikePrefix(value, suffix = '/%') {
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
  return `${sqlLiteral(`${escaped}${suffix}`)} ESCAPE '\\'`
}

function singleLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function stripMarkdown(text) {
  return singleLine(text)
    .replace(/^>\s*/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^#+\s*/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\(\([^)]*\s['"]([^'"]+)['"]\)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
}

function extractAvValue(cell) {
  if (!cell || typeof cell !== 'object') return ''
  switch (cell.type) {
    case 'block':
      return singleLine(cell.block?.content || cell.block?.markdown || '')
    case 'select':
      return singleLine((cell.mSelect || []).map((item) => item?.content).filter(Boolean).join(', '))
    case 'mSelect':
      return singleLine((cell.mSelect || []).map((item) => item?.content).filter(Boolean).join(', '))
    case 'text':
      return singleLine(cell.text?.content || '')
    case 'url':
      return singleLine(cell.url?.content || '')
    case 'number':
      return cell.number?.content === undefined || cell.number?.content === null ? '' : String(cell.number.content)
    case 'checkbox':
      return cell.checkbox?.checked ? '是' : '否'
    case 'date':
      return cell.date?.content ? String(cell.date.content) : ''
    default:
      return singleLine(cell.text?.content || cell.block?.content || '')
  }
}

/**
 * 读取工具注册表 AV（按固定 hpath 定位，不写死文档/AV id）。
 */
export async function readSiyuanTools(client, options = {}) {
  const sourcePaths = options.toolRegistryPaths || SIYUAN_SYNC_SOURCES.toolRegistryPaths
  const tools = []
  const sources = []
  for (const hpath of sourcePaths) {
    const rows = await client.post('/api/query/sql', {
      stmt: `SELECT id, hpath, content FROM blocks WHERE type='d' AND hpath = ${sqlLiteral(hpath)} LIMIT 1`,
    })
    const doc = Array.isArray(rows) ? rows[0] : null
    if (!doc) {
      if (options.allowMissingSource) continue
      throw new SyncError(`思源工具表不存在：${hpath}（可检查 hunyi 的固定工具表路径）`)
    }
    const kramdownData = await client.post('/api/block/getBlockKramdown', { id: doc.id })
    const kramdown = kramdownData?.kramdown || ''
    const match = /data-av-id="([^"]+)"/.exec(kramdown)
    if (!match) throw new SyncError(`思源文档未包含属性视图（AttributeView）：${hpath}`)
    const avData = await client.post('/api/av/getAttributeView', { id: match[1] })
    const av = avData?.av || avData
    if (!av || !Array.isArray(av.keyValues)) throw new SyncError(`无法读取思源工具表：${hpath}`)

    const countBefore = tools.length
    const rowMap = new Map()
    for (const kv of av.keyValues) {
      const keyName = kv?.key?.name
      if (!keyName) continue
      for (const value of kv.values || []) {
        const rowId = value?.blockID || value?.rowID || value?.id
        if (!rowId) continue
        if (!rowMap.has(rowId)) rowMap.set(rowId, {})
        const cell = extractAvValue(value)
        if (cell) rowMap.get(rowId)[keyName] = cell
      }
    }

    for (const fields of rowMap.values()) {
      const name = singleLine(fields['名称'])
      if (!name) continue
      const normalized = {}
      for (const field of TOOL_FIELDS) {
        if (field === '名称') normalized[field] = name
        else if (fields[field]) normalized[field] = singleLine(fields[field])
      }
      let docDefault = false
      if (!normalized['文档']) {
        const category = toolCategory({ 类别: normalized['类别'] })
        normalized['文档'] = category === '未分类'
          ? doc.hpath
          : toolDocHpath({ name, fields: { 类别: normalized['类别'] } })
        docDefault = true
      }
      normalized['来源'] = `思源 ${doc.hpath}`
      tools.push({ name, fields: normalized, docDefault, sourcePath: doc.hpath, docId: doc.id })
    }
    sources.push({ hpath: doc.hpath, avId: match[1], count: tools.length - countBefore })
  }
  return { tools, sources }
}

function formatUpdated(value) {
  const raw = String(value || '').trim()
  if (/^\d{14}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)
  return ''
}

function summarizeKramdown(kramdown) {
  const lines = String(kramdown || '')
    .replace(/^\{:.*\}$/gm, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\{: id="[^"]*"[^}]*\}/g, '').trim())
    .filter(Boolean)
  const bodyLines = lines.filter((line) => !/^#\s/.test(line))
  for (const line of bodyLines) {
    if (/^\|[\s:|-]+\|$/.test(line)) continue
    const text = stripMarkdown(line)
    if (text) return text.slice(0, 200)
  }
  return ''
}

function findDeclaredField(kramdown, keywords) {
  const lines = String(kramdown || '')
    .replace(/^\{:.*\}$/gm, '')
    .split(/\r?\n/)
    .map((line) => stripMarkdown(line.replace(/\{: id="[^"]*"[^}]*\}/g, '')))
    .filter(Boolean)
  for (const line of lines) {
    for (const keyword of keywords) {
      const match = new RegExp(`^(?:[-*]\\s*)?${keyword}\\s*[:：]\\s*(.+)$`, 'i').exec(line)
      if (match && match[1]) return singleLine(match[1]).slice(0, 160)
    }
  }
  return ''
}

function deriveStatus(title, kramdown, hpath) {
  if (/归档/.test(title) || /\/归档(?:\/|$)/.test(hpath)) return '归档'
  if (/完成\s*$/.test(title)) return '完成'
  if (/已合并\s*main|已完成|已交付/.test(kramdown)) return '完成'
  return '进行中'
}

function laterDate(a, b) {
  if (!a) return b || ''
  if (!b) return a
  return a >= b ? a : b
}

/**
 * 读取项目目录（默认 /项目）的直接子文档，跳过没有正文内容的容器文档。
 */
export async function readSiyuanProjects(client, options = {}) {
  const dirs = (options.projectDirs || SIYUAN_SYNC_SOURCES.projectDirs)
    .map((dir) => String(dir).replace(/\/+$/, ''))
    .filter(Boolean)
  const archiveDirs = (options.projectArchiveDirs ?? SIYUAN_SYNC_SOURCES.projectArchiveDirs ?? [])
    .map((dir) => String(dir).replace(/\/+$/, ''))
    .filter(Boolean)
  if (dirs.length === 0 && archiveDirs.length === 0) return { projects: [], sources: [] }

  const likeClauses = dirs.map((dir) => {
    const nested = sqlLikePrefix(dir, '/%/%')
    const direct = sqlLikePrefix(dir, '/%')
    return `(hpath LIKE ${direct} AND hpath NOT LIKE ${nested})`
  })
  for (const dir of archiveDirs) {
    const nested = sqlLikePrefix(dir, '/%/%')
    const direct = sqlLikePrefix(dir, '/%')
    likeClauses.push(`(hpath LIKE ${direct} AND hpath NOT LIKE ${nested})`)
  }
  const rowsRaw = await client.post('/api/query/sql', {
    stmt: `SELECT id, hpath, content, updated FROM blocks WHERE type='d' AND (${likeClauses.join(' OR ')}) ORDER BY hpath LIMIT 1000`,
  })
  if (Array.isArray(rowsRaw) && rowsRaw.length >= 1000) {
    throw new SyncError('思源项目文档超过 1000 篇（可能被截断）；请拆分项目目录或调整来源后再同步')
  }
  const configuredContainers = new Set([...dirs, ...archiveDirs])
  const rows = (Array.isArray(rowsRaw) ? rowsRaw : []).filter((doc) => !configuredContainers.has(doc.hpath))

  const projects = []
  const skipped = []
  for (const doc of rows) {
    const title = singleLine(doc.content)
    if (!title) continue
    const kramdownData = await client.post('/api/block/getBlockKramdown', { id: doc.id })
    const kramdown = kramdownData?.kramdown || ''
    const summary = summarizeKramdown(kramdown)
    if (!summary) {
      skipped.push({ name: title, hpath: doc.hpath, reason: '无正文内容（可能是目录容器）' })
      continue
    }
    const declaredNext = findDeclaredField(kramdown, ['下一步'])
    const declaredBlocker = findDeclaredField(kramdown, ['卡点', '阻塞', 'blocker'])
    const updated = formatUpdated(doc.updated)
    const archivedByPath = archiveDirs.some((dir) => doc.hpath.startsWith(`${dir}/`))
    const status = archivedByPath ? '归档' : deriveStatus(title, kramdown, doc.hpath)
    const fields = {
      名称: title,
      状态: status,
      立项理由: summary,
      下一步: declaredNext || '待补充',
      卡点: declaredBlocker || '无',
      ...(updated ? { 最近更新: updated } : {}),
      来源: `思源 ${doc.hpath}`,
    }
    projects.push({
      name: title,
      fields,
      declared: { 下一步: Boolean(declaredNext), 卡点: Boolean(declaredBlocker) },
      archivedByPath,
      sourcePath: doc.hpath,
      docId: doc.id,
    })
  }
  const isDirectChild = (hpath, dir) => {
    if (!hpath.startsWith(`${dir}/`)) return false
    const rest = hpath.slice(dir.length + 1)
    return rest.length > 0 && !rest.includes('/')
  }
  return {
    projects,
    skipped,
    sources: [
      ...dirs.map((dir) => ({ hpath: dir, count: projects.filter((item) => isDirectChild(item.sourcePath, dir)).length })),
      ...archiveDirs.map((dir) => ({ hpath: dir, count: projects.filter((item) => isDirectChild(item.sourcePath, dir)).length })),
    ],
  }
}

function principleTitle(text) {
  const bold = /^\*\*(.+?)\*\*/.exec(text)
  if (bold) return singleLine(bold[1]).slice(0, 30)
  const plain = stripMarkdown(text)
  const clause = plain.split(/[。；;\n]/)[0]
  return clause.slice(0, 28) || plain.slice(0, 28)
}

function addPrincipleCandidate(list, seen, rawText, context) {
  const text = singleLine(rawText)
    .replace(/^>\s*/, '')
    .replace(/^——.*$/, '')
    .trim()
  if (!text || text.length < 12 || text.length > 500) return
  if (/^(?:整理(?:自|一些)|基于\s*L先生|来源|参考|title:|date:|lastmod:|《|目录与知识流的现行入口见)/i.test(text)) return
  if (/^\[?\d+\]?\s*https?:/i.test(text) || /^https?:\/\//i.test(text)) return
  if (/^---/.test(text) || /^\|/.test(text)) return
  if (/[：:]$/.test(text)) return
  if (/#[^#\s]{1,20}#/.test(text) && text.length < 80) return
  if (context.section && /^(来源|参考|参考文章|目录|整体框架)$/i.test(context.section)) return
  const dedupeKey = `${context.hpath}\n${text}`
  if (seen.has(dedupeKey)) return
  seen.add(dedupeKey)
  const id = `P-${createHash('sha1').update(dedupeKey).digest('hex').slice(0, 8)}`
  const reviewPoints = PRINCIPLE_REVIEW_POINTS[context.hpath] || '新建项目 / 项目更新 / 周回顾'
  const provenance = context.section ? `${context.hpath} · ${context.section}` : context.hpath
  const fields = {
    原文: text,
    出处: `思源 ${provenance}`,
    可操作表述: text,
    偏离信号: `待人工校准：在「${reviewPoints}」复查点出现与该原则相反或未执行的做法`,
    适用复查点: reviewPoints,
    来源: `思源 ${context.hpath}`,
  }
  list.push({ id, name: `${id} · ${principleTitle(text)}`, fields, sourcePath: context.hpath, section: context.section })
}

/**
 * 从固定原则笔记中提取候选原则条目（去重、去元数据/代码块/来源列表）。
 * 输出包含原文/出处/可操作表述/偏离信号/复查点；偏离信号标记待人工校准。
 */
export function extractPrincipleCandidates(kramdown, hpath, seen = new Set()) {
  const list = []
  const lines = String(kramdown || '')
    .replace(/\{: id="[^"]*"[^}]*\}/g, '')
    .split(/\r?\n/)
  let inFrontmatter = false
  let frontmatterSeen = false
  let inCode = false
  let section = ''
  let paragraph = []
  const flush = () => {
    if (paragraph.length === 0) return
    addPrincipleCandidate(list, seen, paragraph.join(' '), { hpath, section })
    paragraph = []
  }
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
    const line = rawLine.trim()
    if (i === 0 && line === '---') {
      inFrontmatter = true
      frontmatterSeen = true
      continue
    }
    if (inFrontmatter) {
      if (line === '---') inFrontmatter = false
      continue
    }
    if (/^```/.test(line)) {
      inCode = !inCode
      flush()
      continue
    }
    if (inCode) continue
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (heading) {
      flush()
      const title = stripMarkdown(heading[2])
      // 一级标题通常是文档标题；二级及以下作为出处上下文
      if (heading[1].length >= 2) section = title
      continue
    }
    if (!line) {
      flush()
      continue
    }
    if (/^---/.test(line) || /^\|/.test(line)) {
      flush()
      continue
    }
    if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(rawLine)) {
      flush()
      continue
    }
    const listItem = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(line)
    if (listItem) {
      flush()
      addPrincipleCandidate(list, seen, listItem[1], { hpath, section })
      continue
    }
    const quote = /^>\s?(.*)$/.exec(line)
    if (quote) {
      flush()
      addPrincipleCandidate(list, seen, quote[1], { hpath, section })
      continue
    }
    if (/^——/.test(line)) {
      flush()
      continue
    }
    paragraph.push(line)
  }
  flush()
  return list
}

export async function readSiyuanPrinciples(client, options = {}) {
  const sourcePaths = options.principlePaths || SIYUAN_SYNC_SOURCES.principlePaths
  const principles = []
  const seen = new Set()
  const sources = []
  const missing = []
  for (const hpath of sourcePaths) {
    const rows = await client.post('/api/query/sql', {
      stmt: `SELECT id, hpath, content FROM blocks WHERE type='d' AND hpath = ${sqlLiteral(hpath)} LIMIT 1`,
    })
    const doc = Array.isArray(rows) ? rows[0] : null
    if (!doc) {
      if (options.allowMissingSource === false) {
        throw new SyncError(`思源原则笔记不存在：${hpath}（可检查 hunyi 的固定原则来源路径）`)
      }
      missing.push(hpath)
      sources.push({ hpath, count: 0, missing: true })
      continue
    }
    const kramdownData = await client.post('/api/block/getBlockKramdown', { id: doc.id })
    const candidates = extractPrincipleCandidates(kramdownData?.kramdown || '', doc.hpath, seen)
    principles.push(...candidates)
    sources.push({ hpath: doc.hpath, count: candidates.length })
  }
  return { principles, sources, missing }
}

function renderEntry(name, fields, order) {
  const lines = [`### ${singleLine(name)}`]
  for (const field of order) {
    if (fields[field]) lines.push(`- ${field}：${singleLine(fields[field])}`)
  }
  if (fields['来源']) lines.push(`- 来源：${singleLine(fields['来源'])}`)
  return lines.join('\n')
}

function findSection(content, heading) {
  const lines = String(content).split('\n')
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${heading}\\s*$`).test(line.trim()))
  if (start < 0) throw new SyncError(`抽屉内容缺少章节：## ${heading}`)
  let end = lines.findIndex((line, index) => index > start && /^##\s+/.test(line.trim()))
  if (end < 0) end = lines.length
  return { lines, start, end }
}

function parseSectionEntries(bodyLines) {
  const groups = []
  let current = null
  for (const line of bodyLines) {
    const headingMatch = /^###\s+(.+?)\s*$/.exec(line.trim())
    if (headingMatch) {
      if (current) groups.push(current)
      current = { name: headingMatch[1], lines: [line] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current) groups.push(current)
  const entries = groups.map((group) => {
    const text = group.lines.join('\n').replace(/\n+$/, '')
    const managed = /^-\s*来源：思源\s/m.test(text)
    const fields = {}
    for (const line of group.lines) {
      const match = /^-\s*([^：:]+?)[：:]\s*(.*)$/.exec(line.trim())
      if (match) fields[match[1].trim()] = match[2].trim()
    }
    return { name: group.name, text, managed, fields }
  })
  return entries
}

function readExistingManagedFields(content, heading) {
  try {
    const { lines, start, end } = findSection(content, heading)
    const entries = parseSectionEntries(lines.slice(start + 1, end))
    return new Map(entries.filter((entry) => entry.managed).map((entry) => [entry.name, entry.fields]))
  } catch {
    return new Map()
  }
}

/**
 * 项目同步字段合并：保留 Hunyi 侧已人工维护的状态/下一步/卡点/较新的更新时间；
 * SiYuan 文档显式写出的下一步/卡点优先更新。
 */
export function mergeProjectFields(project, existingFields) {
  if (!existingFields) {
    return project.archivedByPath
      ? { ...project, fields: { ...project.fields, 状态: '归档' } }
      : project
  }
  const fields = { ...project.fields }
  if (!project.archivedByPath && existingFields['状态'] && existingFields['状态'] !== '未知') fields['状态'] = existingFields['状态']
  if (project.archivedByPath) fields['状态'] = '归档'
  if (!project.declared?.['下一步'] && existingFields['下一步'] && existingFields['下一步'] !== '待补充') {
    fields['下一步'] = existingFields['下一步']
  }
  if (!project.declared?.['卡点'] && existingFields['卡点'] && existingFields['卡点'] !== '无') {
    fields['卡点'] = existingFields['卡点']
  }
  if (existingFields['最近更新']) {
    const latest = laterDate(existingFields['最近更新'], fields['最近更新'])
    if (latest) fields['最近更新'] = latest
  }
  return { ...project, fields }
}

/**
 * 工具同步字段合并：保留 Hunyi 侧维护的个人偏好、升级记录与文档指针，
 * 以及 AV 未提供的人工补充字段；思源工具表已提供的字段优先更新。
 */
export function mergeToolFields(tool, existingFields) {
  const { docDefault, ...rest } = tool
  if (!existingFields) return { ...rest, fields: { ...tool.fields } }
  const fields = { ...tool.fields }
  if (docDefault && existingFields['文档']) fields['文档'] = existingFields['文档']
  // 对全部工具字段做“来源提供则更新、来源缺失则保留 Hunyi 侧已有值”的回填，
  // 避免思源 AV 未包含运维/偏好字段时在重新同步中丢失人工维护内容。
  for (const field of TOOL_FIELDS) {
    if (field === '名称') continue
    if (!fields[field] && existingFields[field]) fields[field] = existingFields[field]
  }
  return { ...rest, fields }
}

function parseEntriesFromContent(content, heading) {
  const { lines, start, end } = findSection(content, heading)
  return parseSectionEntries(lines.slice(start + 1, end)).map((entry) => ({
    name: entry.name,
    fields: entry.fields,
  }))
}

/**
 * 原则同步字段合并：保留已人工校准的可操作表述/偏离信号/复查点。
 */
export function mergePrincipleFields(principle, existingFields) {
  if (!existingFields) return principle
  const fields = { ...principle.fields }
  const action = existingFields['可操作表述']
  // 只有当可操作表述已偏离旧原文（视为人工校准）且与新原文也不同的才保留；否则跟随新原文刷新。
  if (action && action !== existingFields['原文'] && action !== fields['原文']) {
    fields['可操作表述'] = action
  }
  const signal = existingFields['偏离信号']
  const calibratedSignal = Boolean(signal && !signal.startsWith('待人工校准'))
  if (calibratedSignal) fields['偏离信号'] = signal
  const points = existingFields['适用复查点']
  // 复查点属于自动提取的偏离信号口径：只有偏离信号已被人工校准时才保留旧复查点，
  // 否则跟随来源映射刷新（例如移除已废弃的“给建议”复查点）。
  if (points && calibratedSignal) fields['适用复查点'] = points
  return { ...principle, fields }
}

export function planSectionMerge(content, options) {
  const { heading, placeholder, entries, fieldOrder } = options
  const { lines, start, end } = findSection(content, heading)
  const bodyLines = lines.slice(start + 1, end)
  const existing = parseSectionEntries(bodyLines)
  const manual = existing.filter((entry) => !entry.managed)
  const managedOld = new Map(existing.filter((entry) => entry.managed).map((entry) => [entry.name, entry.text]))
  const managedNew = new Map(entries.map((entry) => [entry.name, renderEntry(entry.name, entry.fields, fieldOrder)]))

  const added = []
  const updated = []
  const removed = []
  const unchanged = []
  for (const [name, text] of managedNew.entries()) {
    if (!managedOld.has(name)) added.push(name)
    else if (managedOld.get(name).replace(/\s+/g, ' ').trim() !== text.replace(/\s+/g, ' ').trim()) updated.push(name)
    else unchanged.push(name)
  }
  for (const name of managedOld.keys()) {
    if (!managedNew.has(name)) removed.push(name)
  }

  if (entries.length === 0 && manual.length === 0 && managedOld.size === 0 && String(content).includes(placeholder)) {
    return {
      content: String(content),
      changed: false,
      manualCount: 0,
      added: [],
      updated: [],
      removed: [],
      unchanged: [],
    }
  }

  const sections = []
  for (const entry of manual) sections.push(entry.text)
  for (const entry of entries) sections.push(managedNew.get(entry.name))
  if (sections.length === 0) sections.push(placeholder)

  const nextBody = ['', ...sections.flatMap((text) => [text, ''])]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+$/, '\n')
  const head = lines.slice(0, start + 1).join('\n')
  const tail = lines.slice(end).join('\n')
  const nextContent = `${head}\n${nextBody}${tail ? `\n${tail}` : ''}`.replace(/\n+$/, '') + '\n'
  const changed = nextContent !== String(content)
  return {
    content: changed ? nextContent : String(content),
    changed,
    manualCount: manual.length,
    added,
    updated,
    removed,
    unchanged,
  }
}

async function findHunyiDrawer(client, key) {
  let offset = 0
  for (let page = 0; page < 50; page += 1) {
    const result = await client.callTool('mempalace_list_drawers', { wing: 'wing_hunyi', limit: 100, offset })
    const payload = parseToolJson(result, 'mempalace_list_drawers')
    const drawers = Array.isArray(payload.drawers) ? payload.drawers : []
    for (const drawer of drawers) {
      if (resolveDrawerKey(drawer) === key) return drawer.drawer_id
    }
    offset += drawers.length
    if (drawers.length === 0 || (Number.isFinite(payload.total) && offset >= payload.total)) break
  }
  throw new SyncError(`MemPalace 缺少 ${key}；请先运行 hunyi init 初始化种子`)
}

async function readDrawerContent(client, drawerId) {
  const payload = parseToolJson(await client.callTool('mempalace_get_drawer', { drawer_id: drawerId }), 'mempalace_get_drawer')
  const content = typeof payload.content === 'string' ? payload.content : ''
  if (!content.trim()) throw new SyncError(`抽屉内容为空：${drawerId}`)
  return content
}

function backupContent(dshHome, key, content, now) {
  const dir = path.join(hunyiStateDir(dshHome), 'backups', 'sync-siyuan')
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  // 先占位唯一文件路径再以 0600 写入，重复同步同一时间戳也不会覆盖旧备份。
  const file = uniqueBackupPath(dir, `${key.replace(/[^A-Za-z0-9_-]+/g, '_')}.${stamp}`, '.md')
  return writePrivateFile(file, content)
}

export async function runSyncSiyuan(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const paths = options.paths || siyuanPaths(env)
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  const only = options.only || 'all'
  const now = options.now || new Date()
  if (!['all', 'tools', 'projects', 'principles'].includes(only)) {
    throw new SyncError(`无效的 --only：${only}（可选 tools / projects / principles）`)
  }
  if (!dshHome) throw new SyncError('缺少 DSH_HOME')

  const kernel = await findSiyuanKernel({ env, paths, fetchImpl })
  const siyuan = kernel.client
  const configuredSources = loadSyncSourcesConfig({
    env,
    dshHome,
    toolPaths: options.toolSources?.toolRegistryPaths,
    projectDirs: options.projectSources?.projectDirs,
    projectArchiveDirs: options.projectSources?.projectArchiveDirs,
    principlePaths: options.principleSources?.principlePaths,
  })

  const toolResult = only === 'projects' || only === 'principles'
    ? null
    : await readSiyuanTools(siyuan, { toolRegistryPaths: configuredSources.toolRegistryPaths, ...(options.toolSources || {}) })
  const projectResult = only === 'tools' || only === 'principles'
    ? null
    : await readSiyuanProjects(siyuan, {
        projectDirs: configuredSources.projectDirs,
        projectArchiveDirs: configuredSources.projectArchiveDirs,
        ...(options.projectSources || {}),
      })
  const principleResult = only === 'tools' || only === 'projects'
    ? null
    : await readSiyuanPrinciples(siyuan, { principlePaths: configuredSources.principlePaths, ...(options.principleSources || {}) })

  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl, env })
  if (!health.ok) throw new SyncError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const mcp = createHubClient({
    mcpUrl: hub.mcpUrl,
    healthUrl: hub.healthUrl,
    timeoutMs: options.writeTimeoutMs ?? 60000,
    fetchImpl,
    env,
  })

  const dedupe = (items) => {
    const seen = new Set()
    const entries = []
    const duplicates = []
    for (const item of items) {
      const name = singleLine(item.name)
      if (seen.has(name)) {
        duplicates.push(name)
        continue
      }
      seen.add(name)
      entries.push(item)
    }
    return { entries, duplicates }
  }
  const plans = []
  if (toolResult) {
    const drawerId = await findHunyiDrawer(mcp, 'hunyi/tools')
    const current = await readDrawerContent(mcp, drawerId)
    const existingFields = readExistingManagedFields(current, '工具')
    const uniqueTools = dedupe(toolResult.tools)
    const entries = uniqueTools.entries.map((tool) =>
      mergeToolFields(tool, existingFields.get(tool.name)),
    )
    const merge = planSectionMerge(current, {
      heading: '工具',
      placeholder: '（尚未登记工具）',
      entries,
      fieldOrder: TOOL_FIELDS,
    })
    plans.push({
      key: 'hunyi/tools',
      label: '工具',
      drawerId,
      current,
      next: merge,
      sources: toolResult.sources,
      recognizedCount: uniqueTools.entries.length,
      duplicates: uniqueTools.duplicates,
      finalEntries: parseEntriesFromContent(merge.content, '工具'),
    })
  }
  if (projectResult) {
    const drawerId = await findHunyiDrawer(mcp, 'hunyi/projects')
    const current = await readDrawerContent(mcp, drawerId)
    const existingFields = readExistingManagedFields(current, '项目')
    const uniqueProjects = dedupe(projectResult.projects)
    const entries = uniqueProjects.entries.map((project) =>
      mergeProjectFields(project, existingFields.get(project.name)),
    )
    const merge = planSectionMerge(current, {
      heading: '项目',
      placeholder: '（暂无项目）',
      entries,
      fieldOrder: PROJECT_FIELDS,
    })
    plans.push({
      key: 'hunyi/projects',
      label: '项目',
      drawerId,
      current,
      next: merge,
      sources: projectResult.sources,
      recognizedCount: uniqueProjects.entries.length,
      duplicates: uniqueProjects.duplicates,
      skipped: projectResult.skipped || [],
    })
  }
  if (principleResult) {
    const drawerId = await findHunyiDrawer(mcp, 'hunyi/principles')
    const current = await readDrawerContent(mcp, drawerId)
    const existingFields = readExistingManagedFields(current, '条目')
    const uniquePrinciples = dedupe(principleResult.principles)
    const entries = uniquePrinciples.entries.map((principle) =>
      mergePrincipleFields(principle, existingFields.get(principle.name)),
    )
    const merge = planSectionMerge(current, {
      heading: '条目',
      placeholder: '（暂无经确认的原则条目）',
      entries,
      fieldOrder: PRINCIPLE_FIELDS,
    })
    plans.push({
      key: 'hunyi/principles',
      label: '原则',
      drawerId,
      current,
      next: merge,
      sources: principleResult.sources,
      recognizedCount: uniquePrinciples.entries.length,
      duplicates: uniquePrinciples.duplicates,
      missingSources: principleResult.missing || [],
    })
  }

  let siyuanToolsPlan = null
  if (toolResult) {
    const toolPlan = plans.find((plan) => plan.key === 'hunyi/tools')
    try {
      siyuanToolsPlan = await planSiyuanToolDocs(siyuan, toolPlan.finalEntries || [])
    } catch (error) {
      throw new SyncError(error?.message || String(error))
    }
  }

  stdout.write('思源笔记 ⇄ 浑仪工具同步（识别 → 预览 → 确认 → 写入 MemPalace + 思源工具文档）\n')
  for (const plan of plans) {
    for (const source of plan.sources) {
      if (source.missing) {
        stdout.write(`来源：${source.hpath} → 缺失（跳过，不阻断其他来源）\n`)
      } else {
        const count = Number.isFinite(source.count) ? source.count : plan.recognizedCount
        stdout.write(`来源：${source.hpath} → 识别 ${count} 个${plan.label}\n`)
      }
    }
    if (plan.skipped?.length) {
      stdout.write(`跳过 ${plan.skipped.length} 个无正文目录容器：${plan.skipped.map((item) => item.name).join('、')}\n`)
    }
    if (plan.duplicates?.length) {
      stdout.write(`警告：来源存在重名${plan.label}，已跳过重复条目：${[...new Set(plan.duplicates)].join('、')}\n`)
    }
    const { next } = plan
    if (!next.changed) {
      stdout.write(`${plan.key}：已是最新，无需修改（保留手工条目 ${next.manualCount} 个）\n`)
      continue
    }
    const labels = []
    if (next.added.length) labels.push(`新增 ${next.added.length}`)
    if (next.updated.length) labels.push(`更新 ${next.updated.length}`)
    if (next.removed.length) labels.push(`移除旧受管 ${next.removed.length}`)
    if (next.unchanged.length) labels.push(`不变 ${next.unchanged.length}`)
    stdout.write(`${plan.key}：${labels.join('，')}；保留手工条目 ${next.manualCount} 个\n`)
    if (next.added.length) stdout.write(`  新增：${next.added.join('、')}\n`)
    if (next.updated.length) stdout.write(`  更新：${next.updated.join('、')}\n`)
    if (next.removed.length) stdout.write(`  移除：${next.removed.join('、')}\n`)
  }

  if (siyuanToolsPlan) {
    const created = siyuanToolsPlan.toolActions.filter((action) => action.action === 'create')
    const updated = siyuanToolsPlan.toolActions.filter((action) => action.action === 'update')
    const unchanged = siyuanToolsPlan.toolActions.filter((action) => action.action === 'unchanged')
    stdout.write(`思源工具文档（${SIYUAN_TOOLS_ROOT}）：创建 ${created.length}，更新 ${updated.length}，已是最新 ${unchanged.length}；分类目录新建 ${siyuanToolsPlan.categoryActions.length}；工具总览：${siyuanToolsPlan.index.action}\n`)
    if (created.length > 0) stdout.write(`  待创建文档：${created.map((action) => action.name).join('、')}\n`)
    if (updated.length > 0) stdout.write(`  待更新文档：${updated.map((action) => action.name).join('、')}\n`)
  }

  const shrinkBlocks = []
  for (const plan of plans) {
    const existingManaged = plan.next.updated.length + plan.next.unchanged.length + plan.next.removed.length
    if (existingManaged <= 0 || plan.next.removed.length === 0) continue
    const recognized = plan.recognizedCount ?? 0
    if (recognized === 0 && !options.allowShrink) {
      shrinkBlocks.push({
        key: plan.key,
        message: `${plan.key} 识别结果为 0，但现有受管条目 ${existingManaged} 个；已拒绝自动移除，请检查思源来源或显式传 --allow-shrink`,
      })
    } else if (existingManaged >= 2 && recognized <= existingManaged * 0.5 && !options.allowShrink) {
      shrinkBlocks.push({
        key: plan.key,
        message: `${plan.key} 识别数量骤降（${existingManaged} → ${recognized}）；为防止误删受管条目已中止，如确认请加 --allow-shrink`,
      })
    }
  }

  const changedPlans = plans.filter((plan) => plan.next.changed)
  const siyuanToolsChanged = Boolean(siyuanToolsPlan?.hasChanges)
  if (changedPlans.length === 0 && !siyuanToolsChanged) {
    stdout.write('同步完成：没有需要写入的变更。\n')
    return { ok: true, code: 0, changed: false, plans, siyuanToolsPlan }
  }
  if (dryRun) {
    for (const block of shrinkBlocks) {
      stdout.write(`[警告] ${block.message}（dry-run 未写入；实际执行会中止，需显式 --allow-shrink）\n`)
    }
    stdout.write('\n[dry-run] 未写入任何数据。\n')
    return {
      ok: true,
      code: 0,
      dryRun: true,
      changed: false,
      ...(shrinkBlocks.length > 0 ? { warnings: shrinkBlocks.map((block) => block.message) } : {}),
      plans,
      siyuanToolsPlan,
    }
  }
  if (shrinkBlocks.length > 0) {
    throw new SyncError(shrinkBlocks[0].message)
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm(
      '\n确认把以上识别结果同步到 MemPalace 与思源工具文档/总览？（只替换带「来源：思源」的受管条目；工具文档由 hunyi/tools 生成）[y/N] ',
    )
    if (!accepted) {
      stdout.write('未确认，已取消；没有写入任何数据。\n')
      return { ok: false, code: 1, cancelled: true, changed: false, plans, siyuanToolsPlan }
    }
  }

  // 确认期间的 TOCTOU 检查：待写入抽屉被并发修改则整体中止。
  for (const plan of changedPlans) {
    const latest = await readDrawerContent(mcp, plan.drawerId)
    if (latest.trim() !== plan.current.trim()) {
      throw new SyncError(`${plan.key} 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi sync siyuan`)
    }
  }

  const backups = []
  const written = []
  let siyuanToolsResult = null
  try {
    for (const plan of changedPlans) {
      backups.push(backupContent(dshHome, plan.key, plan.current, now))
      const result = await mcp.callTool('mempalace_update_drawer', {
        drawer_id: plan.drawerId,
        content: plan.next.content,
      })
      const payload = parseToolJson(result, 'mempalace_update_drawer')
      if (payload.success === false) throw new SyncError(`${plan.key} 写入失败：${payload.error || '未知错误'}`)
      const readback = await readDrawerContent(mcp, plan.drawerId)
      if (readback.trim() !== plan.next.content.trim()) {
        throw new SyncError(`${plan.key} 写入后读回校验失败`)
      }
      written.push({
        key: plan.key,
        drawerId: plan.drawerId,
        added: plan.next.added,
        updated: plan.next.updated,
        removed: plan.next.removed,
        manualCount: plan.next.manualCount,
      })
      stdout.write(`\n已写入并读回校验：${plan.key}（新增 ${plan.next.added.length}，更新 ${plan.next.updated.length}，移除 ${plan.next.removed.length}，保留手工 ${plan.next.manualCount}）\n`)
    }

    if (siyuanToolsPlan && siyuanToolsChanged) {
      siyuanToolsResult = await applySiyuanToolDocs(siyuan, siyuanToolsPlan, { dshHome, now })
      backups.push(...siyuanToolsResult.backups)
      if (siyuanToolsResult.created.length > 0) {
        stdout.write(`\n已创建并读回校验思源工具文档：${siyuanToolsResult.created.map((item) => item.name).join('、')}\n`)
      }
      if (siyuanToolsResult.updated.length > 0) {
        stdout.write(`\n已更新并读回校验思源工具文档：${siyuanToolsResult.updated.map((item) => item.name).join('、')}\n`)
      }
      if (siyuanToolsResult.categoryCreated.length > 0) {
        stdout.write(`已创建分类目录：${siyuanToolsResult.categoryCreated.join('、')}\n`)
      }
      stdout.write(`工具总览（${SIYUAN_TOOL_INDEX_HPATH}）：${siyuanToolsResult.indexAction}\n`)
    }
  } catch (error) {
    const progress = error?.siyuanToolsProgress || null
    if (progress?.backups?.length) {
      backups.push(...progress.backups.filter((file) => !backups.includes(file)))
    }
    const failedReceipt = writeReceipt(
      dshHome,
      'sync-siyuan-failed',
      {
        kind: 'sync-siyuan',
        status: 'failed',
        error: error?.message || String(error),
        written,
        backups,
        siyuanToolsApplied: Boolean(siyuanToolsResult || progress),
        siyuanToolsProgress: progress
          ? {
              created: progress.created || [],
              updated: progress.updated || [],
              categoryCreated: progress.categoryCreated || [],
              indexAction: progress.indexAction || 'unchanged',
              indexId: progress.indexId || null,
              backups: progress.backups || [],
            }
          : null,
      },
      { now },
    )
    const detail = written.length > 0 || backups.length > 0 || progress || failedReceipt
      ? `；已写入 ${written.length} 个抽屉；备份：${backups.join('、') || '无'}；失败回执：${failedReceipt || '写入失败'}`
      : ''
    throw new SyncError(`${error?.message || String(error)}${detail}`)
  }

  const receipt = writeReceipt(
    dshHome,
    'sync-siyuan',
    {
      kind: 'sync-siyuan',
      sources: {
        ...(toolResult ? { toolSources: toolResult.sources } : {}),
        ...(projectResult ? { projectSources: projectResult.sources } : {}),
        ...(principleResult ? { principleSources: principleResult.sources } : {}),
      },
      written,
      siyuanTools: siyuanToolsResult
        ? {
            created: siyuanToolsResult.created.map((item) => item.hpath),
            updated: siyuanToolsResult.updated.map((item) => item.hpath),
            categoryCreated: siyuanToolsResult.categoryCreated,
            indexAction: siyuanToolsResult.indexAction,
            indexId: siyuanToolsResult.indexId,
          }
        : null,
      backups,
    },
    { now },
  )
  for (const backup of backups) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  stdout.write(
    toolResult
      ? '\n同步完成：MemPalace 工具注册表与思源工具文档/总览已对齐。\n'
      : '\n同步完成。思源笔记本身未被修改。\n',
  )
  return {
    ok: true,
    code: 0,
    changed: changedPlans.length > 0 || Boolean(siyuanToolsResult?.changed),
    plans,
    siyuanToolsPlan,
    siyuanToolsResult,
    written,
    backups,
    receipt,
  }
}

export const __test = {
  extractAvValue,
  summarizeKramdown,
  deriveStatus,
  renderEntry,
}
