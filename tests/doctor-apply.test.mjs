import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { opencodePaths } from '../dsh-hunyi/src/adapters.js'
import { runDoctorApply } from '../dsh-hunyi/src/doctor-apply.js'
import { createMockHub, sink } from './helpers/mock-hub.mjs'

const WRITERS = { available: true, hubCount: 1, stdioCount: 0, ok: true }

function createFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-doctor-apply-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const profile = 'desktop'
  const profileDir = path.join(dshHome, 'profiles', profile)
  const installed = path.join(profileDir, 'node_modules', 'dsh-hunyi')
  mkdirSync(installed, { recursive: true })
  writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { 'dsh-hunyi': 'link:../../../dsh-hunyi' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-hunyi'] } },
  }))
  writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: 'dsh-hunyi', version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(path.join(installed, 'index.js'), 'export function apply() {}\n')
  writeFileSync(path.join(installed, 'cordis.patch.yml'), [
    '- id: hunyi-mempalace',
    "  name: '@deepseek-ai/dsh-mcp-client'",
    '  config:',
    '    serverName: mempalace',
    '    transport: streamable-http',
    '    url: http://127.0.0.1:8765/mcp',
    '    reconnect:',
    '      enabled: true',
    '    toolLoading: on-demand',
    '    failOnStartupError: false',
    '- id: hunyi',
    '  name: dsh-hunyi',
    '  config:',
    '    gate:',
    '      enabled: true',
    '    audit:',
    '      enabled: true',
  ].join('\n'))
  const env = { HOME: home, DSH_HOME: dshHome, PATH: '/usr/bin:/bin' }
  const paths = opencodePaths(env)
  mkdirSync(paths.dir, { recursive: true })
  mkdirSync(path.join(dshHome, 'hunyi', 'state'), { recursive: true })
  writeFileSync(paths.agents, '# rules\n')
  writeFileSync(paths.configJson, JSON.stringify({ mcp: { servers: {} } }, null, 2) + '\n')
  writeFileSync(path.join(dshHome, 'hunyi', 'adapters.json'), JSON.stringify({
    version: 1,
    adapters: [{ name: 'custom-agent', capabilities: ['mcp'], status: 'external', notes: 'keep me' }],
  }, null, 2) + '\n')
  const hub = createMockHub({
    initialDrawers: [
      { sourceFile: 'hunyi/core', room: 'core', content: '# 浑仪 · 核心定义' },
      { sourceFile: 'hunyi/skills/personal-toolbox', room: 'technical', content: '# personal-toolbox' },
      { sourceFile: 'hunyi/skills/project-agenda', room: 'technical', content: '# project-agenda' },
      { sourceFile: 'hunyi/skills/hunyi-upgrade', room: 'technical', content: '# hunyi-upgrade' },
      { sourceFile: 'hunyi/principles', room: 'technical', content: '# principles' },
      { sourceFile: 'hunyi/tools', room: 'technical', content: '# tools' },
      { sourceFile: 'hunyi/projects', room: 'technical', content: '# projects' },
      { sourceFile: 'hunyi/log', room: 'technical', content: '# log' },
      { sourceFile: 'hunyi/review', room: 'technical', content: '# review' },
    ],
  })
  return { root, home, dshHome, env, profile, paths, hub }
}

const BASE_OPTIONS = (fx) => ({
  env: fx.env,
  profile: fx.profile,
  dshHome: fx.dshHome,
  dshCli: null,
  fetchImpl: fx.hub.fetchImpl,
  hubUrl: 'http://127.0.0.1:8765',
  writerInspection: WRITERS,
  auditDir: path.join(fx.dshHome, 'audit'),
  now: new Date('2026-12-31T00:00:00.000Z'),
})

test('doctor --apply 预览不写入、取消不写入，确认后修复 OpenCode 并更新清单', async () => {
  const fx = createFixture()
  const options = { ...BASE_OPTIONS(fx), readOnlyTools: ['mempalace_status', 'mempalace_list_drawers'] }
  const beforeAgents = readFileSync(fx.paths.agents, 'utf8')
  const beforeConfig = readFileSync(fx.paths.configJson, 'utf8')

  const dry = await runDoctorApply({ ...options, dryRun: true, stdout: sink() })
  assert.equal(dry.code, 0)
  assert.equal(dry.dryRun, true)
  assert.equal(readFileSync(fx.paths.agents, 'utf8'), beforeAgents)
  assert.equal(readFileSync(fx.paths.configJson, 'utf8'), beforeConfig)

  const cancelled = await runDoctorApply({ ...options, confirm: async () => false, stdout: sink() })
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.code, 1)
  assert.equal(readFileSync(fx.paths.agents, 'utf8'), beforeAgents)

  const out = sink()
  const applied = await runDoctorApply({ ...options, yes: true, stdout: out })
  assert.equal(applied.changed, true)
  assert.ok(applied.repairs.some((item) => item.kind === 'opencode'))
  assert.match(readFileSync(fx.paths.agents, 'utf8'), /<!-- hunyi:begin -->/)
  const config = JSON.parse(readFileSync(fx.paths.configJson, 'utf8'))
  assert.ok(config.permissions.some((rule) => rule.action === 'mempalace_*' && rule.effect === 'ask'))
  assert.ok(existsSync(fx.paths.commandFile))
  assert.ok(existsSync(path.join(fx.dshHome, 'hunyi', 'adapters.json')))
  const manifest = JSON.parse(readFileSync(path.join(fx.dshHome, 'hunyi', 'adapters.json'), 'utf8'))
  assert.ok(manifest.inventory.some((item) => item.name === 'opencode' && item.status === 'active'))
  assert.ok(manifest.inventory.every((item) => 'name' in item && 'capabilities' in item && 'status' in item))
  assert.deepEqual(manifest.adapters, [{ name: 'custom-agent', capabilities: ['mcp'], status: 'external', notes: 'keep me' }])
  assert.ok(applied.receipt && existsSync(applied.receipt))
  assert.ok(applied.backups.some((backup) => existsSync(backup)))
  assert.match(out.text, /适配器清单已更新/)

  const jsonOut = sink()
  const again = await runDoctorApply({ ...options, json: true, stdout: jsonOut, dryRun: true })
  const parsed = JSON.parse(jsonOut.text)
  assert.equal(parsed.dryRun, true)
  assert.equal(typeof parsed.ok, 'boolean')
  assert.equal(parsed.manifest.changed, false)
  assert.equal(again.report.summary.fail, 0)
})
