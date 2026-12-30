/**
 * 工具管理 → 思源笔记固定目录回写：
 * - 固定目录：/概念笔记(N)/工具
 * - 分类子目录：本地软件 / 命令行 / MCP 服务 / Agent Skill / SiYuan 插件 / 在线服务 / 模型与 API
 * - 每个工具一篇结构化文档（由 hunyi/tools 生成，带内容哈希，幂等更新）
 * - 根文档《工具》本身即总览，按分类汇总全部工具
 * 只写这些由浑仪管理的文档；不触碰思源中的其他笔记。
 */
import { createHash } from 'node:crypto'

import path from 'node:path'
import { hunyiStateDir } from './paths.js'
import { uniqueBackupPath, writePrivateFile } from './fs-util.js'

export class SiyuanToolsError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'SiyuanToolsError'
  }
}

export const SIYUAN_TOOLS_ROOT = '/概念笔记(N)/工具'
export const SIYUAN_TOOL_INDEX_HPATH = SIYUAN_TOOLS_ROOT
export const SIYUAN_TOOLS_ARCHIVE_HPATH = '/概念笔记(N)/归档/工具旧稿'
export const SIYUAN_TOOL_CATEGORIES = Object.freeze([
  '本地软件',
  '命令行',
  'MCP 服务',
  'Agent Skill',
  'SiYuan 插件',
  '在线服务',
  '模型与 API',
])
export const TOOL_FIELDS = Object.freeze([
  '名称',
  '类别',
  '用途',
  '调用方式',
  '状态',
  '替代品',
  '链接',
  '文档',
  '工程位置',
  '启动命令',
  '初始化',
  '自检',
  '恢复',
  '个人偏好',
  '升级',
  '备注',
])

const TOOL_MARKER_RE = /<!-- hunyi:tool:sha256:([0-9a-f]{64}) -->/
const INDEX_MARKER_RE = /<!-- hunyi:tools-index:sha256:([0-9a-f]{64}) -->/

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export function toolCategory(fields = {}) {
  const raw = String(fields['类别'] || '').split(/[\/、,，]/)[0].trim()
  return SIYUAN_TOOL_CATEGORIES.includes(raw) ? raw : '未分类'
}

export function toolDocName(name) {
  return String(name ?? '')
    .replace(/[\\/]/g, '／')
    .replace(/\s+/g, ' ')
    .trim() || '未命名工具'
}

export function toolDocHpath(tool) {
  return `${SIYUAN_TOOLS_ROOT}/${toolCategory(tool.fields)}/${toolDocName(tool.name)}`
}

function orderedCategories(entries) {
  const present = new Set(entries.map((tool) => toolCategory(tool.fields)))
  const ordered = [...SIYUAN_TOOL_CATEGORIES.filter((category) => present.has(category))]
  if (present.has('未分类')) ordered.push('未分类')
  return ordered
}

export function renderCategoryIntro(category) {
  return `本目录收录「${category}」类工具。

> 分类目录由浑仪工具管理维护；每个工具的详细文档见本目录下的工具页，完整列表见根文档《工具》总览。
`
}

