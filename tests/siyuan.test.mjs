import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { END_MARKER, BEGIN_MARKER, inspectManagedBlock } from '../dsh-hunyi/src/adapters.js'
import {
  buildSiyuanGateOverrides,
  inspectSiyuanAdapter,
  planSiyuanServer,
  readSiyuanState,
  runSetupSiyuan,
  siyuanPaths,
} from '../dsh-hunyi/src/siyuan.js'
import { POINTER_TEXT } from '../dsh-hunyi/src/config.js'
import { createPolicyHubFetch, sink } from './helpers/mock-hub.mjs'

const READ_ONLY = ['mempalace_status', 'mempalace_search']
const ALL_TOOLS = ['mempalace_status', 'mempalace_search', 'mempalace_update_drawer', 'mempalace_add_drawer']

function createSiyuanFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-siyuan-'))
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'siyuan')
  const configDir = path.join(home, '.config', 'siyuan')
  const dshHome = path.join(home, '.dsh')
  mkdirSync(path.join(workspace, 'data', 'ai'), { recursive: true })
  mkdirSync(path.join(workspace, 'conf'), { recursive: true })
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(configDir, 'workspace.json'), JSON.stringify([workspace]))
  writeFileSync(path.join(configDir, 'port.json'), JSON.stringify({ '123': '51676' }))

  const originalAgents = '# SiYuan Agent rules\n\n- keep me\n'
  const agentsFile = path.join(workspace, 'data', 'ai', 'AGENTS.md')
  writeFileSync(agentsFile, originalAgents)

  let conf = {
    system: { workspaceDir: workspace },
    ai: {
      mcp: { servers: [], exposurePolicy: { default: 'allow', overrides: {} } },
      agent: {
        approvalPolicy: {
          default: 'risk',
          overrides: { 'native/backend/asset': { default: 'allow', actions: {} } },
        },
      },
    },
  }
  const confFile = path.join(workspace, 'conf', 'conf.json')
  const persist = () => writeFileSync(confFile, JSON.stringify(conf, null, 2))
  persist()

  let tools = ALL_TOOLS
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    const apiPath = new URL(target).pathname
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ apiPath, body })
    const ok = (data) => new Response(JSON.stringify({ code: 0, msg: '', data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (apiPath === '/api/system/getConf') {
      return ok({ conf, start: {}, settingTasks: [], revision: 1 })
    }
    if (apiPath === '/api/setting/patch') {
      if (body.ai?.mcp?.servers) {
        const servers = body.ai.mcp.servers.map((server) =>
          server.id ? server : { ...server, id: 'server-test-id' },
        )
        conf = { ...conf, ai: { ...conf.ai, mcp: { ...conf.ai.mcp, servers } } }
        persist()
        return ok(null)
      }
      if (body.ai?.agent?.approvalPolicy) {
        const policy = body.ai.agent.approvalPolicy
        const normalized = Object.fromEntries(
          Object.entries(policy.overrides || {}).map(([key, value]) => [key, { default: value.default, actions: value.actions || {} }]),
        )
        conf = {
          ...conf,
          ai: {
            ...conf.ai,
            agent: { ...conf.ai.agent, approvalPolicy: { ...policy, overrides: normalized } },
          },
        }
        persist()
        return ok(null)
      }
      return ok(null)
    }
    if (apiPath === '/api/ai/lsCapabilities') {
      const server = conf.ai.mcp.servers.find((item) => item.name === 'mempalace')
      const caps = server
        ? tools.map((raw) => ({
            id: `mcp/backend/${server.id}/${raw}`,
            name: `mcp_mempalace_${raw}`,
            source: 'mcp',
            ownerId: server.id,
            ownerName: 'mempalace',
            runtime: 'mcp',
            effects: {},
            available: true,
          }))
        : []
      return ok(caps)
    }
    throw new Error(`unexpected api ${apiPath}`)
  }

  const env = {
    HOME: home,
    DSH_HOME: dshHome,
    SIYUAN_CONFIG_DIR: configDir,
    SIYUAN_WORKSPACE: workspace,
    PATH: '/usr/bin:/bin',
  }
  return {
    root,
    home,
    workspace,
    configDir,
    dshHome,
    env,
    confFile,
    agentsFile,
    originalAgents,
    fetchImpl,
    calls,
    getConf: () => conf,
    setTools: (value) => { tools = value },
  }
}

test('planSiyuanServer 新增/更新/移除且保留其他 server', () => {
  const other = { id: 'x', name: 'other', enabled: true, type: 'http', url: 'http://x' }
  const append = planSiyuanServer([other], 'http://127.0.0.1:8765/mcp')
  assert.equal(append.action, 'append')
  assert.equal(append.changed, true)
  assert.equal(append.servers.length, 2)
  assert.deepEqual(append.servers[0], other)

  const server = append.servers[1]
  const unchanged = planSiyuanServer(append.servers, 'http://127.0.0.1:8765/mcp')
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.action, 'unchanged')

  const update = planSiyuanServer(append.servers, 'http://127.0.0.1:9999/mcp')
  assert.equal(update.action, 'update')
  assert.equal(update.servers[1].url, 'http://127.0.0.1:9999/mcp')

  const removed = planSiyuanServer(append.servers, 'http://127.0.0.1:8765/mcp', true)
  assert.equal(removed.action, 'remove')
  assert.deepEqual(removed.servers, [other])
  assert.equal(server.name, 'mempalace')
})

