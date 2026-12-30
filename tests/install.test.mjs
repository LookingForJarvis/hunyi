import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  buildLaunchAgentPlist,
  formatInstallPlan,
  parseLocalHubUrl,
  preflightInstall,
  runInstall,
} from '../dsh-hunyi/src/install.js'
import { createMockHub, sink } from './helpers/mock-hub.mjs'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const PACKAGE_DIR = path.join(REPO_ROOT, 'dsh-hunyi')

function makeEnv() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-install-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const localBin = path.join(home, '.local', 'bin')
  return {
    root,
    home,
    dshHome,
    localBin,
    env: {
      HOME: home,
      DSH_HOME: dshHome,
      PATH: `${localBin}:/usr/bin:/bin`,
    },
  }
}

function makeDoctorStub() {
  return async () => ({
    ok: true,
    profile: 'desktop',
    summary: { ok: 1, warn: 0, fail: 0 },
    checks: [{ id: 'stub', title: 'stub', status: 'ok', message: 'ok' }],
    adapters: [{ name: 'dsh', capabilities: ['inject', 'mcp', 'gate', 'audit'], status: 'active', version: '0.4.0-rc.2' }],
  })
}

test('从已有 hub 执行安装：标准命令装插件、只补缺失种子、写回执', async () => {
  const { env, dshHome, localBin } = makeEnv()
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'core', room: 'core', content: '# existing core' }] })
  const runnerCalls = []
  const runCommand = (command, args, options) => {
    runnerCalls.push({ command, args, options })
    return { ok: true, status: 0, stdout: '', stderr: '' }
  }
  const out = sink()
  const result = await runInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: '/usr/bin/true',
    uvCli: '/usr/bin/true',
    brewCli: null,
    yes: true,
    stdout: out,
    runCommand,
    runDoctor: makeDoctorStub(),
    now: new Date(2026, 0, 1, 0, 0, 0),
  })

  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(runnerCalls.length, 1)
  assert.deepEqual(runnerCalls[0].args, ['plugin', '--profile', 'desktop', 'add', PACKAGE_DIR])
  assert.equal(runnerCalls[0].options.env.DSH_HOME, dshHome)

  assert.equal(hub.calls.add.length, 8)
  assert.equal(hub.drawers.length, 9)
  assert.equal(hub.drawers[0].metadata.source_file, 'core')
  assert.equal(hub.drawers[0].content_preview, '# existing core')
  assert.ok(hub.calls.add.some((args) => args.source_file === 'hunyi/skills/personal-toolbox'))

  const symlink = path.join(localBin, 'hunyi')
  assert.equal(lstatSync(symlink).isSymbolicLink(), true)
  assert.equal(readlinkSync(symlink), path.join(REPO_ROOT, 'bin', 'hunyi'))

  assert.equal(result.actions.some((action) => action.id === 'plugin'), true)
  assert.equal(result.actions.some((action) => action.id === 'cli-link'), true)
  assert.ok(result.receipt && existsSync(result.receipt))
  const receipt = JSON.parse(readFileSync(result.receipt, 'utf8'))
  assert.equal(receipt.kind, 'install')
  assert.equal(receipt.seeded.length, 8)
  assert.equal(receipt.actions.some((action) => action.id === 'plugin'), true)
  assert.match(out.text, /dsh 插件安装完成/)
  assert.match(out.text, /安装完成/)
  assert.match(out.text, /安装回执/)
})

test('全新机器执行路径：uv 安装 MemPalace、启动 hub、装插件、写入全部 9 个种子', async () => {
  const { env, dshHome, home } = makeEnv()
  const hub = createMockHub({ healthy: false })
  const runnerCalls = []
  const launchctlCalls = []
  const out = sink()

  const runCommand = (command, args, options) => {
    runnerCalls.push({ command, args, options })
    return { ok: true, status: 0, stdout: '', stderr: '' }
  }
  const serviceRunCommand = (command, args) => {
    launchctlCalls.push({ command, args })
    return { ok: true, status: 0, stdout: '', stderr: '' }
  }

  const result = await runInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: null,
    uvCli: '/usr/bin/true',
    brewCli: null,
    findMemPalaceCli: () => '/usr/bin/true',
    serviceDeps: { runCommand: serviceRunCommand, existingHubPlist: null },
    waitForHealth: async () => {
      hub.setHealthy(true)
      return { ok: true, body: 'ok' }
    },
    yes: true,
    stdout: out,
    runCommand,
    runDoctor: makeDoctorStub(),
    now: new Date(2026, 0, 1, 0, 0, 0),
  })

  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.ok(runnerCalls.some((call) => call.args[0] === 'tool' && call.args[1] === 'install'))
  assert.ok(runnerCalls.some((call) => call.args[0] === 'plugin' && call.args[1] === '--profile'))
  assert.equal(hub.calls.add.length, 9)
  assert.equal(hub.drawers.length, 9)
  assert.equal(result.actions.some((action) => action.id === 'mempalace'), true)
  assert.equal(result.actions.some((action) => action.id === 'hub-start'), true)

  if (process.platform === 'darwin') {
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.hunyi.mempalace-hub.plist')
    assert.equal(existsSync(plist), true)
    assert.match(readFileSync(plist, 'utf8'), /RunAtLoad/)
    assert.ok(launchctlCalls.some((call) => call.args[0] === 'bootstrap'))
    assert.ok(result.actions.some((action) => action.id === 'hub-plist'))
  }
})

