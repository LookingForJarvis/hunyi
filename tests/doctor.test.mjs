import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  formatDoctorReport,
  isSupportedDshVersion,
  parseRows,
  parseSemver,
  rowIsDisabled,
  runDoctor,
} from '../dsh-hunyi/src/doctor.js'
import { buildWhitelist } from '../dsh-hunyi/src/hub.js'
import { buildOpenCodeGateRules, opencodePaths, renderManagedBlock } from '../dsh-hunyi/src/adapters.js'
import { whitelistCachePath } from '../dsh-hunyi/src/paths.js'

const WRITERS = { available: true, hubCount: 1, stdioCount: 0, ok: true }

const MOCK_TOOLS = [
  { name: 'mempalace_status', annotations: { readOnlyHint: true } },
  { name: 'mempalace_search', annotations: { readOnlyHint: true } },
  { name: 'mempalace_update_drawer' },
]

function createMockFetch() {
  const calls = { initialize: 0, list: 0 }
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/healthz')) {
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    const message = JSON.parse(init.body)
    if (message.method === 'initialize') {
      calls.initialize += 1
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (message.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }
    if (message.method === 'tools/list') {
      calls.list += 1
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { tools: MOCK_TOOLS },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected method ${message.method}`)
  }
  return { fetchImpl, calls }
}

function createFakeProfile(dshHome, profile = 'hunyi') {
  const dir = path.join(dshHome, 'profiles', profile)
  const installed = path.join(dir, 'node_modules', 'dsh-hunyi')
  mkdirSync(installed, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${profile}`,
    private: true,
    dependencies: { 'dsh-hunyi': 'link:../../../dsh-hunyi' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-hunyi'] } },
  }))
  writeFileSync(path.join(installed, 'package.json'), JSON.stringify({
    name: 'dsh-hunyi',
    version: '0.1.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(path.join(installed, 'index.js'), 'export function apply() {}\n')
  const patch = readFileSync(new URL('../dsh-hunyi/cordis.patch.yml', import.meta.url), 'utf8')
  writeFileSync(path.join(installed, 'cordis.patch.yml'), patch)
}

test('semver 解析与 v0.1 支持范围', () => {
  assert.deepEqual(parseSemver('0.4.0-rc.2'), {
    major: 0,
    minor: 4,
    patch: 0,
    prerelease: 'rc.2',
  })
  assert.equal(parseSemver('not-a-version'), null)
  assert.equal(isSupportedDshVersion('0.4.0-rc.2'), true)
  assert.equal(isSupportedDshVersion('0.4.0-rc.3'), true)
  assert.equal(isSupportedDshVersion('0.4.0'), true)
  assert.equal(isSupportedDshVersion('0.4.2'), true)
  assert.equal(isSupportedDshVersion('0.4.0-rc.1'), false)
  assert.equal(isSupportedDshVersion('0.5.0'), false)
  assert.equal(isSupportedDshVersion('0.3.9'), false)
})

test('parseRows 能解析 dump-config 与 patch 行并识别 disabled', () => {
  const text = [
    '# == layer',
    '- id: hunyi-mempalace',
    "  name: '@deepseek-ai/dsh-mcp-client'",
    '  config:',
    '    serverName: mempalace',
    '    reconnect:',
    '      enabled: true',
    '- id: hunyi',
    '  name: dsh-hunyi',
    '  disabled: true',
  ].join('\n')
  const rows = parseRows(text)
  assert.ok(rows.has('hunyi-mempalace'))
  assert.ok(rows.has('hunyi'))
  assert.match(rows.get('hunyi-mempalace').raw, /reconnect:\s*\n\s+enabled: true/)
  assert.equal(rowIsDisabled(rows.get('hunyi').raw), true)
  assert.equal(rowIsDisabled(rows.get('hunyi-mempalace').raw), false)
})

test('runDoctor 在离线/无 dsh CLI 的受控环境中给出结构化报告', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-doctor-'))
  const dshHome = path.join(temp, 'dsh-home')
  createFakeProfile(dshHome)
  const { fetchImpl, calls } = createMockFetch()

  const report = await runDoctor({
    env: { DSH_HOME: dshHome, HOME: temp },
    dshCli: null,
    fetchImpl,
    hubUrl: 'http://127.0.0.1:8765',
    auditDir: path.join(temp, 'audit'),
    writerInspection: WRITERS,
    now: new Date(2026, 0, 15, 12, 0, 0),
  })

  assert.equal(report.profile, 'hunyi')
  assert.equal(report.ok, true)
  assert.equal(report.summary.fail, 0)
  assert.equal(calls.list, 1)
  assert.ok(report.checks.some((c) => c.id === 'profile' && c.status === 'ok'))
  assert.ok(report.checks.some((c) => c.id === 'mcp-config' && c.status === 'ok'))
  assert.ok(report.checks.some((c) => c.id === 'plugin-config' && c.status === 'ok'))
  assert.ok(report.checks.some((c) => c.id === 'hub' && c.status === 'ok'))
  assert.ok(report.checks.some((c) => c.id === 'whitelist' && c.status === 'warn'))
  assert.ok(report.checks.some((c) => c.id === 'audit' && c.status === 'ok'))
  assert.equal(report.adapters.find((a) => a.name === 'dsh').status, 'active')
  assert.deepEqual(
    report.adapters.find((a) => a.name === 'dsh').capabilities,
    ['inject', 'mcp', 'gate', 'audit'],
  )
  assert.equal(report.adapters.find((a) => a.name === 'opencode').status, 'not-managed')
  assert.deepEqual(report.adapters.find((a) => a.name === 'opencode').capabilities, [])
  assert.ok(report.checks.some((c) => c.id === 'adapter-manifest' && c.status === 'warn'))

  const text = formatDoctorReport(report)
  assert.match(text, /浑仪 doctor/)
  assert.match(text, /适配器清单与能力声明/)
  assert.match(text, /正常/)
  assert.match(text, /盲区/)
})

test('白名单缓存版本一致时 doctor 报告正常', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-doctor-cache-'))
  const dshHome = path.join(temp, 'dsh-home')
  createFakeProfile(dshHome)
  const { fetchImpl } = createMockFetch()
  const whitelist = buildWhitelist(MOCK_TOOLS, { prefix: 'mcp__mempalace__' })
  const cacheFile = whitelistCachePath(dshHome)
  mkdirSync(path.dirname(cacheFile), { recursive: true })
  writeFileSync(cacheFile, JSON.stringify(whitelist))

  const report = await runDoctor({
    env: { DSH_HOME: dshHome, HOME: temp },
    dshCli: null,
    fetchImpl,
    hubUrl: 'http://127.0.0.1:8765',
    auditDir: path.join(temp, 'audit'),
    writerInspection: WRITERS,
  })
  const check = report.checks.find((c) => c.id === 'whitelist')
  assert.equal(check.status, 'ok')
  assert.match(check.message, new RegExp(whitelist.version))
})

test('runDoctor 检测多写者冲突并在适配器清单中按实际配置声明 OpenCode 能力', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-doctor-partial-'))
  const dshHome = path.join(temp, 'dsh-home')
  createFakeProfile(dshHome)
  const { fetchImpl } = createMockFetch()
  const env = { DSH_HOME: dshHome, HOME: temp }
  const paths = opencodePaths(env)
  mkdirSync(paths.dir, { recursive: true })
  // 只安装托管块，不配置 MCP 与 permissions → OpenCode 状态 partial 且不虚报 mcp 能力
  writeFileSync(paths.agents, `# rules\n\n${renderManagedBlock()}\n`)
  const report = await runDoctor({
    env,
    dshCli: null,
    fetchImpl,
    hubUrl: 'http://127.0.0.1:8765',
    auditDir: path.join(temp, 'audit'),
    writerInspection: { available: true, hubCount: 2, stdioCount: 0, ok: false },
    now: new Date(2026, 0, 15, 12, 0, 0),
  })
  assert.ok(report.checks.some((c) => c.id === 'single-writer' && c.status === 'fail'))
  assert.equal(report.ok, false)
  const opencode = report.adapters.find((a) => a.name === 'opencode')
  assert.equal(opencode.status, 'partial')
  assert.deepEqual(opencode.capabilities, ['inject'])
  assert.ok(opencode.pending.includes('mcp'))
})

