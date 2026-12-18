import { isAbsolute, resolve } from 'node:path'
import { readFileSync, statSync } from 'node:fs'

export type GlbPrimitive = {
  positions: Float32Array
  normals?: Float32Array
  /** 三角形下标。`lines` 为真时改成线段两端的下标对。 */
  indices?: Uint32Array
  color: [number, number, number, number]
  roughness: number
  metalness: number
  doubleSided: boolean
  /** three.js 材质换算。glb 不写，仍按金属度分 metal / plastic。 */
  shade?: 'matte' | 'plastic' | 'metal' | 'glass'
  /** 每个顶点的 uv。 */
  uvs?: Float32Array
  /** 每个顶点的底色，0–1，已经乘过材质色。 */
  colors?: Float32Array
  /** 已经在内存里的底色贴图。按 uv 取样后参与明暗。 */
  map?: {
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
  /** 自发光，0–1，已经乘过强度。加在明暗之后。 */
  emissive?: [number, number, number]
  clearcoat?: number
  clearcoatRoughness?: number
  transmission?: number
  thickness?: number
  ior?: number
  sheen?: number
  anisotropy?: number
  unlit?: boolean
  /** 线段，不填三角形。来自 three.js 的 Line 或 `wireframe: true`。 */
  lines?: boolean
  /** 屏幕像素。不写是 1。 */
  linePx?: number
  /** 圆点，不填三角形。来自 three.js 的 Points。 */
  points?: boolean
  /** 屏幕像素。不写是 1。 */
  pointPx?: number
  /** Ceros 导出的精确解析曲率 `[mean_H, gauss_K]`，逐顶点 VEC2。 */
  curvatures?: Float32Array
  /** glTF mesh.name 或 node.name 零件名回退（即使非 Ceros 多网格 GLB 也可按 #partSelector 筛选）。 */
  partName?: string
  /** Ceros 导出的精确 B-Rep 拓扑棱线、修剪等参线、NURBS 控制网与孔轴中心线（已随网格节点变换到模型空间）。 */
  ceros?: CerosMeshExtras
  /** Ceros 导出的根级三维空间锚点与自由 NURBS 构造曲线（挂在该文件的首个图元上）。 */
  cerosScene?: CerosSceneExtras
}

export type CerosEdgeRole = 'sharp' | 'tangent' | 'seam' | 'naked' | 'non_manifold'

export type CerosEdge3D = {
  role: CerosEdgeRole
  /** 扁平三维折线坐标 `[x0, y0, z0, x1, y1, z1, ...]`。 */
  pts: Float32Array
  n0?: [number, number, number]
  n1?: [number, number, number]
}

export type CerosCenterline3D = {
  a: [number, number, number]
  b: [number, number, number]
  radius: number
  kind: string
}

export type CerosAnchor3D = {
  name: string
  kind: string
  point: [number, number, number]
  pointB?: [number, number, number]
  normal?: [number, number, number]
  label?: string
  value?: number
  ownerObjectId?: string
  ownerName?: string
}

export type CerosDfmStats = {
  overhangRatio: number
  maxOverhangDeg: number
  bedContactAreaMm2: number
}

export type CerosMeshExtras = {
  objectId?: string
  name?: string
  kind?: string
  layer?: string
  partRole?: string
  explodeOffset?: [number, number, number]
  explodeOrder?: number
  dfm?: CerosDfmStats
  edges: CerosEdge3D[]
  uvCurves: Float32Array[]
  controlCages: Float32Array[]
  /** 每个控制点 `[x, y, z, weight]`。 */
  controlPoints: Array<[number, number, number, number]>
  centerlines: CerosCenterline3D[]
}

export type CerosSceneExtras = {
  version: number
  unitToMeters: number
  bboxCad?: { min: [number, number, number]; max: [number, number, number] }
  teardown?: Record<string, unknown>
  freeCurves: Array<{
    id?: string
    name?: string
    pts: Float32Array
    controlCage?: Float32Array
    controlPoints?: Array<[number, number, number, number]>
  }>
  anchors: CerosAnchor3D[]
}

type Mat4 = number[]

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array<number>(16).fill(0)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[r]! * b[c * 4]! + a[4 + r]! * b[c * 4 + 1]! + a[8 + r]! * b[c * 4 + 2]! + a[12 + r]! * b[c * 4 + 3]!
    }
  }
  return o
}

function applyPoint(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
  ]
}

