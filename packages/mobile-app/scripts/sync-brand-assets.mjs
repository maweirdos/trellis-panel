/**
 * Synchronizes Crux brand icons and launch screens from the canonical
 * `resources/brand/` source into the Capacitor iOS and Android projects.
 *
 * Uses only Node.js built-ins (`node:zlib`) so it runs identically on Windows,
 * macOS, and Linux without extra native dependencies.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pkgDir, '../..')
const brandDir = join(repoRoot, 'resources', 'brand')

const TILE_BG = [0x1a, 0x1c, 0x1f] // Matches scripts/brand-asset-source.mjs (#1a1c1f)
const SPLASH_BG = [0x12, 0x12, 0x12] // Matches --my-bg-shell dark (#121212)

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[i] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function decodeRgbaPng(filePath) {
  const buf = readFileSync(filePath)
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error(`Invalid PNG signature: ${filePath}`)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatParts = []
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format (${bitDepth}-bit, colorType=${colorType}) in ${filePath}`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idatParts))
  const recon = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]
    const outRow = y * stride
    const prevRow = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x]
      const a = x >= bpp ? recon[outRow + x - bpp] : 0
      const b = y > 0 ? recon[prevRow + x] : 0
      const c = (x >= bpp && y > 0) ? recon[prevRow + x - bpp] : 0
      let decoded = val
      if (filter === 1) decoded = (val + a) & 0xff
      else if (filter === 2) decoded = (val + b) & 0xff
      else if (filter === 3) decoded = (val + ((a + b) >> 1)) & 0xff
      else if (filter === 4) decoded = (val + paeth(a, b, c)) & 0xff
      recon[outRow + x] = decoded
    }
  }
  if (colorType === 6) return { width, height, data: recon }
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i]
    rgba[j + 1] = recon[i + 1]
    rgba[j + 2] = recon[i + 2]
    rgba[j + 3] = 255
  }
  return { width, height, data: rgba }
}

function encodePng(width, height, pixels, channels = 4) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = channels === 4 ? 6 : 2
  const stride = width * channels
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1)
    raw[rowOff] = 0 // Filter: None
    pixels.copy(raw, rowOff + 1, y * stride, (y + 1) * stride)
  }
  const compressed = deflateSync(raw, { level: 9 })
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function resizeRgba(src, targetW, targetH) {
  const out = Buffer.alloc(targetW * targetH * 4)
  const scaleX = src.width / targetW
  const scaleY = src.height / targetH
  for (let ty = 0; ty < targetH; ty++) {
    const y0 = ty * scaleY
    const y1 = (ty + 1) * scaleY
    const iy0 = Math.floor(y0)
    const iy1 = Math.min(src.height - 1, Math.ceil(y1) - 1)
    for (let tx = 0; tx < targetW; tx++) {
      const x0 = tx * scaleX
      const x1 = (tx + 1) * scaleX
      const ix0 = Math.floor(x0)
      const ix1 = Math.min(src.width - 1, Math.ceil(x1) - 1)
      let r = 0, g = 0, b = 0, a = 0, weightSum = 0
      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0)
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0)
          const w = wx * wy
          const idx = (sy * src.width + sx) * 4
          const alpha = src.data[idx + 3] / 255
          r += src.data[idx] * alpha * w
          g += src.data[idx + 1] * alpha * w
          b += src.data[idx + 2] * alpha * w
          a += alpha * w
          weightSum += w
        }
      }
      const outIdx = (ty * targetW + tx) * 4
      const outA = weightSum > 0 ? a / weightSum : 0
      if (outA > 1e-6) {
        out[outIdx] = Math.min(255, Math.round(r / a))
        out[outIdx + 1] = Math.min(255, Math.round(g / a))
        out[outIdx + 2] = Math.min(255, Math.round(b / a))
        out[outIdx + 3] = Math.min(255, Math.round(outA * 255))
      }
    }
  }
  return { width: targetW, height: targetH, data: out }
}

function flattenRgb(rgbaImg, bg) {
  const rgb = Buffer.alloc(rgbaImg.width * rgbaImg.height * 3)
  for (let i = 0, j = 0; i < rgbaImg.data.length; i += 4, j += 3) {
    const a = rgbaImg.data[i + 3] / 255
    const inv = 1 - a
    rgb[j] = Math.round(rgbaImg.data[i] * a + bg[0] * inv)
    rgb[j + 1] = Math.round(rgbaImg.data[i + 1] * a + bg[1] * inv)
    rgb[j + 2] = Math.round(rgbaImg.data[i + 2] * a + bg[2] * inv)
  }
  return rgb
}

function makeRoundIcon(rgbaImg, bg) {
  const size = rgbaImg.width
  const out = Buffer.alloc(size * size * 4)
  const center = (size - 1) / 2
  const radius = size / 2 - 0.5
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - center, y - center)
      const mask = Math.max(0, Math.min(1, radius - dist + 0.5))
      if (mask <= 0) continue
      const idx = (y * size + x) * 4
      const a = rgbaImg.data[idx + 3] / 255
      const inv = 1 - a
      out[idx] = Math.round(rgbaImg.data[idx] * a + bg[0] * inv)
      out[idx + 1] = Math.round(rgbaImg.data[idx + 1] * a + bg[1] * inv)
      out[idx + 2] = Math.round(rgbaImg.data[idx + 2] * a + bg[2] * inv)
      out[idx + 3] = Math.round(mask * 255)
    }
  }
  return { width: size, height: size, data: out }
}

function makeAdaptiveForegroundPng(srcTile, canvasSize) {
  // Adaptive icon safe zone is ~66/108 of the foreground canvas.
  const markSize = Math.round(canvasSize * 0.62)
  const scaled = resizeRgba(srcTile, markSize, markSize)
  const out = Buffer.alloc(canvasSize * canvasSize * 4)
  const pad = Math.floor((canvasSize - markSize) / 2)
  for (let y = 0; y < markSize; y++) {
    for (let x = 0; x < markSize; x++) {
      const srcIdx = (y * markSize + x) * 4
      const dstIdx = ((y + pad) * canvasSize + (x + pad)) * 4
      // Keep only the bright Crux mark pixels (transparent background so adaptive background color shines through).
      const lum = (scaled.data[srcIdx] + scaled.data[srcIdx + 1] + scaled.data[srcIdx + 2]) / 3
      const srcA = scaled.data[srcIdx + 3] / 255
      const markAlpha = Math.max(0, Math.min(1, (lum - 36) / 200)) * srcA
      if (markAlpha > 0.01) {
        out[dstIdx] = 255
        out[dstIdx + 1] = 255
        out[dstIdx + 2] = 255
        out[dstIdx + 3] = Math.round(markAlpha * 255)
      }
    }
  }
  return { width: canvasSize, height: canvasSize, data: out }
}

function makeSplashRgb(srcTile, width, height) {
  const rgb = Buffer.alloc(width * height * 3)
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = SPLASH_BG[0]
    rgb[i + 1] = SPLASH_BG[1]
    rgb[i + 2] = SPLASH_BG[2]
  }
  const iconSize = Math.max(72, Math.min(288, Math.round(Math.min(width, height) * 0.2)))
  const icon = resizeRgba(srcTile, iconSize, iconSize)
  const ox = Math.floor((width - iconSize) / 2)
  const oy = Math.floor((height - iconSize) / 2)
  for (let y = 0; y < iconSize; y++) {
    for (let x = 0; x < iconSize; x++) {
      const srcIdx = (y * iconSize + x) * 4
      const a = icon.data[srcIdx + 3] / 255
      if (a <= 0) continue
      const dstIdx = ((oy + y) * width + (ox + x)) * 3
      const inv = 1 - a
      rgb[dstIdx] = Math.round(icon.data[srcIdx] * a + SPLASH_BG[0] * inv)
      rgb[dstIdx + 1] = Math.round(icon.data[srcIdx + 1] * a + SPLASH_BG[1] * inv)
      rgb[dstIdx + 2] = Math.round(icon.data[srcIdx + 2] * a + SPLASH_BG[2] * inv)
    }
  }
  return encodePng(width, height, rgb, 3)
}

function roundedRectPath(x, y, w, h, r) {
  const n = (v) => Number(v.toFixed(3))
  const x2 = x + w
  const y2 = y + h
  return `M${n(x + r)},${n(y)}H${n(x2 - r)}A${n(r)},${n(r)} 0 0 1 ${n(x2)},${n(y + r)}V${n(y2 - r)}A${n(r)},${n(r)} 0 0 1 ${n(x2 - r)},${n(y2)}H${n(x + r)}A${n(r)},${n(r)} 0 0 1 ${n(x)},${n(y2 - r)}V${n(y + r)}A${n(r)},${n(r)} 0 0 1 ${n(x + r)},${n(y)}Z`
}

function buildAndroidAdaptiveVector(geometry) {
  // Fit the 112x112 canonical brand geometry into a 66dp safe square centered in 108dp viewport.
  const viewport = 108
  const targetBox = 66
  const scale = targetBox / geometry.viewBox[2]
  const offset = (viewport - targetBox) / 2
  const rectSize = geometry.size * scale
  const radius = geometry.rx * scale
  const paths = geometry.pixels.map((pixel) => {
    const x = offset + (pixel.x - geometry.size / 2) * scale
    const y = offset + (pixel.y - geometry.size / 2) * scale
    return roundedRectPath(x, y, rectSize, rectSize, radius)
  }).join('')
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<vector xmlns:android="http://schemas.android.com/apk/res/android"',
    '    android:width="108dp"',
    '    android:height="108dp"',
    '    android:viewportWidth="108"',
    '    android:viewportHeight="108">',
    '    <path',
    '        android:fillColor="#FFFFFF"',
    `        android:pathData="${paths}" />`,
    '</vector>',
    '',
  ].join('\n')
}

function writeOut(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function main() {
  const icon1024Path = join(brandDir, 'icon-1024.png')
  const geometryPath = join(brandDir, 'geometry.json')
  if (!existsSync(icon1024Path) || !existsSync(geometryPath)) {
    throw new Error(`Missing canonical Crux brand assets in ${brandDir}`)
  }

  const src1024 = decodeRgbaPng(icon1024Path)
  const geometry = JSON.parse(readFileSync(geometryPath, 'utf8'))
  let written = 0

  // 1. iOS AppIcon (opaque 1024x1024 RGB PNG; Apple rejects alpha channels in App Store icons)
  const iosAppIconPath = join(pkgDir, 'ios', 'App', 'App', 'Assets.xcassets', 'AppIcon.appiconset', 'AppIcon-512@2x.png')
  if (existsSync(dirname(iosAppIconPath))) {
    const opaqueIos = encodePng(src1024.width, src1024.height, flattenRgb(src1024, TILE_BG), 3)
    writeOut(iosAppIconPath, opaqueIos)
    written++
  }

  // 2. iOS Launch Splash (clean Crux dark surface + centered tile)
  const iosSplashDir = join(pkgDir, 'ios', 'App', 'App', 'Assets.xcassets', 'Splash.imageset')
  if (existsSync(iosSplashDir)) {
    const iosSplashPng = makeSplashRgb(src1024, 2732, 2732)
    for (const name of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
      writeOut(join(iosSplashDir, name), iosSplashPng)
      written++
    }
  }

  // 3. Android Adaptive Vector Foreground + legacy mipmap PNGs + Splash screens
  const androidRes = join(pkgDir, 'android', 'app', 'src', 'main', 'res')
  if (existsSync(androidRes)) {
    writeOut(join(androidRes, 'drawable-v24', 'ic_launcher_foreground.xml'), buildAndroidAdaptiveVector(geometry))
    written++

    const densities = [
      { name: 'mdpi', icon: 48, fg: 108 },
      { name: 'hdpi', icon: 72, fg: 162 },
      { name: 'xhdpi', icon: 96, fg: 216 },
      { name: 'xxhdpi', icon: 144, fg: 324 },
      { name: 'xxxhdpi', icon: 192, fg: 432 },
    ]
    for (const d of densities) {
      const dir = join(androidRes, `mipmap-${d.name}`)
      const launcher = resizeRgba(src1024, d.icon, d.icon)
      const round = makeRoundIcon(launcher, TILE_BG)
      const fg = makeAdaptiveForegroundPng(src1024, d.fg)
      writeOut(join(dir, 'ic_launcher.png'), encodePng(launcher.width, launcher.height, launcher.data, 4))
      writeOut(join(dir, 'ic_launcher_round.png'), encodePng(round.width, round.height, round.data, 4))
      writeOut(join(dir, 'ic_launcher_foreground.png'), encodePng(fg.width, fg.height, fg.data, 4))
      written += 3
    }

    const androidSplashes = [
      ['drawable/splash.png', 480, 320],
      ['drawable-port-mdpi/splash.png', 320, 480],
      ['drawable-port-hdpi/splash.png', 480, 800],
      ['drawable-port-xhdpi/splash.png', 720, 1280],
      ['drawable-port-xxhdpi/splash.png', 960, 1600],
      ['drawable-port-xxxhdpi/splash.png', 1280, 1920],
      ['drawable-land-mdpi/splash.png', 480, 320],
      ['drawable-land-hdpi/splash.png', 800, 480],
      ['drawable-land-xhdpi/splash.png', 1280, 720],
      ['drawable-land-xxhdpi/splash.png', 1600, 960],
      ['drawable-land-xxxhdpi/splash.png', 1920, 1280],
    ]
    for (const [rel, w, h] of androidSplashes) {
      writeOut(join(androidRes, rel), makeSplashRgb(src1024, w, h))
      written++
    }
  }

  console.log(`[mobile-brand] Synchronized ${written} native Crux icon & launch assets from resources/brand/`)
}

main()