test('buildSiyuanGateOverrides 按 readOnlyHint 区分 allow/confirm', () => {
  const caps = ALL_TOOLS.map((raw) => ({
    id: `mcp/backend/srv/${raw}`,
    source: 'mcp',
    ownerId: 'srv',
    ownerName: 'mempalace',
  }))
  const overrides = buildSiyuanGateOverrides(caps, 'srv', READ_ONLY)
  assert.equal(Object.keys(overrides).length, 4)
  assert.equal(overrides['mcp/backend/srv/mempalace_status'].default, 'allow')
  assert.equal(overrides['mcp/backend/srv/mempalace_search'].default, 'allow')
  assert.equal(overrides['mcp/backend/srv/mempalace_update_drawer'].default, 'confirm')
  assert.equal(overrides['mcp/backend/srv/mempalace_add_drawer'].default, 'confirm')
})

test('runSetupSiyuan 预览/取消/确认/备份/写入/幂等/移除', async () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  assert.equal(paths.workspace, fx.workspace)

  const dryOut = sink()
  const dry = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    dryRun: true,
    readOnlyTools: READ_ONLY,
    stdout: dryOut,
    now: new Date(2026, 0, 1),
  })
  assert.equal(dry.code, 0)
  assert.equal(dry.changed, false)
  assert.equal(readFileSync(fx.agentsFile, 'utf8'), fx.originalAgents)
  assert.equal(fx.getConf().ai.mcp.servers.length, 0)
  assert.match(dryOut.text, /\[dry-run\]/)

  const cancel = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    readOnlyTools: READ_ONLY,
    stdout: sink(),
    confirm: async () => false,
  })
  assert.equal(cancel.cancelled, true)
  assert.equal(fx.getConf().ai.mcp.servers.length, 0)

  const applied = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    readOnlyTools: READ_ONLY,
    yes: true,
    stdout: sink(),
    now: new Date(2026, 0, 1),
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.code, 0)
  assert.ok(applied.backups.length >= 1)
  for (const backup of applied.backups) assert.ok(existsSync(backup))
  assert.ok(applied.receipt && existsSync(applied.receipt))

  const agents = readFileSync(fx.agentsFile, 'utf8')
  assert.ok(agents.startsWith(fx.originalAgents))
  const block = inspectManagedBlock(agents)
  assert.equal(block.status, 'valid')
  assert.equal(block.inner, POINTER_TEXT)
  assert.equal(block.inner.split('\n').length, 5)

  const conf = fx.getConf()
  const server = conf.ai.mcp.servers.find((item) => item.name === 'mempalace')
  assert.ok(server)
  assert.equal(server.type, 'http')
  assert.equal(server.url, 'http://127.0.0.1:8765/mcp')
  assert.equal(server.enabled, true)
  assert.equal(server.trustToolAnnotations, false)
  assert.equal(server.id, 'server-test-id')

  const overrides = conf.ai.agent.approvalPolicy.overrides
  assert.equal(overrides['mcp/backend/server-test-id/mempalace_status'].default, 'allow')
  assert.equal(overrides['mcp/backend/server-test-id/mempalace_update_drawer'].default, 'confirm')
  assert.equal(overrides['native/backend/asset'].default, 'allow')
  assert.equal(conf.ai.agent.approvalPolicy.default, 'risk')
  assert.equal(applied.managedOverrideCount, 4)

  const state = JSON.parse(readFileSync(path.join(fx.dshHome, 'hunyi', 'state', 'siyuan-adapter.json'), 'utf8'))
  assert.equal(state.serverId, 'server-test-id')
  assert.equal(state.managedOverrideKeys.length, 4)

  const idempotent = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    readOnlyTools: READ_ONLY,
    yes: true,
    stdout: sink(),
  })
  assert.equal(idempotent.changed, false)
  assert.equal(idempotent.action, 'unchanged')

  const inspected = inspectSiyuanAdapter({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    readOnlyTools: READ_ONLY,
    hubTools: ALL_TOOLS,
  })
  assert.equal(inspected.status, 'active')
  assert.equal(inspected.gate.status, 'active')
  assert.equal(inspected.check.status, 'ok')
  assert.equal(inspected.gateCheck.status, 'ok')

  const removed = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    yes: true,
    remove: true,
    stdout: sink(),
  })
  assert.equal(removed.ok, true)
  assert.equal(readFileSync(fx.agentsFile, 'utf8'), fx.originalAgents)
  const confAfter = fx.getConf()
  assert.equal(confAfter.ai.mcp.servers.length, 0)
  assert.equal(confAfter.ai.agent.approvalPolicy.overrides['native/backend/asset'].default, 'allow')
  assert.equal(
    Object.keys(confAfter.ai.agent.approvalPolicy.overrides).some((key) => key.includes('server-test-id')),
    false,
  )
})

