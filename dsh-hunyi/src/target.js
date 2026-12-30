/**
 * 从 MemPalace 工具调用参数中提取安全的“目标 key”元数据。
 * 原则：只取结构化标识（wing/room/source_file/drawer_id 等），绝不记录正文、查询词或实体内容。
 */

function safeSegment(value, maxLength = 80) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return undefined
  if (trimmed.includes('..') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return undefined
  return /^[\p{L}\p{N}_.:/-]+$/u.test(trimmed) ? trimmed : undefined
}

function logicalKey(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === 'core') return 'core'
  return /^hunyi\/[\p{L}\p{N}_.:/-]{1,74}$/u.test(trimmed) && !trimmed.includes('..')
    ? trimmed
    : undefined
}

function wingRoom(args) {
  const wing = safeSegment(args.wing)
  const room = safeSegment(args.room)
  if (wing && room) return `wing:${wing}/room:${room}`
  if (wing) return `wing:${wing}`
  if (room) return `room:${room}`
  return undefined
}

function drawerTarget(args) {
  const id = safeSegment(args.drawer_id, 120)
  return id ? `drawer:${id}` : undefined
}

/**
 * @param {string} toolName 完整工具名，例如 mcp__mempalace__mempalace_add_drawer
 * @param {unknown} args 工具参数
 * @param {string} prefix 工具名前缀，例如 mcp__mempalace__
 * @returns {string|undefined}
 */
export function extractTarget(toolName, args, prefix = 'mcp__mempalace__') {
  if (typeof toolName !== 'string' || !toolName.startsWith(prefix)) return undefined
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const rawName = toolName.slice(prefix.length)

  switch (rawName) {
    case 'mempalace_add_drawer': {
      const key = logicalKey(args.source_file)
      return key ? `key:${key}` : wingRoom(args)
    }
    case 'mempalace_update_drawer':
      return drawerTarget(args) || wingRoom(args)
    case 'mempalace_get_drawer':
    case 'mempalace_delete_drawer':
      return drawerTarget(args)
    case 'mempalace_delete_drawers': {
      const count = Array.isArray(args.drawer_ids) ? args.drawer_ids.length : undefined
      return count === undefined ? 'drawers' : `drawers:${count}`
    }
    case 'mempalace_search':
    case 'mempalace_list_drawers': {
      const key = logicalKey(args.source_file)
      return key ? `key:${key}` : wingRoom(args)
    }
    default: {
      if (rawName.startsWith('mempalace_kg_')) return 'knowledge-graph'
      return drawerTarget(args) || wingRoom(args)
    }
  }
}
