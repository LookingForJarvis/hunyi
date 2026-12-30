import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  applyManagedBlock,
  BEGIN_MARKER,
  checkOpenCodeMcp,
  END_MARKER,
  inspectManagedBlock,
  inspectOpenCodeAdapter,
  opencodePaths,
  parseJsonc,
  removeManagedBlock,
  renderManagedBlock,
  runSetupOpenCode,
} from '../dsh-hunyi/src/adapters.js'
import { POINTER_TEXT } from '../dsh-hunyi/src/config.js'
import { sink } from './helpers/mock-hub.mjs'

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

test('inspectOpenCodeAdapter 覆盖未安装、已就绪、漂移与标记异常', () => {
  const { env, dshHome, paths } = makeEnv()
  const absent = inspectOpenCodeAdapter({ env })
  assert.equal(absent.status, 'not-managed')
  assert.equal(absent.check.status, 'warn')

  mkdirSync(paths.dir, { recursive: true })
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))
  writeFileSync(paths.agents, '# OpenCode rules\n')
  const installed = applyManagedBlock(readFileSync(paths.agents, 'utf8'))
  writeFileSync(paths.agents, installed.content)

  const active = inspectOpenCodeAdapter({ env, dshHome })
  assert.equal(active.status, 'active')
  assert.equal(active.check.status, 'ok')

  writeFileSync(
    paths.agents,
    installed.content.replace('规则与状态以 MemPalace', '旧版规则与状态以 MemPalace'),
  )
  const drifted = inspectOpenCodeAdapter({ env, dshHome })
  assert.equal(drifted.status, 'drifted')
  assert.equal(drifted.check.status, 'warn')

  writeFileSync(paths.agents, `${BEGIN_MARKER}\nbroken\n`)
  const malformed = inspectOpenCodeAdapter({ env, dshHome })
  assert.equal(malformed.status, 'malformed')
  assert.equal(malformed.check.status, 'fail')
})

test('runSetupOpenCode 预览、确认、备份、写入、读回、移除与幂等', async () => {
  const { env, dshHome, paths } = makeEnv()
  mkdirSync(paths.dir, { recursive: true })
  const original = '# My OpenCode rules\n\n- do not lose me\n'
  writeFileSync(paths.agents, original)
  writeOpencodeConfig(paths, JSON.stringify({
    mcp: { servers: { mempalace: { type: 'remote', url: 'http://127.0.0.1:8765/mcp' } } },
  }))

  const out = sink()
  const dry = await runSetupOpenCode({ env, dshHome, stdout: out, dryRun: true, now: new Date(2026, 0, 1) })
  assert.equal(dry.code, 0)
  assert.equal(dry.changed, false)
  assert.equal(readFileSync(paths.agents, 'utf8'), original)
  assert.match(out.text, /\[dry-run\]/)

  const declined = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    confirm: async () => false,
  })
  assert.equal(declined.cancelled, true)
  assert.equal(readFileSync(paths.agents, 'utf8'), original)

  const applied = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    yes: true,
    now: new Date(2026, 0, 1),
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.action, 'append')
  assert.equal(applied.changed, true)
  assert.ok(applied.backup && existsSync(applied.backup))
  assert.ok(applied.receipt && existsSync(applied.receipt))
  const after = readFileSync(paths.agents, 'utf8')
  assert.ok(after.startsWith(original))
  const block = inspectManagedBlock(after)
  assert.equal(block.status, 'valid')
  assert.equal(block.inner, POINTER_TEXT)
  assert.equal(block.inner.split('\n').length, 4)
  const receipt = JSON.parse(readFileSync(applied.receipt, 'utf8'))
  assert.equal(receipt.pointerLines, 4)
  assert.equal(receipt.mcpConfigured, true)

  const idempotent = await runSetupOpenCode({
    env,
    dshHome,
    stdout: sink(),
    yes: true,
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
  assert.equal(readFileSync(paths.agents, 'utf8'), original)
})

test('renderManagedBlock 指针不超过 5 行', () => {
  const block = renderManagedBlock()
  const inner = block.split('\n').slice(1, -1)
  assert.equal(inner.length, 4)
  assert.ok(inner.length <= 5)
})