function translation(x: number, y: number, z: number): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]
}

function scaleMat(x: number, y: number, z: number): Mat4 {
  return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1]
}

function quatMat(x: number, y: number, z: number, w: number): Mat4 {
  const x2 = x + x
  const y2 = y + y
  const z2 = z + z
  const xx = x * x2
  const xy = x * y2
  const xz = x * z2
  const yy = y * y2
  const yz = y * z2
  const zz = z * z2
  const wx = w * x2
  const wy = w * y2
  const wz = w * z2
  return [
    1 - (yy + zz), xy + wz, xz - wy, 0,
    xy - wz, 1 - (xx + zz), yz + wx, 0,
    xz + wy, yz - wx, 1 - (xx + yy), 0,
    0, 0, 0, 1,
  ]
}

function nodeLocal(node: { matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }): Mat4 {
  if (node.matrix && node.matrix.length === 16) return node.matrix
  const t = node.translation ?? [0, 0, 0]
  const r = node.rotation ?? [0, 0, 0, 1]
  const s = node.scale ?? [1, 1, 1]
  return mul(translation(t[0] ?? 0, t[1] ?? 0, t[2] ?? 0), mul(quatMat(r[0] ?? 0, r[1] ?? 0, r[2] ?? 0, r[3] ?? 1), scaleMat(s[0] ?? 1, s[1] ?? 1, s[2] ?? 1)))
}

function normalMat(m: Mat4): number[] {
  const a = m[0]!
  const b = m[1]!
  const c = m[2]!
  const d = m[4]!
  const e = m[5]!
  const f = m[6]!
  const g = m[8]!
  const h = m[9]!
  const i = m[10]!
  const A = e * i - f * h
  const B = f * g - d * i
  const C = d * h - e * g
  const D = c * h - b * i
  const E = a * i - c * g
  const F = b * g - a * h
  const G = b * f - c * e
  const H = c * d - a * f
  const I = a * e - b * d
  const det = a * A + b * B + c * C
  if (Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1]
  return [A / det, B / det, C / det, D / det, E / det, F / det, G / det, H / det, I / det]
}

function applyNormal(n: number[], x: number, y: number, z: number): [number, number, number] {
  const ox = n[0]! * x + n[3]! * y + n[6]! * z
  const oy = n[1]! * x + n[4]! * y + n[7]! * z
  const oz = n[2]! * x + n[5]! * y + n[8]! * z
  const len = Math.hypot(ox, oy, oz) || 1
  return [ox / len, oy / len, oz / len]
}

const TYPE_SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }
const COMP_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }

function readComponent(view: DataView, offset: number, type: number): number {
  switch (type) {
    case 5120:
      return view.getInt8(offset)
    case 5121:
      return view.getUint8(offset)
    case 5122:
      return view.getInt16(offset, true)
    case 5123:
      return view.getUint16(offset, true)
    case 5125:
      return view.getUint32(offset, true)
    case 5126:
      return view.getFloat32(offset, true)
    default:
      return 0
  }
}

type GltfJson = {
  scene?: number
  scenes?: Array<{ nodes?: number[] }>
  nodes?: Array<{ mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[]; name?: string }>
  meshes?: Array<{
    name?: string
    primitives?: Array<{
      attributes?: { POSITION?: number; NORMAL?: number; TEXCOORD_0?: number; _CEROS_CURVATURE?: number }
      indices?: number
      material?: number
      mode?: number
    }>
    extras?: { ceros?: unknown }
  }>
  materials?: Array<{
    doubleSided?: boolean
    emissiveFactor?: number[]
    pbrMetallicRoughness?: { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number }
    extensions?: Record<string, {
      transmissionFactor?: number
      ior?: number
      clearcoatFactor?: number
      clearcoatRoughnessFactor?: number
      emissiveStrength?: number
      sheenColorFactor?: number[]
      sheenRoughnessFactor?: number
      anisotropyStrength?: number
    }>
  }>
  accessors?: Array<{ bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }>
  bufferViews?: Array<{ byteOffset?: number; byteLength: number; byteStride?: number }>
  extras?: { ceros?: unknown }
}

