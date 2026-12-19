import { createCanvas, type Canvas, type CanvasRenderingContext2D, type SKRSContext2D } from '@napi-rs/canvas'
import type { CerosAnchor3D, CerosCenterline3D, CerosEdge3D, CerosMeshExtras, CerosSceneExtras } from './glb.js'
import { behindCamera, project, type Perspective } from './perspective.js'
import type {
  CadSurfaceKind,
  CadSurfaceSpec,
  ClipPlaneSpec,
  GroundGridSpec,
  GroundLayoutNode,
  LayerLayoutNode,
  MeshLayoutNode,
  NurbsOverlaySpec,
} from './types.js'

type Mat4 = number[]
type Vec3 = { x: number; y: number; z: number }

export type TransformPointFn = (toLayer: Mat4, ox: number, oy: number, gx: number, gy: number, gz: number) => Vec3
export type TransformNormalFn = (toLayer: Mat4, nx: number, ny: number, nz: number) => Vec3

// ─────────────────────────────────────────────────────────────────────────────
// 1. 属性解析器（surface / nurbs / nurbs-grow / clip-plane / ground grid & axes）
// ─────────────────────────────────────────────────────────────────────────────

export function parseCadSurface(raw: string | undefined): { value?: CadSurfaceSpec; error?: string } {
  if (raw == null || raw.trim() === '' || raw.trim().toLowerCase() === 'none') return {}
  const tokens = raw
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
  if (tokens.length === 0) return {}
  const head = tokens[0]!
  let kind: CadSurfaceKind
  let axis: CadSurfaceSpec['axis'] = 'y'
  let metalMix = false
  if (head === 'zebra' || head === 'zebra-h') {
    kind = 'zebra'
    axis = 'y'
  } else if (head === 'zebra-v') {
    kind = 'zebra'
    axis = 'x'
  } else if (head === 'zebra-z' || head === 'zebra-ring') {
    kind = 'zebra'
    axis = 'z'
  } else if (head === 'zebra-diag') {
    kind = 'zebra'
    axis = 'diag'
  } else if (head === 'zebra-metal') {
    kind = 'zebra'
    axis = 'y'
    metalMix = true
  } else if (head === 'curvature' || head === 'mean-curvature') {
    kind = 'curvature'
  } else if (head === 'gaussian' || head === 'gauss') {
    kind = 'gaussian'
  } else if (head === 'overhang' || head === 'dfm') {
    kind = 'overhang'
  } else if (head === 'blueprint' || head === 'hlr' || head === 'paper') {
    kind = 'blueprint'
  } else if (head === 'xray' || head === 'x-ray' || head === 'ghost') {
    kind = 'xray'
  } else {
    return { error: `不认识的 surface 模式「${head}」` }
  }

  let stripes = 12
  let thresholdDeg = 45
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok === 'x' || tok === 'y' || tok === 'z' || tok === 'diag') {
      axis = tok
      continue
    }
    if (tok === 'metal') {
      metalMix = true
      continue
    }
    const num = Number(tok.replace(/deg$/i, ''))
    if (Number.isFinite(num) && num > 0) {
      if (kind === 'overhang') thresholdDeg = Math.min(89, Math.max(5, num))
      else stripes = Math.min(64, Math.max(2, Math.round(num)))
    }
  }
  return {
    value: { kind, stripes, axis, metalMix, thresholdDeg },
  }
}

export function parseNurbsOverlay(
  raw: string | undefined,
  growRaw?: string | undefined,
): { value?: NurbsOverlaySpec; error?: string } {
  let grow = 1
  if (growRaw != null && growRaw.trim() !== '') {
    const g = Number(growRaw.trim())
    if (!Number.isFinite(g)) return { error: `无法解析 nurbs-grow: ${growRaw}` }
    grow = Math.min(1, Math.max(0, g))
  }
  const hasRaw = raw != null && raw.trim() !== ''
  if (!hasRaw && (growRaw == null || growRaw.trim() === '')) return {}
  if (!hasRaw) {
    return {
      value: {
        enabled: true,
        seams: true,
        uv: true,
        cage: false,
        centerlines: true,
        curves: true,
        lint: false,
        grow,
      },
    }
  }
  const tokens = raw!
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
  if (tokens.length === 1 && (tokens[0] === 'none' || tokens[0] === 'false' || tokens[0] === 'off')) {
    return {
      value: {
        enabled: false,
        seams: false,
        uv: false,
        cage: false,
        centerlines: false,
        curves: false,
        lint: false,
        grow,
      },
    }
  }
  // 缺省保持精确 B-Rep 相切缝线、中心线与构造线开启；拓扑/间隙缺陷诊断仅在显式写 lint 或 all 时开启，避免常规装配间隙画橙圈
  let seams = true
  let uv = false
  let cage = false
  let centerlines = true
  let curves = true
  let lint = false
  for (const tok of tokens) {
    if (tok === 'all' || tok === 'full') {
      seams = true
      uv = true
      cage = true
      centerlines = true
      curves = true
      lint = true
    } else if (tok === 'true' || tok === 'default' || tok === 'brep') {
      // 保持默认精确 B-Rep 集
    } else if (tok === 'seams' || tok === 'tangent') {
      seams = true
    } else if (tok === 'no-seams') {
      seams = false
    } else if (tok === 'uv' || tok === 'isoparms' || tok === 'iso') {
      uv = true
    } else if (tok === 'uv-only') {
      seams = false
      uv = true
      cage = false
      centerlines = false
    } else if (tok === 'cage' || tok === 'control' || tok === 'cv') {
      cage = true
    } else if (tok === 'cage-only') {
      seams = false
      uv = false
      cage = true
      centerlines = false
    } else if (tok === 'centerlines' || tok === 'axes') {
      centerlines = true
    } else if (tok === 'no-centerlines') {
      centerlines = false
    } else if (tok === 'curves') {
      curves = true
    } else if (tok === 'no-curves') {
      curves = false
    } else if (tok === 'lint' || tok === 'defects') {
      lint = true
    } else if (tok === 'no-lint') {
      lint = false
    } else {
      return { error: `不认识的 nurbs 选项「${tok}」` }
    }
  }
  return {
    value: {
      enabled: true,
      seams,
      uv,
      cage,
      centerlines,
      curves,
      lint,
      grow,
    },
  }
}

export function resolveEffectiveNurbs(
  node: MeshLayoutNode,
  layer: LayerLayoutNode,
  hasCeros: boolean,
  fillNone = false,
): NurbsOverlaySpec | null {
  const explicit = node.nurbs ?? layer.nurbs
  if (explicit) return explicit.enabled ? explicit : null
  // 在技术工程图模式（shading="technical"）、无填充线框（fill="none"）或 CAD 检测材质下，若模型携带 Ceros B-Rep 数据则自动启用精确工程线框
  const surface = node.surface ?? layer.surface
  if (
    hasCeros &&
    !node.strokeOff &&
    (fillNone || layer.shading === 'technical' || surface?.kind === 'blueprint' || surface?.kind === 'xray')
  ) {
    return {
      enabled: true,
      seams: true,
      uv: false,
      cage: false,
      centerlines: true,
      curves: true,
      lint: false,
      grow: 1,
    }
  }
  return null
}

export type ParsedPartSelector = {
  exclude: boolean
  tokens: string[]
}

export function parsePartSelector(raw: string | undefined): ParsedPartSelector | null {
  if (!raw) return null
  let body = raw.trim()
  if (!body) return null
  let exclude = false
  if (body.startsWith('!')) {
    exclude = true
    body = body.slice(1).trim()
  }
  const tokens = body
    .split(',')
    .map((t) => t.trim().replace(/^!/, '').trim().toLowerCase())
    .filter(Boolean)
  if (tokens.length === 0) return null
  return { exclude, tokens }
}

export function primMatchesTokens(
  ceros: CerosMeshExtras | undefined,
  partName: string | undefined,
  tokens: readonly string[],
): boolean {
  const candidates = [
    ceros?.name,
    ceros?.objectId,
    ceros?.layer,
    ceros?.partRole,
    partName,
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim().toLowerCase())
  if (candidates.length === 0) return false
  for (const tok of tokens) {
    for (const cand of candidates) {
      if (cand === tok || cand.includes(tok)) return true
    }
  }
  return false
}

export function matchesPartSelector(
  ceros: CerosMeshExtras | undefined,
  partName: string | undefined,
  selector: ParsedPartSelector,
): boolean {
  const hit = primMatchesTokens(ceros, partName, selector.tokens)
  return selector.exclude ? !hit : hit
}

export function parseClipPlane(raw: string | undefined): { value?: ClipPlaneSpec; error?: string } {
  if (raw == null || raw.trim() === '' || raw.trim().toLowerCase() === 'none') return {}
  const tokens = raw
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
  if (tokens.length === 0) return {}
  let hatch = true
  const filtered: string[] = []
  for (const tok of tokens) {
    if (tok === 'no-hatch' || tok === 'nohatch') hatch = false
    else if (tok === 'hatch') hatch = true
    else filtered.push(tok)
  }
  if (filtered.length === 0) return {}
  const parseOffset = (s: string | undefined): { offset: number; unit: 'norm' | 'px' } | null => {
    if (!s) return { offset: 0, unit: 'norm' }
    const isPx = s.endsWith('px')
    const n = Number(isPx ? s.slice(0, -2) : s)
    if (!Number.isFinite(n)) return null
    return { offset: n, unit: isPx ? 'px' : 'norm' }
  }
  const head = filtered[0]!
  const axisMap: Record<string, [number, number, number]> = {
    x: [1, 0, 0],
    '+x': [1, 0, 0],
    '-x': [-1, 0, 0],
    y: [0, 1, 0],
    '+y': [0, 1, 0],
    '-y': [0, -1, 0],
    z: [0, 0, 1],
    '+z': [0, 0, 1],
    '-z': [0, 0, -1],
  }
  if (head in axisMap) {
    const [nx, ny, nz] = axisMap[head]!
    const off = parseOffset(filtered[1])
    if (!off) return { error: `无法解析 clip-plane 偏移量「${filtered[1]}」` }
    return { value: { nx, ny, nz, offset: off.offset, unit: off.unit, hatch } }
  }
  if (filtered.length >= 3) {
    const nx = Number(filtered[0])
    const ny = Number(filtered[1])
    const nz = Number(filtered[2])
    const len = Math.hypot(nx, ny, nz)
    const off = parseOffset(filtered[3])
    if (!Number.isFinite(len) || len < 1e-6 || !off) {
      return { error: `无法解析 clip-plane「${raw}」` }
    }
    return {
      value: {
        nx: nx / len,
        ny: ny / len,
        nz: nz / len,
        offset: off.offset,
        unit: off.unit,
        hatch,
      },
    }
  }
  return { error: `无法解析 clip-plane「${raw}」，写成 "x 0"、"z -0.15" 或 "nx ny nz offset"` }
}