test('未确认时安装取消，不执行任何命令或写入', async () => {
  const { env, dshHome } = makeEnv()
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'core' }] })
  const runnerCalls = []
  const result = await runInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: '/usr/bin/true',
    uvCli: '/usr/bin/true',
    brewCli: null,
    stdout: sink(),
    confirm: async () => false,
    runCommand: (command, args) => {
      runnerCalls.push({ command, args })
      return { ok: true, status: 0, stdout: '', stderr: '' }
    },
    runDoctor: makeDoctorStub(),
  })
  assert.equal(result.cancelled, true)
  assert.equal(result.code, 1)
  assert.equal(runnerCalls.length, 0)
  assert.equal(hub.calls.add.length, 0)
  assert.equal(existsSync(path.join(env.HOME, '.local', 'bin', 'hunyi')), false)
})

test('--dry-run 只显示计划，不执行', async () => {
  const { env, dshHome } = makeEnv()
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'core' }] })
  let runnerCalls = 0
  const result = await runInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: '/usr/bin/true',
    uvCli: '/usr/bin/true',
    brewCli: null,
    yes: true,
    dryRun: true,
    stdout: sink(),
    runCommand: () => {
      runnerCalls += 1
      return { ok: true, status: 0, stdout: '', stderr: '' }
    },
    runDoctor: makeDoctorStub(),
  })
  assert.equal(result.code, 0)
  assert.equal(result.dryRun, true)
  assert.equal(runnerCalls, 0)
  assert.equal(hub.calls.add.length, 0)
})

test('全新机器（无 MemPalace、hub 离线）的安装计划覆盖自动安装与启动', async () => {
  const { env, dshHome } = makeEnv()
  const downHub = createMockHub({ healthy: false })
  const plan = await preflightInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: downHub.fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: null,
    uvCli: '/usr/bin/true',
    brewCli: null,
    writerInspection: { available: true, hubCount: 1, stdioCount: 0, ok: true },
  })
  assert.equal(plan.needsMempalaceInstall, true)
  assert.equal(plan.needsHubStart, true)
  assert.equal(plan.errors.length, 0)
  const ids = plan.steps.map((step) => step.id)
  assert.ok(ids.includes('mempalace'))
  assert.ok(ids.includes('hub'))
  assert.ok(ids.includes('plugin'))
  assert.ok(ids.includes('seed'))
  assert.ok(ids.includes('doctor'))
  const text = formatInstallPlan(plan)
  assert.match(text, /uv tool install/)
  assert.match(text, /MemPalace hub/)
  assert.match(text, /plugin --profile desktop add/)

  let runnerCalls = 0
  const dry = await runInstall({
    ...plan,
    env,
    dshHome,
    stdout: sink(),
    dryRun: true,
    yes: true,
    runCommand: () => {
      runnerCalls += 1
      return { ok: true, status: 0, stdout: '', stderr: '' }
    },
    runDoctor: makeDoctorStub(),
  })
  assert.equal(dry.code, 0)
  assert.equal(runnerCalls, 0)
})

test('缺少 uv 和 Homebrew 时前置检查失败并给出提示', async () => {
  const { env, dshHome } = makeEnv()
  const downHub = createMockHub({ healthy: false })
  const plan = await preflightInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: downHub.fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: null,
    uvCli: null,
    brewCli: null,
    writerInspection: { available: true, hubCount: 1, stdioCount: 0, ok: true },
  })
  assert.ok(plan.errors.some((message) => /MemPalace/.test(message) && /uv|Homebrew/.test(message)))
})

test('preflightInstall 检测到多个写者时写入前置错误', async () => {
  const { env, dshHome } = makeEnv()
  const plan = await preflightInstall({
    env,
    dshHome,
    packageDir: PACKAGE_DIR,
    profile: 'desktop',
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: createMockHub({ healthy: false }).fetchImpl,
    dshCli: '/usr/bin/true',
    dshVersion: '0.4.0-rc.2',
    mempalaceCli: '/usr/bin/true',
    uvCli: '/usr/bin/true',
    brewCli: null,
    writerInspection: { available: true, hubCount: 0, stdioCount: 1, ok: false },
  })
  assert.ok(plan.errors.some((message) => /检测到多个 MemPalace 写者/.test(message)))
})

test('LaunchAgent plist 生成包含单写者 serve、日志与转义', () => {
  const plist = buildLaunchAgentPlist({
    label: 'com.test.hunyi-hub',
    mempalaceCli: '/opt/local/bin/mempalace',
    host: '127.0.0.1',
    port: 8765,
    env: { HOME: '/tmp/home&x' },
  })
  assert.match(plist, /<string>com\.test\.hunyi-hub<\/string>/)
  assert.match(plist, /<string>\/opt\/local\/bin\/mempalace<\/string>/)
  assert.match(plist, /<string>serve<\/string>/)
  assert.match(plist, /<string>127\.0\.0\.1<\/string>/)
  assert.match(plist, /<string>8765<\/string>/)
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(plist, /MEMPALACE_MCP_IDLE_HOURS/)
  assert.match(plist, /hub\.err\.log/)
  assert.match(plist, /home&amp;x/)
})

test('install 只接受本机 loopback hub 地址', () => {
  assert.deepEqual(parseLocalHubUrl('http://localhost:8765'), {
    host: '127.0.0.1',
    port: 8765,
    base: 'http://localhost:8765',
  })
  assert.equal(parseLocalHubUrl('http://127.0.0.1:9000').port, 9000)
  assert.throws(() => parseLocalHubUrl('http://example.com:8765'), /只支持本机 loopback/)
  assert.throws(() => parseLocalHubUrl('not-a-url'), /hub 地址无效/)
})
