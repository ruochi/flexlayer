import { createCanvas, type CanvasRenderingContext2D, type SKRSContext2D } from '@napi-rs/canvas'
import type { LayoutNode, NoiseSpec } from './types.js'

type PaintCtx = SKRSContext2D

export type NoiseHost = {
  transformScale(ctx: CanvasRenderingContext2D): number
  drawNodeInk(ctx: CanvasRenderingContext2D, node: LayoutNode, spread: number, ink?: string): void
}

let host: NoiseHost | null = null

export function bindNoise(next: NoiseHost): void {
  host = next
}

const IS_LE = new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44

export function paintNoise(ctx: PaintCtx, node: LayoutNode, noise: NoiseSpec, composite: 'soft-light' | 'source-over' = 'soft-light', frame = 0) {
  const api = host
  if (!api) throw new Error('噪点模块还没接上绘制')
  const w = Math.max(1, Math.ceil(node.width))
  const h = Math.max(1, Math.ceil(node.height))
  if (node.width <= 0 || node.height <= 0 || noise.amount <= 0) return
  const k = api.transformScale(ctx)
  // Keep 1× grain on large frames so 1080p video does not allocate two 3840×2160
  // canvases or run 8.3M Math.round calls in JS; tiny canvases keep full k.
  const gk = w * h >= 65536 ? 1 : k
  const tw = Math.max(1, Math.ceil(w * gk))
  const th = Math.max(1, Math.ceil(h * gk))
  const off = createCanvas(tw, th)
  const octx = off.getContext('2d') as PaintCtx
  const img = octx.createImageData(tw, th)
  const data = img.data
  let colorR = 255
  let colorG = 255
  let colorB = 255
  if (noise.color) {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(noise.color.trim())
    if (m) {
      const hex = m[1]!
      if (hex.length === 3) {
        colorR = Number.parseInt(hex[0]! + hex[0]!, 16)
        colorG = Number.parseInt(hex[1]! + hex[1]!, 16)
        colorB = Number.parseInt(hex[2]! + hex[2]!, 16)
      } else {
        colorR = Number.parseInt(hex.slice(0, 2), 16)
        colorG = Number.parseInt(hex.slice(2, 4), 16)
        colorB = Number.parseInt(hex.slice(4, 6), 16)
      }
    }
  }
  const alphaByte = Math.max(0, Math.min(255, Math.round(255 * noise.amount)))
  const lut = new Uint32Array(256)
  for (let v = 0; v < 256; v++) {
    const r = Math.round((colorR * v) / 255)
    const g = Math.round((colorG * v) / 255)
    const b = Math.round((colorB * v) / 255)
    lut[v] = IS_LE
      ? ((alphaByte << 24) | (b << 16) | (g << 8) | r) >>> 0
      : ((r << 24) | (g << 16) | (b << 8) | alphaByte) >>> 0
  }
  // 确定性噪点：同一盒子、同一帧，纹理相同。@t 才把帧号混进种子。
  let seed = ((Math.floor(node.x) * 73856093) ^ (Math.floor(node.y) * 19349663) ^ (w * 83492791) ^ (h * 39916801)) >>> 0
  if (noise.animate) seed = (seed ^ Math.imul(frame, 0x9e3779b1) ^ 0x85ebca6b) >>> 0
  const u32 = new Uint32Array(data.buffer, data.byteOffset, tw * th)
  for (let i = 0; i < u32.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    u32[i] = lut[seed >>> 24]!
  }
  octx.putImageData(img, 0, 0)

  const fullBoxLayer =
    node.kind === 'layer' &&
    !node.borderRadius &&
    ((node.background != null && node.background !== 'transparent') || node.perspective != null)
  const fullBoxRect =
    node.kind === 'shape' &&
    node.tag === 'rect' &&
    !(node.rx && node.rx > 0) &&
    !(node.ry && node.ry > 0) &&
    node.fill != null &&
    node.fill !== 'none' &&
    node.fill !== 'transparent'
  if (!fullBoxLayer && !fullBoxRect) {
    // 按墨迹 alpha 裁切，文字不会整块铺噪点
    const clip = createCanvas(tw, th)
    const clipCtx = clip.getContext('2d') as PaintCtx
    clipCtx.setTransform(gk, 0, 0, gk, 0, 0)
    clipCtx.translate(-node.x, -node.y)
    api.drawNodeInk(clipCtx, node, 0, '#ffffff')
    octx.globalCompositeOperation = 'destination-in'
    octx.drawImage(clip, 0, 0)
  }
  ctx.save()
  ctx.globalCompositeOperation = composite
  ctx.drawImage(off, node.x, node.y, node.width, node.height)
  ctx.restore()
}
