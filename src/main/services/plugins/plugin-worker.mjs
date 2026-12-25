import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

function validateSections(bytes) {
  let offset = 8
  while (offset < bytes.length) {
    const section = bytes[offset++]
    if (section === 4 || section === 5 || section === 8) throw new Error('denied')
    let size = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[offset++]
      size += (byte & 127) * 2 ** shift
      if (byte < 128) break
    }
    offset += size
  }
}

function format({ module, text, limits }) {
  let code = 'invalid'
  try {
    const bytes = Buffer.from(module, 'base64')
    const compiled = new WebAssembly.Module(bytes)
    code = 'denied'
    validateSections(bytes)
    const imports = WebAssembly.Module.imports(compiled)
    const exports = WebAssembly.Module.exports(compiled)
    if (imports.length !== 1 || imports[0].module !== 'crux' || imports[0].name !== 'memory' || imports[0].kind !== 'memory') return { ok: false, code }
    if (exports.length !== 1 || exports[0].name !== 'format' || exports[0].kind !== 'function') return { ok: false, code }
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
    code = 'invalid'
    const instance = new WebAssembly.Instance(compiled, { crux: { memory } })
    if (instance.exports.format.length !== 2) return { ok: false, code }
    const title = Buffer.from(text.title)
    const body = Buffer.from(text.body)
    const { titleOffset, bodyOffset, outputEnd } = limits
    if (title.length > bodyOffset - titleOffset || body.length > outputEnd - bodyOffset) return { ok: false, code }
    const data = new Uint8Array(memory.buffer)
    data.set(title, titleOffset)
    data.set(body, bodyOffset)
    const activationMs = Math.round(process.uptime() * 1000)
    code = 'trap'
    const result = instance.exports.format(title.length, body.length)
    code = 'output'
    if (!Array.isArray(result) || result.length !== 2) return { ok: false, code }
    const decode = (offset, length, end) => {
      if (!Number.isInteger(length) || length < 0 || length > end - offset) throw new Error('output')
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(offset, offset + length))
    }
    return {
      ok: true, activationMs, peakRssBytes: process.resourceUsage().maxRSS * 1024,
      text: { title: decode(titleOffset, result[0], bodyOffset), body: decode(bodyOffset, result[1], outputEnd) }
    }
  } catch {
    return { ok: false, code }
  }
}

if (isMainThread) {
  process.once('disconnect', () => process.exit(1))
  process.once('message', request => {
    if (request.apiVersion !== 1) process.exit(3)
    const worker = new Worker(process.argv[1], { workerData: request })
    const timeout = setTimeout(() => process.exit(2), request.limits.deadlineMs)
    worker.once('error', () => process.exit(1))
    worker.once('message', reply => {
      clearTimeout(timeout)
      process.send({ apiVersion: 1, reply }, () => process.exit(0))
    })
  })
} else {
  parentPort.postMessage(format(workerData))
}
