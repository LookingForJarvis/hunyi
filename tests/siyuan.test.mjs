import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { END_MARKER, BEGIN_MARKER, inspectManagedBlock } from '../dsh-hunyi/src/adapters.js'
import {
  buildSiyuanGateOverrides,
  inspectSiyuanAdapter,
  planSiyuanServer,
  runSetupSiyuan,
  siyuanPaths,
} from '../dsh-hunyi/src/siyuan.js'
import { POINTER_TEXT } from '../dsh-hunyi/src/config.js'
import { sink } from './helpers/mock-hub.mjs'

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
  assert.equal(block.inner.split('\n').length, 4)

  const conf = fx.getConf()
  const server = conf.ai.mcp.servers.find((item) => item.name === 'mempalace')
  assert.ok(server)
  assert.equal(server.type, 'http')
  assert.equal(server.url, 'http://127.0.0.1:8765/mcp')
  assert.equal(server.enabled, true)
  assert.equal(server.trustToolAnnotations, true)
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