export function parseGroundGrid(raw: string | undefined): { value?: GroundGridSpec; error?: string } {
  if (raw == null || raw.trim() === '') return {}
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'false' || lower === 'none' || lower === '0' || lower === 'off') return {}
  if (lower === 'true' || lower === '1' || lower === 'yes') {
    return { value: { minor: 36, majorEvery: 5, extent: 900, color: '#64748b' } }
  }
  const parts = trimmed.split(/[\s,]+/).filter(Boolean)
  let minor = 36
  let majorEvery = 5
  let extent = 900
  let color = '#64748b'
  let numIdx = 0
  for (const part of parts) {
    if (part.startsWith('#') || part.startsWith('rgb')) {
      color = part
      continue
    }
    const n = Number(part.replace(/px$/i, ''))
    if (!Number.isFinite(n) || n <= 0) return { error: `无法解析 ground grid 参数「${part}」` }
    if (numIdx === 0) minor = Math.max(4, n)
    else if (numIdx === 1) majorEvery = Math.max(2, Math.round(n))
    else if (numIdx === 2) extent = Math.max(minor * 4, n)
    numIdx++
  }
  return { value: { minor, majorEvery, extent, color } }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Ceros 几何拓扑与三维锚点随模型框体缩放平移（与 buildModelFresh 完全同构）
// ─────────────────────────────────────────────────────────────────────────────

function scaleFlatPts(pts: Float32Array, cx: number, cy: number, cz: number, s: number, shiftX: number, shiftY: number): Float32Array {
  const out = new Float32Array(pts.length)
  for (let i = 0; i < pts.length; i += 3) {
    out[i] = (pts[i]! - cx) * s + shiftX
    out[i + 1] = (pts[i + 1]! - cy) * s + shiftY
    out[i + 2] = (pts[i + 2]! - cz) * s
  }
  return out
}

function scalePt3(p: [number, number, number], cx: number, cy: number, cz: number, s: number, shiftX: number, shiftY: number): [number, number, number] {
  return [(p[0] - cx) * s + shiftX, (p[1] - cy) * s + shiftY, (p[2] - cz) * s]
}

export function scaleCerosMeshExtras(
  ceros: CerosMeshExtras,
  cx: number,
  cy: number,
  cz: number,
  s: number,
  shiftX: number,
  shiftY: number,
): CerosMeshExtras {
  return {
    ...ceros,
    ...(ceros.explodeOffset
      ? {
          explodeOffset: [
            ceros.explodeOffset[0] * s,
            ceros.explodeOffset[1] * s,
            ceros.explodeOffset[2] * s,
          ] as [number, number, number],
        }
      : {}),
    edges: ceros.edges.map((e) => ({
      ...e,
      pts: scaleFlatPts(e.pts, cx, cy, cz, s, shiftX, shiftY),
    })),
    uvCurves: ceros.uvCurves.map((poly) => scaleFlatPts(poly, cx, cy, cz, s, shiftX, shiftY)),
    controlCages: ceros.controlCages.map((seg) => scaleFlatPts(seg, cx, cy, cz, s, shiftX, shiftY)),
    controlPoints: ceros.controlPoints.map((cp) => [
      (cp[0] - cx) * s + shiftX,
      (cp[1] - cy) * s + shiftY,
      (cp[2] - cz) * s,
      cp[3],
    ]),
    centerlines: ceros.centerlines.map((cl) => ({
      ...cl,
      a: scalePt3(cl.a, cx, cy, cz, s, shiftX, shiftY),
      b: scalePt3(cl.b, cx, cy, cz, s, shiftX, shiftY),
      radius: cl.radius * s,
    })),
  }
}

export function scaleCerosSceneExtras(
  scene: CerosSceneExtras,
  cx: number,
  cy: number,
  cz: number,
  s: number,
  shiftX: number,
  shiftY: number,
): CerosSceneExtras {
  return {
    ...scene,
    freeCurves: scene.freeCurves.map((c) => ({
      ...c,
      pts: scaleFlatPts(c.pts, cx, cy, cz, s, shiftX, shiftY),
      ...(c.controlCage ? { controlCage: scaleFlatPts(c.controlCage, cx, cy, cz, s, shiftX, shiftY) } : {}),
      ...(c.controlPoints
        ? {
            controlPoints: c.controlPoints.map(
              (cp) => [(cp[0] - cx) * s + shiftX, (cp[1] - cy) * s + shiftY, (cp[2] - cz) * s, cp[3]] as [number, number, number, number],
            ),
          }
        : {}),
    })),
    anchors: scene.anchors.map((a) => ({
      ...a,
      point: scalePt3(a.point, cx, cy, cz, s, shiftX, shiftY),
      ...(a.pointB ? { pointB: scalePt3(a.pointB, cx, cy, cz, s, shiftX, shiftY) } : {}),
    })),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 4× SSAA 过程式曲面检测贴图（Zebra 斑马纹 / 解析曲率 / 高斯曲率 / 3D 打印悬垂角）
// ─────────────────────────────────────────────────────────────────────────────

type RampTex = { rgba: Uint8ClampedArray; w: number; h: number }

const rampCache = new Map<string, RampTex>()

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / Math.max(1e-6, edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

function lerpRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  const u = Math.min(1, Math.max(0, t))
  return [
    Math.round(a[0] + (b[0] - a[0]) * u),
    Math.round(a[1] + (b[1] - a[1]) * u),
    Math.round(a[2] + (b[2] - a[2]) * u),
  ]
}

function sampleStops(stops: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }>, t: number): [number, number, number] {
  const u = Math.min(1, Math.max(0, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i]!
    const s1 = stops[i + 1]!
    if (u <= s1.at) {
      const local = (u - s0.at) / Math.max(1e-6, s1.at - s0.at)
      return lerpRgb(s0.rgb, s1.rgb, local)
    }
  }
  const last = stops[stops.length - 1]!.rgb
  return [last[0], last[1], last[2]]
}

/**
 * 构造 2048×32 二维反射-菲涅尔查找纹理：
 * 横轴 u ∈ [0,1] 对应连续反射方向投影 (R·axis + 1)/2，无 2π 跳变；
 * 纵轴 v ∈ [0,1] 对应视线掠射因子 |N·I|，掠射边缘轻微压暗让立体体积一目了然，同时完全不受阴影黑斑干扰。
 */
function getZebraTexture(stripes: number, tint?: [number, number, number]): RampTex {
  const key = `zebra:${stripes}:${tint ? tint.join(',') : 'bw'}`
  const hit = rampCache.get(key)
  if (hit) return hit
  const w = 2048
  const h = 32
  const rgba = new Uint8ClampedArray(w * h * 4)
  const darkBase: [number, number, number] = tint
    ? [Math.round(tint[0] * 0.16), Math.round(tint[1] * 0.18), Math.round(tint[2] * 0.22)]
    : [18, 23, 33]
  const lightBase: [number, number, number] = tint
    ? [Math.min(255, Math.round(tint[0] * 0.55 + 115)), Math.min(255, Math.round(tint[1] * 0.55 + 115)), Math.min(255, Math.round(tint[2] * 0.55 + 112))]
    : [247, 246, 240]

  for (let y = 0; y < h; y++) {
    const ndoti = y / (h - 1)
    const form = 0.76 + 0.24 * Math.pow(ndoti, 0.55)
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1)
      const phase = (u * stripes) % 1
      // 对称平滑方波，过渡带 ±0.055 消除高频锯齿
      const rise = smoothstep(0.0, 0.065, phase)
      const fall = 1 - smoothstep(0.5 - 0.032, 0.5 + 0.032, phase)
      const band = Math.min(rise, fall)
      const rgb = lerpRgb(darkBase, lightBase, band)
      const off = (y * w + x) * 4
      rgba[off] = Math.round(rgb[0] * form)
      rgba[off + 1] = Math.round(rgb[1] * form)
      rgba[off + 2] = Math.round(rgb[2] * form)
      rgba[off + 3] = 255
    }
  }
  const out = { rgba, w, h }
  rampCache.set(key, out)
  return out
}

const CURVATURE_STOPS = [
  { at: 0.0, rgb: [29, 78, 216] as const },   // 钴蓝（平坦 / 低曲率区）
  { at: 0.25, rgb: [6, 182, 212] as const },  // 青蓝
  { at: 0.5, rgb: [16, 185, 129] as const },  // 翠绿（中等曲率过渡区）
  { at: 0.76, rgb: [245, 158, 11] as const }, // 琥珀橙（高曲率弯头区）
  { at: 1.0, rgb: [239, 68, 68] as const },   // 朱红（急弯 / 圆角应力集中区）
]

const GAUSSIAN_STOPS = [
  { at: 0.0, rgb: [37, 99, 235] as const },   // 负高斯曲率（双曲鞍面 K < 0，如汇流集气过渡区）
  { at: 0.3, rgb: [56, 189, 248] as const },
  { at: 0.5, rgb: [226, 232, 240] as const }, // 零高斯曲率（可展柱面 / 锥面 / 平面 K ≈ 0）
  { at: 0.72, rgb: [251, 191, 36] as const },
  { at: 1.0, rgb: [220, 38, 38] as const },   // 正高斯曲率（椭圆凸面 / 球面圆角 K > 0）
]

const OVERHANG_STOPS = [
  { at: 0.0, rgb: [203, 213, 225] as const }, // 朝上与竖直安全壁面（钢灰白）
  { at: 0.38, rgb: [16, 185, 129] as const }, // <= 35° 自支撑安全悬垂（翠绿）
  { at: 0.55, rgb: [245, 158, 11] as const }, // 35°..阈值 临界悬垂（琥珀黄）
  { at: 0.72, rgb: [239, 68, 68] as const },  // > 阈值 需支撑危险悬垂（警示红）
  { at: 1.0, rgb: [185, 28, 28] as const },   // 水平悬空顶面 90°（深红）
]

function getHeatmapTexture(kind: 'curvature' | 'gaussian' | 'overhang'): RampTex {
  const key = `heat:${kind}`
  const hit = rampCache.get(key)
  if (hit) return hit
  const w = 512
  const h = 32
  const rgba = new Uint8ClampedArray(w * h * 4)
  const stops = kind === 'curvature' ? CURVATURE_STOPS : kind === 'gaussian' ? GAUSSIAN_STOPS : OVERHANG_STOPS
  for (let y = 0; y < h; y++) {
    const ndoti = y / (h - 1)
    const form = 0.72 + 0.28 * Math.pow(ndoti, 0.55)
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1)
      const rgb = sampleStops(stops, u)
      const off = (y * w + x) * 4
      rgba[off] = Math.round(rgb[0] * form)
      rgba[off + 1] = Math.round(rgb[1] * form)
      rgba[off + 2] = Math.round(rgb[2] * form)
      rgba[off + 3] = 255
    }
  }
  const out = { rgba, w, h }
  rampCache.set(key, out)
  return out
}

