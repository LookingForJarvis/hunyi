import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  HUNYI_EXAMPLES_TEXT,
  HUNYI_HELP_TEXT,
  HUNYI_SKILL_CONTENT,
  HUNYI_SKILL_DESCRIPTION,
  HUNYI_SKILL_NAME,
} from '../dsh-hunyi/src/help.js'
import { POINTER_TEXT } from '../dsh-hunyi/src/config.js'
import { applyHunyiPlugin } from '../dsh-hunyi/src/plugin.js'

function createHelpContext() {
  const skills = []
  const commands = []
  const logs = { info: [], warn: [], error: [] }
  const ctx = {
    systemPrompt: { section: () => () => {} },
    on: () => () => {},
    logger: {
      info: (m) => logs.info.push(m),
      warn: (m) => logs.warn.push(m),
      error: (m) => logs.error.push(m),
    },
    inject(names, callback) {
      const scope = {
        effect(fn) {
          return fn()
        },
        skills: {
          register(skill) {
            skills.push(skill)
            return () => {}
          },
        },
        commands: {
          register(command) {
            commands.push(command)
            return () => {}
          },
        },
      }
      callback(scope)
    },
  }
  return { ctx, skills, commands, logs }
}

test('dsh 插件注册 hunyi 内嵌 skill 与 /hunyi 命令，帮助无需再查 MemPalace 或 CLI', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-help-'))
  const { ctx, skills, commands } = createHelpContext()
  const service = applyHunyiPlugin(
    ctx,
    { gate: { enabled: false }, audit: { enabled: false } },
    { dshHome: temp, env: {} },
  )
  assert.ok(service)

  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, HUNYI_SKILL_NAME)
  assert.equal(skills[0].description, HUNYI_SKILL_DESCRIPTION)
  assert.equal(skills[0].source, 'dsh-hunyi')
  assert.equal(skills[0].content, HUNYI_SKILL_CONTENT)
  assert.ok(skills[0].content.includes(HUNYI_HELP_TEXT))
  assert.match(skills[0].content, /不要执行 hunyi CLI，不要为帮助检索 MemPalace/)
  assert.match(skills[0].content, /personal-toolbox/)

  assert.equal(commands.length, 1)
  const command = commands[0]
  assert.equal(command.name, 'hunyi')
  assert.match(command.description, /浑仪/)
  assert.deepEqual(command.handler({ rawInput: '' }), { kind: 'success', text: HUNYI_HELP_TEXT })
  assert.deepEqual(command.handler({ rawInput: '帮助' }), { kind: 'success', text: HUNYI_HELP_TEXT })
  assert.deepEqual(command.handler({ rawInput: 'help' }), { kind: 'success', text: HUNYI_HELP_TEXT })
  assert.deepEqual(command.handler({ rawInput: 'examples' }), { kind: 'success', text: HUNYI_EXAMPLES_TEXT })
  assert.deepEqual(command.handler({ rawInput: ' 示例 ' }), { kind: 'success', text: HUNYI_EXAMPLES_TEXT })
  const unknown = command.handler({ rawInput: '未知参数' })
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /用法：\/hunyi/)

  assert.match(POINTER_TEXT, /浑仪帮助：加载 `hunyi` skill 直接回答/)
  assert.match(POINTER_TEXT, /不可用时读 `hunyi\/core`/)
})

test('缺少 skills/commands 服务或注册抛错时不阻止插件加载', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-help-safe-'))
  const { ctx, logs } = createHelpContext()
  ctx.inject = () => {
    throw new Error('service unavailable')
  }
  const service = applyHunyiPlugin(
    ctx,
    { gate: { enabled: false }, audit: { enabled: false } },
    { dshHome: temp, env: {} },
  )
  assert.ok(service)
  assert.ok(logs.warn.some((line) => line.includes('注册内嵌 skill 失败')))
  assert.ok(logs.warn.some((line) => line.includes('注册 /hunyi 命令失败')))

  const noInject = {
    systemPrompt: { section: () => () => {} },
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
  }
  assert.ok(
    applyHunyiPlugin(
      noInject,
      { gate: { enabled: false }, audit: { enabled: false } },
      { dshHome: temp, env: {} },
    ),
  )
})
