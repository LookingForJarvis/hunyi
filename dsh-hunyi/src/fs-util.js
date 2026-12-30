/**
 * 本地文件写入工具：原子写、符号链接目标跟随、临时文件清理、0600/0700 备份权限。
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  closeSync,
  openSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // ignore permission tightening failure
  }
  return dir
}

export function atomicWriteFile(file, content, options = {}) {
  let target = path.resolve(file)
  let existingMode = null
  try {
    const linkStat = lstatSync(target)
    if (linkStat.isSymbolicLink()) {
      try {
        target = realpathSync(target)
      } catch {
        // dangling symlink：解析链接目标路径并写入目标文件，保留链接本身。
        const linkTarget = readlinkSync(target)
        target = path.resolve(path.dirname(target), linkTarget)
      }
    }
    if (existsSync(target)) existingMode = statSync(target).mode
  } catch {
    existingMode = null
  }
  mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.hunyi-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const mode = Number.isInteger(options.mode)
    ? options.mode
    : existingMode !== null
      ? existingMode & 0o777
      : 0o644
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode })
    try {
      chmodSync(tmp, mode)
    } catch {
      // ignore chmod failure
    }
    renameSync(tmp, target)
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // ignore cleanup failure
    }
    throw error
  }
  return target
}

export function uniqueBackupPath(dir, base, extension = '.md') {
  ensurePrivateDir(dir)
  let suffix = 0
  while (suffix < 10000) {
    const file = path.join(dir, `${base}${suffix === 0 ? '' : `.${suffix}`}${extension}`)
    try {
      // 排他创建占位，避免并发进程在 existsSync 与写入之间选中同一路径互相覆盖。
      const fd = openSync(file, 'wx', 0o600)
      closeSync(fd)
      return file
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      suffix += 1
    }
  }
  throw new Error(`无法生成唯一备份文件名：${path.join(dir, base)}`)
}

export function writePrivateFile(file, content) {
  ensurePrivateDir(path.dirname(file))
  writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {
    // ignore chmod failure
  }
  return file
}