function readAccessor(json: GltfJson, bin: Buffer, index: number): number[] | null {
  const acc = json.accessors?.[index]
  if (!acc || acc.bufferView == null) return null
  const view = json.bufferViews?.[acc.bufferView]
  if (!view) return null
  const itemSize = TYPE_SIZE[acc.type]
  const comp = COMP_SIZE[acc.componentType]
  if (!itemSize || !comp) return null
  const stride = view.byteStride ?? itemSize * comp
  const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out: number[] = []
  for (let i = 0; i < acc.count; i++) {
    for (let k = 0; k < itemSize; k++) out.push(readComponent(data, start + i * stride + k * comp, acc.componentType))
  }
  return out
}

function parseFlatPolyline(raw: unknown, world: Mat4): Float32Array | null {
  if (!Array.isArray(raw) || raw.length < 2) return null
  if (typeof raw[0] === 'number') {
    if (raw.length < 6 || raw.length % 3 !== 0) return null
    const out = new Float32Array(raw.length)
    for (let i = 0; i < raw.length; i += 3) {
      const p = applyPoint(world, Number(raw[i]) || 0, Number(raw[i + 1]) || 0, Number(raw[i + 2]) || 0)
      out[i] = p[0]
      out[i + 1] = p[1]
      out[i + 2] = p[2]
    }
    return out
  }
  const pts: number[] = []
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 3) continue
    const p = applyPoint(world, Number(item[0]) || 0, Number(item[1]) || 0, Number(item[2]) || 0)
    pts.push(p[0], p[1], p[2])
  }
  return pts.length >= 6 ? Float32Array.from(pts) : null
}

