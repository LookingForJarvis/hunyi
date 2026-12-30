/**
 * 交互确认：默认从 stdin 读取一次 y/N；非 TTY 且没有输入时按取消处理（fail closed）。
 */
import { createInterface } from 'node:readline/promises'

export async function confirmAction(question, options = {}) {
  const input = options.input || process.stdin
  const output = options.output || process.stdout
  const rl = createInterface({ input, output })
  try {
    const answer = await rl.question(question)
    return /^(?:y|yes|是|确认)$/i.test(answer.trim())
  } catch {
    return false
  } finally {
    rl.close()
  }
}