/** 对没有 _CEROS_CURVATURE 的普通网格，利用邻接边法线变化率与边长比估算离散曲率，使任意模型也支持 surface="curvature"。 */
export function estimateDiscreteCurvatures(
  positions: Float32Array,
  normals: Float32Array,
  indices: Uint32Array,
): Float32Array {
  const vCount = Math.floor(positions.length / 3)
  const out = new Float32Array(vCount * 2)
  if (vCount === 0 || indices.length < 3) return out
  const sumH = new Float32Array(vCount)
  const minK = new Float32Array(vCount).fill(Infinity)
  const maxK = new Float32Array(vCount).fill(-Infinity)
  const deg = new Uint16Array(vCount)

  const recordPair = (a: number, b: number) => {
    const dx = positions[b * 3]! - positions[a * 3]!
    const dy = positions[b * 3 + 1]! - positions[a * 3 + 1]!
    const dz = positions[b * 3 + 2]! - positions[a * 3 + 2]!
    const dist2 = dx * dx + dy * dy + dz * dz
    if (dist2 <= 1e-10) return
    const dnx = normals[b * 3]! - normals[a * 3]!
    const dny = normals[b * 3 + 1]! - normals[a * 3 + 1]!
    const dnz = normals[b * 3 + 2]! - normals[a * 3 + 2]!
    // 法线方向导数 κ_n ≈ ((n_b - n_a) · (p_b - p_a)) / |p_b - p_a|²
    const kn = (dnx * dx + dny * dy + dnz * dz) / dist2
    for (const v of [a, b]) {
      sumH[v]! += Math.abs(kn)
      if (kn < minK[v]!) minK[v] = kn
      if (kn > maxK[v]!) maxK[v] = kn
      deg[v]!++
    }
  }

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i]!
    const i1 = indices[i + 1]!
    const i2 = indices[i + 2]!
    recordPair(i0, i1)
    recordPair(i1, i2)
    recordPair(i2, i0)
  }
  for (let v = 0; v < vCount; v++) {
    const c = deg[v]!
    if (c > 0) {
      out[v * 2] = sumH[v]! / c
      out[v * 2 + 1] = minK[v]! * maxK[v]!
    }
  }
  return out
}

/** 计算全模型鲁棒曲率归一化区间（取 95% 分位，防止极小倒角奇点把主管道曲率压平）。 */
export function computeCurvatureRange(curvaturesList: Array<Float32Array | undefined>): { maxAbsH: number; maxAbsK: number } {
  const hs: number[] = []
  const ks: number[] = []
  for (const arr of curvaturesList) {
    if (!arr || arr.length < 2) continue
    const step = Math.max(1, Math.floor(arr.length / 2 / 4096))
    for (let i = 0; i < arr.length / 2; i += step) {
      const h = Math.abs(arr[i * 2]!)
      const k = Math.abs(arr[i * 2 + 1]!)
      if (Number.isFinite(h) && h > 1e-7) hs.push(h)
      if (Number.isFinite(k) && k > 1e-9) ks.push(k)
    }
  }
  hs.sort((a, b) => a - b)
  ks.sort((a, b) => a - b)
  const p94 = (list: number[], fallback: number) =>
    list.length === 0 ? fallback : Math.max(fallback * 1e-4, list[Math.min(list.length - 1, Math.floor(list.length * 0.94))]!)
  return {
    maxAbsH: p94(hs, 1),
    maxAbsK: p94(ks, 1),
  }
}

export type SurfaceOverrideOut = {
  uvs?: Float32Array
  texture?: Uint8ClampedArray | null
  tw?: number
  th?: number
  albedoMap?: {
    rgba: Uint8ClampedArray
    w: number
    h: number
    flipY: boolean
    repeatU: number
    repeatV: number
    offsetU: number
    offsetV: number
    wrapS: number
    wrapT: number
  }
  shaded: boolean
  r: number
  g: number
  b: number
  a: number
  depthWrite: boolean
  castShadow: boolean
  material: 'lambert' | 'plastic' | 'metal'
  roughness: number
}

