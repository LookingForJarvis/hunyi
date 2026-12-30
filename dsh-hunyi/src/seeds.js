/**
 * 浑仪首次初始化（hunyi init / install）使用的种子定义。
 * 种子只用于补缺失的逻辑 key，绝不覆盖已有语义数据；规则正文以 MemPalace 为 SSOT。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SEEDS_DIR = fileURLToPath(new URL('../seeds/', import.meta.url))

export const SEED_DEFINITIONS = Object.freeze([
  Object.freeze({ key: 'hunyi/core', room: 'core', file: 'core.md', title: '核心定义' }),
  Object.freeze({
    key: 'hunyi/skills/personal-toolbox',
    room: 'technical',
    file: 'skills-personal-toolbox.md',
    title: '共享 Skill：personal-toolbox',
  }),
  Object.freeze({
    key: 'hunyi/skills/project-agenda',
    room: 'technical',
    file: 'skills-project-agenda.md',
    title: '共享 Skill：project-agenda',
  }),
  Object.freeze({
    key: 'hunyi/skills/hunyi-upgrade',
    room: 'technical',
    file: 'skills-hunyi-upgrade.md',
    title: '共享 Skill：hunyi-upgrade',
  }),
  Object.freeze({ key: 'hunyi/principles', room: 'technical', file: 'principles.md', title: '原则' }),
  Object.freeze({ key: 'hunyi/tools', room: 'technical', file: 'tools.md', title: '工具注册表' }),
  Object.freeze({ key: 'hunyi/projects', room: 'technical', file: 'projects.md', title: '项目与待办' }),
  Object.freeze({ key: 'hunyi/log', room: 'technical', file: 'log.md', title: '运行日志摘要' }),
  Object.freeze({ key: 'hunyi/review', room: 'technical', file: 'review.md', title: '周回顾' }),
])

export const SEED_KEYS = Object.freeze(SEED_DEFINITIONS.map((item) => item.key))

/**
 * 读取全部种子内容（按 core → skills → 其他条目的顺序）。
 */
export function loadSeeds() {
  return SEED_DEFINITIONS.map((item) => {
    const content = readFileSync(`${SEEDS_DIR}${item.file}`, 'utf8')
    if (!content.trim()) throw new Error(`种子文件为空：${item.file}`)
    return { ...item, content }
  })
}

const SEED_BASENAME_ALIASES = new Map(
  SEED_DEFINITIONS.map((item) => [item.key.split('/').pop(), item.key]),
)

/**
 * 把 MemPalace 的 source_file 归一化为逻辑 key。
 * 旧 `core` 是 `hunyi/core` 的别名；其他只接受 `hunyi/...`。
 */
export function normalizeLogicalKey(sourceFile) {
  if (typeof sourceFile !== 'string') return null
  const value = sourceFile.trim()
  if (!value) return null
  if (value === 'core') return 'hunyi/core'
  if (/^hunyi\/[A-Za-z0-9_./-]+$/.test(value) && !value.includes('..')) return value
  return null
}

/**
 * 从种子正文头部提取逻辑 key：`> 逻辑 key：`hunyi/projects``。
 */
export function logicalKeyFromPreview(preview) {
  if (typeof preview !== 'string') return null
  const header = preview.split(/\r?\n/).slice(0, 12).join('\n')
  const match = /^(?:>\s*)?逻辑 key[：:]\s*`(hunyi\/[A-Za-z0-9_./-]+)`/m.exec(header)
  return match && !match[1].includes('..') ? match[1] : null
}

/**
 * 解析一条抽屉对应的逻辑 key。
 * MemPalace 会把 source_file 存成 basename（例如 `personal-toolbox`），因此依次：
 * 1. 正文/预览中的显式 `逻辑 key：...`
 * 2. `source_file` 归一化（`core` 或 `hunyi/...`）
 * 3. 已知种子的 basename 别名（要求正文带 `# 浑仪` 标记，避免误认旧素材）
 */
export function resolveDrawerKey(drawer) {
  const preview = typeof drawer?.content_preview === 'string' ? drawer.content_preview : ''
  const fromPreview = logicalKeyFromPreview(preview)
  if (fromPreview) return fromPreview

  const sourceFile = drawer?.metadata?.source_file
  const normalized = normalizeLogicalKey(sourceFile)
  if (normalized) return normalized

  const base = typeof sourceFile === 'string' ? sourceFile.trim() : ''
  if (base && /# 浑仪/.test(preview) && SEED_BASENAME_ALIASES.has(base)) {
    return SEED_BASENAME_ALIASES.get(base)
  }
  return null
}