function parseCerosMeshExtras(
  raw: unknown,
  world: Mat4,
  normalsOf: number[],
  fallbackName?: string,
): CerosMeshExtras | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const edges: CerosEdge3D[] = []
  if (Array.isArray(src.edges)) {
    for (const item of src.edges) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const pts = parseFlatPolyline(rec.points ?? rec.pts, world)
      if (!pts) continue
      const roleRaw = typeof rec.role === 'string' ? rec.role : 'sharp'
      const role: CerosEdgeRole =
        roleRaw === 'tangent' || roleRaw === 'seam' || roleRaw === 'naked' || roleRaw === 'non_manifold'
          ? roleRaw
          : 'sharp'
      const n0Raw = Array.isArray(rec.n0) && rec.n0.length >= 3 ? rec.n0 : null
      const n1Raw = Array.isArray(rec.n1) && rec.n1.length >= 3 ? rec.n1 : null
      edges.push({
        role,
        pts,
        ...(n0Raw ? { n0: applyNormal(normalsOf, Number(n0Raw[0]) || 0, Number(n0Raw[1]) || 0, Number(n0Raw[2]) || 0) } : {}),
        ...(n1Raw ? { n1: applyNormal(normalsOf, Number(n1Raw[0]) || 0, Number(n1Raw[1]) || 0, Number(n1Raw[2]) || 0) } : {}),
      })
    }
  }
  const uvCurves: Float32Array[] = []
  if (Array.isArray(src.uvCurves)) {
    for (const poly of src.uvCurves) {
      const pts = parseFlatPolyline(poly, world)
      if (pts) uvCurves.push(pts)
    }
  }
  const controlCages: Float32Array[] = []
  if (Array.isArray(src.controlCages)) {
    for (const seg of src.controlCages) {
      const pts = parseFlatPolyline(seg, world)
      if (pts) controlCages.push(pts)
    }
  }
  const controlPoints: Array<[number, number, number, number]> = []
  if (Array.isArray(src.controlPoints)) {
    for (const cp of src.controlPoints) {
      if (!Array.isArray(cp) || cp.length < 3) continue
      const p = applyPoint(world, Number(cp[0]) || 0, Number(cp[1]) || 0, Number(cp[2]) || 0)
      const w = cp.length >= 4 && Number.isFinite(Number(cp[3])) ? Number(cp[3]) : 1
      controlPoints.push([p[0], p[1], p[2], w])
    }
  }
  const centerlines: CerosCenterline3D[] = []
  if (Array.isArray(src.centerlines)) {
    const scaleApprox = Math.cbrt(Math.abs(
      world[0]! * (world[5]! * world[10]! - world[6]! * world[9]!) -
      world[1]! * (world[4]! * world[10]! - world[6]! * world[8]!) +
      world[2]! * (world[4]! * world[9]! - world[5]! * world[8]!),
    )) || 1
    for (const cl of src.centerlines) {
      if (!cl || typeof cl !== 'object') continue
      const rec = cl as Record<string, unknown>
      if (!Array.isArray(rec.a) || rec.a.length < 3 || !Array.isArray(rec.b) || rec.b.length < 3) continue
      const a = applyPoint(world, Number(rec.a[0]) || 0, Number(rec.a[1]) || 0, Number(rec.a[2]) || 0)
      const b = applyPoint(world, Number(rec.b[0]) || 0, Number(rec.b[1]) || 0, Number(rec.b[2]) || 0)
      centerlines.push({
        a,
        b,
        radius: (Number(rec.radius) || 0) * scaleApprox,
        kind: typeof rec.kind === 'string' ? rec.kind : 'hole',
      })
    }
  }

  const rawObjId = typeof src.objectId === 'string' && src.objectId.trim() !== '' ? src.objectId : src.id
  const objectId = typeof rawObjId === 'string' && rawObjId.trim() !== '' ? rawObjId.trim() : undefined
  const name =
    typeof src.name === 'string' && src.name.trim() !== ''
      ? src.name.trim()
      : fallbackName
  const kind = typeof src.kind === 'string' && src.kind.trim() !== '' ? src.kind.trim() : undefined
  const layer = typeof src.layer === 'string' && src.layer.trim() !== '' ? src.layer.trim() : undefined
  const partRole = typeof src.partRole === 'string' && src.partRole.trim() !== '' ? src.partRole.trim() : undefined
  let explodeOffset: [number, number, number] | undefined
  if (Array.isArray(src.explodeOffset) && src.explodeOffset.length >= 3) {
    const ox = Number(src.explodeOffset[0])
    const oy = Number(src.explodeOffset[1])
    const oz = Number(src.explodeOffset[2])
    if (Number.isFinite(ox) && Number.isFinite(oy) && Number.isFinite(oz)) {
      const o0 = applyPoint(world, 0, 0, 0)
      const o1 = applyPoint(world, ox, oy, oz)
      explodeOffset = [o1[0] - o0[0], o1[1] - o0[1], o1[2] - o0[2]]
    }
  }
  const explodeOrder =
    typeof src.explodeOrder === 'number' && Number.isFinite(src.explodeOrder) ? src.explodeOrder : undefined
  let dfm: CerosDfmStats | undefined
  if (src.dfm && typeof src.dfm === 'object' && !Array.isArray(src.dfm)) {
    const d = src.dfm as Record<string, unknown>
    dfm = {
      overhangRatio: Number(d.overhangRatio) || 0,
      maxOverhangDeg: Number(d.maxOverhangDeg) || 0,
      bedContactAreaMm2: Number(d.bedContactAreaMm2) || 0,
    }
  }

  const hasMeta = Boolean(
    objectId || name || kind || layer || partRole || explodeOffset || explodeOrder != null || dfm,
  )
  if (!hasMeta && !edges.length && !uvCurves.length && !controlCages.length && !controlPoints.length && !centerlines.length) {
    return undefined
  }
  return {
    ...(objectId ? { objectId } : {}),
    ...(name ? { name } : {}),
    ...(kind ? { kind } : {}),
    ...(layer ? { layer } : {}),
    ...(partRole ? { partRole } : {}),
    ...(explodeOffset ? { explodeOffset } : {}),
    ...(explodeOrder != null ? { explodeOrder } : {}),
    ...(dfm ? { dfm } : {}),
    edges,
    uvCurves,
    controlCages,
    controlPoints,
    centerlines,
  }
}

