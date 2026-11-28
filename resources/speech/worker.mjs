import { TranscribeModel, getAvailableBackends } from 'transcribe-cpp'

const RATE = 16_000
const MAX_SAMPLES = RATE * 300
const MAX_PCM_BYTES = MAX_SAMPLES * Float32Array.BYTES_PER_ELEMENT
const MAX_META_BYTES = 256 * 1024
const REPLY_PREFIX = '__CRUX_SPEECH__:'

function emitReply(payload) {
  process.stdout.write(`\n${REPLY_PREFIX}${JSON.stringify(payload)}\n`)
}

function createSpeechAudio(config) {
  const rate = RATE
  const frame = config.frameSamples
  const prefill = Math.ceil((450 * rate) / 1000 / frame)
  const onset = Math.ceil((60 * rate) / 1000 / frame)
  const tail = Math.ceil(((config.nativeStreaming ? 1650 : 450) * rate) / 1000 / frame)
  const eligible = !config.nativeStreaming && !config.longForm
  const maximum = Math.min(
    40 * rate,
    config.maxAudioMs > 0 ? Math.max(1, Math.floor((config.maxAudioMs * rate) / 2000)) : 40 * rate,
  )
  const minimum = Math.min(5 * rate, Math.floor(maximum / 4))
  const target = Math.min(30 * rate, maximum * 0.75)
  const blocks = []
  const probs = []
  const keep = []
  let length = 0
  let start = 0
  let inSpeech = false
  let onsetCount = 0
  let hangover = 0

  const raw = (from, to) => {
    const output = new Float32Array(to - from)
    for (const block of blocks) {
      const left = Math.max(from, block.start)
      const right = Math.min(to, block.start + block.pcm.length)
      if (left < right) {
        output.set(block.pcm.subarray(left - block.start, right - block.start), left - from)
      }
    }
    return output
  }

  const read = (from, to) => {
    const pcm = raw(from, to)
    if (!config.filterSilence) return pcm
    let count = 0
    for (let at = from; at < to;) {
      const end = Math.min(to, (Math.floor(at / frame) + 1) * frame)
      if (keep[Math.floor(at / frame)]) {
        pcm.copyWithin(count, at - from, end - from)
        count += end - at
      }
      at = end
    }
    return pcm.subarray(0, count)
  }

  const pauses = (samples, final) => {
    const segments = []
    let speechStart
    let silenceStart
    for (let i = 0; i < probs.length; i++) {
      const at = i * frame
      if (probs[i] >= 0.5) {
        silenceStart = undefined
        speechStart ??= at
      } else if (probs[i] < 0.35 && speechStart !== undefined) {
        silenceStart ??= at
        if (at - silenceStart >= 0.1 * rate) {
          if (silenceStart - speechStart > 0.25 * rate) {
            segments.push({ start: speechStart, end: silenceStart })
          }
          speechStart = silenceStart = undefined
        }
      }
    }
    if (speechStart !== undefined && samples - speechStart > 0.25 * rate) {
      segments.push({ start: speechStart, end: samples })
    }
    const candidates = []
    let end = 0
    for (const segment of segments) {
      if (segment.start > end) {
        candidates.push({
          cut: Math.floor((end + segment.start) / 2),
          gap: (segment.start - end) / rate,
        })
      }
      end = segment.end
    }
    if (final && samples > end) {
      candidates.push({ cut: Math.floor((end + samples) / 2), gap: (samples - end) / rate })
    }
    return candidates
  }

  return {
    append(pcm) {
      blocks.push({ start: length, pcm })
      length += pcm.length
    },
    score(firstFrame, scores) {
      if (firstFrame !== probs.length || scores.some((p) => !Number.isFinite(p) || p < 0 || p > 1)) {
        throw new Error('Invalid Silero frame sequence.')
      }
      for (const probability of scores) {
        const i = probs.length
        probs.push(probability)
        keep.push(false)
        const voiced = probability > 0.3
        if (!inSpeech && voiced) {
          if (++onsetCount >= onset) {
            inSpeech = true
            hangover = tail
            onsetCount = 0
            for (let j = Math.max(0, i - prefill); j <= i; j++) keep[j] = true
          }
        } else if (inSpeech && voiced) {
          hangover = tail
          keep[i] = true
        } else if (inSpeech && hangover > 0) {
          hangover--
          keep[i] = true
        } else {
          inSpeech = false
          onsetCount = 0
        }
      }
    },
    audio: () => raw(0, length),
    samples: () => length,
    take(final = false) {
      const samples = Math.min(length, probs.length * frame)
      if (final && onsetCount > 0) {
        for (let i = Math.max(0, probs.length - 1 - prefill); i < probs.length; i++) keep[i] = true
      }
      const chunks = []
      const lookahead = Math.max(minimum, (prefill + onset) * frame)
      if (eligible && samples - start > maximum + (final ? 0 : lookahead)) {
        const candidates = pauses(samples, final)
        while (samples - start > maximum + (final ? 0 : lookahead)) {
          let best
          let fallback
          for (const candidate of candidates) {
            const position = candidate.cut - start
            if (position < minimum || position > maximum) continue
            const offTarget = (position - target) / rate
            const score = Math.min(candidate.gap, 1) - Math.abs(offTarget) * (offTarget > 0 ? 0.1 : 0.05)
            if (!fallback || score > fallback.score) fallback = { cut: candidate.cut, score }
            if (samples - candidate.cut >= minimum && (!best || score > best.score)) {
              best = { cut: candidate.cut, score }
            }
          }
          const hard = start + (samples - start < maximum + minimum ? Math.floor((samples - start) / 2) : maximum)
          const cut = (best ?? fallback)?.cut ?? hard
          const chunk = read(start, cut)
          if (chunk.length) chunks.push(chunk)
          start = cut
        }
      }
      if (final && samples > start) {
        const chunk = read(start, samples)
        if (chunk.length) chunks.push(chunk)
        start = samples
      }
      return chunks
    },
  }
}

