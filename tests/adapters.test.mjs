import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  applyManagedBlock,
  BEGIN_MARKER,
  buildOpenCodeGateRules,
  checkOpenCodeMcp,
  END_MARKER,
  inspectManagedBlock,
  inspectOpenCodeAdapter,
  inspectOpenCodeCommand,
  inspectOpenCodeGate,
  opencodePaths,
  OPENCODE_COMMAND_MARKER,
  parseJsonc,
  planOpenCodeCommand,
  planOpenCodeGateConfig,
  removeManagedBlock,
  renderManagedBlock,
  renderOpenCodeCommand,
  runSetupOpenCode,
} from '../dsh-hunyi/src/adapters.js'
import { POINTER_TEXT } from '../dsh-hunyi/src/config.js'
import { sink } from './helpers/mock-hub.mjs'

const READ_ONLY = ['mempalace_search', 'mempalace_status', 'mempalace_list_drawers']

function makeEnv() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-opencode-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const env = { HOME: home, DSH_HOME: dshHome, PATH: '/usr/bin:/bin' }
  const paths = opencodePaths(env)
  return { root, home, dshHome, env, paths }
}

function writeOpencodeConfig(paths, content) {
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.configJson, content)
}

function readConfig(paths) {
  return JSON.parse(readFileSync(paths.configJson, 'utf8'))
}

test('托管块追加/更新/移除只改标记区间且幂等', () => {
  const original = '# My rules\n\n- keep me\n'
  const appended = applyManagedBlock(original)
  assert.equal(appended.ok, true)
  assert.equal(appended.action, 'append')
  assert.equal(appended.changed, true)
  assert.ok(appended.content.startsWith(original))
  assert.ok(appended.content.includes(BEGIN_MARKER))
  assert.ok(appended.content.includes(END_MARKER))

  const block = inspectManagedBlock(appended.content)
  assert.equal(block.status, 'valid')
  assert.equal(block.inner, POINTER_TEXT)
  assert.equal(block.inner.split('\n').length, 4)

  const again = applyManagedBlock(appended.content)
  assert.equal(again.changed, false)
  assert.equal(again.action, 'unchanged')

  const replaced = applyManagedBlock(appended.content, '## 浑仪\n单行测试')
  assert.equal(replaced.action, 'replace')
  assert.ok(replaced.content.startsWith(original))
  assert.ok(replaced.content.includes('单行测试'))
  assert.ok(!replaced.content.includes(POINTER_TEXT))

  const removed = removeManagedBlock(appended.content)
  assert.equal(removed.ok, true)
  assert.equal(removed.changed, true)
  assert.equal(removed.content, original)
})

test('托管块标记异常时拒绝修改', () => {
  assert.equal(inspectManagedBlock(`${BEGIN_MARKER}\nno end`).status, 'malformed')
  assert.equal(inspectManagedBlock(`${BEGIN_MARKER}\na\n${END_MARKER}\n${BEGIN_MARKER}\nb\n${END_MARKER}`).status, 'malformed')
  const bad = applyManagedBlock(`${BEGIN_MARKER}\nbroken`)
  assert.equal(bad.ok, false)
  assert.match(bad.error, /标记异常/)
  const badRemove = removeManagedBlock(`${END_MARKER}\nbroken`)
  assert.equal(badRemove.ok, false)
})

test('parseJsonc 支持注释和尾随逗号', () => {
  const config = parseJsonc(`{
    // line comment
    "mcp": {
      "servers": {
        "mempalace": { "type": "remote", "url": "http://127.0.0.1:8765/mcp", },
      },
    },
    /* block comment */
    "x": "http://not-a-comment",
  }`)
  assert.equal(config.mcp.servers.mempalace.url, 'http://127.0.0.1:8765/mcp')
  assert.equal(config.x, 'http://not-a-comment')
})

test('checkOpenCodeMcp 识别 mempalace remote MCP 配置', () => {
  const { env, paths } = makeEnv()
  assert.equal(checkOpenCodeMcp(env).exists, false)
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))
  const ok = checkOpenCodeMcp(env)
  assert.equal(ok.configured, true)
  assert.equal(ok.exists, true)
  writeFileSync(paths.configJson, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:9999/mcp' } } },
  }))
  const mismatch = checkOpenCodeMcp(env)
  assert.equal(mismatch.configured, false)
  assert.match(mismatch.error, /不一致/)
})