test('inspectSiyuanAdapter 识别缺失/漂移且不误报', () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  const missing = inspectSiyuanAdapter({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    readOnlyTools: READ_ONLY,
    hubTools: ALL_TOOLS,
  })
  assert.equal(missing.status, 'not-managed')
  assert.equal(missing.gate.status, 'missing')
  assert.equal(missing.check.status, 'warn')

  const bad = inspectSiyuanAdapter({
    env: { ...fx.env, SIYUAN_WORKSPACE: path.join(fx.root, 'missing-workspace') },
    dshHome: fx.dshHome,
  })
  assert.equal(bad.status, 'not-verified')
})

test('resize block/remove 等边界：思源 AGENTS 标记异常时拒绝写入', async () => {
  const fx = createSiyuanFixture()
  writeFileSync(fx.agentsFile, `${BEGIN_MARKER}\nbroken\n`)
  await assert.rejects(
    () => runSetupSiyuan({
      env: fx.env,
      dshHome: fx.dshHome,
      paths: siyuanPaths(fx.env),
      fetchImpl: fx.fetchImpl,
      readOnlyTools: READ_ONLY,
      yes: true,
      stdout: sink(),
    }),
    /标记异常/,
  )
  assert.ok(!readFileSync(fx.agentsFile, 'utf8').includes(END_MARKER))
})

