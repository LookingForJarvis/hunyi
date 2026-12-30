/**
 * hunyi 管理命令入口：help / install / init / doctor。
 */
import { readFileSync } from 'node:fs'
import { AdapterError, runSetupOpenCode } from './adapters.js'
import { runSetupSiyuan } from './siyuan.js'
import { runSyncSiyuan, SyncError } from './siyuan-sync.js'
import { ReviewError, runReview } from './review.js'
import { runUpgrade } from './upgrade.js'
import { DEFAULT_PROFILE } from './paths.js'
import { formatDoctorReport, runDoctor } from './doctor.js'
import { InitError, runInit } from './init.js'
import { InstallError, runInstall } from './install.js'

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
  hunyi install [--profile <name>] [--yes] [--dry-run] [--hub-url <url>]
  hunyi init [--yes] [--dry-run] [--hub-url <url>]
  hunyi setup opencode [--yes] [--dry-run] [--remove]
  hunyi setup siyuan [--yes] [--dry-run] [--remove]
  hunyi sync siyuan [--only tools|projects|principles] [--yes] [--dry-run] [--hub-url <url>]
  hunyi review [--days <n>] [--conclusion <text>] [--yes] [--dry-run] [--hub-url <url>]
  hunyi upgrade [--days <n>] [--yes] [--dry-run] [--hub-url <url>]
  hunyi doctor [--profile <name>] [--json] [--hub-url <url>] [--audit-dir <dir>]

选项：
  -p, --profile <name>  dsh profile 名称（install 默认 desktop；其他命令默认 ${DEFAULT_PROFILE}）
  -y, --yes             跳过确认直接执行（仅在你已明确接受预览内容时使用）
  --dry-run             只打印计划/预览，不做任何修改
  --remove              setup opencode / siyuan 时移除托管块与受管配置
  --only <kind>         sync siyuan 只识别 tools、projects 或 principles
  --days <n>            review / upgrade 统计最近 n 天（默认 review 7，upgrade 30）
  --conclusion <text>   review 时同时写入 hunyi/review 的周回顾结论
  --json                doctor 输出结构化 JSON
  --hub-url <url>       指定 hub 基地址（默认 http://127.0.0.1:8765）
  --audit-dir <dir>     doctor 检查的审计目录（默认 $DSH_HOME/hunyi/logs）
  -h, --help            显示帮助
  -V, --version         显示版本