export function renderToolDoc(tool) {
  const fields = tool.fields || {}
  const lines = [
    `> 本文档由浑仪工具管理从 MemPalace \`hunyi/tools\` 生成（分类：${toolCategory(fields)}）。`,
    '> 更新工具请修改 `hunyi/tools` 后运行 `hunyi sync siyuan --only tools` 回写；请勿直接手改本页的结构化字段。',
    '',
    '## 工具信息',
    '',
  ]
  for (const field of TOOL_FIELDS) {
    const value = field === '名称' ? tool.name : fields[field]
    if (value === undefined || value === null || String(value).trim() === '') continue
    lines.push(`- **${field}**：${String(value).trim()}`)
  }
  if (fields['来源']) lines.push(`- **来源**：${String(fields['来源']).trim()}`)
  const body = `${lines.join('\n')}\n`
  const hash = sha256(body)
  return `<!-- hunyi:tool:sha256:${hash} -->\n\n${body}`
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

export function renderToolsIndex(entries, docMap = new Map()) {
  const ordered = orderedCategories(entries)
  const bodyLines = [
    '> 本页由浑仪工具管理从 MemPalace `hunyi/tools` 自动生成；固定目录为 `/概念笔记(N)/工具`，根文档即工具总览。',
    '> 更新工具请修改 `hunyi/tools` 后运行 `hunyi sync siyuan --only tools` 回写；请勿直接手改本页的结构化内容。',
    '> 分类目录只收录镜像工具；历史旧表与未纳入工具管理的旧笔记见归档目录 `/概念笔记(N)/归档/工具旧稿`。',
    '',
    `共 ${entries.length} 个工具，按分类列出：`,
    '',
  ]
  for (const category of ordered) {
    const group = entries.filter((tool) => toolCategory(tool.fields) === category)
    bodyLines.push(`## ${category}（${group.length}）`, '')
    bodyLines.push('| 名称 | 状态 | 用途 | 调用方式 |')
    bodyLines.push('| --- | --- | --- | --- |')
    for (const tool of group) {
      const docId = docMap.get(tool.name)
      const label = escapeCell(tool.name)
      const nameCell = docId ? `[${label}](siyuan://blocks/${docId})` : label
      bodyLines.push(`| ${nameCell} | ${escapeCell(tool.fields['状态'] || '')} | ${escapeCell(tool.fields['用途'] || '')} | ${escapeCell(tool.fields['调用方式'] || '')} |`)
    }
    bodyLines.push('')
  }
  const body = `${bodyLines.join('\n').replace(/\n+$/, '')}\n`
  const hash = sha256(body)
  return `<!-- hunyi:tools-index:sha256:${hash} -->\n\n${body}`
}

export function extractToolMarker(kramdown, kind = 'tool') {
  const re = kind === 'index' ? INDEX_MARKER_RE : TOOL_MARKER_RE
  const match = re.exec(String(kramdown || ''))
  return match ? match[1] : null
}

export function expectedHashFromMarkdown(markdown, kind = 'tool') {
  const re = kind === 'index' ? INDEX_MARKER_RE : TOOL_MARKER_RE
  const match = re.exec(String(markdown || ''))
  return match ? match[1] : null
}

function normalizeKramdown(kramdown) {
  return String(kramdown || '')
}

async function queryDocByHpath(client, hpath) {
  const rows = await client.post('/api/query/sql', {
    stmt: `SELECT id, box, path, hpath, content FROM blocks WHERE type='d' AND hpath = ${sqlLiteral(hpath)} LIMIT 1`,
  })
  return Array.isArray(rows) ? rows[0] || null : null
}

async function readKramdown(client, id) {
  const data = await client.post('/api/block/getBlockKramdown', { id })
  return data?.kramdown || ''
}

export async function findSiyuanToolsRoot(client) {
  const root = await queryDocByHpath(client, SIYUAN_TOOLS_ROOT)
  if (!root) {
    throw new SiyuanToolsError(`思源工具根目录不存在：${SIYUAN_TOOLS_ROOT}`)
  }
  return root
}

function backupDir(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'backups', 'siyuan-tools')
}

function writeDocBackup(dshHome, name, kramdown, now) {
  if (!dshHome) return null
  const dir = backupDir(dshHome)
  const stamp = (now || new Date()).toISOString().replace(/[:.]/g, '-')
  const file = uniqueBackupPath(
    dir,
    `${toolDocName(name).replace(/[^A-Za-z0-9\u4e00-\u9fff_-]+/g, '_')}.${stamp}`,
    '.md',
  )
  return writePrivateFile(file, kramdown)
}

/**
 * 规划工具文档回写（只读查询思源；不修改）。
 */