function parseCerosSceneExtras(raw: unknown): CerosSceneExtras | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const freeCurves: CerosSceneExtras['freeCurves'] = []
  if (Array.isArray(src.freeCurves)) {
    for (const item of src.freeCurves) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const pts = parseFlatPolyline(rec.points ?? rec.pts, IDENTITY)
      if (!pts) continue
      const rawCage =
        Array.isArray(rec.controlCages) && Array.isArray(rec.controlCages[0]) ? rec.controlCages[0] : rec.controlCage
      const controlCage = parseFlatPolyline(rawCage, IDENTITY) ?? undefined
      const controlPoints: Array<[number, number, number, number]> = []
      if (Array.isArray(rec.controlPoints)) {
        for (const cp of rec.controlPoints) {
          if (!Array.isArray(cp) || cp.length < 3) continue
          controlPoints.push([Number(cp[0]) || 0, Number(cp[1]) || 0, Number(cp[2]) || 0, cp.length >= 4 ? Number(cp[3]) || 1 : 1])
        }
      }
      freeCurves.push({
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
        pts,
        ...(controlCage ? { controlCage } : {}),
        ...(controlPoints.length ? { controlPoints } : {}),
      })
    }
  }
  const anchors: CerosAnchor3D[] = []
  if (Array.isArray(src.anchors)) {
    for (const item of src.anchors) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (typeof rec.name !== 'string' || !Array.isArray(rec.point) || rec.point.length < 3) continue
      const point: [number, number, number] = [Number(rec.point[0]) || 0, Number(rec.point[1]) || 0, Number(rec.point[2]) || 0]
      const pointB =
        Array.isArray(rec.pointB) && rec.pointB.length >= 3
          ? ([Number(rec.pointB[0]) || 0, Number(rec.pointB[1]) || 0, Number(rec.pointB[2]) || 0] as [number, number, number])
          : undefined
      const normal =
        Array.isArray(rec.normal) && rec.normal.length >= 3
          ? ([Number(rec.normal[0]) || 0, Number(rec.normal[1]) || 0, Number(rec.normal[2]) || 0] as [number, number, number])
          : undefined
      anchors.push({
        name: rec.name,
        kind: typeof rec.kind === 'string' ? rec.kind : 'point',
        point,
        ...(pointB ? { pointB } : {}),
        ...(normal ? { normal } : {}),
        ...(typeof rec.label === 'string' ? { label: rec.label } : {}),
        ...(typeof rec.value === 'number' && Number.isFinite(rec.value) ? { value: rec.value } : {}),
        ...(typeof rec.ownerObjectId === 'string' && rec.ownerObjectId.trim() !== ''
          ? { ownerObjectId: rec.ownerObjectId.trim() }
          : {}),
        ...(typeof rec.ownerName === 'string' && rec.ownerName.trim() !== ''
          ? { ownerName: rec.ownerName.trim() }
          : {}),
      })
    }
  }
  const teardown =
    src.teardown && typeof src.teardown === 'object' && !Array.isArray(src.teardown)
      ? (src.teardown as Record<string, unknown>)
      : undefined
  if (!freeCurves.length && !anchors.length && typeof src.unitToMeters !== 'number' && !teardown) return undefined
  let bboxCad: CerosSceneExtras['bboxCad']
  if (src.bboxCad && typeof src.bboxCad === 'object') {
    const bb = src.bboxCad as Record<string, unknown>
    if (Array.isArray(bb.min) && bb.min.length >= 3 && Array.isArray(bb.max) && bb.max.length >= 3) {
      bboxCad = {
        min: [Number(bb.min[0]) || 0, Number(bb.min[1]) || 0, Number(bb.min[2]) || 0],
        max: [Number(bb.max[0]) || 0, Number(bb.max[1]) || 0, Number(bb.max[2]) || 0],
      }
    }
  }
  return {
    version: typeof src.version === 'number' ? src.version : 1,
    unitToMeters: typeof src.unitToMeters === 'number' && src.unitToMeters > 0 ? src.unitToMeters : 0.001,
    ...(bboxCad ? { bboxCad } : {}),
    ...(teardown ? { teardown } : {}),
    freeCurves,
    anchors,
  }
}

function chunk(primitives: GlbPrimitive[], json: GltfJson, bin: Buffer) {
  const scenes = json.scenes ?? []
  const scene = scenes[json.scene ?? 0] ?? scenes[0]
  const roots = scene?.nodes ?? []
  const nodes = json.nodes ?? []
  const walk = (index: number, parent: Mat4) => {
    const node = nodes[index]
    if (!node) return
    const world = mul(parent, nodeLocal(node))
    if (node.mesh != null) emitMesh(json, bin, node.mesh, world, primitives, node.name)
    for (const child of node.children ?? []) walk(child, world)
  }
  for (const index of roots) walk(index, IDENTITY)
  const cerosScene = parseCerosSceneExtras(json.extras?.ceros)
  if (cerosScene && primitives.length > 0) {
    primitives[0]!.cerosScene = cerosScene
  }
  return primitives
}