install（从零一条命令安装）：
  1. 检查 dsh CLI；没有 MemPalace 时用 uv 自动安装（缺 uv 时尝试 Homebrew 安装 uv）
  2. 没有本机 MemPalace HTTP hub 时，启动单写者 hub（macOS 用 LaunchAgent，可开机自启）
  3. 用 dsh 标准命令安装插件：dsh plugin --profile desktop add <本插件包>
  4. 检查 wing_hunyi，只写入缺失的 hunyi/* 种子 key，不覆盖已有数据
  5. 运行 doctor 验证并写安装回执
  默认先显示完整计划并请求一次确认；--dry-run 只预览。

init（只补缺失种子）：
  要求 MemPalace hub 已就绪；读取 wing_hunyi 已有逻辑 key，只对缺失的
  hunyi/core、hunyi/skills/*、principles/tools/projects/log/review 写入种子，
  预览 → 确认 → 写入 → 读回校验；不覆盖已有语义数据。

setup opencode（薄适配 + 写门禁）：
  1. 在 OpenCode 全局 AGENTS.md 的 <!-- hunyi:begin --> / <!-- hunyi:end -->
     标记内写入 ≤5 行入口指针；不覆盖文件其他内容。
  2. 在 opencode.json 的 permissions 末尾追加受管规则：mempalace_* → ask，
     并按 hub readOnlyHint 为只读工具追加 allow（仅支持纯 JSON 配置）。
  预览 → 确认 → 备份 → 写入 → 读回；--remove 移除托管块与受管 permissions。
  不自动改写 OpenCode 的 mcp/模型/密钥等配置。

setup siyuan（思源智能体薄适配 + 写门禁）：
  通过思源内核 API（运行中的思源）配置：
  1. workspace/data/ai/AGENTS.md 的托管块（4 行入口指针，≤5 行）。
  2. ai.mcp.servers 登记 MemPalace HTTP MCP。
  3. ai.agent.approvalPolicy：只读工具 allow、写入工具 confirm。
  预览 → 确认 → 备份 → 写入 → 读回；--remove 移除托管块、MCP 与受管审批覆盖。

sync siyuan（从思源固定目录/工具表识别并同步到 MemPalace）：
  - tools：读取固定路径的属性视图《个人工具总管》（/概念笔记(N)/工具/个人工具总管），
    按字段转换为 hunyi/tools 条目。
  - projects：读取固定项目目录（默认 /项目）的直接子文档，提取名称/状态/摘要/
    下一步/卡点/最近更新，写入 hunyi/projects。
  - principles：读取固定原则笔记（格言、为人处事的准则、个人素养与思维方法培养、
    笔记目录结构设计），提取原文/出处/可操作表述/偏离信号/复查点，写入 hunyi/principles。
  只替换带「来源：思源」的受管条目，保留手工条目；预览 → 确认 → 备份 → 写入 →
  读回；不改动思源笔记本身。支持 --dry-run、--yes、--only tools|projects|principles。

review（周回顾摘要）：
  读取本地 dsh 审计 JSONL（仅元数据）与 hunyi/projects 状态，汇总调用/门禁/
  结果/高频工具/写入目标/项目状态，预览后写入 hunyi/log 的周回顾摘要条目。
  可选 --conclusion "<结论>" 同时写入 hunyi/review；不读取对话正文。

upgrade（自我进化提案，只提案）：
  从本地审计与 hunyi/* 当前状态找出可验证的改进点，生成带来源、差异预览、
  风险的提案，确认后只写入 hunyi/review 的升级提案记录；不自动修改
  hunyi/core、skills、principles 或任何配置。

doctor（只读自检）：
  检查 dsh CLI 与版本、profile 中的插件安装、MCP 配置组合、hub 健康、
  只读白名单版本、本地审计目录、OpenCode 托管块与 MCP 配置、适配器清单与能力声明。
  输出分为：正常 / 异常 / 盲区，并给出修复建议。
  全部正常或只有盲区时退出码为 0；存在异常为 1；参数/执行错误为 2。

在 dsh 会话中的触发口令：
  新建项目 / 更新项目 / 周回顾 / 给建议 / 浑仪帮助
  入口指针只有 4 行；规则正文在 MemPalace hunyi/*，按需读取。
`

function parseArgs(argv) {
  const opts = {
    command: 'help',
    commandSet: false,
    profile: undefined,
    json: false,
    yes: false,
    dryRun: false,
    remove: false,
    only: undefined,
    days: undefined,
    conclusion: undefined,
    extra: [],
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
    } else if (arg === '--yes' || arg === '-y') {
      opts.yes = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--remove') {
      opts.remove = true
    } else if (arg === '--only') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--only 需要 tools 或 projects')
      opts.only = value
      i += 1
    } else if (arg === '--days') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--days 需要一个整数')
      opts.days = Number(value)
      i += 1
    } else if (arg === '--conclusion') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--conclusion 需要一段结论文本')
      opts.conclusion = value
      i += 1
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
      opts.extra.push(arg)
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

  const profile = opts.profile || (opts.command === 'install' ? 'desktop' : DEFAULT_PROFILE)
  const common = {
    env,
    profile,
    stdout,
    stderr,
    ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
  }

  if (opts.command !== 'setup' && opts.command !== 'sync' && opts.extra.length > 0) {
    stderr.write(`hunyi: 多余参数：${opts.extra.join(' ')}\n运行 hunyi help 查看用法。\n`)
    return 2
  }

  try {
    if (opts.command === 'review') {
      const result = await runReview({
        env,
        stdout,
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        ...(opts.conclusion !== undefined ? { conclusion: opts.conclusion } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.reviewDeps ? { ...io.reviewDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'upgrade') {
      const result = await runUpgrade({
        env,
        stdout,
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.upgradeDeps ? { ...io.upgradeDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'sync') {
      const source = opts.extra[0] || 'siyuan'
      if (opts.extra.length > 1) {
        stderr.write('hunyi: sync 只支持一个来源参数\n运行 hunyi help 查看用法。\n')
        return 2
      }
      if (source !== 'siyuan') {
        stderr.write(`hunyi: 未知同步来源：${source}（当前支持 siyuan）\n`)
        return 2
      }
      const result = await runSyncSiyuan({
        env,
        stdout,
        ...(opts.only ? { only: opts.only } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.syncDeps ? { ...io.syncDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'setup') {
      const adapter = opts.extra[0] || 'opencode'
      if (opts.extra.length > 1) {
        stderr.write(`hunyi: setup 只支持一个适配器参数\n运行 hunyi help 查看用法。\n`)
        return 2
      }
      if (adapter !== 'opencode' && adapter !== 'siyuan') {
        stderr.write(`hunyi: 未知适配器：${adapter}（当前支持 opencode、siyuan）\n`)
        return 2
      }
      const setupOptions = {
        env,
        stdout,
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.remove ? { remove: true } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.adapterDeps ? { ...io.adapterDeps } : {}),
      }
      const result = adapter === 'siyuan'
        ? await runSetupSiyuan(setupOptions)
        : await runSetupOpenCode(setupOptions)
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'install') {
      const result = await runInstall({
        ...common,
        yes: opts.yes,
        dryRun: opts.dryRun,
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.installDeps ? io.installDeps : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'init') {
      const result = await runInit({
        ...common,
        yes: opts.yes,
        dryRun: opts.dryRun,
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.initDeps ? io.initDeps : {}),
      })
      if (result.cancelled) return 1
      return result.ok ? 0 : 1
    }

    if (opts.command !== 'doctor') {
      stderr.write(`hunyi: 未知命令：${opts.command}\n运行 hunyi help 查看可用命令。\n`)
      return 2
    }

    const report = await runDoctor({
      env,
      profile,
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
    const label =
      opts.command === 'install'
        ? 'hunyi install'
        : opts.command === 'init'
          ? 'hunyi init'
          : opts.command === 'setup'
            ? 'hunyi setup'
            : opts.command === 'sync'
              ? 'hunyi sync siyuan'
              : opts.command === 'review'
                ? 'hunyi review'
                : opts.command === 'upgrade'
                  ? 'hunyi upgrade'
                  : 'hunyi doctor'
    stderr.write(`${label} 执行失败：${error?.message || String(error)}\n`)
    if (
      error instanceof InstallError ||
      error instanceof InitError ||
      error instanceof AdapterError ||
      error instanceof SyncError ||
      error instanceof ReviewError
    ) {
      return 1
    }
    return 2
  }
}
