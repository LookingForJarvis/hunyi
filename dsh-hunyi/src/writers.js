/**
 * MemPalace 单写者检查：只读遍历本机进程列表，确认没有第二个 hub/stdio 写者。
 * 只返回计数与 PID，不输出完整命令行，避免泄露本机路径或启动参数。
 */
import { spawnSync } from 'node:child_process'

function isShellWrapper(command) {
  return /(?:^|\/)(?:ba|z)?sh\s+-c\b/.test(command)
}

function isInspectingCommand(command) {
  return /^\s*(?:\S*\/)?(?:grep|egrep|fgrep|rg|tail|less|more|cat|sed|awk|vim?|nano|code|open|head|ps|lsof|pgrep|pkill|kill|echo|printf|man|git)\b/i.test(command)
}

function isHubCommand(command) {
  if (isShellWrapper(command) || isInspectingCommand(command)) return false
  if (/(?:serve|hub)\.(?:log|out|err)\b/i.test(command)) return false
  if (/mempalace\.mcp_server/i.test(command) && /(?:--transport\s+http\b|--port\b)/i.test(command)) {
    return true
  }
  return /(?:^|\s)(?:\S*\/)?mempalace\s+serve(?:\s+--\S+|\s*$)/i.test(command)
    || /(?:^|\s)(?:\S*\/)?python(?:3(?:\.\d+)?)?\s+(?:-m\s+)?mempalace\s+serve(?:\s+--\S+|\s*$)/i.test(command)
}

function isStdioCommand(command) {
  if (isShellWrapper(command) || isInspectingCommand(command)) return false
  if (isHubCommand(command)) return false
  return /(?:^|\s)(?:\S*\/)?mempalace-mcp(?:\s|\/|$)/i.test(command)
    || /mempalace\.mcp_server/i.test(command)
    || /(?:^|\s)(?:\S*\/)?mempalace\s+mcp(?:\s|$)/i.test(command)
}

export function parseMemPalaceWriterProcesses(psOutput) {
  const hub = []
  const stdio = []
  const lines = String(psOutput || '').split(/\r?\n/)
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const command = match[2]
    if (!/mempalace/i.test(command)) continue
    if (isHubCommand(command)) {
      hub.push({ pid })
      continue
    }
    if (isStdioCommand(command)) {
      stdio.push({ pid })
    }
  }
  return {
    hubCount: hub.length,
    stdioCount: stdio.length,
    hub,
    stdio,
    ok: hub.length <= 1 && stdio.length === 0,
  }
}

export function inspectMemPalaceWriters(options = {}) {
  const platform = options.platform || process.platform
  if (platform === 'win32') {
    return {
      available: false,
      reason: 'Windows 不支持通过 ps 检查进程',
      hubCount: 0,
      stdioCount: 0,
      ok: true,
    }
  }
  let output = options.psOutput
  if (output === undefined) {
    const result = spawnSync(options.psCommand || 'ps', ['-axo', 'pid=,args='], {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: options.env,
    })
    if (result.error || result.status !== 0) {
      return {
        available: false,
        reason: result.error?.message || String(result.stderr || `ps 退出码 ${result.status}`).trim(),
        hubCount: 0,
        stdioCount: 0,
        ok: true,
      }
    }
    output = result.stdout || ''
  }
  return { available: true, ...parseMemPalaceWriterProcesses(output) }
}

export function formatWriterInspection(inspection) {
  if (!inspection || inspection.available === false) {
    return `无法读取本机进程列表（盲区：${inspection?.reason || '未知原因'}）`
  }
  const parts = [`hub 进程 ${inspection.hubCount} 个`, `stdio 写者 ${inspection.stdioCount} 个`]
  if (!inspection.ok) parts.push('检测到多写者风险')
  else if (inspection.hubCount === 0) parts.push('未在进程列表中发现 hub（可能由外部/容器托管）')
  return parts.join('；')
}