function emitMesh(json: GltfJson, bin: Buffer, meshIndex: number, world: Mat4, out: GlbPrimitive[], nodeName?: string) {
  const mesh = json.meshes?.[meshIndex]
  if (!mesh?.primitives) return
  const normalsOf = normalMat(world)
  const fallbackName =
    (typeof mesh.name === 'string' && mesh.name.trim() !== '' ? mesh.name.trim() : undefined) ??
    (typeof nodeName === 'string' && nodeName.trim() !== '' ? nodeName.trim() : undefined)
  const meshCeros = parseCerosMeshExtras(mesh.extras?.ceros, world, normalsOf, fallbackName)
  const meshCerosMetaOnly: CerosMeshExtras | undefined = meshCeros
    ? {
        ...meshCeros,
        edges: [],
        uvCurves: [],
        controlCages: [],
        controlPoints: [],
        centerlines: [],
      }
    : undefined
  const partName = meshCeros?.name ?? fallbackName
  let attachedCeros = false
  for (const prim of mesh.primitives) {
    if (prim.mode != null && prim.mode !== 4) continue
    const posIndex = prim.attributes?.POSITION
    if (posIndex == null) continue
    const rawPos = readAccessor(json, bin, posIndex)
    if (!rawPos) continue
    const positions = new Float32Array(rawPos.length)
    for (let i = 0; i < rawPos.length; i += 3) {
      const p = applyPoint(world, rawPos[i] ?? 0, rawPos[i + 1] ?? 0, rawPos[i + 2] ?? 0)
      positions[i] = p[0]
      positions[i + 1] = p[1]
      positions[i + 2] = p[2]
    }
    let normals: Float32Array | undefined
    const normalIndex = prim.attributes?.NORMAL
    if (normalIndex != null) {
      const rawN = readAccessor(json, bin, normalIndex)
      if (rawN && rawN.length === rawPos.length) {
        normals = new Float32Array(rawN.length)
        for (let i = 0; i < rawN.length; i += 3) {
          const n = applyNormal(normalsOf, rawN[i] ?? 0, rawN[i + 1] ?? 0, rawN[i + 2] ?? 0)
          normals[i] = n[0]
          normals[i + 1] = n[1]
          normals[i + 2] = n[2]
        }
      }
    }
    let uvs: Float32Array | undefined
    const uvIndex = prim.attributes?.TEXCOORD_0
    if (uvIndex != null) {
      const rawUv = readAccessor(json, bin, uvIndex)
      if (rawUv && rawUv.length === (rawPos.length / 3) * 2) {
        uvs = Float32Array.from(rawUv)
      }
    }
    let curvatures: Float32Array | undefined
    const curvIndex = prim.attributes?._CEROS_CURVATURE
    if (curvIndex != null) {
      const rawCurv = readAccessor(json, bin, curvIndex)
      if (rawCurv && rawCurv.length === (rawPos.length / 3) * 2) {
        curvatures = Float32Array.from(rawCurv)
      }
    }
    let indices: Uint32Array | undefined
    if (prim.indices != null) {
      const raw = readAccessor(json, bin, prim.indices)
      if (raw) indices = Uint32Array.from(raw)
    }
    const material = json.materials?.[prim.material ?? -1]
    const pbr = material?.pbrMetallicRoughness
    const factor = pbr?.baseColorFactor ?? [1, 1, 1, 1]
    const ext = material?.extensions ?? {}
    const transmission = ext.KHR_materials_transmission?.transmissionFactor
    const ior = ext.KHR_materials_ior?.ior
    const clearcoat = ext.KHR_materials_clearcoat?.clearcoatFactor
    const clearcoatRoughness = ext.KHR_materials_clearcoat?.clearcoatRoughnessFactor
    const sheenColor = ext.KHR_materials_sheen?.sheenColorFactor
    const sheen = sheenColor ? Math.max(sheenColor[0] ?? 0, sheenColor[1] ?? 0, sheenColor[2] ?? 0) : undefined
    const anisotropy = ext.KHR_materials_anisotropy?.anisotropyStrength
    const strength = ext.KHR_materials_emissive_strength?.emissiveStrength
    const emit = material?.emissiveFactor
    const cerosForPrim = !attachedCeros && meshCeros ? (attachedCeros = true, meshCeros) : meshCerosMetaOnly
    out.push({
      positions,
      normals,
      ...(uvs ? { uvs } : {}),
      ...(curvatures ? { curvatures } : {}),
      ...(partName ? { partName } : {}),
      ...(cerosForPrim ? { ceros: cerosForPrim } : {}),
      indices,
      color: [factor[0] ?? 1, factor[1] ?? 1, factor[2] ?? 1, factor[3] ?? 1],
      roughness: pbr?.roughnessFactor ?? 0.65,
      metalness: pbr?.metallicFactor ?? 0,
      doubleSided: material?.doubleSided ?? false,
      ...(transmission != null ? { transmission } : {}),
      ...(ior != null ? { ior } : {}),
      ...(clearcoat != null ? { clearcoat } : {}),
      ...(clearcoatRoughness != null ? { clearcoatRoughness } : {}),
      ...(sheen != null ? { sheen } : {}),
      ...(anisotropy != null ? { anisotropy } : {}),
      ...(emit ? { emissive: [(emit[0] ?? 0) * (strength ?? 1), (emit[1] ?? 0) * (strength ?? 1), (emit[2] ?? 0) * (strength ?? 1)] as [number, number, number] } : {}),
      ...(ext.KHR_materials_unlit ? { unlit: true } : {}),
    })
  }
}

