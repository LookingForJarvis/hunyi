/**
 * 交互确认：默认从 stdin 读取一次 y/N；同一输入流复用缓冲，避免多行管道输入在多次确认间丢失。
 * 非 TTY 且没有输入时按取消处理（fail closed）。
 * 提供 closeConfirmReaders()，CLI 结束时关闭 readline 释放 stdin，避免进程挂起。
 */
import { createInterface } from 'node:readline'

const readers = new Map()

function getReader(input, output) {
  const existing = readers.get(input)
  if (existing) return existing
  const rl = createInterface({ input, output })
  const buffer = []
  const waiters = []
  let closed = false
  rl.on('line', (line) => {
    if (waiters.length > 0) {
      const resolve = waiters.shift()
      resolve(line)
    } else {
      buffer.push(line)
    }
  })
  rl.on('close', () => {
    closed = true
    while (waiters.length > 0) {
      const resolve = waiters.shift()
      resolve(null)
    }
  })
  const state = {
    get closed() {
      return closed
    },
    close() {
      if (closed) return
      closed = true
      try {
        rl.close()
      } catch {
        // ignore close failure
      } finally {
        while (waiters.length > 0) {
          const resolve = waiters.shift()
          resolve(null)
        }
      }
    },
    async nextLine() {
      if (buffer.length > 0) return buffer.shift()
      if (closed) return null
      return await new Promise((resolve) => waiters.push(resolve))
    },
  }
  readers.set(input, state)
  return state
}

export function closeConfirmReaders() {
  for (const [input, state] of [...readers.entries()]) {
    state.close()
    readers.delete(input)
  }
}

export async function confirmAction(question, options = {}) {
  const input = options.input || process.stdin
  const output = options.output || process.stdout
  try {
    const reader = getReader(input, output)
    output.write(question)
    const answer = await reader.nextLine()
    if (answer === null || answer === undefined) return false
    return /^(?:y|yes|是|确认)$/i.test(answer.trim())
  } catch {
    return false
  }
}