export function buildSurfaceOverride(opts: {
  spec: CadSurfaceSpec
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  curvatures?: Float32Array
  curvRange: { maxAbsH: number; maxAbsK: number }
  baseRgba: [number, number, number, number]
  toLayer: Mat4
  originX: number
  originY: number
  layer: LayerLayoutNode
  perspective: Perspective
  transformPoint: TransformPointFn
  transformNormal: TransformNormalFn
}): SurfaceOverrideOut {
  const { spec, positions, normals, indices, baseRgba, toLayer, originX, originY, layer, perspective, transformPoint, transformNormal } = opts
  const vCount = Math.floor(positions.length / 3)
  if (spec.kind === 'blueprint') {
    return {
      shaded: false,
      r: 246,
      g: 245,
      b: 239,
      a: baseRgba[3],
      depthWrite: baseRgba[3] >= 250,
      castShadow: false,
      material: 'lambert',
      roughness: 1,
    }
  }
  if (spec.kind === 'xray') {
    return {
      shaded: true,
      r: Math.min(255, Math.round(baseRgba[0] * 0.65 + 78)),
      g: Math.min(255, Math.round(baseRgba[1] * 0.72 + 88)),
      b: Math.min(255, Math.round(baseRgba[2] * 0.8 + 96)),
      a: Math.min(baseRgba[3], 92),
      depthWrite: false,
      castShadow: false,
      material: 'plastic',
      roughness: 0.35,
    }
  }

  const px = layer.width / 2 + (layer.vanishX ?? 0)
  const py = layer.height / 2 + (layer.vanishY ?? 0)
  const parallel = perspective === 'parallel'
  const eyeZ = parallel ? 0 : perspective
  const uvs = new Float32Array(vCount * 2)

  const computeViewAndFresnel = (i: number) => {
    const p = transformPoint(toLayer, originX, originY, positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!)
    const n = transformNormal(toLayer, normals[i * 3] ?? 0, normals[i * 3 + 1] ?? 0, normals[i * 3 + 2] ?? 1)
    let ix = 0
    let iy = 0
    let iz = -1
    if (!parallel) {
      const dx = p.x - px
      const dy = p.y - py
      const dz = p.z - eyeZ
      const len = Math.hypot(dx, dy, dz) || 1
      ix = dx / len
      iy = dy / len
      iz = dz / len
    }
    const ndoti = n.x * ix + n.y * iy + n.z * iz
    return { n, ix, iy, iz, ndoti, fresnel: Math.min(1, Math.max(0, Math.abs(ndoti))) }
  }

  if (spec.kind === 'zebra') {
    const invSqrt2 = Math.SQRT1_2
    for (let i = 0; i < vCount; i++) {
      const { n, ix, iy, iz, ndoti, fresnel } = computeViewAndFresnel(i)
      const rx = ix - 2 * ndoti * n.x
      const ry = iy - 2 * ndoti * n.y
      const rz = iz - 2 * ndoti * n.z
      const t =
        spec.axis === 'x'
          ? rx
          : spec.axis === 'z'
            ? rz
            : spec.axis === 'diag'
              ? (rx - ry) * invSqrt2
              : -ry
      uvs[i * 2] = Math.min(1, Math.max(0, 0.5 * (t + 1)))
      uvs[i * 2 + 1] = fresnel
    }
    const tex = getZebraTexture(spec.stripes, spec.metalMix ? [baseRgba[0], baseRgba[1], baseRgba[2]] : undefined)
    if (spec.metalMix) {
      return {
        uvs,
        albedoMap: {
          rgba: tex.rgba,
          w: tex.w,
          h: tex.h,
          flipY: false,
          repeatU: 1,
          repeatV: 1,
          offsetU: 0,
          offsetV: 0,
          wrapS: 1001,
          wrapT: 1001,
        },
        shaded: true,
        r: 255,
        g: 255,
        b: 255,
        a: baseRgba[3],
        depthWrite: baseRgba[3] >= 250,
        castShadow: true,
        material: 'metal',
        roughness: 0.24,
      }
    }
    return {
      uvs,
      texture: tex.rgba,
      tw: tex.w,
      th: tex.h,
      shaded: false,
      r: 255,
      g: 255,
      b: 255,
      a: baseRgba[3],
      depthWrite: baseRgba[3] >= 250,
      castShadow: true,
      material: 'lambert',
      roughness: 1,
    }
  }

  if (spec.kind === 'overhang') {
    // 模型局部空间（glTF Y-up）中 +Y 为打印平台竖直向上法向；贴在底板 y ≈ minY 处接触热床的底面不算悬空悬垂
    let minY = Infinity
    let maxY = -Infinity
    for (let i = 0; i < vCount; i++) {
      const y = positions[i * 3 + 1]!
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
    const bedTol = minY + Math.max(1e-4, (maxY - minY) * 0.015)
    const thresh = Math.max(10, spec.thresholdDeg)
    for (let i = 0; i < vCount; i++) {
      const { fresnel } = computeViewAndFresnel(i)
      const yPos = positions[i * 3 + 1]!
      const nyLocal = Math.max(-1, Math.min(1, normals[i * 3 + 1] ?? 0))
      let u = 0
      if (nyLocal < -0.04 && yPos > bedTol) {
        const overhangDeg = (Math.asin(Math.min(1, -nyLocal)) * 180) / Math.PI
        if (overhangDeg <= thresh) {
          u = 0.12 + 0.43 * (overhangDeg / thresh)
        } else {
          u = 0.55 + 0.45 * Math.min(1, (overhangDeg - thresh) / Math.max(10, 90 - thresh))
        }
      }
      uvs[i * 2] = Math.min(1, Math.max(0, u))
      uvs[i * 2 + 1] = fresnel
    }
    const tex = getHeatmapTexture('overhang')
    return {
      uvs,
      texture: tex.rgba,
      tw: tex.w,
      th: tex.h,
      shaded: false,
      r: 255,
      g: 255,
      b: 255,
      a: baseRgba[3],
      depthWrite: baseRgba[3] >= 250,
      castShadow: true,
      material: 'lambert',
      roughness: 1,
    }
  }

  // curvature (平均曲率 |H|) 或 gaussian (有符号高斯曲率 K)
  const curv =
    opts.curvatures && opts.curvatures.length >= vCount * 2
      ? opts.curvatures
      : estimateDiscreteCurvatures(positions, normals, indices)
  const maxH = Math.max(1e-6, opts.curvRange.maxAbsH)
  const maxK = Math.max(1e-8, opts.curvRange.maxAbsK)
  for (let i = 0; i < vCount; i++) {
    const { fresnel } = computeViewAndFresnel(i)
    let u = 0
    if (spec.kind === 'curvature') {
      const absH = Math.abs(curv[i * 2] ?? 0)
      // 幂次压缩让温和弯曲与急弯都拥有丰富色阶
      u = Math.pow(Math.min(1, absH / maxH), 0.62)
    } else {
      const k = curv[i * 2 + 1] ?? 0
      const signed = Math.sign(k) * Math.pow(Math.min(1, Math.abs(k) / maxK), 0.5)
      u = 0.5 + 0.5 * signed
    }
    uvs[i * 2] = Math.min(1, Math.max(0, u))
    uvs[i * 2 + 1] = fresnel
  }
  const tex = getHeatmapTexture(spec.kind)
  return {
    uvs,
    texture: tex.rgba,
    tw: tex.w,
    th: tex.h,
    shaded: false,
    r: 255,
    g: 255,
    b: 255,
    a: baseRgba[3],
    depthWrite: baseRgba[3] >= 250,
    castShadow: true,
    material: 'lambert',
    roughness: 1,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 动态三维剖切（clip-plane）三角网精确裁剪 + 闭合环拼接 + 45° 机械剖面斜线封口
// ─────────────────────────────────────────────────────────────────────────────

export type ResolvedClipPlane = {
  nx: number
  ny: number
  nz: number
  /** 局部网格空间平面常数：保留 nx*x + ny*y + nz*z - planeD <= 0 的半空间。 */
  planeD: number
  hatch: boolean
}

export type CutSegment3D = {
  ax: number
  ay: number
  az: number
  bx: number
  by: number
  bz: number
}

export type SectionCapGroup = {
  plane: ResolvedClipPlane
  segments: CutSegment3D[]
  color: [number, number, number, number]
  fillNone?: boolean
  toLayer: Mat4
  originX: number
  originY: number
  owner: number
}

export type AssemblyBounds3D = {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
}

export function resolveModelClipPlane(
  spec: ClipPlaneSpec,
  prims: ReadonlyArray<{ positions: Float32Array; assemblyBounds?: AssemblyBounds3D }>,
): ResolvedClipPlane | null {
  const len = Math.hypot(spec.nx, spec.ny, spec.nz)
  if (!(len > 1e-6)) return null
  const nx = spec.nx / len
  const ny = spec.ny / len
  const nz = spec.nz / len
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  const shared = prims[0]?.assemblyBounds
  if (shared && Number.isFinite(shared.minX)) {
    minX = shared.minX
    minY = shared.minY
    minZ = shared.minZ
    maxX = shared.maxX
    maxY = shared.maxY
    maxZ = shared.maxZ
  } else {
    for (const prim of prims) {
      const pos = prim.positions
      for (let i = 0; i + 2 < pos.length; i += 3) {
        const x = pos[i]!, y = pos[i + 1]!, z = pos[i + 2]!
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (z < minZ) minZ = z
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
        if (z > maxZ) maxZ = z
      }
    }
  }
  if (!Number.isFinite(minX)) return null
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const cz = (minZ + maxZ) * 0.5
  const halfSpan = 0.5 * (Math.abs(nx) * (maxX - minX) + Math.abs(ny) * (maxY - minY) + Math.abs(nz) * (maxZ - minZ))
  const centerDot = nx * cx + ny * cy + nz * cz
  const planeD = spec.unit === 'px' ? centerDot + spec.offset : centerDot + spec.offset * Math.max(1e-4, halfSpan)
  return { nx, ny, nz, planeD, hatch: spec.hatch }
}

export function clipMeshByPlane(opts: {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  uvs?: Float32Array
  colors?: Float32Array
  curvatures?: Float32Array
  plane: ResolvedClipPlane
}): {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  uvs?: Float32Array
  colors?: Float32Array
  curvatures?: Float32Array
  cutSegments: CutSegment3D[]
} {
  const { positions, normals, indices, uvs, colors, curvatures, plane } = opts
  const vCount = Math.floor(positions.length / 3)
  const dist = new Float32Array(vCount)
  let anyOut = false
  let anyIn = false
  for (let i = 0; i < vCount; i++) {
    const d =
      plane.nx * positions[i * 3]! +
      plane.ny * positions[i * 3 + 1]! +
      plane.nz * positions[i * 3 + 2]! -
      plane.planeD
    dist[i] = d
    if (d > 1e-6) anyOut = true
    else anyIn = true
  }
  if (!anyOut) {
    return { positions, normals, indices, uvs, colors, curvatures, cutSegments: [] }
  }
  if (!anyIn) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      indices: new Uint32Array(0),
      cutSegments: [],
    }
  }

  const posOut = Array.from(positions)
  const norOut = Array.from(normals)
  const uvOut = uvs && uvs.length >= vCount * 2 ? Array.from(uvs) : null
  const colOut = colors && colors.length >= vCount * 3 ? Array.from(colors) : null
  const curOut = curvatures && curvatures.length >= vCount * 2 ? Array.from(curvatures) : null
  const idxOut: number[] = []
  const cutSegments: CutSegment3D[] = []
  const edgeMidCache = new Map<string, number>()

  const interpVert = (a: number, b: number): number => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`
    const hit = edgeMidCache.get(key)
    if (hit !== undefined) return hit
    const da = dist[a]!
    const db = dist[b]!
    const denom = da - db
    const t = Math.abs(denom) < 1e-12 ? 0.5 : Math.min(1, Math.max(0, da / denom))
    const id = posOut.length / 3
    posOut.push(
      positions[a * 3]! + (positions[b * 3]! - positions[a * 3]!) * t,
      positions[a * 3 + 1]! + (positions[b * 3 + 1]! - positions[a * 3 + 1]!) * t,
      positions[a * 3 + 2]! + (positions[b * 3 + 2]! - positions[a * 3 + 2]!) * t,
    )
    const nx = (normals[a * 3] ?? 0) + ((normals[b * 3] ?? 0) - (normals[a * 3] ?? 0)) * t
    const ny = (normals[a * 3 + 1] ?? 0) + ((normals[b * 3 + 1] ?? 0) - (normals[a * 3 + 1] ?? 0)) * t
    const nz = (normals[a * 3 + 2] ?? 0) + ((normals[b * 3 + 2] ?? 0) - (normals[a * 3 + 2] ?? 0)) * t
    const nl = Math.hypot(nx, ny, nz) || 1
    norOut.push(nx / nl, ny / nl, nz / nl)
    if (uvOut) {
      uvOut.push(
        uvs![a * 2]! + (uvs![b * 2]! - uvs![a * 2]!) * t,
        uvs![a * 2 + 1]! + (uvs![b * 2 + 1]! - uvs![a * 2 + 1]!) * t,
      )
    }
    if (colOut) {
      colOut.push(
        colors![a * 3]! + (colors![b * 3]! - colors![a * 3]!) * t,
        colors![a * 3 + 1]! + (colors![b * 3 + 1]! - colors![a * 3 + 1]!) * t,
        colors![a * 3 + 2]! + (colors![b * 3 + 2]! - colors![a * 3 + 2]!) * t,
      )
    }
    if (curOut) {
      curOut.push(
        curvatures![a * 2]! + (curvatures![b * 2]! - curvatures![a * 2]!) * t,
        curvatures![a * 2 + 1]! + (curvatures![b * 2 + 1]! - curvatures![a * 2 + 1]!) * t,
      )
    }
    edgeMidCache.set(key, id)
    return id
  }

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const tri = [indices[i]!, indices[i + 1]!, indices[i + 2]!]
    const inside = [dist[tri[0]!]! <= 1e-6, dist[tri[1]!]! <= 1e-6, dist[tri[2]!]! <= 1e-6]
    const inCount = (inside[0] ? 1 : 0) + (inside[1] ? 1 : 0) + (inside[2] ? 1 : 0)
    if (inCount === 3) {
      idxOut.push(tri[0]!, tri[1]!, tri[2]!)
      continue
    }
    if (inCount === 0) continue

    // Sutherland-Hodgman 单平面裁剪，保持绕序并记录落在剖切面上的有向交线边
    const poly: number[] = []
    let enterId = -1
    let exitId = -1
    for (let k = 0; k < 3; k++) {
      const cur = tri[k]!
      const nxt = tri[(k + 1) % 3]!
      const curIn = inside[k]!
      const nxtIn = inside[(k + 1) % 3]!
      if (curIn && nxtIn) {
        poly.push(nxt)
      } else if (curIn && !nxtIn) {
        exitId = interpVert(cur, nxt)
        poly.push(exitId)
      } else if (!curIn && nxtIn) {
        enterId = interpVert(cur, nxt)
        poly.push(enterId, nxt)
      }
    }
    for (let k = 1; k + 1 < poly.length; k++) {
      idxOut.push(poly[0]!, poly[k]!, poly[k + 1]!)
    }
    if (exitId >= 0 && enterId >= 0 && exitId !== enterId) {
      cutSegments.push({
        ax: posOut[exitId * 3]!,
        ay: posOut[exitId * 3 + 1]!,
        az: posOut[exitId * 3 + 2]!,
        bx: posOut[enterId * 3]!,
        by: posOut[enterId * 3 + 1]!,
        bz: posOut[enterId * 3 + 2]!,
      })
    }
  }

  return {
    positions: Float32Array.from(posOut),
    normals: Float32Array.from(norOut),
    indices: Uint32Array.from(idxOut),
    ...(uvOut ? { uvs: Float32Array.from(uvOut) } : {}),
    ...(colOut ? { colors: Float32Array.from(colOut) } : {}),
    ...(curOut ? { curvatures: Float32Array.from(curOut) } : {}),
    cutSegments,
  }
}

function clipPolylinePlane(pts: Float32Array, plane: ResolvedClipPlane): Float32Array[] {
  const out: Float32Array[] = []
  let run: number[] = []
  const n = Math.floor(pts.length / 3)
  if (n < 2) return out
  const evalD = (idx: number) =>
    plane.nx * pts[idx * 3]! + plane.ny * pts[idx * 3 + 1]! + plane.nz * pts[idx * 3 + 2]! - plane.planeD

  for (let i = 0; i < n - 1; i++) {
    const d0 = evalD(i)
    const d1 = evalD(i + 1)
    const in0 = d0 <= 1e-5
    const in1 = d1 <= 1e-5
    const x0 = pts[i * 3]!, y0 = pts[i * 3 + 1]!, z0 = pts[i * 3 + 2]!
    const x1 = pts[(i + 1) * 3]!, y1 = pts[(i + 1) * 3 + 1]!, z1 = pts[(i + 1) * 3 + 2]!
    if (in0 && in1) {
      if (run.length === 0) run.push(x0, y0, z0)
      run.push(x1, y1, z1)
    } else if (in0 && !in1) {
      if (run.length === 0) run.push(x0, y0, z0)
      const t = Math.min(1, Math.max(0, d0 / (d0 - d1)))
      run.push(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t)
      if (run.length >= 6) out.push(Float32Array.from(run))
      run = []
    } else if (!in0 && in1) {
      const t = Math.min(1, Math.max(0, d0 / (d0 - d1)))
      run = [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t, x1, y1, z1]
    }
  }
  if (run.length >= 6) out.push(Float32Array.from(run))
  return out
}

function truncatePolylineByGrow(pts: Float32Array, grow: number): Float32Array | null {
  if (grow >= 0.999) return pts
  if (grow <= 0.001 || pts.length < 6) return null
  const n = Math.floor(pts.length / 3)
  const segLens = new Float32Array(n - 1)
  let total = 0
  for (let i = 0; i < n - 1; i++) {
    const l = Math.hypot(
      pts[(i + 1) * 3]! - pts[i * 3]!,
      pts[(i + 1) * 3 + 1]! - pts[i * 3 + 1]!,
      pts[(i + 1) * 3 + 2]! - pts[i * 3 + 2]!,
    )
    segLens[i] = l
    total += l
  }
  if (total <= 1e-6) return null
  let remain = total * grow
  const out: number[] = [pts[0]!, pts[1]!, pts[2]!]
  for (let i = 0; i < n - 1; i++) {
    const l = segLens[i]!
    if (remain >= l) {
      out.push(pts[(i + 1) * 3]!, pts[(i + 1) * 3 + 1]!, pts[(i + 1) * 3 + 2]!)
      remain -= l
    } else {
      if (l > 1e-8 && remain > 1e-8) {
        const t = remain / l
        out.push(
          pts[i * 3]! + (pts[(i + 1) * 3]! - pts[i * 3]!) * t,
          pts[i * 3 + 1]! + (pts[(i + 1) * 3 + 1]! - pts[i * 3 + 1]!) * t,
          pts[i * 3 + 2]! + (pts[(i + 1) * 3 + 2]! - pts[i * 3 + 2]!) * t,
        )
      }
      break
    }
  }
  return out.length >= 6 ? Float32Array.from(out) : null
}

/** 把散落的剖切面交线段拼接成闭合多边形环（含薄壁壳内外双环，兼容未焊接 B-Rep 接缝微隙，消除跨帧闪烁）。 */
function stitchCutLoops(segments: CutSegment3D[]): Array<Array<[number, number, number]>> {
  if (segments.length < 3) return []
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (const s of segments) {
    minX = Math.min(minX, s.ax, s.bx)
    minY = Math.min(minY, s.ay, s.by)
    minZ = Math.min(minZ, s.az, s.bz)
    maxX = Math.max(maxX, s.ax, s.bx)
    maxY = Math.max(maxY, s.ay, s.by)
    maxZ = Math.max(maxZ, s.az, s.bz)
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1
  const minSegLen2 = (diag * 1e-6) ** 2
  const segs: CutSegment3D[] = []
  for (const s of segments) {
    const dx = s.bx - s.ax
    const dy = s.by - s.ay
    const dz = s.bz - s.az
    if (dx * dx + dy * dy + dz * dz >= minSegLen2) segs.push(s)
  }
  if (segs.length < 3) return []

  // 两阶段精确欧氏距离定向链式拼接 + 未焊接 B-Rep 接缝桥接，彻底移除 Math.round 哈希格点边界抖动
  const tightTol = Math.max(diag * 1.5e-3, 1e-5)
  const tightTol2 = tightTol * tightTol
  const bridgeTol = Math.max(diag * 3.0e-2, 1e-4)
  const bridgeTol2 = bridgeTol * bridgeTol
  const selfCloseTol = Math.max(diag * 0.08, 1e-4)
  const selfCloseTol2 = selfCloseTol * selfCloseTol

  const dist2 = (p: [number, number, number], x: number, y: number, z: number) => {
    const dx = p[0] - x
    const dy = p[1] - y
    const dz = p[2] - z
    return dx * dx + dy * dy + dz * dz
  }

  const used = new Uint8Array(segs.length)
  const findBest = (
    tip: [number, number, number],
    maxD2: number,
    forward: boolean,
  ): { idx: number; flip: boolean; d2: number; directed: boolean } | null => {
    let bestDirIdx = -1
    let bestDirFlip = false
    let bestDirD2 = maxD2
    let bestAnyIdx = -1
    let bestAnyFlip = false
    let bestAnyD2 = maxD2

    for (let j = 0; j < segs.length; j++) {
      if (used[j]) continue
      const s = segs[j]!
      const da = dist2(tip, s.ax, s.ay, s.az)
      const db = dist2(tip, s.bx, s.by, s.bz)
      // forward 延伸优先连接 s.a -> s.b；backward 延伸优先连接 s.b -> s.a
      if (forward) {
        if (da <= bestDirD2) {
          bestDirD2 = da
          bestDirIdx = j
          bestDirFlip = false
        }
        if (db <= bestAnyD2) {
          bestAnyD2 = db
          bestAnyIdx = j
          bestAnyFlip = true
        }
      } else {
        if (db <= bestDirD2) {
          bestDirD2 = db
          bestDirIdx = j
          bestDirFlip = false
        }
        if (da <= bestAnyD2) {
          bestAnyD2 = da
          bestAnyIdx = j
          bestAnyFlip = true
        }
      }
    }

    if (bestDirIdx >= 0) {
      return { idx: bestDirIdx, flip: bestDirFlip, d2: bestDirD2, directed: true }
    }
    if (bestAnyIdx >= 0) {
      return { idx: bestAnyIdx, flip: bestAnyFlip, d2: bestAnyD2, directed: false }
    }
    return null
  }

  const loops: Array<Array<[number, number, number]>> = []
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue
    used[i] = 1
    const s0 = segs[i]!
    const chain: Array<[number, number, number]> = [
      [s0.ax, s0.ay, s0.az],
      [s0.bx, s0.by, s0.bz],
    ]
    let closed = false

    while (chain.length < segs.length + 3) {
      const start = chain[0]!
      const tip = chain[chain.length - 1]!
      const closeD2 = dist2(tip, start[0], start[1], start[2])

      // 阶段 1：优先紧容差向前延伸（同向优先，避免跳到相邻内壁）
      const fwdTight = findBest(tip, tightTol2, true)
      if (fwdTight && !(chain.length >= 3 && closeD2 <= tightTol2 && closeD2 <= fwdTight.d2)) {
        used[fwdTight.idx] = 1
        const s = segs[fwdTight.idx]!
        chain.push(fwdTight.flip ? [s.ax, s.ay, s.az] : [s.bx, s.by, s.bz])
        continue
      }
      if (chain.length >= 3 && closeD2 <= tightTol2) {
        closed = true
        break
      }

      // 阶段 1b：前向遇到断点时先从起点反向用紧容差拼接
      const bwdTight = findBest(start, tightTol2, false)
      if (bwdTight) {
        used[bwdTight.idx] = 1
        const s = segs[bwdTight.idx]!
        chain.unshift(bwdTight.flip ? [s.bx, s.by, s.bz] : [s.ax, s.ay, s.az])
        continue
      }

      // 阶段 2：宽容差桥接未焊接 B-Rep 裁剪面之间的微隙（优先定向续接或闭环）
      const fwdBridge = findBest(tip, bridgeTol2, true)
      const bwdBridge = findBest(start, bridgeTol2, false)
      if (chain.length >= 3 && closeD2 <= bridgeTol2) {
        const bestStep = Math.min(fwdBridge?.d2 ?? Infinity, bwdBridge?.d2 ?? Infinity)
        if (closeD2 <= bestStep) {
          closed = true
          break
        }
      }
      if (fwdBridge && (!bwdBridge || (fwdBridge.directed === bwdBridge.directed ? fwdBridge.d2 <= bwdBridge.d2 : fwdBridge.directed))) {
        used[fwdBridge.idx] = 1
        const s = segs[fwdBridge.idx]!
        chain.push(fwdBridge.flip ? [s.ax, s.ay, s.az] : [s.bx, s.by, s.bz])
        continue
      }
      if (bwdBridge) {
        used[bwdBridge.idx] = 1
        const s = segs[bwdBridge.idx]!
        chain.unshift(bwdBridge.flip ? [s.bx, s.by, s.bz] : [s.ax, s.ay, s.az])
        continue
      }

      // 阶段 3：兜底自闭环（避免长链因末尾单条裁剪面缝隙导致整环剖面斜线瞬间消失）
      if (chain.length >= 8 && closeD2 <= selfCloseTol2) {
        closed = true
      }
      break
    }

    if (closed && chain.length >= 3) {
      loops.push(chain)
    }
  }
  return loops
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. 4× SSAA 深度遮挡查询、工程基准网格坐标轴、剖面 45° 斜线与 Ceros NURBS 精确线框绘制
// ─────────────────────────────────────────────────────────────────────────────

export type NurbsDrawJob = {
  ceros?: CerosMeshExtras
  cerosScene?: CerosSceneExtras
  nurbs: NurbsOverlaySpec
  clipPlane?: ResolvedClipPlane
  toLayer: Mat4
  originX: number
  originY: number
  owner: number
  baseRgba: [number, number, number, number]
  opacity: number
  fillNone?: boolean
  strokeRgb?: [number, number, number]
}

export type HiDepthContext = {
  canvas: Canvas
  depth: Float32Array
  owners: Int16Array
  pw: number
  ph: number
  layer: LayerLayoutNode
  perspective: Perspective
  originX: number
  originY: number
  viewW: number
  viewH: number
  /** 深度缓冲覆盖的视图窗口（当矢量画布因自由空间曲线向外扩宽时，与 canvas 窗口分离以保持亚像素对齐）。 */
  depthOriginX?: number
  depthOriginY?: number
  depthViewW?: number
  depthViewH?: number
  transformPoint: TransformPointFn
  transformNormal: TransformNormalFn
}

type ScreenRun = {
  points: Array<{ x: number; y: number }>
  visible: boolean
}

function projectCameraSpaceToCanvas(
  p: Vec3,
  hctx: HiDepthContext,
): { cx: number; cy: number; hx: number; hy: number; z: number } | null {
  const px = hctx.layer.width / 2 + (hctx.layer.vanishX ?? 0)
  const py = hctx.layer.height / 2 + (hctx.layer.vanishY ?? 0)
  if (behindCamera(p.z, hctx.perspective)) return null
  const q = project(px, py, hctx.perspective, p)
  if (!q) return null
  const scaleX = hctx.canvas.width / Math.max(hctx.viewW, 1e-3)
  const scaleY = hctx.canvas.height / Math.max(hctx.viewH, 1e-3)
  const cx = (q.x - hctx.originX) * scaleX
  const cy = (q.y - hctx.originY) * scaleY
  const dOriginX = hctx.depthOriginX ?? hctx.originX
  const dOriginY = hctx.depthOriginY ?? hctx.originY
  const dViewW = hctx.depthViewW ?? hctx.viewW
  const dViewH = hctx.depthViewH ?? hctx.viewH
  const hx = hctx.pw > 0 ? Math.round(((q.x - dOriginX) / Math.max(dViewW, 1e-3)) * hctx.pw) : -1
  const hy = hctx.ph > 0 ? Math.round(((q.y - dOriginY) / Math.max(dViewH, 1e-3)) * hctx.ph) : -1
  return { cx, cy, hx, hy, z: p.z }
}

/**
 * 查询三维相机空间点在 4× SSAA 深度缓冲上是否可见。
 * 对贴附在自身曲面上的 B-Rep 棱线 / 等参线允许极小的正法向容差，彻底消除三角化弦高误差造成的断续闪烁。
 */
export function isCameraPointVisible(
  p: Vec3,
  hctx: HiDepthContext,
  selfOwner: number,
  bias = 2.4,
): boolean {
  const proj = projectCameraSpaceToCanvas(p, hctx)
  if (!proj) return false
  const { hx, hy, z } = proj
  if (hx < 0 || hy < 0 || hx >= hctx.pw || hy >= hctx.ph) return true
  // 在 3×3 超采样邻域中只要有一个子像素未遮挡（或归属同一零件且深度在弦高容差内），即判定可见
  for (let dy = -1; dy <= 1; dy++) {
    const yy = hy + dy
    if (yy < 0 || yy >= hctx.ph) continue
    for (let dx = -1; dx <= 1; dx++) {
      const xx = hx + dx
      if (xx < 0 || xx >= hctx.pw) continue
      const idx = yy * hctx.pw + xx
      const stored = hctx.depth[idx]!
      if (stored < -1e20) return true
      const own = hctx.owners[idx]!
      const tol = selfOwner !== 0 && own === selfOwner ? bias * 1.15 : bias * 0.8
      if (z >= stored - tol) return true
    }
  }
  return false
}

/** 将相机空间三维折线按 4× SSAA 深度缓冲拆成连续的可见实线段与被遮挡虚线段。 */
function splitCameraPolylineByDepth(
  camPts: Vec3[],
  hctx: HiDepthContext,
  selfOwner: number,
  bias: number,
  wantHidden: boolean,
): ScreenRun[] {
  const runs: ScreenRun[] = []
  if (camPts.length < 2) return runs
  const parallel = hctx.perspective === 'parallel'
  const nearZ = typeof hctx.perspective === 'number' ? hctx.perspective * (1 - 1e-3) : Infinity

  let curPts: Array<{ x: number; y: number }> = []
  let curVis: boolean | null = null
  const flush = () => {
    if (curPts.length >= 2 && curVis !== null && (curVis || wantHidden)) {
      runs.push({ points: curPts, visible: curVis })
    }
    curPts = []
    curVis = null
  }

  for (let i = 0; i < camPts.length - 1; i++) {
    let a = camPts[i]!
    let b = camPts[i + 1]!
    if (!parallel) {
      const aIn = a.z < nearZ
      const bIn = b.z < nearZ
      if (!aIn && !bIn) {
        flush()
        continue
      }
      if (!aIn || !bIn) {
        const t = (nearZ - a.z) / (b.z - a.z || 1e-8)
        const c = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: nearZ }
        if (!aIn) a = c
        else b = c
      }
    }
    const pa = projectCameraSpaceToCanvas(a, hctx)
    const pb = projectCameraSpaceToCanvas(b, hctx)
    if (!pa || !pb) {
      flush()
      continue
    }
    const cw = hctx.canvas.width
    const ch = hctx.canvas.height
    if (
      (pa.cx < -16 && pb.cx < -16) ||
      (pa.cx > cw + 16 && pb.cx > cw + 16) ||
      (pa.cy < -16 && pb.cy < -16) ||
      (pa.cy > ch + 16 && pb.cy > ch + 16)
    ) {
      flush()
      continue
    }
    const screenDist = Math.hypot(pb.cx - pa.cx, pb.cy - pa.cy)
    const steps = Math.min(32, Math.max(1, Math.ceil(screenDist / 6)))
    for (let s = 0; s < steps; s++) {
      const t0 = s / steps
      const t1 = (s + 1) / steps
      const tm = (t0 + t1) * 0.5
      const mid: Vec3 = {
        x: a.x + (b.x - a.x) * tm,
        y: a.y + (b.y - a.y) * tm,
        z: a.z + (b.z - a.z) * tm,
      }
      const vis = isCameraPointVisible(mid, hctx, selfOwner, bias)
      const p0: Vec3 = { x: a.x + (b.x - a.x) * t0, y: a.y + (b.y - a.y) * t0, z: a.z + (b.z - a.z) * t0 }
      const p1: Vec3 = { x: a.x + (b.x - a.x) * t1, y: a.y + (b.y - a.y) * t1, z: a.z + (b.z - a.z) * t1 }
      const s0 = projectCameraSpaceToCanvas(p0, hctx)
      const s1 = projectCameraSpaceToCanvas(p1, hctx)
      if (!s0 || !s1) continue
      if (curVis === null) {
        curVis = vis
        curPts = [{ x: s0.cx, y: s0.cy }, { x: s1.cx, y: s1.cy }]
      } else if (curVis === vis) {
        curPts.push({ x: s1.cx, y: s1.cy })
      } else {
        flush()
        curVis = vis
        curPts = [{ x: s0.cx, y: s0.cy }, { x: s1.cx, y: s1.cy }]
      }
    }
  }
  flush()
  return runs
}

function strokeRuns(
  ctx: CanvasRenderingContext2D,
  runs: ScreenRun[],
  opts: {
    visibleCss: string
    visibleWidth: number
    visibleDash?: number[]
    hiddenCss?: string
    hiddenWidth?: number
    hiddenDash?: number[]
    scale: number
    cap?: 'butt' | 'round' | 'square'
  },
) {
  for (const visPass of [false, true]) {
    const css = visPass ? opts.visibleCss : opts.hiddenCss
    const w = visPass ? opts.visibleWidth : (opts.hiddenWidth ?? 0)
    if (!css || !(w > 0)) continue
    const dash = visPass ? (opts.visibleDash ?? []) : (opts.hiddenDash ?? [6 * opts.scale, 4 * opts.scale])
    let count = 0
    ctx.beginPath()
    for (const run of runs) {
      if (run.visible !== visPass || run.points.length < 2) continue
      ctx.moveTo(run.points[0]!.x, run.points[0]!.y)
      for (let i = 1; i < run.points.length; i++) ctx.lineTo(run.points[i]!.x, run.points[i]!.y)
      count++
    }
    if (count > 0) {
      ctx.setLineDash(dash)
      ctx.lineCap = opts.cap ?? (dash.length ? 'butt' : 'round')
      ctx.lineJoin = 'round'
      ctx.lineWidth = w * opts.scale
      ctx.strokeStyle = css
      ctx.stroke()
    }
  }
  ctx.setLineDash([])
}

function parseHexOrRgb(raw: string): [number, number, number] {
  const hex6 = /^#([0-9a-f]{6})/i.exec(raw.trim())
  if (hex6) {
    return [
      Number.parseInt(hex6[1]!.slice(0, 2), 16),
      Number.parseInt(hex6[1]!.slice(2, 4), 16),
      Number.parseInt(hex6[1]!.slice(4, 6), 16),
    ]
  }
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(raw.trim())
  if (hex3) {
    return [
      Number.parseInt(hex3[1]! + hex3[1], 16),
      Number.parseInt(hex3[2]! + hex3[2], 16),
      Number.parseInt(hex3[3]! + hex3[3], 16),
    ]
  }
  return [100, 116, 139]
}

/** 在 `<ground grid="..." axes="true">` 上绘制透视工程毫米基准网格与三维 RGB 原点坐标轴（严格受 4× SSAA 深度遮挡）。 */
export function paintGroundGridAndAxes(
  ctx: CanvasRenderingContext2D,
  grounds: ReadonlyArray<{ node: GroundLayoutNode; toLayer: Mat4; opacity?: number }>,
  hctx: HiDepthContext,
) {
  const scale = hctx.canvas.width / Math.max(hctx.viewW, 1e-3)
  for (const g of grounds) {
    const grid = g.node.grid
    const axes = g.node.axes === true
    if (!grid && !axes) continue
    const op = Math.min(1, Math.max(0, (g.opacity ?? 1) * g.node.opacity))
    if (op <= 0.01) continue
    // Ground 局部平面位于 (u, v, z=0)，原点在 (0, 0, 0) 或画面中心水平投影处
    // 取镜头中心在 ground 局部坐标系附近对齐网格，使无论 ground 放在 y=520 还是原点都居中铺展
    const centerOriginU = hctx.layer.width / 2 - g.node.x
    const ptOnGround = (du: number, dv: number, dz = 0): Vec3 => {
      const m = g.toLayer
      const u = centerOriginU + du
      const v = dv
      return {
        x: m[0]! * u + m[4]! * v + m[8]! * dz + m[12]!,
        y: m[1]! * u + m[5]! * v + m[9]! * dz + m[13]!,
        z: m[2]! * u + m[6]! * v + m[10]! * dz + m[14]!,
      }
    }

    if (grid) {
      const [gr, gg, gb] = parseHexOrRgb(grid.color)
      const halfSteps = Math.min(40, Math.max(6, Math.round(grid.extent / grid.minor)))
      const span = halfSteps * grid.minor
      const sampleLine = (fixedAxis: 'u' | 'v', fixedVal: number, major: boolean) => {
        const samples = 24
        const pts: Vec3[] = []
        for (let s = 0; s <= samples; s++) {
          const t = -span + (2 * span * s) / samples
          pts.push(fixedAxis === 'u' ? ptOnGround(fixedVal, t, 0) : ptOnGround(t, fixedVal, 0))
        }
        // 距离边缘径向淡出，避免无限网格生硬截断
        const edgeRatio = Math.abs(fixedVal) / Math.max(1, span)
        const fade = Math.max(0.12, 1 - Math.pow(edgeRatio, 1.85))
        const alpha = (major ? 0.36 : 0.16) * fade * op
        const runs = splitCameraPolylineByDepth(pts, hctx, 0, 1.8, false)
        strokeRuns(ctx, runs, {
          visibleCss: `rgba(${gr},${gg},${gb},${alpha.toFixed(3)})`,
          visibleWidth: major ? 1.25 : 0.75,
          scale,
        })
      }
      for (let k = -halfSteps; k <= halfSteps; k++) {
        const val = k * grid.minor
        const major = k % grid.majorEvery === 0
        sampleLine('u', val, major)
        sampleLine('v', val, major)
      }
    }

    if (axes) {
      const axisLen = Math.max(68, (grid?.minor ?? 36) * 2.6)
      // Ground 常带 rotateX="70..85"，局部 +u 为 X（红），-v 为纵深 Y（绿），法向 +z 为竖直向上 Z（蓝）
      const triad: Array<{ end: Vec3; rgb: [number, number, number]; label: string }> = [
        { end: ptOnGround(axisLen, 0, 0), rgb: [220, 38, 38], label: 'X' },
        { end: ptOnGround(0, -axisLen, 0), rgb: [22, 163, 74], label: 'Y' },
        { end: ptOnGround(0, 0, axisLen), rgb: [37, 99, 235], label: 'Z' },
      ]
      const o3 = ptOnGround(0, 0, 0)
      for (const ax of triad) {
        const runs = splitCameraPolylineByDepth([o3, ax.end], hctx, 0, 2.2, false)
        strokeRuns(ctx, runs, {
          visibleCss: `rgba(${ax.rgb[0]},${ax.rgb[1]},${ax.rgb[2]},${(0.92 * op).toFixed(3)})`,
          visibleWidth: 2.3,
          scale,
        })
        const p0 = projectCameraSpaceToCanvas(o3, hctx)
        const p1 = projectCameraSpaceToCanvas(ax.end, hctx)
        if (p0 && p1 && isCameraPointVisible(ax.end, hctx, 0, 2.5)) {
          const ang = Math.atan2(p1.cy - p0.cy, p1.cx - p0.cx)
          const head = 8.5 * scale
          ctx.beginPath()
          ctx.moveTo(p1.cx, p1.cy)
          ctx.lineTo(p1.cx - head * Math.cos(ang - 0.44), p1.cy - head * Math.sin(ang - 0.44))
          ctx.lineTo(p1.cx - head * Math.cos(ang + 0.44), p1.cy - head * Math.sin(ang + 0.44))
          ctx.closePath()
          ctx.fillStyle = `rgba(${ax.rgb[0]},${ax.rgb[1]},${ax.rgb[2]},${(0.95 * op).toFixed(3)})`
          ctx.fill()
        }
      }
    }
  }
}

/** 在剖切封口面上绘制 even-odd 镂空填充 + 45° 机械工程剖面线 + 加粗剖面轮廓。 */
export function paintSectionCaps(
  ctx: CanvasRenderingContext2D,
  groups: ReadonlyArray<SectionCapGroup>,
  hctx: HiDepthContext,
) {
  if (groups.length === 0) return
  const scale = hctx.canvas.width / Math.max(hctx.viewW, 1e-3)
  groups.forEach((group, groupIdx) => {
    const loops = stitchCutLoops(group.segments)
    const [r, g, b, a] = group.color
    const alpha = a / 255
    if (alpha <= 0.01) return

    if (loops.length > 0) {
      // 检查各环采样点可见性并投到画布像素
      const screenLoops: Array<Array<{ x: number; y: number }>> = []
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const loop of loops) {
        const spts: Array<{ x: number; y: number }> = []
        for (const pt of loop) {
          const cam = hctx.transformPoint(group.toLayer, group.originX, group.originY, pt[0], pt[1], pt[2])
          const pr = projectCameraSpaceToCanvas(cam, hctx)
          if (!pr) continue
          spts.push({ x: pr.cx, y: pr.cy })
          minX = Math.min(minX, pr.cx)
          minY = Math.min(minY, pr.cy)
          maxX = Math.max(maxX, pr.cx)
          maxY = Math.max(maxY, pr.cy)
        }
        if (spts.length >= 3) screenLoops.push(spts)
      }

      if (screenLoops.length > 0 && Number.isFinite(minX)) {
        const bx0 = Math.max(0, Math.floor(minX - 2))
        const by0 = Math.max(0, Math.floor(minY - 2))
        const bx1 = Math.min(hctx.canvas.width, Math.ceil(maxX + 2))
        const by1 = Math.min(hctx.canvas.height, Math.ceil(maxY + 2))
        const bw = bx1 - bx0
        const bh = by1 - by0
        if (bw > 0 && bh > 0) {
          const patch = createCanvas(bw, bh)
          const pctx = patch.getContext('2d')
          pctx.save()
          pctx.translate(-bx0, -by0)
          pctx.beginPath()
          for (const spts of screenLoops) {
            pctx.moveTo(spts[0]!.x, spts[0]!.y)
            for (let i = 1; i < spts.length; i++) pctx.lineTo(spts[i]!.x, spts[i]!.y)
            pctx.closePath()
          }
          // 半实心金属端面底色（even-odd 自动把圆管内腔镂空！无填充线框模式则保持完全透明不铺底）
          if (!group.fillNone) {
            const baseFill = `rgba(${Math.min(255, Math.round(r * 0.42 + 138))},${Math.min(255, Math.round(g * 0.42 + 136))},${Math.min(255, Math.round(b * 0.42 + 132))},${(0.88 * alpha).toFixed(3)})`
            pctx.fillStyle = baseFill
            pctx.fill('evenodd')
          }

          if (group.plane.hatch) {
            pctx.clip('evenodd')
            const span = Math.max(maxX - minX, maxY - minY) + 32 * scale
            const step = 5.5 * scale
            // 相邻零件交替 45° / 135° 斜线（机械制图装配剖面标准！）
            const flip = groupIdx % 2 === 1
            pctx.beginPath()
            for (let d = -span; d <= span * 2; d += step) {
              if (!flip) {
                pctx.moveTo(minX + d, minY - 8 * scale)
                pctx.lineTo(minX + d - span, minY + span + 8 * scale)
              } else {
                pctx.moveTo(minX + d - span, minY - 8 * scale)
                pctx.lineTo(minX + d, minY + span + 8 * scale)
              }
            }
            pctx.lineWidth = 1.3 * scale
            pctx.strokeStyle = `rgba(20,27,41,${(0.86 * alpha).toFixed(3)})`
            pctx.stroke()
          }
          pctx.restore()

          // 对剖面封口逐像素按 4× SSAA Z-Buffer 做精确深度遮挡裁剪，确保同镜头内未剖切的内部零件（如 #!housing 芯轴）正常穿出剖切面而不被二维封口盖住
          const c0 = hctx.transformPoint(
            group.toLayer,
            group.originX,
            group.originY,
            group.plane.nx * group.plane.planeD,
            group.plane.ny * group.plane.planeD,
            group.plane.nz * group.plane.planeD,
          )
          const nc = hctx.transformNormal(group.toLayer, group.plane.nx, group.plane.ny, group.plane.nz)
          const dCam = nc.x * c0.x + nc.y * c0.y + nc.z * c0.z
          const px = hctx.layer.width / 2 + (hctx.layer.vanishX ?? 0)
          const py = hctx.layer.height / 2 + (hctx.layer.vanishY ?? 0)
          const scaleX = hctx.canvas.width / Math.max(hctx.viewW, 1e-3)
          const scaleY = hctx.canvas.height / Math.max(hctx.viewH, 1e-3)
          const dOriginX = hctx.depthOriginX ?? hctx.originX
          const dOriginY = hctx.depthOriginY ?? hctx.originY
          const dViewW = hctx.depthViewW ?? hctx.viewW
          const dViewH = hctx.depthViewH ?? hctx.viewH
          const dMapX = hctx.pw / Math.max(dViewW, 1e-3)
          const dMapY = hctx.ph / Math.max(dViewH, 1e-3)
          const parallel = hctx.perspective === 'parallel'
          const focal = typeof hctx.perspective === 'number' ? hctx.perspective : 0
          const baseDot = parallel ? 0 : nc.x * px + nc.y * py + nc.z * focal

          const nzAbs = Math.max(0.06, Math.abs(nc.z))
          const slopePad = Math.min(24, (Math.abs(nc.x) + Math.abs(nc.y)) / nzAbs)
          const selfTol = Math.max(6.5, 3.2 + slopePad * 1.65)
          const img = pctx.getImageData(0, 0, bw, bh)
          const data = img.data
          if (hctx.pw > 0 && hctx.ph > 0) {
            for (let ly = 0; ly < bh; ly++) {
              const gy = by0 + ly
              const qy = hctx.originY + (gy + 0.5) / scaleY
              const rawHy0 = Math.floor((qy - dOriginY - 0.5 / scaleY) * dMapY)
              const rawHy1 = Math.max(rawHy0 + 1, Math.ceil((qy - dOriginY + 0.5 / scaleY) * dMapY))
              if (rawHy1 <= 0 || rawHy0 >= hctx.ph) continue
              const hy0 = Math.max(0, rawHy0)
              const hy1 = Math.min(hctx.ph, rawHy1)
              for (let lx = 0; lx < bw; lx++) {
                const off = (ly * bw + lx) * 4
                const a0 = data[off + 3]!
                if (a0 === 0) continue
                const gx = bx0 + lx
                const qx = hctx.originX + (gx + 0.5) / scaleX
                const rawHx0 = Math.floor((qx - dOriginX - 0.5 / scaleX) * dMapX)
                const rawHx1 = Math.max(rawHx0 + 1, Math.ceil((qx - dOriginX + 0.5 / scaleX) * dMapX))
                if (rawHx1 <= 0 || rawHx0 >= hctx.pw) continue
                let zc: number | null = null
                if (parallel) {
                  if (Math.abs(nc.z) > 1e-5) {
                    zc = c0.z - (nc.x * (qx - c0.x) + nc.y * (qy - c0.y)) / nc.z
                  }
                } else {
                  const rayDot = nc.x * (qx - px) + nc.y * (qy - py) - nc.z * focal
                  if (Math.abs(rayDot) > 1e-5) {
                    const w = (dCam - baseDot) / rayDot
                    zc = focal * (1 - w)
                  }
                }
                if (zc === null) continue
                const hx0 = Math.max(0, rawHx0)
                const hx1 = Math.min(hctx.pw, rawHx1)
                let vis = 0
                let total = 0
                for (let hy = hy0; hy < hy1; hy++) {
                  const row = hy * hctx.pw
                  for (let hx = hx0; hx < hx1; hx++) {
                    total++
                    const idx = row + hx
                    const stored = hctx.depth[idx]!
                    if (stored < -1e20) {
                      vis++
                      continue
                    }
                    const own = hctx.owners[idx]!
                    const tol = group.owner !== 0 && own === group.owner ? selfTol : 1.5
                    if (zc >= stored - tol) vis++
                  }
                }
                if (vis === 0) data[off + 3] = 0
                else if (vis < total) data[off + 3] = Math.round((a0 * vis) / total)
              }
            }
          }
          pctx.putImageData(img, 0, 0)
          ;(ctx as SKRSContext2D).drawImage(patch, bx0, by0)
        }
      }
    }

    // 无论是否完全闭合，都用深度测试描一遍清晰的剖切口实线边界（放宽自身零件深度容差避免掠射转角断线）
    const capBorderRuns: ScreenRun[] = []
    for (const seg of group.segments) {
      const ca = hctx.transformPoint(group.toLayer, group.originX, group.originY, seg.ax, seg.ay, seg.az)
      const cb = hctx.transformPoint(group.toLayer, group.originX, group.originY, seg.bx, seg.by, seg.bz)
      capBorderRuns.push(...splitCameraPolylineByDepth([ca, cb], hctx, group.owner, 6.5, false))
    }
    strokeRuns(ctx, capBorderRuns, {
      visibleCss: `rgba(185,28,28,${(0.95 * alpha).toFixed(3)})`,
      visibleWidth: 2.25,
      scale,
    })
  })
}

/** 绘制 Ceros 精确 B-Rep 棱线层级、NURBS (u,v) 等参流线、有理控制多边形笼网（含 w≠1 菱形权重控制点）、孔轴中心线与缺陷高亮。 */
export function paintNurbsOverlays(
  ctx: CanvasRenderingContext2D,
  jobs: ReadonlyArray<NurbsDrawJob>,
  hctx: HiDepthContext,
) {
  if (jobs.length === 0) return
  const scale = hctx.canvas.width / Math.max(hctx.viewW, 1e-3)
  const surfaceKind = hctx.layer.surface?.kind

  const toCameraPts = (flat: Float32Array, job: NurbsDrawJob): Vec3[] => {
    const n = Math.floor(flat.length / 3)
    const out: Vec3[] = new Array(n)
    for (let i = 0; i < n; i++) {
      out[i] = hctx.transformPoint(job.toLayer, job.originX, job.originY, flat[i * 3]!, flat[i * 3 + 1]!, flat[i * 3 + 2]!)
    }
    return out
  }

  const preparePolylines = (polys: ReadonlyArray<Float32Array>, job: NurbsDrawJob, useGrow: boolean): Float32Array[] => {
    const out: Float32Array[] = []
    for (const raw of polys) {
      const grown = useGrow ? truncatePolylineByGrow(raw, job.nurbs.grow) : raw
      if (!grown) continue
      if (job.clipPlane) out.push(...clipPolylinePlane(grown, job.clipPlane))
      else out.push(grown)
    }
    return out
  }

  for (const job of jobs) {
    const { ceros, cerosScene, nurbs } = job
    const op = Math.min(1, Math.max(0, job.opacity))
    if (op <= 0.01) continue
    // 根据零件与检测材质亮度自适应调配墨色对比度，防止深色斑马条或深色金属吞线
    const lum = 0.299 * job.baseRgba[0] + 0.587 * job.baseRgba[1] + 0.114 * job.baseRgba[2]
    const onZebra = surfaceKind === 'zebra'
    const onHeat = surfaceKind === 'curvature' || surfaceKind === 'gaussian' || surfaceKind === 'overhang'
    const darkPart = !onZebra && !onHeat && surfaceKind !== 'blueprint' && lum < 82

    const sharpCss = job.strokeRgb
      ? `rgba(${job.strokeRgb[0]},${job.strokeRgb[1]},${job.strokeRgb[2]},${(0.94 * op).toFixed(3)})`
      : job.fillNone
        ? `rgba(37,99,235,${(0.92 * op).toFixed(3)})`
        : onZebra
          ? `rgba(14,165,233,${(0.92 * op).toFixed(3)})`
          : darkPart
            ? `rgba(241,245,249,${(0.9 * op).toFixed(3)})`
            : `rgba(24,24,27,${(0.92 * op).toFixed(3)})`
    const hiddenCss = job.strokeRgb
      ? `rgba(${job.strokeRgb[0]},${job.strokeRgb[1]},${job.strokeRgb[2]},${((job.fillNone ? 0.54 : 0.34) * op).toFixed(3)})`
      : job.fillNone
        ? `rgba(56,189,248,${(0.54 * op).toFixed(3)})`
        : darkPart
          ? `rgba(148,163,184,${(0.28 * op).toFixed(3)})`
          : `rgba(100,116,139,${(0.42 * op).toFixed(3)})`
    const seamCss = onZebra
      ? `rgba(37,99,235,${(0.92 * op).toFixed(3)})`
      : onHeat
        ? `rgba(15,23,42,${(0.75 * op).toFixed(3)})`
        : darkPart
          ? `rgba(96,165,250,${(0.82 * op).toFixed(3)})`
          : `rgba(37,99,235,${(0.78 * op).toFixed(3)})`
    const uvCss = onZebra
      ? `rgba(14,165,233,${(0.72 * op).toFixed(3)})`
      : darkPart
        ? `rgba(125,211,252,${(0.55 * op).toFixed(3)})`
        : `rgba(30,64,175,${(0.46 * op).toFixed(3)})`

    if (ceros) {
      // 1) 修剪 NURBS (u, v) 等参流线（底层细线，按单次复合路径批量描边）
      if (nurbs.uv && ceros.uvCurves.length > 0) {
        const uvRuns: ScreenRun[] = []
        for (const poly of preparePolylines(ceros.uvCurves, job, true)) {
          uvRuns.push(...splitCameraPolylineByDepth(toCameraPts(poly, job), hctx, job.owner, 1.4, false))
        }
        strokeRuns(ctx, uvRuns, {
          visibleCss: uvCss,
          visibleWidth: 0.95,
          scale,
        })
      }

      // 2) B-Rep 精确拓扑边（G0 锐边、G1/G2 相切圆角/放样过渡边、闭合周期接缝、NAKED 裸边，按角色批量描边）
      const wantHidden =
        hctx.layer.shading === 'technical' ||
        surfaceKind === 'xray' ||
        surfaceKind === 'blueprint' ||
        job.fillNone === true
      const lintRuns: ScreenRun[] = []
      const sharpRuns: ScreenRun[] = []
      const seamRuns: ScreenRun[] = []
      for (const edge of ceros.edges) {
        if (edge.role === 'seam' && !nurbs.uv) continue
        if (edge.role === 'tangent' && !nurbs.seams) continue
        if ((edge.role === 'naked' || edge.role === 'non_manifold') && !nurbs.lint) continue
        const polys = preparePolylines([edge.pts], job, false)
        for (const poly of polys) {
          const isLint = edge.role === 'naked' || edge.role === 'non_manifold'
          const isSharp = edge.role === 'sharp'
          const runs = splitCameraPolylineByDepth(
            toCameraPts(poly, job),
            hctx,
            job.owner,
            isLint ? 2.8 : 1.4,
            wantHidden && isSharp,
          )
          if (isLint) lintRuns.push(...runs)
          else if (isSharp) sharpRuns.push(...runs)
          else seamRuns.push(...runs)
        }
      }
      if (seamRuns.length > 0) {
        strokeRuns(ctx, seamRuns, {
          visibleCss: seamCss,
          visibleWidth: 1.2,
          scale,
        })
      }
      if (sharpRuns.length > 0) {
        strokeRuns(ctx, sharpRuns, {
          visibleCss: sharpCss,
          visibleWidth: 1.95,
          hiddenCss: wantHidden ? hiddenCss : undefined,
          hiddenWidth: wantHidden ? 1.15 : 0,
          scale,
        })
      }
      if (lintRuns.length > 0) {
        strokeRuns(ctx, lintRuns, {
          visibleCss: `rgba(236,72,153,${(0.98 * op).toFixed(3)})`,
          visibleWidth: 3.1,
          scale,
        })
      }

      // 3) 孔与回转管口三维轴心线（ISO 10-3-2-3 点划线）
      if (nurbs.centerlines && ceros.centerlines.length > 0) {
        const centerRuns: ScreenRun[] = []
        for (const cl of ceros.centerlines) {
          const raw = Float32Array.from([cl.a[0], cl.a[1], cl.a[2], cl.b[0], cl.b[1], cl.b[2]])
          for (const poly of preparePolylines([raw], job, false)) {
            centerRuns.push(...splitCameraPolylineByDepth(toCameraPts(poly, job), hctx, job.owner, 3.0, true))
          }
        }
        strokeRuns(ctx, centerRuns, {
          visibleCss: `rgba(15,118,110,${(0.88 * op).toFixed(3)})`,
          visibleWidth: 1.25,
          visibleDash: [10 * scale, 3 * scale, 2.2 * scale, 3 * scale],
          hiddenCss: `rgba(15,118,110,${(0.52 * op).toFixed(3)})`,
          hiddenWidth: 1.05,
          hiddenDash: [10 * scale, 3 * scale, 2.2 * scale, 3 * scale],
          scale,
          cap: 'butt',
        })
      }

      // 4) NURBS 控制多边形笼网 + 有理权重控制点（w ≠ 1 金色菱形，w = 1 琥珀圆点）
      if (nurbs.cage) {
        const cageRuns: ScreenRun[] = []
        for (const seg of preparePolylines(ceros.controlCages, job, false)) {
          cageRuns.push(...splitCameraPolylineByDepth(toCameraPts(seg, job), hctx, job.owner, 2.4, true))
        }
        strokeRuns(ctx, cageRuns, {
          visibleCss: `rgba(217,119,6,${(0.82 * op).toFixed(3)})`,
          visibleWidth: 1.05,
          visibleDash: [4 * scale, 3 * scale],
          hiddenCss: `rgba(217,119,6,${(0.32 * op).toFixed(3)})`,
          hiddenWidth: 0.85,
          hiddenDash: [3 * scale, 4 * scale],
          scale,
          cap: 'butt',
        })
        drawControlPoints(ctx, ceros.controlPoints, job, hctx, scale, op)
      }
    }

    // 5) 根场景级自由三维 NURBS 构造曲线与干涉/缝隙（COLLIDE / GAP）缺陷标记
    if (cerosScene) {
      if (nurbs.curves && cerosScene.freeCurves.length > 0) {
        for (const fc of cerosScene.freeCurves) {
          for (const poly of preparePolylines([fc.pts], job, true)) {
            const runs = splitCameraPolylineByDepth(toCameraPts(poly, job), hctx, job.owner, 2.8, true)
            strokeRuns(ctx, runs, {
              visibleCss: `rgba(14,165,233,${(0.95 * op).toFixed(3)})`,
              visibleWidth: 2.0,
              hiddenCss: `rgba(14,165,233,${(0.38 * op).toFixed(3)})`,
              hiddenWidth: 1.2,
              scale,
            })
          }
          if (nurbs.cage && fc.controlCage) {
            for (const seg of preparePolylines([fc.controlCage], job, false)) {
              const runs = splitCameraPolylineByDepth(toCameraPts(seg, job), hctx, job.owner, 2.4, true)
              strokeRuns(ctx, runs, {
                visibleCss: `rgba(217,119,6,${(0.85 * op).toFixed(3)})`,
                visibleWidth: 1.05,
                visibleDash: [4 * scale, 3 * scale],
                scale,
                cap: 'butt',
              })
            }
          }
          if (nurbs.cage && fc.controlPoints?.length) {
            drawControlPoints(ctx, fc.controlPoints, job, hctx, scale, op)
          }
        }
      }
      if (nurbs.lint) {
        for (const anchor of cerosScene.anchors) {
          if (anchor.kind !== 'collide' && anchor.kind !== 'gap') continue
          const cam = hctx.transformPoint(job.toLayer, job.originX, job.originY, anchor.point[0], anchor.point[1], anchor.point[2])
          const pr = projectCameraSpaceToCanvas(cam, hctx)
          if (!pr) continue
          const isCollide = anchor.kind === 'collide'
          const r = 6.5 * scale
          ctx.save()
          ctx.beginPath()
          ctx.arc(pr.cx, pr.cy, r, 0, Math.PI * 2)
          ctx.fillStyle = isCollide ? `rgba(239,68,68,${(0.28 * op).toFixed(3)})` : `rgba(245,158,11,${(0.28 * op).toFixed(3)})`
          ctx.fill()
          ctx.lineWidth = 1.8 * scale
          ctx.strokeStyle = isCollide ? `rgba(220,38,38,${(0.95 * op).toFixed(3)})` : `rgba(217,119,6,${(0.95 * op).toFixed(3)})`
          ctx.stroke()
          ctx.restore()
        }
      }
    }
  }
}

function drawControlPoints(
  ctx: CanvasRenderingContext2D,
  controlPoints: ReadonlyArray<[number, number, number, number]>,
  job: NurbsDrawJob,
  hctx: HiDepthContext,
  scale: number,
  op: number,
) {
  // 控制点数量过多时自动稀疏抽样，保证高密放样面控制网清晰不糊团
  const step = Math.max(1, Math.ceil(controlPoints.length / 260))
  for (let i = 0; i < controlPoints.length; i += step) {
    const cp = controlPoints[i]!
    if (job.clipPlane) {
      const d = job.clipPlane.nx * cp[0] + job.clipPlane.ny * cp[1] + job.clipPlane.nz * cp[2] - job.clipPlane.planeD
      if (d > 1e-5) continue
    }
    const cam = hctx.transformPoint(job.toLayer, job.originX, job.originY, cp[0], cp[1], cp[2])
    const pr = projectCameraSpaceToCanvas(cam, hctx)
    if (!pr) continue
    const vis = isCameraPointVisible(cam, hctx, job.owner, 2.6)
    const alpha = (vis ? 0.94 : 0.36) * op
    const rational = Math.abs(cp[3] - 1) > 1e-3
    ctx.save()
    if (rational) {
      // 有理权重控制点（w ≠ 1，如精确圆弧 0.7071）画醒目的金色菱形
      const r = 4.2 * scale
      ctx.beginPath()
      ctx.moveTo(pr.cx, pr.cy - r)
      ctx.lineTo(pr.cx + r, pr.cy)
      ctx.lineTo(pr.cx, pr.cy + r)
      ctx.lineTo(pr.cx - r, pr.cy)
      ctx.closePath()
      ctx.fillStyle = `rgba(251,191,36,${alpha.toFixed(3)})`
      ctx.fill()
      ctx.lineWidth = 1.2 * scale
      ctx.strokeStyle = `rgba(120,53,15,${alpha.toFixed(3)})`
      ctx.stroke()
    } else {
      const r = 2.6 * scale
      ctx.beginPath()
      ctx.arc(pr.cx, pr.cy, r, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(255,251,235,${alpha.toFixed(3)})`
      ctx.fill()
      ctx.lineWidth = 1.15 * scale
      ctx.strokeStyle = `rgba(217,119,6,${alpha.toFixed(3)})`
      ctx.stroke()
    }
    ctx.restore()
  }
}

export type { CerosAnchor3D, CerosCenterline3D, CerosEdge3D, CerosMeshExtras, CerosSceneExtras }