test('runSetupSiyuan 多步写入失败时写失败回执并保留备份', async () => {
  const fx = createSiyuanFixture()
  fx.setTools([])
  const now = new Date('2026-12-31T00:00:00.000Z')
  await assert.rejects(
    () => runSetupSiyuan({
      env: fx.env,
      dshHome: fx.dshHome,
      paths: siyuanPaths(fx.env),
      fetchImpl: fx.fetchImpl,
      readOnlyTools: READ_ONLY,
      capabilityWaitMs: 1,
      capabilityPollMs: 1,
      yes: true,
      stdout: sink(),
      now,
    }),
    /尚未发现 MCP 工具.*失败回执/,
  )
  const receiptsDir = path.join(fx.dshHome, 'hunyi', 'state', 'receipts')
  const names = readdirSync(receiptsDir)
  assert.ok(names.some((name) => name.startsWith('siyuan-setup-failed-')))
  const receipt = JSON.parse(readFileSync(path.join(receiptsDir, names.find((name) => name.startsWith('siyuan-setup-failed-'))), 'utf8'))
  assert.equal(receipt.kind, 'siyuan-setup')
  assert.equal(receipt.status, 'failed')
  assert.ok(receipt.backups.length >= 1)
  assert.ok(receipt.backups.every((file) => existsSync(file)))
  assert.ok(receipt.actions.some((item) => item.id === 'siyuan-mcp'))
})

test('runSetupSiyuan dry-run 在仅门禁/服务器漂移时返回组合动作（供 doctor --apply 识别）', async () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  const base = {
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    readOnlyTools: READ_ONLY,
    stdout: sink(),
  }
  const applied = await runSetupSiyuan({ ...base, yes: true })
  assert.equal(applied.ok, true)
  assert.equal(fx.getConf().ai.mcp.servers.length, 1)

  fx.getConf().ai.agent.approvalPolicy.overrides = {}
  const gateDrift = await runSetupSiyuan({ ...base, dryRun: true, stdout: sink() })
  assert.equal(gateDrift.wouldChange, true)
  assert.equal(gateDrift.action, 'gate')

  fx.getConf().ai.mcp.servers[0].url = 'http://127.0.0.1:9999/mcp'
  const serverDrift = await runSetupSiyuan({ ...base, dryRun: true, stdout: sink() })
  assert.equal(serverDrift.wouldChange, true)
  assert.match(serverDrift.action, /mcp-update/)
})

test('runSetupSiyuan 拒绝配置 TOCTOU：确认期间 ai.mcp.servers 被并发修改', async () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  await assert.rejects(
    () => runSetupSiyuan({
      env: fx.env,
      dshHome: fx.dshHome,
      paths,
      fetchImpl: fx.fetchImpl,
      readOnlyTools: READ_ONLY,
      stdout: sink(),
      confirm: async () => {
        fx.getConf().ai.mcp.servers.push({
          id: 'user-other', name: 'other', enabled: true, type: 'http', url: 'http://127.0.0.1:7777/mcp',
        })
        return true
      },
    }),
    /ai\.mcp\.servers 在确认期间被其他进程修改/,
  )
  assert.equal(fx.getConf().ai.mcp.servers.some((server) => server.name === 'mempalace'), false)
})

test('runSetupSiyuan --remove 保留用户自建的 mempalace MCP（非 hunyi 添加）', async () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  fx.getConf().ai.mcp.servers.push({
    id: 'user-owned', name: 'mempalace', enabled: true, type: 'http', url: 'http://127.0.0.1:8765/mcp',
  })
  writeFileSync(
    fx.agentsFile,
    `${fx.originalAgents}\n${BEGIN_MARKER}\n${POINTER_TEXT}\n${END_MARKER}\n`,
  )
  const removed = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    remove: true,
    yes: true,
    stdout: sink(),
  })
  assert.equal(removed.ok, true)
  assert.ok(fx.getConf().ai.mcp.servers.some((server) => server.name === 'mempalace' && server.id === 'user-owned'))
  assert.ok(!readFileSync(fx.agentsFile, 'utf8').includes(BEGIN_MARKER))
})

