// Builds brand/icon.ico, the Windows app and installer icon, from brand/icon-512.png.
// Run with `node scripts/build-app-icon.mjs` after the brand artwork changes; the
// .ico is committed, so desktop builds do not need this script or sharp.
//
// Sizes below 256 px are stored as 32-bit BMP images with an AND mask, the classic
// format every Windows and NSIS icon loader reads. The 256 px image is stored as PNG.
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'brand', 'icon-512.png')
const output = path.join(root, 'brand', 'icon.ico')
const SIZES = [16, 24, 32, 48, 64, 128, 256]

async function bmpImage(size) {
  const { data } = await sharp(source).resize(size, size).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0) // header size
  header.writeInt32LE(size, 4) // width
  header.writeInt32LE(size * 2, 8) // height: XOR image plus AND mask
  header.writeUInt16LE(1, 12) // planes
  header.writeUInt16LE(32, 14) // bits per pixel
  const pixels = Buffer.alloc(size * size * 4)
  // BMP rows are bottom-up and BGRA.
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4
      const to = ((size - 1 - y) * size + x) * 4
      pixels[to] = data[from + 2]
      pixels[to + 1] = data[from + 1]
      pixels[to + 2] = data[from]
      pixels[to + 3] = data[from + 3]
    }
  }
  // All-zero AND mask (the alpha channel decides transparency); rows padded to 4 bytes.
  const mask = Buffer.alloc((Math.ceil(size / 32) * 4) * size)
  return Buffer.concat([header, pixels, mask])
}

async function pngImage(size) {
  return sharp(source).resize(size, size).png().toBuffer()
}

const images = await Promise.all(SIZES.map((size) => (size >= 256 ? pngImage(size) : bmpImage(size))))
const dir = Buffer.alloc(6)
dir.writeUInt16LE(0, 0)
dir.writeUInt16LE(1, 2) // type: icon
dir.writeUInt16LE(SIZES.length, 4)
let offset = 6 + 16 * SIZES.length
const entries = SIZES.map((size, i) => {
  const entry = Buffer.alloc(16)
  entry.writeUInt8(size >= 256 ? 0 : size, 0) // 0 means 256
  entry.writeUInt8(size >= 256 ? 0 : size, 1)
  entry.writeUInt16LE(1, 4) // planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32LE(images[i].length, 8)
  entry.writeUInt32LE(offset, 12)
  offset += images[i].length
  return entry
})
writeFileSync(output, Buffer.concat([dir, ...entries, ...images]))
console.log(`Wrote ${path.relative(root, output)} (${SIZES.join(', ')} px)`)