test('buildOpenCodeGateRules 生成 mempalace_* ask 与只读工具 allow', () => {
  const rules = buildOpenCodeGateRules(READ_ONLY)
  assert.deepEqual(rules[0], { action: 'mempalace_*', resource: '*', effect: 'ask' })
  assert.deepEqual(rules.slice(1), [
    { action: 'mempalace_mempalace_list_drawers', resource: '*', effect: 'allow' },
    { action: 'mempalace_mempalace_search', resource: '*', effect: 'allow' },
    { action: 'mempalace_mempalace_status', resource: '*', effect: 'allow' },
  ])
})

test('planOpenCodeGateConfig 保留用户规则，幂等追加/移除受管规则', () => {
  const { env, dshHome, paths } = makeEnv()
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
    permissions: [{ action: 'shell', resource: 'git status *', effect: 'allow' }],
  }))
  const plan = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(plan.ok, true)
  assert.equal(plan.changed, true)
  assert.equal(plan.rules.length, 4)
  assert.equal(plan.nextConfig.permissions[0].action, 'shell')
  assert.equal(plan.nextConfig.permissions[1].action, 'mempalace_*')
  assert.ok(plan.nextConfig.mcp.servers.mempalace.url)

  // 模拟第一次写入 + 状态文件
  writeFileSync(paths.configJson, `${JSON.stringify(plan.nextConfig, null, 2)}\n`)
  const stateDir = path.join(dshHome, 'hunyi', 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path.join(stateDir, 'opencode-gate.json'), JSON.stringify({
    configFile: paths.configJson,
    serverName: 'mempalace',
    managedRules: plan.rules,
    hadPermissionsField: true,
  }))

  const again = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(again.changed, false)

  const removed = planOpenCodeGateConfig({ env, paths, dshHome, remove: true })
  assert.equal(removed.ok, true)
  assert.equal(removed.changed, true)
  assert.deepEqual(removed.nextConfig.permissions, [
    { action: 'shell', resource: 'git status *', effect: 'allow' },
  ])
})

test('planOpenCodeGateConfig 可补齐缺失的 MemPalace MCP，移除时保留用户已有 MCP', () => {
  const { env, dshHome, paths } = makeEnv()
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { other: { type: 'remote', url: 'http://127.0.0.1:9999/mcp' } } },
    permissions: [],
  }, null, 2))
  const plan = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(plan.ok, true)
  assert.equal(plan.mcpChanged, true)
  assert.equal(plan.addedMcpServer, true)
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.nextConfig.mcp.servers.other, { type: 'remote', url: 'http://127.0.0.1:9999/mcp' })
  assert.deepEqual(plan.nextConfig.mcp.servers.mempalace, { type: 'remote', url: 'http://127.0.0.1:8765/mcp' })

  // 写入后记录状态，模拟 --remove
  writeFileSync(paths.configJson, `${JSON.stringify(plan.nextConfig, null, 2)}\n`)
  const stateDir = path.join(dshHome, 'hunyi', 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path.join(stateDir, 'opencode-gate.json'), JSON.stringify({
    configFile: paths.configJson,
    serverName: 'mempalace',
    managedRules: plan.rules,
    addedMcpServer: true,
    hadPermissionsField: true,
  }))
  const removed = planOpenCodeGateConfig({ env, paths, dshHome, remove: true })
  assert.equal(removed.ok, true)
  assert.equal(removed.removedMcpServer, true)
  assert.equal(removed.nextConfig.mcp.servers.mempalace, undefined)
  assert.deepEqual(removed.nextConfig.mcp.servers.other, { type: 'remote', url: 'http://127.0.0.1:9999/mcp' })

  // 用户原本就有的 mempalace MCP 在 --remove 时保留
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))
  writeFileSync(path.join(stateDir, 'opencode-gate.json'), JSON.stringify({
    configFile: paths.configJson,
    serverName: 'mempalace',
    managedRules: [],
    addedMcpServer: false,
    hadPermissionsField: false,
  }))
  const keep = planOpenCodeGateConfig({ env, paths, dshHome, remove: true })
  assert.equal(keep.ok, true)
  assert.equal(keep.removedMcpServer, false)
  assert.ok(keep.nextConfig.mcp.servers.mempalace)
})