test('runSetupSiyuan 先 setup 再 remove 仍保留用户自建 mempalace MCP（addedMcpServer=false 不按 serverId 误删）', async () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  fx.getConf().ai.mcp.servers.push({
    id: 'user-owned', name: 'mempalace', enabled: true, type: 'http', url: 'http://127.0.0.1:8765/mcp',
  })
  const base = {
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    readOnlyTools: READ_ONLY,
    stdout: sink(),
  }
  const installed = await runSetupSiyuan({ ...base, yes: true })
  assert.equal(installed.ok, true)
  const removed = await runSetupSiyuan({ ...base, remove: true, yes: true })
  assert.equal(removed.ok, true)
  assert.ok(fx.getConf().ai.mcp.servers.some((server) => server.id === 'user-owned' && server.name === 'mempalace'))
})

test('runSetupSiyuan 保留用户手工配置的 MemPalace 审批覆盖', async () => {
  const fx = createSiyuanFixture()
  const conf = fx.getConf()
  conf.ai.mcp.servers.push({
    id: 'server-test-id',
    name: 'mempalace',
    enabled: true,
    type: 'http',
    url: 'http://127.0.0.1:8765/mcp',
    trustToolAnnotations: false,
  })
  conf.ai.agent.approvalPolicy.overrides['mcp/backend/server-test-id/mempalace_search'] = {
    default: 'confirm',
    actions: {},
  }
  const result = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths: siyuanPaths(fx.env),
    fetchImpl: fx.fetchImpl,
    readOnlyTools: READ_ONLY,
    capabilities: ALL_TOOLS.map((raw) => ({
      id: `mcp/backend/server-test-id/${raw}`,
      name: `mcp_mempalace_${raw}`,
      source: 'mcp',
      ownerId: 'server-test-id',
      ownerName: 'mempalace',
      runtime: 'mcp',
      effects: {},
      available: true,
    })),
    yes: true,
    stdout: sink(),
  })
  assert.equal(result.ok, true)
  const after = fx.getConf()
  const overrides = after.ai.agent.approvalPolicy.overrides
  // 手工把只读工具设为 confirm，应保留而不是被自动改成 allow
  assert.equal(overrides['mcp/backend/server-test-id/mempalace_search'].default, 'confirm')
  assert.equal(overrides['mcp/backend/server-test-id/mempalace_status'].default, 'allow')
  assert.equal(overrides['mcp/backend/server-test-id/mempalace_update_drawer'].default, 'confirm')
})

test('runSetupSiyuan 状态文件写入失败时进入事务回执并保留恢复信息', async () => {
  const fx = createSiyuanFixture()
  const paths = siyuanPaths(fx.env)
  const stateDir = path.join(fx.dshHome, 'hunyi', 'state')
  const stateTarget = path.join(stateDir, 'siyuan-adapter.json')
  mkdirSync(stateDir, { recursive: true })
  // 用同名目录让原子写入状态文件失败（EISDIR），模拟磁盘/权限异常。
  mkdirSync(stateTarget)
  const now = new Date('2026-12-31T00:00:00.000Z')
  let error = null
  try {
    await runSetupSiyuan({
      env: fx.env,
      dshHome: fx.dshHome,
      paths,
      fetchImpl: fx.fetchImpl,
      readOnlyTools: READ_ONLY,
      yes: true,
      stdout: sink(),
      now,
    })
  } catch (caught) {
    error = caught
  }
  assert.ok(error, '应当抛出 AdapterError')
  assert.match(error.message, /状态文件写入失败/)
  assert.match(error.message, /失败回执/)

  const receiptsDir = path.join(stateDir, 'receipts')
  const names = readdirSync(receiptsDir)
  const failedName = names.find((name) => name.startsWith('siyuan-setup-failed-'))
  assert.ok(failedName)
  const receipt = JSON.parse(readFileSync(path.join(receiptsDir, failedName), 'utf8'))
  assert.equal(receipt.kind, 'siyuan-setup')
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.stateFile, stateTarget)
  assert.ok(receipt.actions.some((item) => item.id === 'siyuan-mcp'))
  assert.ok(receipt.actions.some((item) => item.id === 'siyuan-gate'))
  assert.ok(receipt.actions.some((item) => item.id === 'siyuan-pointer'))
  assert.ok(receipt.backups.length >= 1)
  assert.ok(receipt.backups.every((file) => existsSync(file)))
  assert.match(receipt.error, /状态文件写入失败/)
  // 失败前已经写入的配置保留，失败回执可用于恢复/重跑。
  const server = fx.getConf().ai.mcp.servers.find((item) => item.name === 'mempalace')
  assert.ok(server)
})

