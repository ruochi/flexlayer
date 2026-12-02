import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { describe, expect, it } from 'vitest'
import { solidBoxGlb } from './glb.js'
import { checkLayer, renderLayer } from './render.js'
import type { RenderOptions } from './types.js'

const dir = mkdtempSync(join(tmpdir(), 'flexlayer-software-mesh-'))
writeFileSync(join(dir, 'box.glb'), solidBoxGlb([0.15, 0.82, 0.35, 1]))

function render(source: string, options: RenderOptions = {}) {
  return renderLayer(source, options)
}

async function pixelAt(png: Buffer, x: number, y: number) {
  const img = await loadImage(png)
  const canvas = createCanvas(img.width, img.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0)
  return ctx.getImageData(x, y, 1, 1).data
}

describe('软件光栅', () => {
  it('shadows、cast-shadow、receive-shadow 可以关掉 ground 上的影子', async () => {
    const scene = (extra: string) => `
      <layer width="240" height="240" background="#ffffff" camera="800" ${extra.includes('shadows') ? extra : ''}>
        <sphere cx="70" cy="70" r="24" z="70" fill="#ff2244" ${extra.includes('cast-shadow') ? extra : ''} />
        <ground x="120" y="180" rotateX="90" shadow-opacity="0.9" shadow-blur="0" ${extra.includes('receive-shadow') ? extra : ''} />
      </layer>`
    const lit = await render(scene(''))
    let darkest = 255
    for (let y = 140; y < 230; y += 4) {
      for (let x = 40; x < 200; x += 4) {
        darkest = Math.min(darkest, (await pixelAt(lit.png, x, y))[0]!)
      }
    }
    expect(darkest).toBeLessThan(180)
    for (const extra of ['shadows="none"', 'cast-shadow="false"', 'receive-shadow="false"']) {
      const { png } = await render(scene(extra))
      let dim = 255
      for (let y = 140; y < 230; y += 4) {
        for (let x = 40; x < 200; x += 4) {
          dim = Math.min(dim, (await pixelAt(png, x, y))[0]!)
        }
      }
      expect(dim, extra).toBeGreaterThan(245)
    }
  })

  it('平面和实体不接影子', async () => {
    const { png } = await render(`
      <layer width="240" height="240" background="#ffffff" camera="800">
        <rect x="10" y="100" width="220" height="120" fill="#ffffff" />
        <sphere cx="70" cy="70" r="24" z="70" fill="#ff2244" />
      </layer>
    `)
    const floor = await pixelAt(png, 112, 130)
    const sphere = await pixelAt(png, 65, 65)
    expect(floor[0]).toBeGreaterThan(245)
    expect(floor[1]).toBeGreaterThan(245)
    expect(floor[2]).toBeGreaterThan(245)
    expect(sphere[0]).toBeGreaterThan(sphere[1] + 30)
    expect(sphere[0]).toBeGreaterThan(140)
  })

  it('长方体正面接住另一只实体的影子', async () => {
    const { png } = await render(`
      <layer width="420" height="360" background="#d9d3c7" camera="800">
        <rect x="150" y="115" width="160" height="150" depth="20" fill="#f4f1ea" />
        <sphere cx="130" cy="110" r="28" z="48" fill="#e23d3d" />
      </layer>
    `)
    const face = await pixelAt(png, 168, 158)
    const open = await pixelAt(png, 280, 115)
    expect([open[0], open[1], open[2]]).toEqual([0xf4, 0xf1, 0xea])
    const luma = (px: Uint8ClampedArray) => px[0]! * 0.3 + px[1]! * 0.59 + px[2]! * 0.11
    expect(luma(open) - luma(face)).toBeGreaterThan(20)
  })

  it('旋转后的网格描边沿斜边有过渡', async () => {
    const { png } = await render(
      `<layer width="240" height="200" background="#000000" camera="800"><rect x="30" y="90" width="180" height="16" depth="2" rotate="24" fill="#ffffff" stroke="#ff0000" stroke-width="3" /></layer>`,
    )
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    const at = (x: number, y: number) => data[(y * img.width + x) * 4] ?? 0
    let hard = 0
    let soft = 0
    for (let y = 20; y < 180; y++) {
      let prev = at(8, y)
      for (let x = 9; x < 230; x++) {
        const v = at(x, y)
        if (prev < 12 && v > 243) hard++
        else if (prev < 12 && v >= 12 && v <= 243) soft++
        prev = v
      }
    }
    expect(soft).toBeGreaterThan(30)
    expect(hard).toBeLessThan(soft)
  })

  it('盒子描可见棱，对角线不画，被自己挡住的棱是虚线', async () => {
    const { png } = await render(`
      <layer width="200" height="200" background="#ffffff" camera="500">
        <rect x="50" y="60" width="100" height="80" depth="70" fill="#c8c8c8" stroke="#000000" stroke-width="4" hidden="#ff00ff" />
      </layer>
    `)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    const at = (x: number, y: number) => {
      const i = (y * img.width + x) * 4
      return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0]
    }
    const face = at(100, 100)
    expect(face[0]).toBeGreaterThan(140)
    expect(face[0]).toBeLessThan(230)
    expect(Math.abs(face[0] - face[1])).toBeLessThan(30)
    expect(Math.abs(face[1] - face[2])).toBeLessThan(30)
    let black = 0
    let magenta = 0
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const [r, g, b] = at(x, y)
        if (r < 30 && g < 30 && b < 30) black++
        if (r > 200 && b > 200 && g < 80) magenta++
      }
    }
    expect(black).toBeGreaterThan(40)
    expect(magenta).toBeGreaterThan(10)
  })

  it('fill=none 的盒子不填面，轮廓仍在', async () => {
    const { png } = await render(`
      <layer width="200" height="200" background="#ffffff" camera="500">
        <rect x="50" y="60" width="100" height="80" depth="70" fill="none" stroke="#000000" stroke-width="4" />
      </layer>
    `)
    const face = await pixelAt(png, 100, 100)
    const corner = await pixelAt(png, 4, 4)
    expect(face[0]).toBeGreaterThan(240)
    expect(face[1]).toBeGreaterThan(240)
    expect(face[2]).toBeGreaterThan(240)
    expect(corner[0]).toBeGreaterThan(240)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    let black = 0
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i] ?? 255) < 30 && (data[i + 1] ?? 255) < 30 && (data[i + 2] ?? 255) < 30) black++
    }
    expect(black).toBeGreaterThan(40)
  })

  it('球的 stroke 只画轮廓圆', async () => {
    const { png } = await render(`
      <layer width="200" height="200" background="#ffffff" camera="600">
        <sphere cx="100" cy="100" r="50" fill="none" stroke="#000000" stroke-width="4" hidden="#ff00ff" />
      </layer>
    `)
    const center = await pixelAt(png, 100, 100)
    expect(center[0]).toBeGreaterThan(240)
    expect(center[1]).toBeGreaterThan(240)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    let black = 0
    let magenta = 0
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0
      const g = data[i + 1] ?? 0
      const b = data[i + 2] ?? 0
      if (r < 30 && g < 30 && b < 30) black++
      if (r > 200 && b > 200 && g < 80) magenta++
    }
    expect(black).toBeGreaterThan(40)
    expect(magenta).toBe(0)
  })

  it('挤出体只描折棱，盖上的对角线不画', async () => {
    const { png } = await render(`
      <layer width="220" height="160" background="#ffffff" camera="800">
        <path x="40" y="40" d="M0 0 H140 V36 H90 V80 H0 Z" depth="40" fill="#f4f1ea" stroke="#000000" stroke-width="3" hidden="#ff00ff" />
      </layer>
    `)
    const inside = await pixelAt(png, 70, 55)
    expect(inside[0]).toBeGreaterThan(200)
    expect(inside[1]).toBeGreaterThan(200)
    expect(inside[2]).toBeGreaterThan(180)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    let black = 0
    let magenta = 0
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0
      const g = data[i + 1] ?? 0
      const b = data[i + 2] ?? 0
      if (r < 30 && g < 30 && b < 30) black++
      if (r > 200 && b > 200 && g < 80) magenta++
    }
    expect(black).toBeGreaterThan(20)
    expect(magenta).toBeGreaterThan(5)
  })

  it('glb 的 stroke 描在文件颜色外面', async () => {
    const { png } = await render(
      `<layer width="180" height="180" background="#000000" camera="700"><model x="55" y="55" width="70" height="70" src="box.glb" stroke="#ffffff" stroke-width="3" /></layer>`,
      { baseDir: dir },
    )
    const center = await pixelAt(png, 90, 90)
    expect(center[1]).toBeGreaterThan(center[0] + 20)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    let white = 0
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 220 && (data[i + 1] ?? 0) > 220 && (data[i + 2] ?? 0) > 220) white++
    }
    expect(white).toBeGreaterThan(10)
  })

  it('圆柱背面的弧是虚线，不是实线', async () => {
    const { png } = await render(`
      <layer width="280" height="220" background="#ffffff" camera="800">
        <path x="0" y="-10" d="M40 80 A 40 40 0 1 1 120 80 A 40 40 0 1 1 40 80 Z" depth="56" fill="none" stroke="#000000" stroke-width="3" hidden="#ff00ff" rotateX="62" />
      </layer>
    `)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    const magentaAt = new Uint8Array(img.width * img.height)
    let magenta = 0
    let black = 0
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const r = data[i] ?? 0
      const g = data[i + 1] ?? 0
      const b = data[i + 2] ?? 0
      if (r < 30 && g < 30 && b < 30) black++
      if (r > 200 && b > 200 && g < 80) {
        magenta++
        magentaAt[p] = 1
      }
    }
    const seen = new Uint8Array(magentaAt.length)
    let largest = 0
    let dashes = 0
    const stack: number[] = []
    for (let start = 0; start < magentaAt.length; start++) {
      if (!magentaAt[start] || seen[start]) continue
      let size = 0
      stack.push(start)
      seen[start] = 1
      while (stack.length > 0) {
        const p = stack.pop()!
        size++
        const x = p % img.width
        const y = (p - x) / img.width
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = x + dx
            const ny = y + dy
            if (nx < 0 || ny < 0 || nx >= img.width || ny >= img.height) continue
            const n = ny * img.width + nx
            if (!magentaAt[n] || seen[n]) continue
            seen[n] = 1
            stack.push(n)
          }
        }
      }
      if (size > largest) largest = size
      if (size > 8) dashes++
    }
    expect(black).toBeGreaterThan(20)
    expect(magenta).toBeGreaterThan(40)
    expect(dashes).toBeGreaterThan(3)
    expect(largest).toBeLessThan(80)
  })

  it('前面的球体盖住后面盒子的棱', async () => {
    const { png } = await render(`
      <layer width="200" height="200" background="#ffffff" camera="600">
        <rect x="30" y="40" width="140" height="120" depth="40" fill="#dddddd" stroke="#000000" stroke-width="4" hidden="#ff00ff" />
        <sphere cx="100" cy="100" r="28" z="40" fill="#ff2244" />
      </layer>
    `)
    const center = await pixelAt(png, 100, 100)
    expect(center[0]).toBeGreaterThan(center[1] + 40)
    expect(center[0]).toBeGreaterThan(center[2] + 20)
    expect(center[0]).toBeGreaterThan(180)
  })

  it('轮廓、折棱、隐藏线按 stroke-width 的三个数依次变细', async () => {
    const stats = async (width: string) => {
      const { png } = await render(`
        <layer width="280" height="240" background="#ffffff" camera="2400">
          <rect x="70" y="50" width="120" height="90" depth="80" fill="#f2f2f2" stroke="#000000" stroke-width="${width}" hidden="#ff00ff" rotateY="-32" rotateX="22" />
        </layer>
      `)
      const img = await loadImage(png)
      const canvas = createCanvas(img.width, img.height)
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const data = ctx.getImageData(0, 0, img.width, img.height).data
      const dark = (i: number) => (data[i] ?? 255) < 40 && (data[i + 1] ?? 255) < 40 && (data[i + 2] ?? 255) < 40
      const dash = (i: number) => (data[i] ?? 0) > 180 && (data[i + 2] ?? 0) > 180 && (data[i + 1] ?? 255) < 90
      let outline = 0
      let crease = 0
      const hidden: number[] = []
      for (let y = 0; y < img.height; y++) {
        let blackRun = 0
        let magentaRun = 0
        const flush = () => {
          if (blackRun >= 7) outline++
          else if (blackRun >= 3 && blackRun <= 5) crease++
          if (magentaRun > 0) hidden.push(magentaRun)
          blackRun = 0
          magentaRun = 0
        }
        for (let x = 0; x < img.width; x++) {
          const i = (y * img.width + x) * 4
          if (dark(i)) blackRun++
          else {
            if (blackRun >= 7) outline++
            else if (blackRun >= 3 && blackRun <= 5) crease++
            blackRun = 0
          }
          if (dash(i)) magentaRun++
          else {
            if (magentaRun > 0) hidden.push(magentaRun)
            magentaRun = 0
          }
        }
        flush()
      }
      hidden.sort((a, b) => a - b)
      return { outline, crease, hidden: hidden[Math.floor(hidden.length / 2)] ?? 0, hiddenMax: hidden[hidden.length - 1] ?? 0 }
    }
    const tiered = await stats('10 4 1')
    const hiddenInherits = await stats('10 4')
    expect(tiered.outline).toBeGreaterThan(150)
    expect(tiered.crease).toBeGreaterThan(40)
    expect(tiered.hidden).toBeLessThanOrEqual(2)
    expect(tiered.hiddenMax).toBeLessThan(8)
    expect(hiddenInherits.hidden).toBeGreaterThan(tiered.hidden)
  })

  it('前面的线在交叉处把后面的线断开，角上仍然连着', async () => {
    const paint = (halo: string, scale = 1) =>
      render(
        `
        <layer width="220" height="200" background="#ffffff" camera="4000">
          <rect x="50" y="24" width="90" height="150" depth="16" fill="#ffffff" stroke="#000000" stroke-width="2" hidden="#000000" halo="4" />
          <tube x="0" y="70" d="M20 30 H200" r="5" z="40" fill="#ff2244" stroke="#ff2244" stroke-width="2"${halo} />
        </layer>
      `,
        { scale },
      )
    const measure = async (png: Buffer) => {
      const img = await loadImage(png)
      const canvas = createCanvas(img.width, img.height)
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const data = ctx.getImageData(0, 0, img.width, img.height).data
      const at = (x: number, y: number) => {
        const i = (y * img.width + x) * 4
        return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0]
      }
      const isBlack = (x: number, y: number) => {
        const [r, g, b] = at(x, y)
        return r < 40 && g < 40 && b < 40
      }
      const isRed = (x: number, y: number) => {
        const [r, g, b] = at(x, y)
        return r > 180 && g < 90 && b < 90
      }
      let edgeX = 0
      let best = 0
      for (let x = 0; x < img.width * 0.45; x++) {
        let n = 0
        for (let y = 0; y < img.height; y++) if (isBlack(x, y)) n++
        if (n > best) {
          best = n
          edgeX = x
        }
      }
      const reds: number[] = []
      const reach = Math.round(img.width * 0.08)
      for (let y = 0; y < img.height; y++) {
        for (let dx = -reach; dx <= reach; dx++) {
          const x = edgeX + dx
          if (x < 0 || x >= img.width) continue
          if (isRed(x, y)) reds.push(y)
        }
      }
      const top = Math.min(...reds)
      let gap = 0
      for (let y = top - 1; y >= 0; y--) {
        if (isBlack(edgeX, y)) break
        gap++
      }
      let cornerX = img.width
      let cornerY = img.height
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          if (!isBlack(x, y)) continue
          if (x + y < cornerX + cornerY) {
            cornerX = x
            cornerY = y
          }
        }
      }
      let right = 0
      for (let x = cornerX; x < cornerX + 12 && x < img.width; x++) {
        let hit = false
        for (let dy = -2; dy <= 2; dy++) {
          const y = cornerY + dy
          if (y >= 0 && y < img.height && isBlack(x, y)) hit = true
        }
        if (!hit) break
        right++
      }
      let down = 0
      for (let y = cornerY; y < cornerY + 12 && y < img.height; y++) {
        let hit = false
        for (let dx = -2; dx <= 2; dx++) {
          const x = cornerX + dx
          if (x >= 0 && x < img.width && isBlack(x, y)) hit = true
        }
        if (!hit) break
        down++
      }
      return { edgeX, top, gap, right, down, isBlack }
    }
    const plain = await measure((await paint('')).png)
    const opened = await measure((await paint(' halo="8"')).png)
    const doubled = await measure((await paint(' halo="8"', 2)).png)
    expect(plain.gap).toBeLessThanOrEqual(2)
    expect(plain.isBlack(plain.edgeX, plain.top - 2)).toBe(true)
    expect(opened.gap).toBeGreaterThanOrEqual(6)
    expect(opened.isBlack(opened.edgeX, opened.top - 2)).toBe(false)
    expect(opened.right).toBeGreaterThanOrEqual(8)
    expect(opened.down).toBeGreaterThanOrEqual(8)
    expect(doubled.gap).toBeGreaterThan(opened.gap * 1.6)
  })

  it('halo 不会把线管端面和自己的轮廓切开', async () => {
    const { png } = await render(`
      <layer width="320" height="180" background="#ffffff" camera="1200">
        <tube x="30" y="40" d="M0 50 H240" r="24" fill="none" stroke="#111111" stroke-width="3" halo="8" />
      </layer>
    `)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    const darkAt = (x: number, y: number) => {
      const i = (y * img.width + x) * 4
      const r = data[i] ?? 255
      const g = data[i + 1] ?? 255
      const b = data[i + 2] ?? 255
      return r < 80 && g < 80 && b < 80
    }
    let maxX = 0
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) if (darkAt(x, y)) maxX = Math.max(maxX, x)
    }
    const ys: number[] = []
    for (let y = 0; y < img.height; y++) {
      for (let x = maxX - 2; x <= maxX; x++) {
        if (darkAt(x, y)) {
          ys.push(y)
          break
        }
      }
    }
    expect(ys.length).toBeGreaterThan(20)
    let gap = 0
    for (let i = 1; i < ys.length; i++) gap = Math.max(gap, ys[i]! - ys[i - 1]! - 1)
    expect(gap).toBeLessThanOrEqual(2)
    expect(ys[ys.length - 1]! - ys[0]!).toBeGreaterThan(36)
  })

  it('halo 不配 stroke、写在平面上，或 stroke-width 超过三个数，会警告', async () => {
    const report = await checkLayer(`
      <layer width="180" height="140" camera="400">
        <rect x="20" y="30" width="40" height="30" depth="20" halo="3" />
        <rect x="10" y="10" width="20" height="20" fill="#fff" halo="3" />
        <rect x="80" y="30" width="40" height="30" depth="20" fill="#fff" stroke="#000" stroke-width="1 2 3 4" />
      </layer>
    `)
    const messages = report.issues.filter((issue) => issue.code === 'invalid-attr').map((issue) => issue.message)
    expect(messages.some((message) => message.includes('halo 要和 stroke'))).toBe(true)
    expect(messages.some((message) => message.includes('halo 只写在实体上'))).toBe(true)
    expect(messages.some((message) => message.includes('最多三个数'))).toBe(true)
  })

  function seamLayer(options: { box?: boolean; cylinder?: boolean; hidden?: boolean; sphere?: boolean }) {
    const box = options.box ? 'stroke="#222222" stroke-width="2"' : ''
    const cylinder = options.cylinder
      ? `stroke="#d100ff" stroke-width="5"${options.hidden ? ' hidden="#00c8a0"' : ''}`
      : ''
    const sphere = options.sphere ? '<sphere cx="100" cy="148" r="18" z="180" fill="#2255ee" />' : ''
    return `
      <layer width="240" height="240" background="#ffffff" camera="900">
        <layer x="20" y="10" width="200" height="220" rotateX="62">
          <rect x="30" y="40" width="140" height="140" depth="80" fill="#f2f2f2" ${box} />
          <cylinder cx="100" cy="110" r="36" height="220" fill="#e7d3a8" ${cylinder} />
        </layer>
        ${sphere}
      </layer>
    `
  }

  async function colorMask(source: string, paint: (r: number, g: number, b: number) => boolean) {
    const { png } = await render(source)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    const mask = new Uint8Array(img.width * img.height)
    for (let i = 0; i < mask.length; i++) {
      const p = i * 4
      if (paint(data[p] ?? 0, data[p + 1] ?? 0, data[p + 2] ?? 0)) mask[i] = 1
    }
    return { mask, width: img.width, height: img.height, data }
  }

  const isSeam = (r: number, g: number, b: number) => r > 160 && b > 160 && g < 90
  const isHiddenSeam = (r: number, g: number, b: number) => g > 140 && r < 90 && b > 80
  const isSphere = (r: number, g: number, b: number) => b > 180 && r < 80 && g < 140

  function boundsOf(mask: Uint8Array, width: number, height: number) {
    let minX = width
    let minY = height
    let maxX = 0
    let maxY = 0
    let count = 0
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!mask[y * width + x]) continue
        count++
        minX = Math.min(minX, x)
        minY = Math.min(minY, y)
        maxX = Math.max(maxX, x)
        maxY = Math.max(maxY, y)
      }
    }
    return { count, minX, minY, maxX, maxY }
  }

  it('圆柱穿过长方体时描出交界线，圆柱自己的折棱还在', async () => {
    const both = await colorMask(seamLayer({ box: true, cylinder: true }), isSeam)
    const cylinder = await colorMask(seamLayer({ cylinder: true }), isSeam)
    let kept = 0
    let own = 0
    const extra = new Uint8Array(both.mask.length)
    for (let i = 0; i < both.mask.length; i++) {
      if (cylinder.mask[i]) {
        own++
        if (both.mask[i]) kept++
      } else if (both.mask[i]) extra[i] = 1
    }
    const seam = boundsOf(extra, both.width, both.height)
    expect(own).toBeGreaterThan(200)
    expect(kept / own).toBeGreaterThan(0.9)
    expect(seam.count).toBeGreaterThan(200)
    expect(seam.maxX - seam.minX).toBeGreaterThan(50)
    expect(seam.maxY - seam.minY).toBeGreaterThan(20)
  })

  it('只有一只写了 stroke 时不画交界线', async () => {
    const alone = `
      <layer width="240" height="240" background="#ffffff" camera="900">
        <layer x="20" y="10" width="200" height="220" rotateX="62">
          <rect x="30" y="40" width="140" height="140" depth="80" fill="#f2f2f2" stroke="#d100ff" stroke-width="2" />
        </layer>
      </layer>
    `
    const covered = `
      <layer width="240" height="240" background="#ffffff" camera="900">
        <layer x="20" y="10" width="200" height="220" rotateX="62">
          <rect x="30" y="40" width="140" height="140" depth="80" fill="#f2f2f2" stroke="#d100ff" stroke-width="2" />
          <cylinder cx="100" cy="110" r="36" height="220" fill="#e7d3a8" />
        </layer>
      </layer>
    `
    const box = await colorMask(alone, isSeam)
    const pair = await colorMask(covered, isSeam)
    let added = 0
    let kept = 0
    for (let y = 0; y < pair.height; y++) {
      for (let x = 0; x < pair.width; x++) {
        if (!pair.mask[y * pair.width + x]) continue
        kept++
        let near = false
        for (let dy = -2; dy <= 2 && !near; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx
            const yy = y + dy
            if (xx < 0 || yy < 0 || xx >= box.width || yy >= box.height) continue
            if (box.mask[yy * box.width + xx]) near = true
          }
        }
        if (!near) added++
      }
    }
    expect(kept).toBeGreaterThan(80)
    expect(added).toBe(0)
  })

  it('交界线被自己挡住的一段是虚线，被第三只球挡住的部分不画', async () => {
    const open = await colorMask(seamLayer({ box: true, cylinder: true, hidden: true }), isSeam)
    const openHidden = await colorMask(seamLayer({ box: true, cylinder: true, hidden: true }), isHiddenSeam)
    const cylinderInk = await colorMask(seamLayer({ cylinder: true, hidden: true }), isSeam)
    const cylinderHidden = await colorMask(seamLayer({ cylinder: true, hidden: true }), isHiddenSeam)
    const blocked = await colorMask(seamLayer({ box: true, cylinder: true, hidden: true, sphere: true }), isSeam)
    let hiddenSeam = 0
    for (let i = 0; i < openHidden.mask.length; i++) {
      if (openHidden.mask[i] && !cylinderHidden.mask[i]) hiddenSeam++
    }
    expect(hiddenSeam).toBeGreaterThan(200)
    let covered = 0
    let still = 0
    for (let i = 0; i < open.mask.length; i++) {
      if (!open.mask[i] || cylinderInk.mask[i]) continue
      const p = i * 4
      if (isSphere(blocked.data[p] ?? 0, blocked.data[p + 1] ?? 0, blocked.data[p + 2] ?? 0)) covered++
      else if (blocked.mask[i]) still++
    }
    expect(covered).toBeGreaterThan(40)
    expect(still).toBeGreaterThan(40)
    for (let i = 0; i < blocked.mask.length; i++) {
      const p = i * 4
      if (!isSphere(blocked.data[p] ?? 0, blocked.data[p + 1] ?? 0, blocked.data[p + 2] ?? 0)) continue
      expect(blocked.mask[i]).toBe(0)
      expect(blocked.data[p + 1]).toBeLessThan(140)
    }
  })

  it('parallel 正对的长方体保持布局宽高，近的球仍盖住它', async () => {
    const face = `
      <rect x="70" y="40" width="100" height="80" depth="60" fill="#ff2244" />
    `
    const parallel = await render(`
      <layer width="240" height="160" background="#000000" camera="parallel">${face}</layer>
    `)
    const numeric = await render(`
      <layer width="240" height="160" background="#000000" camera="180">${face}</layer>
    `)
    const inside = await pixelAt(parallel.png, 80, 80)
    const outside = await pixelAt(parallel.png, 64, 80)
    const enlarged = await pixelAt(numeric.png, 64, 80)
    expect(inside[0]).toBeGreaterThan(140)
    expect(outside[0]).toBeLessThan(20)
    expect(enlarged[0]).toBeGreaterThan(140)
    const covered = await render(`
      <layer width="160" height="160" background="#000000" camera="parallel">
        <rect x="20" y="40" width="120" height="80" depth="20" fill="#2244ff" />
        <sphere cx="80" cy="80" r="24" z="40" fill="#ff2244" />
      </layer>
    `)
    const sphere = await pixelAt(covered.png, 80, 80)
    const box = await pixelAt(covered.png, 28, 80)
    expect(sphere[0]).toBeGreaterThan(sphere[2] + 20)
    expect(box[2]).toBeGreaterThan(box[0] + 20)
    const ring = await render(`
      <layer width="200" height="200" background="#000000" camera="parallel">
        <sphere cx="100" cy="100" r="40" fill="none" stroke="#ff2244" stroke-width="4" />
      </layer>
    `)
    const onRing = await pixelAt(ring.png, 140, 100)
    const insideRing = await pixelAt(ring.png, 120, 100)
    const outsideRing = await pixelAt(ring.png, 156, 100)
    expect(onRing[0]).toBeGreaterThan(140)
    expect(insideRing[0]).toBeLessThan(20)
    expect(outsideRing[0]).toBeLessThan(20)
  })

  it('父层 rotateX 里有平面时，盒子远侧的棱还在', async () => {
    const scene = (plane: boolean) => `
      <layer width="360" height="280" background="#f7f4ee" camera="700">
        <layer x="30" y="20" width="300" height="240" rotateX="58">
          ${plane ? '<rect x="16" y="16" width="36" height="24" fill="#88aaff" />' : ''}
          <rect x="80" y="70" width="150" height="110" depth="80" fill="none" stroke="#111111" stroke-width="3" hidden="#111111" />
        </layer>
      </layer>`
    const bare = await colorMask(scene(false), (r, g, b) => r < 40 && g < 40 && b < 40)
    const withPlane = await colorMask(scene(true), (r, g, b) => r < 40 && g < 40 && b < 40)
    let own = 0
    let kept = 0
    for (let i = 0; i < bare.mask.length; i++) {
      if (!bare.mask[i]) continue
      own++
      if (withPlane.mask[i]) kept++
    }
    expect(own).toBeGreaterThan(1000)
    expect(kept / own).toBeGreaterThan(0.9)
  })

  async function edgeStroke(source: string) {
    const { png } = await render(source)
    const img = await loadImage(png)
    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, img.width, img.height).data
    const redAt = (x: number, y: number) => {
      const i = (y * img.width + x) * 4
      return (data[i] ?? 0) > 180 && (data[i + 1] ?? 255) < 80 && (data[i + 2] ?? 255) < 80
    }
    let edge = 0
    let mid = 0
    const mx = Math.floor(img.width / 2)
    for (let y = 0; y < img.height; y++) {
      if (redAt(0, y) || redAt(1, y)) edge++
      if (redAt(mx, y)) mid++
    }
    return { edge, mid }
  }

  it('scale 或 view 放大后，贴边的网格描边画到画布边', async () => {
    const scaled = await edgeStroke(`
      <layer width="240" height="160" background="#ffffff">
        <layer width="240" height="160" camera="420" scale="3" origin="center">
          <rect x="-80" y="70" width="400" height="12" depth="6" fill="none" stroke="#e00000" stroke-width="6" />
        </layer>
      </layer>`)
    const viewed = await edgeStroke(`
      <layer width="240" height="160" background="#ffffff" view="40 50 80 40">
        <layer width="240" height="160" camera="420">
          <rect x="-40" y="58" width="360" height="12" depth="6" fill="none" stroke="#e00000" stroke-width="6" />
        </layer>
      </layer>`)
    expect(scaled.mid).toBeGreaterThan(8)
    expect(scaled.edge).toBeGreaterThan(scaled.mid * 0.6)
    expect(viewed.mid).toBeGreaterThan(8)
    expect(viewed.edge).toBeGreaterThan(viewed.mid * 0.6)
  })

  it('P1 自动折痕法线保持 90° 硬棱平坦并平滑焊接无索引圆柱曲面', async () => {
    const { computeAutoNormals } = await import('./software-mesh.js')
    // 1. Non-indexed 90° corner: front face (+Z) meeting right face (+X) along x=1.
    const boxPos = new Float32Array([
      0, 0, 1, 1, 0, 1, 1, 1, 1,
      0, 0, 1, 1, 1, 1, 0, 1, 1,
      1, 0, 1, 1, 0, 0, 1, 1, 0,
      1, 0, 1, 1, 1, 0, 1, 1, 1,
    ])
    const boxIdx = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    const boxNrm = computeAutoNormals(boxPos, boxIdx)
    // Shared corner vertex (1,0,1) on front face (v=1) vs right face (v=6) must NOT bleed across 90°!
    const dot90 =
      boxNrm[3]! * boxNrm[18]! +
      boxNrm[4]! * boxNrm[19]! +
      boxNrm[5]! * boxNrm[20]!
    expect(Math.abs(dot90)).toBeLessThan(1e-4)

    // 2. Non-indexed 24-segment cylinder wall: adjacent facets differ by 15° (< 42° crease),
    // so coincident seam vertices weld and point radially outward.
    const segs = 24
    const cylPos: number[] = []
    const cylIdx: number[] = []
    for (let s = 0; s < segs; s++) {
      const a0 = (s / segs) * Math.PI * 2
      const a1 = ((s + 1) / segs) * Math.PI * 2
      const x0 = Math.cos(a0), z0 = Math.sin(a0)
      const x1 = Math.cos(a1), z1 = Math.sin(a1)
      const base = cylPos.length / 3
      cylPos.push(
        x0, 0, z0, x0, 2, z0, x1, 2, z1,
        x0, 0, z0, x1, 2, z1, x1, 0, z1,
      )
      cylIdx.push(base, base + 1, base + 2, base + 3, base + 4, base + 5)
    }
    const cylNrm = computeAutoNormals(new Float32Array(cylPos), new Uint32Array(cylIdx))
    // Seam at angle 0 is shared by segment 0 v=0 and segment 23 v=(23*6 + 5): normals must weld identically to (+1, 0, 0)
    const vLast = (segs - 1) * 6 + 5
    expect(cylNrm[0]).toBeCloseTo(1, 2)
    expect(Math.abs(cylNrm[2]!)).toBeLessThan(0.02)
    expect(cylNrm[0]).toBeCloseTo(cylNrm[vLast * 3]!, 4)
    expect(cylNrm[2]).toBeCloseTo(cylNrm[vLast * 3 + 2]!, 4)
  })

  it('inferPrimShape 旋转不变识别完整球体、任意轴圆柱、球冠透镜与直角盒子', async () => {
    const THREE = await import('three')
    const { fromThree } = await import('./three.js')
    const { computeAutoNormals, inferPrimShape } = await import('./software-mesh.js')

    const classify = (obj: unknown) => {
      const prim = fromThree(obj)[0]!
      const count = Math.floor(prim.positions.length / 3)
      const idx = prim.indices ?? Uint32Array.from({ length: count }, (_, i) => i)
      const nrm = prim.normals ?? computeAutoNormals(prim.positions, idx)
      return inferPrimShape(prim.positions, nrm, idx)
    }

    // 1. Full closed SphereGeometry -> form='sphere' with analytic outline
    const sphereMesh = new THREE.Mesh(new THREE.SphereGeometry(2.5, 24, 16), new THREE.MeshStandardMaterial())
    sphereMesh.position.set(3, -1, 4)
    const sShape = classify(sphereMesh)
    expect(sShape.form).toBe('sphere')
    expect(sShape.outline).not.toBeNull()
    expect(sShape.outline!.r).toBeCloseTo(2.5, 1)

    // 2. Arbitrary 3D-rotated CylinderGeometry -> form='cylinder' with exact 3D tilted axis
    const cylMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.8, 0.8, 2.2, 32), new THREE.MeshStandardMaterial())
    cylMesh.rotation.set(1.1, 0.4, 0.65)
    const cShape = classify(cylMesh)
    expect(cShape.form).toBe('cylinder')
    expect(cShape.outline).toBeNull()
    expect(cShape.axis).toBeDefined()
    const expectedAxis = new THREE.Vector3(0, 1, 0).applyEuler(cylMesh.rotation).normalize()
    const dotAxis = Math.abs(
      cShape.axis![0]! * expectedAxis.x +
      cShape.axis![1]! * expectedAxis.y +
      cShape.axis![2]! * expectedAxis.z,
    )
    expect(dotAxis).toBeGreaterThan(0.998)

    // 3. Partial spherical lens cap (thetaLength = 0.38*PI) -> form='sphere' WITHOUT false full-sphere outline
    const capMesh = new THREE.Mesh(
      new THREE.SphereGeometry(1.2, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.38),
      new THREE.MeshStandardMaterial(),
    )
    const capShape = classify(capMesh)
    expect(capShape.form).toBe('sphere')
    expect(capShape.outline).toBeNull()

    // 4. BoxGeometry -> form='flat'
    const boxMesh = new THREE.Mesh(new THREE.BoxGeometry(3, 1, 2), new THREE.MeshStandardMaterial())
    const bShape = classify(boxMesh)
    expect(bShape.form).toBe('flat')
    expect(bShape.outline).toBeNull()
  })
})
