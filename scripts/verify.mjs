#!/usr/bin/env node
/**
 * 统一验证入口：静态语法检查 + 全量测试（含覆盖率报告）+ 敏感信息扫描。
 * 全程离线、不触碰真实 MemPalace / 思源 / OpenCode 数据。
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_DIRS = ['bin', 'scripts', 'dsh-hunyi', 'tests']
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'backups', 'state'])

function collectCodeFiles(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collectCodeFiles(path.join(dir, entry.name), out)
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

function step(label, args, options = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) {
    console.error(`[verify] ${label} 无法启动：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    if (options.capture) {
      if (result.stdout) process.stderr.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
    console.error(`[verify] ${label} 失败（退出码 ${result.status ?? '未知'}）`)
    process.exit(result.status && result.status > 0 ? result.status : 1)
  }
  return result
}

const files = SOURCE_DIRS.flatMap((dir) => collectCodeFiles(path.join(ROOT, dir)))
for (const file of files) {
  step(`语法检查 ${path.relative(ROOT, file)}`, ['--check', file], { capture: true })
}
console.log(`[verify] 静态语法检查通过：${files.length} 个 JS/MJS 文件`)

const testFiles = readdirSync(path.join(ROOT, 'tests'))
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => path.join('tests', name))
if (testFiles.length === 0) {
  console.error('[verify] 未找到测试文件')
  process.exit(1)
}
console.log(`[verify] 运行 ${testFiles.length} 个测试文件（含覆盖率报告）...`)
step('全量测试与覆盖率', ['--test', '--experimental-test-coverage', ...testFiles])

console.log('[verify] 敏感信息扫描（已跟踪工作区文件）...')
step('敏感信息扫描', ['scripts/check-sensitive.mjs', '--tree'])

console.log('[verify] 全部通过：静态语法检查 + 全量测试与覆盖率 + 敏感信息扫描')