test('H-04 doctor 报告 OpenCode 写门禁策略过期（stale）', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-doctor-stale-'))
  const dshHome = path.join(temp, 'dsh-home')
  createFakeProfile(dshHome)
  const { fetchImpl } = createMockFetch()
  const env = { DSH_HOME: dshHome, HOME: temp }
  const paths = opencodePaths(env)
  mkdirSync(paths.dir, { recursive: true })
  const rules = buildOpenCodeGateRules(['mempalace_search', 'mempalace_status'])
  writeFileSync(paths.configJson, `${JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
    permissions: rules,
  }, null, 2)}\n`)
  writeFileSync(paths.agents, `# rules\n\n${renderManagedBlock()}\n`)
  const stateFile = path.join(dshHome, 'hunyi', 'state', 'opencode-gate.json')
  mkdirSync(path.dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, JSON.stringify({
    serverName: 'mempalace',
    managedRules: rules,
    policyFingerprint: 'oldfingerprint',
  }))

  const report = await runDoctor({
    env,
    dshCli: null,
    fetchImpl,
    hubUrl: 'http://127.0.0.1:8765',
    auditDir: path.join(temp, 'audit'),
    writerInspection: WRITERS,
    now: new Date(2026, 0, 15, 12, 0, 0),
  })
  const gateCheck = report.checks.find((check) => check.id === 'opencode-gate')
  assert.ok(gateCheck)
  assert.equal(gateCheck.status, 'warn')
  assert.match(gateCheck.message, /策略已过期/)
  const adapterCheck = report.checks.find((check) => check.id === 'opencode-adapter')
  assert.equal(adapterCheck.status, 'warn')
})

test('H-02 doctor 对非法 hub 地址策略给出结构化失败而非崩溃', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-doctor-policy-'))
  const dshHome = path.join(temp, 'dsh-home')
  createFakeProfile(dshHome)
  const { fetchImpl } = createMockFetch()
  const report = await runDoctor({
    env: { DSH_HOME: dshHome, HOME: temp, HUNYI_HUB_URL: 'http://example.com:8765' },
    dshCli: null,
    fetchImpl,
    auditDir: path.join(temp, 'audit'),
    writerInspection: WRITERS,
    now: new Date(2026, 0, 15, 12, 0, 0),
  })
  const hubCheck = report.checks.find((check) => check.id === 'hub')
  assert.equal(hubCheck.status, 'fail')
  assert.match(hubCheck.message, /hub 地址策略拒绝/)
  assert.match(hubCheck.message, /默认只允许本机 loopback/)
  const opencode = report.checks.find((check) => check.id === 'opencode-adapter')
  assert.equal(opencode.status, 'warn')
  assert.match(opencode.message, /hub 地址策略无效/)
})
