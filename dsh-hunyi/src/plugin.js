/**
 * 浑仪 dsh 插件的核心装配逻辑（不依赖 Schemastery，便于单测）。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuditLogger } from './audit.js'
import { normalizeConfig, POINTER_TEXT } from './config.js'
import { ensurePrivateDir, writePrivateFile } from './fs-util.js'
import { createGate } from './gate.js'
import { createHubClient } from './hub.js'
import {
  HUNYI_EXAMPLES_TEXT,
  HUNYI_HELP_TEXT,
  HUNYI_SKILL_CONTENT,
  HUNYI_SKILL_DESCRIPTION,
  HUNYI_SKILL_NAME,
} from './help.js'
import { hunyiStateDir, resolveDshHome } from './paths.js'
import { WhitelistProvider } from './whitelist.js'

function writeWhitelistCache(stateDir, entry, logger) {
  try {
    ensurePrivateDir(stateDir)
    writePrivateFile(path.join(stateDir, 'whitelist.json'), `${JSON.stringify(entry, null, 2)}\n`)
  } catch (error) {
    logger?.warn?.(`[hunyi] 白名单缓存写入失败（${stateDir}）：${error?.message || String(error)}`)
  }
}

const CLI_ENTRY = fileURLToPath(new URL('../bin/hunyi.mjs', import.meta.url))
const CLI_TIMEOUT_MS = 120000
const CLI_OUTPUT_LIMIT = 100000

function resolveInvocationCwd(agent) {
  return (
    agent?.session?.header?.cwd ||
    agent?.session?.meta?.cwd ||
    agent?.session?.cwd ||
    agent?.cwd ||
    process.env.DSH_WORKSPACE ||
    process.cwd()
  )
}

function runHunyiCli(args, options = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGTERM')
      settled = true
      resolve({ ok: false, code: null, text: `hunyi ${args.join(' ')} 超时（${CLI_TIMEOUT_MS / 1000}s）` })
    }, options.timeoutMs || CLI_TIMEOUT_MS)
    const append = (target, chunk) => {
      if (target === 'stdout') {
        if (stdout.length < CLI_OUTPUT_LIMIT) stdout += chunk.toString('utf8')
      } else if (stderr.length < CLI_OUTPUT_LIMIT) {
        stderr += chunk.toString('utf8')
      }
    }
    child.stdout.on('data', (chunk) => append('stdout', chunk))
    child.stderr.on('data', (chunk) => append('stderr', chunk))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: null, text: `无法启动 hunyi CLI：${error?.message || String(error)}` })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n\n')
      resolve({ ok: code === 0, code, text: combined || `hunyi ${args.join(' ')} 退出码 ${code}` })
    })
  })
}

async function renderHunyiCommand(rawInput, invocation = {}) {
  const input = String(rawInput || '').trim()
  const arg = input.toLowerCase()
  if (!arg || arg === '帮助' || arg === 'help') return { kind: 'success', text: HUNYI_HELP_TEXT }
  if (arg === 'examples' || arg === '示例') return { kind: 'success', text: HUNYI_EXAMPLES_TEXT }
  const args = input.split(/\s+/).filter(Boolean)
  const result = await runHunyiCli(args, { cwd: resolveInvocationCwd(invocation.agent) })
  return { kind: result.ok ? 'success' : 'error', text: result.text.slice(0, CLI_OUTPUT_LIMIT) }
}

function registerHelpSurfaces(ctx, logger) {
  if (typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['skills'], (scope) => {
      scope.effect(() =>
        scope.skills.register({
          name: HUNYI_SKILL_NAME,
          description: HUNYI_SKILL_DESCRIPTION,
          source: 'dsh-hunyi',
          content: HUNYI_SKILL_CONTENT,
        }),
      )
    })
  } catch (error) {
    logger?.warn?.(`[hunyi] 注册内嵌 skill 失败：${error?.message || String(error)}`)
  }
  try {
    ctx.inject(['commands'], (scope) => {
      scope.effect(() =>
        scope.commands.register({
          name: 'hunyi',
          description: '浑仪（Hunyi）帮助与 CLI：帮助、示例或直接执行任意 hunyi 子命令',
          input: { hint: '[帮助|examples|<子命令> ...]' },
          handler: (invocation) => renderHunyiCommand(invocation.rawInput, invocation),
        }),
      )
    })
  } catch (error) {
    logger?.warn?.(`[hunyi] 注册 /hunyi 命令失败：${error?.message || String(error)}`)
  }
  try {
    ctx.inject(['shellEnv'], (scope) => {
      scope.effect(() =>
        scope.shellEnv.register({
          name: 'hunyi',
          variables: {
            DSH_HUNYI_CLI: {
              description: '浑仪 CLI 入口（JS 文件）；bash 中 hunyi 不可用时可用 node "$DSH_HUNYI_CLI" <子命令>',
            },
          },
          resolve: () => ({ DSH_HUNYI_CLI: CLI_ENTRY }),
        }),
      )
    })
  } catch (error) {
    logger?.warn?.(`[hunyi] 注册 shell 环境变量失败：${error?.message || String(error)}`)
  }
}

/**
 * 注册入口指针、内嵌帮助 skill 与 /hunyi 命令、写门禁与本地审计。
 * 任何对外部 hub 的访问都是非阻塞的；hub 离线不应阻止宿主启动。
 */
