/**
 * hunyi 管理命令入口（v0.1 第一批：help / doctor）。
 */
import { readFileSync } from 'node:fs'
import { DEFAULT_PROFILE } from './paths.js'
import { formatDoctorReport, runDoctor } from './doctor.js'

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return pkg.version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const HELP_TEXT = `浑仪（hunyi）— 本地跨 agent 的规则与项目治理层

用法：
  hunyi help [command]
  hunyi doctor [--profile <name>] [--json] [--hub-url <url>] [--audit-dir <dir>]

选项：
  -p, --profile <name>  dsh profile 名称（默认 ${DEFAULT_PROFILE}）
  --json                doctor 输出结构化 JSON
  --hub-url <url>       doctor 使用的 hub 基地址（默认 http://127.0.0.1:8765）
  --audit-dir <dir>     doctor 检查的审计目录（默认 $DSH_HOME/hunyi/logs）
  -h, --help            显示帮助
  -V, --version         显示版本

doctor（只读自检）：
  检查 dsh CLI 与版本、profile 中的插件安装、MCP 配置组合、hub 健康、
  只读白名单版本、本地审计目录、适配器清单与能力声明。
  输出分为：正常 / 异常 / 盲区，并给出修复建议。
  全部正常或只有盲区时退出码为 0；存在异常为 1；参数/执行错误为 2。

在 dsh 会话中的触发口令：
  新建项目 / 更新项目 / 周回顾 / 给建议 / 浑仪帮助
  入口指针只有 4 行；规则正文在 MemPalace hunyi/*，按需读取。

尚未实现（下一批）：
  hunyi setup   配置预览、确认、回滚清单
  hunyi init    只对缺失的 hunyi/* key 提出种子草案并确认后写入
`

function parseArgs(argv) {
  const opts = {
    command: 'help',
    commandSet: false,
    profile: DEFAULT_PROFILE,
    json: false,
    hubUrl: undefined,
    auditDir: undefined,
    help: false,
    version: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--version' || arg === '-V') {
      opts.version = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--profile' || arg === '-p') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 需要一个 profile 名称`)
      opts.profile = value
      i += 1
    } else if (arg === '--hub-url') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--hub-url 需要一个 URL')
      opts.hubUrl = value
      i += 1
    } else if (arg === '--audit-dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--audit-dir 需要一个目录路径')
      opts.auditDir = value
      i += 1
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}`)
    } else if (!opts.commandSet) {
      opts.command = arg
      opts.commandSet = true
    } else {
      throw new Error(`多余参数：${arg}`)
    }
  }
  return opts
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>} 退出码
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout
  const stderr = io.stderr || process.stderr
  const env = io.env || process.env
  const version = readVersion()

  let opts
  try {
    opts = parseArgs(argv)
  } catch (error) {
    stderr.write(`hunyi: ${error.message}\n运行 hunyi help 查看用法。\n`)
    return 2
  }

  if (opts.version) {
    stdout.write(`hunyi ${version}\n`)
    return 0
  }
  if (opts.help || opts.command === 'help') {
    stdout.write(`${version === '0.0.0' ? HELP_TEXT : `hunyi ${version}\n\n${HELP_TEXT}`}`)
    return 0
  }

  if (opts.command !== 'doctor') {
    stderr.write(`hunyi: 未知命令：${opts.command}\n运行 hunyi help 查看可用命令。\n`)
    return 2
  }

  try {
    const report = await runDoctor({
      env,
      profile: opts.profile,
      ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
      ...(opts.auditDir ? { auditDir: opts.auditDir } : {}),
    })
    if (opts.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      stdout.write(`${formatDoctorReport(report)}\n`)
    }
    return report.ok ? 0 : 1
  } catch (error) {
    stderr.write(`hunyi doctor 执行失败：${error?.message || String(error)}\n`)
    return 2
  }
}