export async function planSiyuanToolDocs(client, entries) {
  const root = await findSiyuanToolsRoot(client)
  const uniqueEntries = []
  const seen = new Set()
  for (const tool of entries) {
    const name = String(tool.name || '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    uniqueEntries.push({ name, fields: tool.fields || {} })
  }
  const categories = orderedCategories(uniqueEntries)
  const categoryActions = []
  for (const category of categories) {
    const hpath = `${SIYUAN_TOOLS_ROOT}/${category}`
    const existing = await queryDocByHpath(client, hpath)
    if (!existing) {
      categoryActions.push({ category, hpath, action: 'create', markdown: renderCategoryIntro(category) })
    }
  }

  const toolActions = []
  const docMap = new Map()
  for (const tool of uniqueEntries) {
    const hpath = toolDocHpath(tool)
    const markdown = renderToolDoc(tool)
    const expected = expectedHashFromMarkdown(markdown)
    const existing = await queryDocByHpath(client, hpath)
    if (!existing) {
      toolActions.push({ name: tool.name, category: toolCategory(tool.fields), hpath, action: 'create', markdown })
      continue
    }
    const kramdown = await readKramdown(client, existing.id)
    const current = extractToolMarker(kramdown)
    docMap.set(tool.name, existing.id)
    if (current === expected) {
      toolActions.push({ name: tool.name, category: toolCategory(tool.fields), hpath, action: 'unchanged', docId: existing.id })
    } else {
      toolActions.push({
        name: tool.name,
        category: toolCategory(tool.fields),
        hpath,
        action: 'update',
        docId: existing.id,
        current: normalizeKramdown(kramdown),
        markdown,
      })
    }
  }

  const indexExisting = await queryDocByHpath(client, SIYUAN_TOOL_INDEX_HPATH)
  let indexCurrentKramdown = ''
  if (indexExisting) indexCurrentKramdown = await readKramdown(client, indexExisting.id)
  const previewDocMap = new Map(docMap)
  for (const action of toolActions) {
    if (action.action === 'create' && !previewDocMap.has(action.name)) {
      previewDocMap.set(action.name, `pending:${action.hpath}`)
    }
  }
  const previewIndex = renderToolsIndex(uniqueEntries, previewDocMap)
  const previewIndexHash = expectedHashFromMarkdown(previewIndex, 'index')
  const indexUpToDate = Boolean(indexExisting) && extractToolMarker(indexCurrentKramdown, 'index') === previewIndexHash
  const indexChanged = !indexUpToDate
  const toolHasChanges = categoryActions.length > 0 || toolActions.some((action) => action.action !== 'unchanged')
  const hasChanges = toolHasChanges || indexChanged
  return {
    ok: true,
    root,
    entries: uniqueEntries,
    categoryActions,
    toolActions,
    index: {
      hpath: SIYUAN_TOOL_INDEX_HPATH,
      action: indexExisting ? (indexChanged ? 'update' : 'unchanged') : 'create',
      docId: indexExisting?.id || null,
      current: indexCurrentKramdown,
      changed: indexChanged,
    },
    hasChanges,
  }
}

/**
 * 应用工具文档回写：创建/更新分类目录、工具文档与总览；写入前备份旧内容，写入后读回校验。
 */
export async function applySiyuanToolDocs(client, plan, options = {}) {
  const dshHome = options.dshHome
  const now = options.now || new Date()
  const created = []
  const updated = []
  const unchanged = []
  const categoryCreated = []
  const backups = []
  const docMap = new Map()
  let indexAction = 'unchanged'
  let indexId = plan.index.docId || null
  let indexBackup = null

  try {
    for (const action of plan.categoryActions) {
      if (action.action !== 'create') continue
      const existingCategory = await queryDocByHpath(client, action.hpath)
      if (existingCategory) continue
      await client.post('/api/filetree/createDocWithMd', {
        notebook: plan.root.box,
        path: action.hpath,
        markdown: action.markdown,
      })
      categoryCreated.push(action.category)
    }

    for (const action of plan.toolActions) {
      if (action.action === 'unchanged') {
        unchanged.push(action.name)
        docMap.set(action.name, action.docId)
        continue
      }
      if (action.action === 'create') {
        const existing = await queryDocByHpath(client, action.hpath)
        if (existing) {
          throw new SiyuanToolsError(`${action.hpath} 在同步期间已存在，已中止写入；请重新运行 hunyi sync siyuan`)
        }
        const result = await client.post('/api/filetree/createDocWithMd', {
          notebook: plan.root.box,
          path: action.hpath,
          markdown: action.markdown,
        })
        let docId = typeof result === 'string' ? result : result?.id
        if (!docId) {
          const found = await queryDocByHpath(client, action.hpath)
          docId = found?.id
        }
        if (!docId) throw new SiyuanToolsError(`创建工具文档后无法定位：${action.hpath}`)
        const kramdown = await readKramdown(client, docId)
        if (extractToolMarker(kramdown) !== expectedHashFromMarkdown(action.markdown)) {
          throw new SiyuanToolsError(`工具文档创建后读回校验失败：${action.hpath}`)
        }
        docMap.set(action.name, docId)
        created.push({ name: action.name, hpath: action.hpath, docId })
        continue
      }
      // 更新前重新读取当前文档，防止确认期间并发修改被覆盖；备份使用刚读取的最新内容。
      const fresh = await readKramdown(client, action.docId)
      if (normalizeKramdown(fresh) !== normalizeKramdown(action.current || '')) {
        throw new SiyuanToolsError(`${action.hpath} 在同步期间被其他进程修改，已中止写入；请重新运行 hunyi sync siyuan`)
      }
      const backup = writeDocBackup(dshHome, action.name, fresh, now)
      if (backup) backups.push(backup)
      await client.post('/api/block/updateBlock', {
        id: action.docId,
        dataType: 'markdown',
        data: action.markdown,
      })
      const kramdown = await readKramdown(client, action.docId)
      if (extractToolMarker(kramdown) !== expectedHashFromMarkdown(action.markdown)) {
        throw new SiyuanToolsError(`工具文档更新后读回校验失败：${action.hpath}`)
      }
      docMap.set(action.name, action.docId)
      updated.push({ name: action.name, hpath: action.hpath, docId: action.docId, backup })
    }

    // 总览需要真实 docId 生成链接；若前面有新建文档，总览一定重建。
    const indexMarkdown = renderToolsIndex(plan.entries, docMap)
    const existingIndex = indexId ? await queryDocByHpath(client, SIYUAN_TOOL_INDEX_HPATH) : null
    if (existingIndex) {
      indexId = existingIndex.id
      const current = await readKramdown(client, indexId)
      if (normalizeKramdown(current) !== normalizeKramdown(plan.index.current || '')) {
        throw new SiyuanToolsError(`${SIYUAN_TOOL_INDEX_HPATH} 在同步期间被其他进程修改，已中止写入；请重新运行 hunyi sync siyuan`)
      }
      if (extractToolMarker(current, 'index') !== expectedHashFromMarkdown(indexMarkdown, 'index')) {
        indexBackup = writeDocBackup(dshHome, '工具根文档总览', current, now)
        if (indexBackup) backups.push(indexBackup)
        await client.post('/api/block/updateBlock', {
          id: indexId,
          dataType: 'markdown',
          data: indexMarkdown,
        })
        indexAction = 'update'
      }
    } else {
      if (plan.index.current) {
        throw new SiyuanToolsError(`${SIYUAN_TOOL_INDEX_HPATH} 在同步期间被删除或修改，已中止写入；请重新运行 hunyi sync siyuan`)
      }
      const existingNow = await queryDocByHpath(client, SIYUAN_TOOL_INDEX_HPATH)
      if (existingNow) {
        throw new SiyuanToolsError(`${SIYUAN_TOOL_INDEX_HPATH} 在同步期间已存在，已中止写入；请重新运行 hunyi sync siyuan`)
      }
      const result = await client.post('/api/filetree/createDocWithMd', {
        notebook: plan.root.box,
        path: SIYUAN_TOOL_INDEX_HPATH,
        markdown: indexMarkdown,
      })
      indexId = typeof result === 'string' ? result : result?.id
      if (!indexId) {
        const found = await queryDocByHpath(client, SIYUAN_TOOL_INDEX_HPATH)
        indexId = found?.id
      }
      if (!indexId) {
        throw new SiyuanToolsError(`工具总览创建后无法定位文档 id：${SIYUAN_TOOL_INDEX_HPATH}`)
      }
      indexAction = 'create'
    }
    const readback = await readKramdown(client, indexId)
    if (extractToolMarker(readback, 'index') !== expectedHashFromMarkdown(indexMarkdown, 'index')) {
      throw new SiyuanToolsError('工具总览写入后读回校验失败')
    }
  } catch (error) {
    try {
      error.siyuanToolsProgress = {
        created,
        updated,
        unchanged,
        categoryCreated,
        backups,
        indexAction,
        indexId,
        indexBackup,
        docMap: Object.fromEntries(docMap.entries()),
      }
    } catch {
      // ignore attach failure
    }
    throw error
  }

  const changed = created.length > 0 || updated.length > 0 || categoryCreated.length > 0 || indexAction !== 'unchanged'
  return {
    changed,
    created,
    updated,
    unchanged,
    categoryCreated,
    indexAction,
    indexId,
    indexBackup,
    backups,
    docMap: Object.fromEntries(docMap.entries()),
  }
}
