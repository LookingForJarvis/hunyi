import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { closeConfirmReaders, confirmAction } from '../dsh-hunyi/src/confirm.js'
import { sink } from './helpers/mock-hub.mjs'

const confirmModule = fileURLToPath(new URL('../dsh-hunyi/src/confirm.js', import.meta.url))

test('confirmAction 复用输入缓冲：管道多行 y/N 不丢失后续回答', async () => {
  const input = Readable.from('y\nn\n')
  const output = sink()
  assert.equal(await confirmAction('first? ', { input, output }), true)
  assert.equal(await confirmAction('second? ', { input, output }), false)
  assert.match(output.text, /first\? /)
  assert.match(output.text, /second\? /)
})

test('confirmAction 无输入或 EOF 按取消处理', async () => {
  const input = Readable.from('')
  assert.equal(await confirmAction('confirm? ', { input, output: sink() }), false)
  closeConfirmReaders()
})

test('closeConfirmReaders 关闭挂起的 readline 并让等待中的确认按取消返回', async () => {
  const input = new PassThrough()
  const pending = confirmAction('pending? ', { input, output: sink() })
  closeConfirmReaders()
  assert.equal(await pending, false)
})

test('子进程交互确认完成后调用 closeConfirmReaders 能正常退出（不挂起）', () => {
  const script = [
    `import { confirmAction, closeConfirmReaders } from ${JSON.stringify(confirmModule)}`,
    "import { PassThrough } from 'node:stream'",
    'const input = new PassThrough()',
    "setTimeout(() => input.write('y\\n'), 10)",
    "const ok = await confirmAction('ok? ', { input, output: { write() { return true } } })",
    'closeConfirmReaders()',
    "process.stdout.write(String(ok))",
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'true')
})