const POLICY_HUB_TOOLS = [
  { name: 'mempalace_status', annotations: { readOnlyHint: true } },
  { name: 'mempalace_search', annotations: { readOnlyHint: true } },
  { name: 'mempalace_update_drawer', annotations: { readOnlyHint: false } },
  { name: 'mempalace_add_drawer', annotations: { readOnlyHint: false } },
]

test('H-04 runSetupSiyuan 确认后 hub 工具策略变化时中止写入旧权限', async () => {
  const fx = createSiyuanFixture()
  fx.setTools(ALL_TOOLS)
  const paths = siyuanPaths(fx.env)
  const hub = createPolicyHubFetch(POLICY_HUB_TOOLS)
  await assert.rejects(
    () => runSetupSiyuan({
      env: fx.env,
      dshHome: fx.dshHome,
      paths,
      fetchImpl: fx.fetchImpl,
      hubFetchImpl: hub.fetchImpl,
      stdout: sink(),
      confirm: async () => {
        hub.setTools(POLICY_HUB_TOOLS.map((tool) => (
          tool.name === 'mempalace_status'
            ? { ...tool, annotations: { readOnlyHint: false } }
            : tool
        )))
        return true
      },
    }),
    /hub 工具策略在确认期间发生变化/,
  )
  assert.equal(hub.calls.list, 2)
  assert.equal(fx.getConf().ai.mcp.servers.length, 0)
  assert.equal(readFileSync(fx.agentsFile, 'utf8'), fx.originalAgents)
  assert.equal(existsSync(path.join(fx.dshHome, 'hunyi', 'state', 'siyuan-adapter.json')), false)
})

test('H-04 思源写门禁记录策略指纹，工具策略变化后报告 stale', async () => {
  const fx = createSiyuanFixture()
  fx.setTools(ALL_TOOLS)
  const paths = siyuanPaths(fx.env)
  const hub = createPolicyHubFetch(POLICY_HUB_TOOLS)
  const applied = await runSetupSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    fetchImpl: fx.fetchImpl,
    hubFetchImpl: hub.fetchImpl,
    yes: true,
    stdout: sink(),
    now: new Date('2026-12-31T00:00:00.000Z'),
  })
  assert.equal(applied.ok, true)
  assert.match(applied.policyFingerprint, /^[0-9a-f]{12}$/)
  const state = readSiyuanState(fx.dshHome)
  assert.equal(state.policyFingerprint, applied.policyFingerprint)
  const readOnlyTools = ['mempalace_search', 'mempalace_status']
  const active = inspectSiyuanAdapter({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    readOnlyTools,
    hubTools: ALL_TOOLS,
    policyFingerprint: applied.policyFingerprint,
  })
  assert.equal(active.gate.status, 'active')
  const stale = inspectSiyuanAdapter({
    env: fx.env,
    dshHome: fx.dshHome,
    paths,
    readOnlyTools,
    hubTools: ALL_TOOLS,
    policyFingerprint: '000000000000',
  })
  assert.equal(stale.gate.status, 'stale')
  assert.match(stale.gateCheck.message, /策略已过期/)
  assert.equal(stale.status, 'partial')
})