export function applyHunyiPlugin(ctx, rawConfig = {}, deps = {}) {
  const env = deps.env || process.env
  const config = normalizeConfig(rawConfig, { env })
  if (!config.enabled) return null

  const logger = deps.logger || ctx.logger || console
  const dshHome = deps.dshHome || resolveDshHome(deps.env)
  const stateDir = deps.stateDir || hunyiStateDir(dshHome)

  const hub = deps.hub || createHubClient({
    mcpUrl: config.hub.mcpUrl,
    healthUrl: config.hub.healthUrl,
    timeoutMs: config.hub.timeoutMs,
    env,
    allowRemote: config.hub.allowRemote,
    token: config.hub.token,
  })

  const whitelist = deps.whitelist || new WhitelistProvider({
    client: hub,
    prefix: config.gate.targetPrefix,
    ttlMs: config.hub.whitelistTtlMs,
    retryMs: config.hub.whitelistRetryMs,
    onUpdate: (entry) => writeWhitelistCache(stateDir, entry, logger),
    onError: (error) => logger?.warn?.(`[hunyi] 读取 hub 工具清单失败：${error?.message || String(error)}`),
  })

  const audit = deps.audit || new AuditLogger({
    dshHome,
    env: deps.env,
    dir: config.audit.dir,
    logger,
  })

  const gate = createGate({
    prefix: config.gate.targetPrefix,
    gateEnabled: config.gate.enabled,
    whitelist,
    audit: config.audit.enabled ? audit : null,
    logger,
  })

  if (config.pointer.enabled) {
    ctx.systemPrompt.section({
      name: config.pointer.name,
      order: config.pointer.order,
      text: POINTER_TEXT,
    })
  }

  registerHelpSurfaces(ctx, logger)

  if (config.gate.enabled || config.audit.enabled) {
    ctx.on('tools/pre-execute', (exec, next) => gate.preExecute(exec, next))
  }
  if (config.audit.enabled) {
    ctx.on('tools/result', (exec, result) => gate.observeResult(exec, result))
  }

  // 启动时后台刷新白名单；不 await，hub 离线也不阻塞宿主。
  if (config.gate.enabled && !deps.whitelist) {
    void whitelist.refresh().catch(() => {
      // onError 已记录告警；这里只吞掉后台 Promise 拒绝。
    })
  }

  logger?.info?.(
    `[hunyi] loaded (pointer=${config.pointer.enabled ? 'on' : 'off'}, gate=${config.gate.enabled ? 'on' : 'off'}, audit=${config.audit.enabled ? 'on' : 'off'})`,
  )

  return { config, hub, whitelist, audit, gate }
}