/** 读 glTF 二进制。忽略文件里的相机。坐标保持文件原来的 y 向上。 */
export function parseGlb(buf: Buffer): GlbPrimitive[] {
  if (buf.length < 20 || buf.toString('utf8', 0, 4) !== 'glTF') throw new Error('不是 glb')
  const jsonLength = buf.readUInt32LE(12)
  const jsonType = buf.readUInt32LE(16)
  if (jsonType !== 0x4e4f534a) throw new Error('glb 缺少 JSON')
  const json = JSON.parse(buf.toString('utf8', 20, 20 + jsonLength)) as GltfJson
  const binHeader = 20 + jsonLength
  if (buf.length < binHeader + 8) return []
  const binLength = buf.readUInt32LE(binHeader)
  const bin = buf.subarray(binHeader + 8, binHeader + 8 + binLength)
  return chunk([], json, bin)
}

export function splitModelSrc(src: string): { pathPart: string; partSelector?: string; emptyNegatedSelector?: boolean } {
  const trimmed = src.trim()
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx < 0) return { pathPart: trimmed }
  const pathPart = trimmed.slice(0, hashIdx).trim()
  const frag = trimmed.slice(hashIdx + 1).trim()
  if (!frag) return { pathPart }
  const stripped = frag.replace(/^[!,\s]+/, '').trim()
  if (!stripped) return { pathPart, emptyNegatedSelector: true }
  return { pathPart, partSelector: frag }
}

export function resolveModelFile(
  src: string,
  baseDir: string,
): {
  file?: string
  partSelector?: string
  emptyNegatedSelector?: boolean
  reason: 'empty' | 'type' | 'missing' | 'ok'
} {
  const { pathPart, partSelector, emptyNegatedSelector } = splitModelSrc(src)
  if (!pathPart) return { reason: 'empty' }
  if (!pathPart.toLowerCase().endsWith('.glb')) return { reason: 'type' }
  if (/^[a-z][a-z0-9+.-]*:/i.test(pathPart)) return { reason: 'type' }
  const file = isAbsolute(pathPart) ? pathPart : resolve(baseDir, pathPart)
  try {
    if (!statSync(file).isFile()) return { reason: 'missing' }
  } catch {
    return { reason: 'missing' }
  }
  return {
    file,
    ...(partSelector ? { partSelector } : {}),
    ...(emptyNegatedSelector ? { emptyNegatedSelector: true } : {}),
    reason: 'ok',
  }
}

function pad4(buf: Buffer, fill: number): Buffer {
  const extra = (4 - (buf.length % 4)) % 4
  if (extra === 0) return buf
  return Buffer.concat([buf, Buffer.alloc(extra, fill)])
}

/** 图元在模型空间里的包围盒。y 向上，拟合前的原始坐标。 */
export function primitiveBounds(prims: GlbPrimitive[]): { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number } | null {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (const prim of prims) {
    const src = prim.positions
    for (let i = 0; i < src.length; i += 3) {
      minX = Math.min(minX, src[i]!)
      minY = Math.min(minY, src[i + 1]!)
      minZ = Math.min(minZ, src[i + 2]!)
      maxX = Math.max(maxX, src[i]!)
      maxY = Math.max(maxY, src[i + 1]!)
      maxZ = Math.max(maxZ, src[i + 2]!)
    }
  }
  if (!Number.isFinite(minX)) return null
  return { minX, minY, minZ, maxX, maxY, maxZ }
}

/** 图元在模型空间里的包围盒尺寸。拟合前的原始跨度，y 向上。 */
export function primitiveSpan(prims: GlbPrimitive[]): { x: number; y: number; z: number } | null {
  const bounds = primitiveBounds(prims)
  if (!bounds) return null
  return { x: bounds.maxX - bounds.minX, y: bounds.maxY - bounds.minY, z: bounds.maxZ - bounds.minZ }
}

