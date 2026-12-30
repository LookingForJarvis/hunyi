#!/usr/bin/env node
import { runCli } from '../src/cli.js'
import { closeConfirmReaders } from '../src/confirm.js'

let code = 1
try {
  code = await runCli(process.argv.slice(2))
} finally {
  closeConfirmReaders()
}
process.exitCode = code
