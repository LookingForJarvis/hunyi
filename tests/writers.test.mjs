import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatWriterInspection,
  inspectMemPalaceWriters,
  parseMemPalaceWriterProcesses,
} from '../dsh-hunyi/src/writers.js'

const HUB = '  101 /opt/mempalace/bin/mempalace serve --host 127.0.0.1 --port 8765'
const HUB2 = '  102 /opt/mempalace/bin/mempalace serve --host 127.0.0.1 --port 8765'
const STDIO = '  103 node /opt/mempalace-mcp/index.js'

test('单写者进程解析：1 个 hub 正常，2 个 hub 或 stdio 写者判冲突', () => {
  const one = parseMemPalaceWriterProcesses(`${HUB}\n  200 /usr/bin/vim notes.md`)
  assert.equal(one.hubCount, 1)
  assert.equal(one.stdioCount, 0)
  assert.equal(one.ok, true)

  const two = parseMemPalaceWriterProcesses(`${HUB}\n${HUB2}`)
  assert.equal(two.hubCount, 2)
  assert.equal(two.ok, false)

  const stdio = parseMemPalaceWriterProcesses(`${HUB}\n${STDIO}`)
  assert.equal(stdio.hubCount, 1)
  assert.equal(stdio.stdioCount, 1)
  assert.equal(stdio.ok, false)

  const shellFalsePositive = parseMemPalaceWriterProcesses(
    '  300 bash -c "tail -f /tmp/mempalace serve.log"\n  301 grep mempalace serve',
  )
  assert.equal(shellFalsePositive.hubCount, 0)
  assert.equal(shellFalsePositive.stdioCount, 0)
  assert.equal(shellFalsePositive.ok, true)

  const moduleHub = parseMemPalaceWriterProcesses('  302 /usr/bin/python3.12 -m mempalace serve --port 8765')
  assert.equal(moduleHub.hubCount, 1)

  const pythonHttpHub = parseMemPalaceWriterProcesses(
    "  303 /opt/homebrew/bin/python -c \"import runpy; runpy.run_module('mempalace.mcp_server', run_name='__main__')\" --transport http --host 127.0.0.1 --port 8765",
  )
  assert.equal(pythonHttpHub.hubCount, 1)
  assert.equal(pythonHttpHub.stdioCount, 0)
  assert.equal(pythonHttpHub.ok, true)

  const pythonStdio = parseMemPalaceWriterProcesses(
    "  304 /opt/homebrew/bin/python -c \"import runpy; runpy.run_module('mempalace.mcp_server', run_name='__main__')\"",
  )
  assert.equal(pythonStdio.stdioCount, 1)
  assert.equal(pythonStdio.ok, false)
})

test('inspectMemPalaceWriters 支持注入 ps 输出与不可用平台', () => {
  const injected = inspectMemPalaceWriters({ psOutput: `${HUB}\n${STDIO}\n` })
  assert.equal(injected.available, true)
  assert.equal(injected.ok, false)
  assert.match(formatWriterInspection(injected), /多写者风险/)
  const win = inspectMemPalaceWriters({ platform: 'win32' })
  assert.equal(win.available, false)
  assert.match(formatWriterInspection(win), /无法读取本机进程列表/)
})