type CachedGlbEntry = {
  stamp: string
  prims: GlbPrimitive[]
  bounds: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number } | null
}

const GLB_FILE_CACHE = new Map<string, CachedGlbEntry>()
const GLB_FILE_CACHE_CAP = 24

/** 按文件路径 + mtime/size 缓存解析后的 GLB 图元与原始包围盒，避免动画逐帧重复读取和解析大体积 NURBS GLB。 */
export function readParsedGlb(file: string): CachedGlbEntry | null {
  let stamp = ''
  try {
    const st = statSync(file)
    if (!st.isFile()) return null
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
  const hit = GLB_FILE_CACHE.get(file)
  if (hit && hit.stamp === stamp) {
    GLB_FILE_CACHE.delete(file)
    GLB_FILE_CACHE.set(file, hit)
    return hit
  }
  try {
    const prims = parseGlb(readFileSync(file))
    const entry: CachedGlbEntry = { stamp, prims, bounds: primitiveBounds(prims) }
    GLB_FILE_CACHE.delete(file)
    GLB_FILE_CACHE.set(file, entry)
    if (GLB_FILE_CACHE.size > GLB_FILE_CACHE_CAP) {
      const oldest = GLB_FILE_CACHE.keys().next().value
      if (oldest !== undefined) GLB_FILE_CACHE.delete(oldest)
    }
    return entry
  } catch {
    return null
  }
}

/** 模型在 glTF 空间里的包围盒尺寸。拟合前的原始跨度。 */
export function glbSpan(file: string): { x: number; y: number; z: number } | null {
  const bounds = glbBounds(file)
  if (!bounds) return null
  return { x: bounds.maxX - bounds.minX, y: bounds.maxY - bounds.minY, z: bounds.maxZ - bounds.minZ }
}

/** 模型在 glTF 空间里的包围盒。读失败时是 null。 */
export function glbBounds(file: string): { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number } | null {
  return readParsedGlb(file)?.bounds ?? null
}

/** 一个轴对齐的单位立方体，边长 2，中心在原点。给例子和测试用。 */
export function solidBoxGlb(color: [number, number, number, number] = [1, 0, 0, 1]): Buffer {
  const faces: Array<{ n: [number, number, number]; v: Array<[number, number, number]> }> = [
    { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
    { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
    { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
    { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
    { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
    { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  ]
  const positions: number[] = []
  const normals: number[] = []
  const indices: number[] = []
  for (const face of faces) {
    const base = positions.length / 3
    for (const v of face.v) {
      positions.push(v[0], v[1], v[2])
      normals.push(face.n[0], face.n[1], face.n[2])
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  const posBuf = Buffer.alloc(positions.length * 4)
  const norBuf = Buffer.alloc(normals.length * 4)
  for (let i = 0; i < positions.length; i++) posBuf.writeFloatLE(positions[i]!, i * 4)
  for (let i = 0; i < normals.length; i++) norBuf.writeFloatLE(normals[i]!, i * 4)
  const idxBuf = Buffer.alloc(indices.length * 2)
  for (let i = 0; i < indices.length; i++) idxBuf.writeUInt16LE(indices[i]!, i * 2)
  const bin = pad4(Buffer.concat([posBuf, norBuf, idxBuf]), 0)
  const posBytes = posBuf.length
  const norBytes = norBuf.length
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: color, metallicFactor: 0, roughnessFactor: 0.65 } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] },
      { bufferView: 1, componentType: 5126, count: normals.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes },
      { buffer: 0, byteOffset: posBytes, byteLength: norBytes },
      { buffer: 0, byteOffset: posBytes + norBytes, byteLength: idxBuf.length },
    ],
    buffers: [{ byteLength: bin.length }],
  }
  const jsonBuf = pad4(Buffer.from(JSON.stringify(json)), 0x20)
  const total = 12 + 8 + jsonBuf.length + 8 + bin.length
  const header = Buffer.alloc(12)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(total, 8)
  const jsonHeader = Buffer.alloc(8)
  jsonHeader.writeUInt32LE(jsonBuf.length, 0)
  jsonHeader.writeUInt32LE(0x4e4f534a, 4)
  const binHeader = Buffer.alloc(8)
  binHeader.writeUInt32LE(bin.length, 0)
  binHeader.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, jsonHeader, jsonBuf, binHeader, bin])
}
