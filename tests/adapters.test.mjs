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
  inspectOpenCodeGate,
  opencodePaths,
  parseJsonc,
  planOpenCodeGateConfig,
  removeManagedBlock,
  renderManagedBlock,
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

test('planOpenCodeGateConfig 拒绝改写含注释的 JSONC 配置', () => {
  const { env, dshHome, paths } = makeEnv()
  const jsonc = path.join(paths.dir, 'opencode.jsonc')
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(jsonc, '{\n // comment\n "permissions": []\n}\n')
  const plan = planOpenCodeGateConfig({ env, paths, dshHome, readOnlyTools: READ_ONLY })
  assert.equal(plan.ok, false)
  assert.match(plan.error, /不是纯 JSON/)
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
})

test('renderManagedBlock 指针不超过 5 行', () => {
  const block = renderManagedBlock()
  const inner = block.split('\n').slice(1, -1)
  assert.equal(inner.length, 4)
  assert.ok(inner.length <= 5)
})