test('planOpenCodeGateConfig 支持 JSONC 局部改写并保留注释与其他字段', () => {
  const { env, dshHome, paths } = makeEnv()
  const jsonc = path.join(paths.dir, 'opencode.jsonc')
  mkdirSync(paths.dir, { recursive: true })
  const original = `{
  // 顶部注释：保留
  "theme": "dark", // 行尾注释
  "permissions": [
    // 用户自己的规则
    { "action": "shell", "resource": "*", "effect": "allow" },
  ],
  /* 块注释 */
  "mcp": {
    "servers": {
      "other": { "type": "remote", "url": "http://127.0.0.1:9999/mcp" },
    },
  },
}
`
  writeFileSync(jsonc, original)
  const plan = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(plan.ok, true, plan.error)
  assert.equal(plan.isJsonc, true)
  assert.equal(plan.file, jsonc)
  assert.equal(plan.changed, true)
  assert.match(plan.nextContent, /\/\/ 顶部注释：保留/)
  assert.match(plan.nextContent, /\/\/ 行尾注释/)
  assert.match(plan.nextContent, /\/\* 块注释 \*\//)
  assert.deepEqual(plan.nextConfig.permissions[0], { action: 'shell', resource: '*', effect: 'allow' })
  const parsed = parseJsonc(plan.nextContent)
  assert.deepEqual(parsed.permissions, plan.nextConfig.permissions)
  assert.deepEqual(parsed.mcp.servers.other, { type: 'remote', url: 'http://127.0.0.1:9999/mcp' })
  assert.equal(parsed.mcp.servers.mempalace.url, 'http://127.0.0.1:8765/mcp')
  assert.equal(parsed.theme, 'dark')

  // 写回 + 状态文件后再次规划应幂等
  writeFileSync(jsonc, plan.nextContent)
  const stateDir = path.join(dshHome, 'hunyi', 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path.join(stateDir, 'opencode-gate.json'), JSON.stringify({
    configFile: jsonc,
    serverName: 'mempalace',
    managedRules: plan.rules,
    addedMcpServer: true,
    hadPermissionsField: true,
  }))
  const again = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(again.ok, true, again.error)
  assert.equal(again.changed, false)

  // 移除受管规则与新增 MCP，保留注释、用户规则与 other
  const removed = planOpenCodeGateConfig({ env, paths, dshHome, remove: true })
  assert.equal(removed.ok, true, removed.error)
  assert.equal(removed.changed, true)
  const removedParsed = parseJsonc(removed.nextContent)
  assert.deepEqual(removedParsed.permissions, [{ action: 'shell', resource: '*', effect: 'allow' }])
  assert.equal(removedParsed.mcp.servers.mempalace, undefined)
  assert.ok(removedParsed.mcp.servers.other)
  assert.match(removed.nextContent, /\/\/ 顶部注释：保留/)
  assert.match(removed.nextContent, /\/\* 块注释 \*\//)

  // 没有 permissions 字段时新增，再移除后恢复无该字段
  const jsonc2 = path.join(paths.dir, 'opencode.jsonc')
  writeFileSync(jsonc2, '// 只有注释\n{\n  "mcp": { "servers": {} },\n}\n')
  const addFresh = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(addFresh.ok, true, addFresh.error)
  assert.match(addFresh.nextContent, /\/\/ 只有注释/)
  assert.equal(parseJsonc(addFresh.nextContent).permissions.length, 4)
  writeFileSync(jsonc2, addFresh.nextContent)
  writeFileSync(path.join(stateDir, 'opencode-gate.json'), JSON.stringify({
    configFile: jsonc2,
    serverName: 'mempalace',
    managedRules: addFresh.rules,
    addedMcpServer: false,
    hadPermissionsField: false,
  }))
  const removeFresh = planOpenCodeGateConfig({ env, paths, dshHome, remove: true })
  assert.equal(removeFresh.ok, true, removeFresh.error)
  assert.equal(parseJsonc(removeFresh.nextContent).permissions, undefined)
  assert.match(removeFresh.nextContent, /\/\/ 只有注释/)
})

test('planOpenCodeCommand 管理 /hunyi 斜杠命令并保护非托管文件', () => {
  const { paths } = makeEnv()
  assert.equal(inspectOpenCodeCommand(paths).status, 'absent')
  const add = planOpenCodeCommand({ paths })
  assert.equal(add.ok, true)
  assert.equal(add.action, 'add')
  assert.equal(add.changed, true)
  mkdirSync(paths.dir, { recursive: true })
  mkdirSync(paths.commandsDir, { recursive: true })
  writeFileSync(paths.commandFile, add.content)
  assert.equal(inspectOpenCodeCommand(paths).status, 'managed')
  assert.match(renderOpenCodeCommand(), /\$ARGUMENTS/)
  assert.match(renderOpenCodeCommand(), /hunyi\/core/)
  assert.ok(add.content.includes(OPENCODE_COMMAND_MARKER))
  assert.equal(planOpenCodeCommand({ paths }).changed, false)

  const removed = planOpenCodeCommand({ paths, remove: true })
  assert.equal(removed.action, 'remove')
  assert.equal(removed.changed, true)

  writeFileSync(paths.commandFile, '# 用户自己的 hunyi 命令\n')
  assert.equal(inspectOpenCodeCommand(paths).status, 'unmanaged')
  const conflict = planOpenCodeCommand({ paths })
  assert.equal(conflict.ok, false)
  assert.match(conflict.error, /非托管/)
  const skip = planOpenCodeCommand({ paths, remove: true })
  assert.equal(skip.changed, false)
  assert.equal(skip.action, 'skip-unmanaged')
  assert.match(skip.warning, /保留非托管/)
})

test('inspectOpenCodeGate 覆盖未配置、已配置、漂移与 hub 不可用', () => {
  const { env, dshHome, paths } = makeEnv()
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))
  const missing = inspectOpenCodeGate({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(missing.status, 'missing')
  assert.equal(missing.check.status, 'warn')

  const plan = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  writeFileSync(paths.configJson, `${JSON.stringify(plan.nextConfig, null, 2)}\n`)
  const active = inspectOpenCodeGate({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(active.status, 'active')
  assert.equal(active.check.status, 'ok')

  const unknown = inspectOpenCodeGate({ env, paths, dshHome })
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.check.status, 'warn')

  writeFileSync(paths.configJson, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
    permissions: plan.nextConfig.permissions.slice(0, 2),
  }))
  const drifted = inspectOpenCodeGate({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(drifted.status, 'drifted')
  assert.equal(drifted.check.status, 'warn')
})

test('inspectOpenCodeAdapter 覆盖未安装、已就绪、漂移与标记异常', () => {
  const { env, dshHome, paths } = makeEnv()
  const absent = inspectOpenCodeAdapter({ env, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(absent.status, 'not-managed')
  assert.equal(absent.check.status, 'warn')

  mkdirSync(paths.dir, { recursive: true })
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))
  writeFileSync(paths.agents, '# OpenCode rules\n')
  const installed = applyManagedBlock(readFileSync(paths.agents, 'utf8'))
  writeFileSync(paths.agents, installed.content)
  const gatePlan = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  writeFileSync(paths.configJson, `${JSON.stringify(gatePlan.nextConfig, null, 2)}\n`)

  const active = inspectOpenCodeAdapter({ env, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(active.status, 'active')
  assert.equal(active.check.status, 'ok')
  assert.equal(active.gate.status, 'active')
  assert.equal(active.gateCheck.status, 'ok')
  assert.equal(active.command.status, 'absent')
  assert.equal(active.commandCheck.status, 'warn')

  // 安装斜杠命令后 commandCheck 为 ok
  const commandPlan = planOpenCodeCommand({ paths })
  mkdirSync(paths.commandsDir, { recursive: true })
  writeFileSync(paths.commandFile, commandPlan.content)
  const withCommand = inspectOpenCodeAdapter({ env, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(withCommand.command.status, 'managed')
  assert.equal(withCommand.commandCheck.status, 'ok')

  // 只缺写门禁时状态为 partial
  writeFileSync(paths.configJson, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))
  const noGate = inspectOpenCodeAdapter({ env, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(noGate.status, 'partial')
  assert.equal(noGate.gate.status, 'missing')

  writeFileSync(paths.configJson, `${JSON.stringify(gatePlan.nextConfig, null, 2)}\n`)
  writeFileSync(
    paths.agents,
    installed.content.replace('规则与状态以 MemPalace', '旧版规则与状态以 MemPalace'),
  )
  const drifted = inspectOpenCodeAdapter({ env, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(drifted.status, 'drifted')
  assert.equal(drifted.check.status, 'warn')

  writeFileSync(paths.agents, `${BEGIN_MARKER}\nbroken\n`)
  const malformed = inspectOpenCodeAdapter({ env, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(malformed.status, 'malformed')
  assert.equal(malformed.check.status, 'fail')
})

test('runSetupOpenCode 预览、确认、备份、写入托管块与写门禁、移除与幂等', async () => {
  const { env, dshHome, paths } = makeEnv()
  mkdirSync(paths.dir, { recursive: true })
  const originalAgents = '# My OpenCode rules\n\n- do not lose me\n'
  const originalConfig = JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }, null, 2) + '\n'
  writeFileSync(paths.agents, originalAgents)
  writeFileSync(paths.configJson, originalConfig)

  const out = sink()
  const dry = await runSetupOpenCode({
    env,
    dshHome,
    stdout: out,
    dryRun: true,
    readOnlyTools: READ_ONLY,
    now: new Date(2026, 0, 1),
  })
  assert.equal(dry.code, 0)
  assert.equal(dry.changed, false)
  assert.equal(readFileSync(paths.agents, 'utf8'), originalAgents)
  assert.equal(readFileSync(paths.configJson, 'utf8'), originalConfig)
  assert.match(out.text, /\[dry-run\]/)
  assert.match(out.text, /写门禁/)

  const declined = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    confirm: async () => false,
    readOnlyTools: READ_ONLY,
  })
  assert.equal(declined.cancelled, true)
  assert.equal(readFileSync(paths.agents, 'utf8'), originalAgents)
  assert.equal(readFileSync(paths.configJson, 'utf8'), originalConfig)

  const applied = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    yes: true,
    readOnlyTools: READ_ONLY,
    now: new Date(2026, 0, 1),
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.changed, true)
  assert.equal(applied.blockChanged, true)
  assert.equal(applied.gateChanged, true)
  assert.equal(applied.backups.length, 2)
  for (const backup of applied.backups) assert.ok(existsSync(backup))
  assert.ok(applied.receipt && existsSync(applied.receipt))

  const afterAgents = readFileSync(paths.agents, 'utf8')
  assert.ok(afterAgents.startsWith(originalAgents))
  const block = inspectManagedBlock(afterAgents)
  assert.equal(block.status, 'valid')
  assert.equal(block.inner, POINTER_TEXT)
  assert.equal(block.inner.split('\n').length, 4)

  const afterConfig = readConfig(paths)
  assert.equal(afterConfig.mcp.servers.mempalace.url, 'http://127.0.0.1:8765/mcp')
  assert.deepEqual(afterConfig.permissions, buildOpenCodeGateRules(READ_ONLY))
  const receipt = JSON.parse(readFileSync(applied.receipt, 'utf8'))
  assert.equal(receipt.pointerLines, 4)
  assert.equal(receipt.gateChanged, true)
  assert.equal(receipt.readOnlyAllowCount, 3)
  assert.equal(receipt.mcpConfigured, true)
  assert.equal(receipt.commandChanged, true)
  assert.equal(receipt.commandAction, 'add')
  assert.ok(existsSync(paths.commandFile))
  assert.equal(inspectOpenCodeCommand(paths).status, 'managed')
  assert.ok(readFileSync(paths.commandFile, 'utf8').includes(OPENCODE_COMMAND_MARKER))

  const idempotent = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    yes: true,
    readOnlyTools: READ_ONLY,
  })
  assert.equal(idempotent.changed, false)
  assert.equal(idempotent.action, 'unchanged')

  const removed = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    yes: true,
    remove: true,
  })
  assert.equal(removed.ok, true)
  assert.equal(readFileSync(paths.agents, 'utf8'), originalAgents)
  assert.equal(readFileSync(paths.configJson, 'utf8'), originalConfig)
  assert.equal(existsSync(paths.commandFile), false)
})

test('renderManagedBlock 指针不超过 5 行', () => {
  const block = renderManagedBlock()
  const inner = block.split('\n').slice(1, -1)
  assert.equal(inner.length, 4)
  assert.ok(inner.length <= 5)
})