async function transcribeChunk(model, pcm, options) {
  try {
    return (await model.transcribe(pcm, options)).text.trim()
  } catch (error) {
    if (!['OutputTruncated', 'InputTooLong'].includes(error?.constructor?.name) || pcm.length <= 4_000) throw error
    const middle = Math.floor(pcm.length / 2)
    const first = await transcribeChunk(model, pcm.subarray(0, middle), options)
    const rest = await transcribeChunk(model, pcm.subarray(middle), options)
    return [first, rest].filter(Boolean).join(' ')
  }
}

function runDiscover() {
  try {
    const devices = getAvailableBackends()
      .filter((device) => device.deviceType === 'gpu' || device.deviceType === 'igpu')
      .map((device) => ({
        id: JSON.stringify([device.kind, device.deviceId ?? device.name]),
        name: device.description || device.name,
      }))
    emitReply({ ok: true, devices })
    process.exitCode = 0
  } catch (error) {
    emitReply({ ok: false, error: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  }
}

async function runPersistentWorker() {
  let model
  let vadModel
  let vad

  const ensureVad = async (vadPath) => {
    if (!vadPath) return false
    try {
      if (!vadModel) {
        vadModel = await TranscribeModel.load(vadPath, { backend: 'cpu' })
        if (vadModel.vadInfo.sampleRate !== RATE || vadModel.vadInfo.frameSamples !== 512) {
          throw new Error('Unsupported Silero model frames.')
        }
        vad = vadModel.createVadSession({ nThreads: 1 })
      }
      await vad.streamReset()
      return true
    } catch {
      vad?.dispose()
      vadModel?.dispose()
      vad = undefined
      vadModel = undefined
      return false
    }
  }

  const handleMessage = async (message, binPayload) => {
    try {
      if (message?.kind === 'load') {
        const acceleration = typeof message.acceleration === 'string' ? message.acceleration : 'auto'
        const device = acceleration.startsWith('gpu:')
          ? getAvailableBackends().find((item) =>
              (item.deviceType === 'gpu' || item.deviceType === 'igpu') &&
              JSON.stringify([item.kind, item.deviceId ?? item.name]) === acceleration.slice(4))
          : undefined
        if (acceleration.startsWith('gpu:') && !device) {
          throw new Error('所选 GPU 设备当前不可用。')
        }
        model = await TranscribeModel.load(message.path, device ? { device } : { backend: acceleration })
        emitReply({
          id: message.id,
          ok: true,
          backend: model.backend,
          languages: model.capabilities.languages,
          supportsStreaming: model.capabilities.supportsStreaming,
          supportsLongForm: model.supports('long_form'),
          supportsTranslation: model.capabilities.supportsTranslate,
          supportsVocabulary: model.supports('vocabulary'),
        })
      } else if (message?.kind === 'transcribe') {
        if (!model) throw new Error('Speech model is not loaded.')
        if (!binPayload || binPayload.byteLength === 0 || binPayload.byteLength > MAX_PCM_BYTES || binPayload.byteLength % 4 !== 0) {
          throw new Error('Invalid PCM length')
        }
        // Copy into an aligned Float32Array view.
        const copy = new Uint8Array(binPayload.byteLength)
        copy.set(binPayload)
        const pcm = new Float32Array(copy.buffer)
        for (let i = 0; i < pcm.length; i++) {
          const sample = pcm[i]
          if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('Invalid PCM')
        }
        const longForm = model.supports('long_form')
        const filterSilence = Boolean(message.filterSilence)
        let useVad = Boolean(message.vadPath) && (filterSilence || !longForm)
        if (useVad) useVad = await ensureVad(message.vadPath)

        const newAudio = (shouldFilter) => createSpeechAudio({
          frameSamples: 512,
          filterSilence: shouldFilter,
          nativeStreaming: false,
          longForm,
          maxAudioMs: model.capabilities.maxAudioMs,
        })

        let audio = newAudio(useVad && filterSilence)
        audio.append(pcm)
        try {
          if (useVad && vad) {
            const fed = await vad.streamFeed(pcm)
            audio.score(fed.firstFrame, fed.probs)
            const flushed = await vad.streamFlush()
            audio.score(flushed.firstFrame, flushed.probs)
          } else {
            const count = Math.ceil(audio.samples() / 512)
            audio.score(0, new Array(count).fill(1))
          }
        } catch {
          useVad = false
          audio = newAudio(false)
          audio.append(pcm)
          const count = Math.ceil(pcm.length / 512)
          audio.score(0, new Array(count).fill(1))
        }

        const texts = []
        const options = message.options && typeof message.options === 'object' ? message.options : { timestamps: 'none' }
        for (const chunk of audio.take(true)) {
          if (!chunk.length) continue
          const text = await transcribeChunk(model, chunk, options)
          if (text) texts.push(text)
        }
        emitReply({ id: message.id, ok: true, text: texts.join(' ').trim() })
      } else if (message?.kind === 'quit') {
        process.exit(0)
      }
    } catch (error) {
      emitReply({
        id: message?.id,
        ok: false,
        error: error instanceof Error ? (error.message || error.stack) : String(error),
      })
    }
  }

  let buffer = Buffer.alloc(0)
  let queue = Promise.resolve()

  const drain = () => {
    while (buffer.length >= 8) {
      const metaLen = buffer.readUInt32LE(0)
      const binLen = buffer.readUInt32LE(4)
      if (metaLen === 0 || metaLen > MAX_META_BYTES || binLen > MAX_PCM_BYTES) {
        process.exit(1)
      }
      const total = 8 + metaLen + binLen
      if (buffer.length < total) break
      const metaBytes = buffer.subarray(8, 8 + metaLen)
      const binBytes = binLen > 0 ? Buffer.from(buffer.subarray(8 + metaLen, total)) : undefined
      buffer = buffer.subarray(total)
      let parsed
      try {
        parsed = JSON.parse(metaBytes.toString('utf8'))
      } catch {
        process.exit(1)
      }
      queue = queue.then(() => handleMessage(parsed, binBytes))
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    drain()
  })
  process.stdin.on('end', () => {
    process.exit(0)
  })
}

if (process.argv[2] === '--discover') {
  runDiscover()
} else {
  await runPersistentWorker()
}
