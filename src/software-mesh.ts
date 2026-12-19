import { createCanvas, type Canvas, type CanvasRenderingContext2D } from '@napi-rs/canvas'
import { MESH_SAMPLES, resolveGrid } from './tri-raster.mjs'
import { recommendBevels } from './bevel-recommend.js'
import { statSync } from 'node:fs'
import { solidPaint } from './gradient.js'
import { parseColor } from './gradientField.js'
import { readParsedGlb, type CerosAnchor3D, type CerosMeshExtras, type CerosSceneExtras, type GlbPrimitive } from './glb.js'
import {
  buildSurfaceOverride,
  clipMeshByPlane,
  computeCurvatureRange,
  matchesPartSelector,
  paintGroundGridAndAxes,
  paintNurbsOverlays,
  paintSectionCaps,
  parsePartSelector,
  resolveEffectiveNurbs,
  resolveModelClipPlane,
  scaleCerosMeshExtras,
  scaleCerosSceneExtras,
  type AssemblyBounds3D,
  type HiDepthContext,
  type NurbsDrawJob,
  type SectionCapGroup,
} from './nurbs.js'
import { heldModelPrims } from './three.js'
import { originOffset } from './matrix.js'
import type { MeshClip } from './mesh-cache.js'
import { applyDepthOfField } from './dof.js'
import { applyPoseMatrix, behindCamera, project, type Perspective } from './perspective.js'
import { tessellateSvgPath } from './path.js'
import type { GroundLayoutNode, LayerLayoutNode, LayoutNode, MeshLayoutNode } from './types.js'
import { buildBoxMesh, buildCylinderMesh, buildExtrudeMesh, buildSphereMesh, buildTorusMesh, buildTubeMesh, coverStrokesNative, downsampleSurfaceNative, meshExtractEdges, meshStrokeRuns, rasterizeNative, sphereRingPoints, transformNormalNative, transformPointNative, uniformSphereNative } from './rasterize-native.js'

type MeshFrame = { canvas: Canvas; x: number; y: number; width: number; height: number }

/**
 * 网格的三角形光栅。
 * 投影用 `project` 的同一套公式（这里直接算），深度大的像素盖住深度小的。
 * `camera="parallel"` 时不除视距，屏幕坐标就是层坐标。
 * 正对镜头的面是 fill，侧面按内置主光和补光变暗。
 * 主光沿固定方向打一张正交深度图：不透明三角形互相挡住这盏光时，主光不计。
 * `shadows="none"` 不建这张图。`cast-shadow="false"` 的批次不写入，`receive-shadow="false"` 的表面不变暗。
 * glb 和内存网格用图元上的底色乘这套明暗。不写 material 时，金属度不小于 0.5 走 metal，否则走 plastic，粗糙度用图元自己的值。
 * 写了 stroke 时，在超采样缓冲上按屏幕像素描折棱和轮廓，再和填充一起平均缩回。
 * 两只都写了 stroke 的网格相互穿过时，交界线算折棱，颜色和宽度跟后写的那只。
 * hidden 只画被这只网格自己挡住的棱，虚线是 6 实 4 空。交界线被这两只中任意一只挡住时同样算隐藏线。
 * 不写 material 时是磨砂：主光乘 fill。plastic 和 metal 用同一套磨砂明暗，再叠摄影棚环境，没有缩成一点的高光。glass 是假玻璃，后画：反射留着主灯，折射再按位置扫这张环境。
 * 同一条折线上的短段接成一条再取虚线相位，圆弧不会接成实线。
 */

const MAX_RASTER_SIDE = 8192

type Mat4 = number[]
type Pt = { x: number; y: number }

type RasterBitmap = {
  canvas: Canvas
  logicalWidth: number
  logicalHeight: number
  localX: number
  localY: number
  /** 内容坐标。给出时按这个多边形画，不再用位图四角。 */
  polygon?: Array<{ u: number; v: number }>
}

export type GroundDraw = { node: GroundLayoutNode; toLayer: Mat4; opacity?: number }

export type SoftwareMeshInput = {
  layer: LayerLayoutNode
  perspective: Perspective
  meshes: Array<{ node: MeshLayoutNode; toLayer: Mat4; opacity?: number }>
  grounds?: GroundDraw[]
  planes: Array<{ node: LayoutNode; peeled: LayoutNode; toLayer: Mat4 }>
  scale: number
  raster: (node: LayoutNode, toLayer?: number[]) => RasterBitmap
  /** 1、2 或 4。缺省跟画布 WebGL 一样，是 MESH_SAMPLES，不再因为视口伸出画面而降档。 */
  samples?: number
  /** 这一层坐标里要画的范围。和投影外框求交后再分配缓冲区。 */
  clip?: MeshClip
}

export type MeshEdge = {
  a: number
  b: number
  n0: [number, number, number]
  n1: [number, number, number] | null
  crease: boolean
}

type LineStyle = {
  css: string
  hiddenCss: string | null
  /** 卡通折痕跟本色加深。不写时折痕和轮廓同一色。 */
  creaseCss?: string | null
  /** 屏幕像素：轮廓、折棱、隐藏线。 */
  widths: [number, number, number]
  halo: number
}

/** 球心在网格坐标里。半径均匀时画解析轮廓，否则退回三角网的轮廓边。 */
type SphereOutline = { x: number; y: number; z: number; r: number }

const NO_EDGES: MeshEdge[] = []
/** 相邻面法线夹角超过这个值才算折棱。圆弧细分不会变成笼子。 */
const CREASE_DOT = Math.cos((40 * Math.PI) / 180)

type Batch = {
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array | null
  indices: Uint32Array
  r: number
  g: number
  b: number
  a: number
  doubleSided: boolean
  shaded: boolean
  depthWrite: boolean
  /** 不透明时写入主光阴影图。 */
  castShadow: boolean
  /** 被挡住时按主光变暗。 */
  receiveShadow: boolean
  /** lambert 是默认磨砂（matte）和平面的明暗。glass 不写主光阴影，半透明时不写深度。 */
  material: 'lambert' | 'plastic' | 'metal' | 'glass' | 'clay' | 'mirror' | 'brushed' | 'lamp' | 'neon'
  roughness: number
  metalness?: number
  clearcoat?: number
  clearcoatRoughness?: number
  sheen?: number
  anisotropy?: number
  transmission?: number
  ior?: number
  /** 预烘材质球的名字。空则走原来的明暗。 */
  matcap?: string | null
  texture: Uint8ClampedArray | null
  tw: number
  th: number
  /** 底色贴图。取样后乘进明暗，不像平面贴图那样直接当像素。 */
  albedoMap?: GlbPrimitive['map']
  /** 每个顶点的底色，0–255。 */
  colors?: Float32Array
  emissiveR?: number
  emissiveG?: number
  emissiveB?: number
  toLayer: Mat4
  originX: number
  originY: number
  /** 同一只网格的图元共用，用来区分「自己挡住」和「别的物体挡住」。 */
  owner: number
  edges: MeshEdge[]
  lines: LineStyle | null
  outline: SphereOutline | null
  /** 卡通和漫画跟这条曲线走。不写是平面。 */
  form?: 'sphere' | 'cylinder' | 'flat'
  /** 圆柱或旋转体在模型局部空间里的单位对称轴。 */
  axis?: [number, number, number]
  /** 原生解析 SDF 棱线通道字段（与 Studio 倒角高光棱同源）。 */
  inkEnabled?: boolean
  inkOutline?: [number, number, number, number, number]
  inkCrease?: [number, number, number, number, number]
  inkHidden?: [number, number, number, number, number]
  /** 折棱线段，`[ia, ib, n0x, n0y, n0z, n1x, n1y, n1z]` 八元组。 */
  /**
   * 这个网格的倒角半径，**世界单位**。由 `bevel-recommend.ts` 的全局统计给出：
   * 参考尺度锚点（场景里「一个正常物体多大」/ 除数）与自身最薄边的钳制取小。
   *
   * 内核只负责把它按该批次所在深度折成像素，不再自己从包围盒猜。
   */
  bevelWorld?: number | null
  /** 线段下标对。和三角形分开，避免线框被当成面去填，也避免投出错误的影子三角。 */
  segmentIndices?: Uint32Array | null
  /** 屏幕像素。线段粗细，不写是 1。 */
  linePx?: number
  /** 点的顶点下标。和三角形、线段分开。 */
  pointIndices?: Uint32Array | null
  /** 屏幕像素。点的直径，不写是 1。 */
  pointPx?: number
}

type Vert = {
  x: number
  y: number
  z: number
  nx: number
  ny: number
  nz: number
  u: number
  v: number
  cr?: number
  cg?: number
  cb?: number
}

function quantGeometry(n: number) {
  return Math.round(n * 1e4) / 1e4
}

function emissiveBytes(raw: string | undefined): [number, number, number] | null {
  if (!raw) return null
  const paint = parseColor(raw)
  if (!paint) return null
  return [paint.r, paint.g, paint.b]
}

type MeshGeometry = { positions: Float32Array; normals: Float32Array; indices: Uint32Array }
type ModelPrim = {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  color: [number, number, number, number]
  roughness: number
  metalness: number
  doubleSided: boolean
  shade?: 'matte' | 'plastic' | 'metal' | 'glass'
  uvs?: Float32Array
  colors?: Float32Array
  map?: GlbPrimitive['map']
  emissive?: [number, number, number]
  clearcoat?: number
  clearcoatRoughness?: number
  transmission?: number
  ior?: number
  sheen?: number
  anisotropy?: number
  /** 下标是线段对，不光栅三角形。 */
  lines?: boolean
  linePx?: number
  /** 下标是顶点，画成屏幕像素的圆点。 */
  points?: boolean
  pointPx?: number
  shape?: InferredPrimShape
  curvatures?: Float32Array
  partName?: string
  ceros?: CerosMeshExtras
  cerosScene?: CerosSceneExtras
  assemblyBounds?: AssemblyBounds3D
  /** 1 个模型局部像素对应的 CAD 物理单位（例如毫米），供三维尺寸标注自动换算真实读数。 */
  cadUnitsPerPx?: number
}

export type InferredPrimShape = {
  form: 'sphere' | 'cylinder' | 'flat'
  outline: SphereOutline | null
  axis?: [number, number, number]
  spanRadius: number
}

const geometryCache = new Map<string, MeshGeometry | null>()
const modelCache = new Map<string, ModelPrim[]>()
const GEOMETRY_CAP = 64

function originKey(node: MeshLayoutNode) {
  const origin = node.origin
  if (!origin) return ''
  return `${origin.x.unit}:${quantGeometry(origin.x.value)}:${origin.y.unit}:${quantGeometry(origin.y.value)}`
}

function geometryCacheKey(node: MeshLayoutNode): string | null {
  const mesh = node.mesh
  if (mesh.type === 'model') return null
  const head = `${mesh.type}|${quantGeometry(node.width)}|${quantGeometry(node.height)}|${originKey(node)}`
  if (mesh.type === 'sphere') return `${head}|${quantGeometry(mesh.r)}`
  if (mesh.type === 'box') return `${head}|${quantGeometry(mesh.depth)}|${quantGeometry(mesh.rx)}|${mesh.edges.join(',')}`
  if (mesh.type === 'extrude') return `${head}|${quantGeometry(mesh.depth)}|${mesh.fillRule}|${mesh.d}`
  if (mesh.type === 'cylinder') return `${head}|${mesh.axis ?? 'y'}|${quantGeometry(mesh.r)}|${quantGeometry(mesh.height)}|${quantGeometry(mesh.rx)}|${mesh.rims.join(',')}`
  if (mesh.type === 'torus') return `${head}|${quantGeometry(mesh.r)}|${quantGeometry(mesh.tube)}`
  if (mesh.type === 'tube') return `${head}|${quantGeometry(mesh.r)}|${mesh.d}`
  return null
}

function modelCacheKey(node: MeshLayoutNode): string | null {
  if (node.mesh.type !== 'model') return null
  const mesh = node.mesh
  const unit = mesh.unit != null && mesh.unit > 0 ? `|u${quantGeometry(mesh.unit)}` : ''
  const part = mesh.part ? `|p:${mesh.part}` : ''
  const tail = `${quantGeometry(node.width)}|${quantGeometry(node.height)}|${quantGeometry(node.opacity)}|${originKey(node)}${unit}${part}`
  if (mesh.revision) return `mem|${mesh.revision}|${tail}`
  if (!mesh.file) return null
  let stamp = 'missing'
  try {
    const st = statSync(mesh.file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    stamp = 'missing'
  }
  return `${mesh.file}|${stamp}|${tail}`
}

function touchCache<T>(map: Map<string, T>, key: string, value: T, cap: number) {
  map.delete(key)
  map.set(key, value)
  while (map.size > cap) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}



function byte(n: number) {
  if (n <= 0) return 0
  if (n >= 255) return 255
  return Math.round(n)
}

function fillBytes(fill: string, opacity: number): [number, number, number, number] {
  const solid = solidPaint(fill, '#808080')
  let r = 128
  let g = 128
  let b = 128
  let alpha = 1
  const hex8 = /^#([0-9a-f]{8})$/i.exec(solid)
  const hex6 = /^#([0-9a-f]{6})$/i.exec(solid)
  const hex4 = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(solid)
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(solid)
  const rgba = /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[,\s/]+([0-9.]+))?\s*\)$/i.exec(solid)
  if (hex8) {
    r = Number.parseInt(hex8[1]!.slice(0, 2), 16)
    g = Number.parseInt(hex8[1]!.slice(2, 4), 16)
    b = Number.parseInt(hex8[1]!.slice(4, 6), 16)
    alpha = Number.parseInt(hex8[1]!.slice(6, 8), 16) / 255
  } else if (hex6) {
    r = Number.parseInt(hex6[1]!.slice(0, 2), 16)
    g = Number.parseInt(hex6[1]!.slice(2, 4), 16)
    b = Number.parseInt(hex6[1]!.slice(4, 6), 16)
  } else if (hex4) {
    r = Number.parseInt(hex4[1]! + hex4[1], 16)
    g = Number.parseInt(hex4[2]! + hex4[2], 16)
    b = Number.parseInt(hex4[3]! + hex4[3], 16)
    alpha = Number.parseInt(hex4[4]! + hex4[4], 16) / 255
  } else if (hex3) {
    r = Number.parseInt(hex3[1]! + hex3[1], 16)
    g = Number.parseInt(hex3[2]! + hex3[2], 16)
    b = Number.parseInt(hex3[3]! + hex3[3], 16)
  } else if (rgba) {
    r = byte(Number(rgba[1]))
    g = byte(Number(rgba[2]))
    b = byte(Number(rgba[3]))
    alpha = rgba[4] != null ? Number(rgba[4]) : 1
  }
  return [r, g, b, byte(alpha * opacity * 255)]
}

export function transformPoint(toLayer: Mat4, ox: number, oy: number, gx: number, gy: number, gz: number) {
  return transformPointNative(toLayer, ox, oy, gx, gy, gz)
}

export function transformNormal(toLayer: Mat4, nx: number, ny: number, nz: number) {
  return transformNormalNative(toLayer, nx, ny, nz)
}

function place(node: MeshLayoutNode) {
  const o = originOffset(node.origin, node.width, node.height)
  return { tx: node.width / 2 - o.x, ty: -(node.height / 2 - o.y) }
}

function packRings(rings: Array<{ closed: boolean; points: Array<{ x: number; y: number }> }>) {
  return rings.map((ring) => ({
    closed: ring.closed,
    xy: ring.points.flatMap((p) => [p.x, p.y]),
  }))
}

function buildSphere(node: MeshLayoutNode) {
  if (node.mesh.type !== 'sphere') return null
  const { tx, ty } = place(node)
  return buildSphereMesh(node.mesh.r, tx, ty)
}

function buildBox(node: MeshLayoutNode) {
  if (node.mesh.type !== 'box') return null
  const { tx, ty } = place(node)
  return buildBoxMesh(node.width / 2, node.height / 2, node.mesh.depth / 2, node.mesh.rx, node.mesh.edges, tx, ty)
}

function buildCylinder(node: MeshLayoutNode) {
  if (node.mesh.type !== 'cylinder') return null
  const { tx, ty } = place(node)
  const mesh = buildCylinderMesh(node.mesh.axis === 'z', node.mesh.r, node.mesh.height, node.mesh.rx, node.mesh.rims, tx, ty)
  // Native axis-Z cylinders (`<circle depth>`) wind side walls inward, so
  // back-face culling drops the shell and the body reads as a hollow cup.
  // Caps already face outward — only flip radial sides.
  if (mesh && node.mesh.axis === 'z') outwardAxisZCylinderSides(mesh)
  return mesh
}

/** Flip inward side windings / normals on a Z-up cylinder. Caps stay as-is. */
export function outwardAxisZCylinderSides(mesh: {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
}): void {
  const { positions: p, normals: n, indices: idx } = mesh
  const flippedVert = new Uint8Array(p.length / 3)
  for (let t = 0; t < idx.length; t += 3) {
    const ia = idx[t]!
    const ib = idx[t + 1]!
    const ic = idx[t + 2]!
    const ax = p[ia * 3]!, ay = p[ia * 3 + 1]!, az = p[ia * 3 + 2]!
    const bx = p[ib * 3]!, by = p[ib * 3 + 1]!, bz = p[ib * 3 + 2]!
    const cx = p[ic * 3]!, cy = p[ic * 3 + 1]!, cz = p[ic * 3 + 2]!
    const ux = bx - ax, uy = by - ay, uz = bz - az
    const vx = cx - ax, vy = cy - ay, vz = cz - az
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz) || 1
    // Caps face ±Z; leave them. Side walls are radial in XY.
    if (Math.abs(nz / len) > 0.55) continue
    const mx = (ax + bx + cx) / 3
    const my = (ay + by + cy) / 3
    const radial = Math.hypot(mx, my) || 1
    const outward = (nx / len) * (mx / radial) + (ny / len) * (my / radial)
    if (outward >= 0) continue
    idx[t + 1] = ic
    idx[t + 2] = ib
    flippedVert[ia] = 1
    flippedVert[ib] = 1
    flippedVert[ic] = 1
  }
  for (let i = 0; i < flippedVert.length; i++) {
    if (!flippedVert[i]) continue
    // Side verts: negate the radial normal. Keep a tiny ±Z fillet component.
    n[i * 3] = -n[i * 3]!
    n[i * 3 + 1] = -n[i * 3 + 1]!
  }
}

function buildTorus(node: MeshLayoutNode) {
  if (node.mesh.type !== 'torus') return null
  const { tx, ty } = place(node)
  return buildTorusMesh(node.mesh.r, node.mesh.tube, tx, ty)
}

function buildTube(node: MeshLayoutNode) {
  if (node.mesh.type !== 'tube') return null
  const o = originOffset(node.origin, node.width, node.height)
  return buildTubeMesh(node.mesh.r, o.x, o.y, packRings(tessellateSvgPath(node.mesh.d, 12, Math.PI / 20)))
}

function buildExtrude(node: MeshLayoutNode) {
  if (node.mesh.type !== 'extrude') return null
  const o = originOffset(node.origin, node.width, node.height)
  return buildExtrudeMesh(node.mesh.depth, node.mesh.fillRule, o.x, o.y, packRings(tessellateSvgPath(node.mesh.d, 16, Math.PI / 24)))
}

/**
 * P1: Position-welded crease-angle auto-normals for raw Three.js `BufferGeometry`
 * models that omit vertex normals. Welds coincident vertices across non-indexed
 * soups while splitting normals across creases steeper than ~42° (`cos = 0.743`),
 * so un-normaled CAD boxes keep crisp flat faces + micro-bevels whereas 24–32
 * segment cylinders, lathes, and domes automatically shade smoothly.
 */
export function computeAutoNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  if (process.env.FLEX_P1_MODEL === '0') {
    const out = new Float32Array(positions.length)
    for (let i = 0; i < indices.length; i += 3) {
      const ia = indices[i]! * 3
      const ib = indices[i + 1]! * 3
      const ic = indices[i + 2]! * 3
      const ax = positions[ib]! - positions[ia]!
      const ay = positions[ib + 1]! - positions[ia + 1]!
      const az = positions[ib + 2]! - positions[ia + 2]!
      const bx = positions[ic]! - positions[ia]!
      const by = positions[ic + 1]! - positions[ia + 1]!
      const bz = positions[ic + 2]! - positions[ia + 2]!
      const nx = ay * bz - az * by
      const ny = az * bx - ax * bz
      const nz = ax * by - ay * bx
      for (const at of [ia, ib, ic]) {
        out[at]! += nx
        out[at + 1]! += ny
        out[at + 2]! += nz
      }
    }
    for (let i = 0; i < out.length; i += 3) {
      const len = Math.hypot(out[i]!, out[i + 1]!, out[i + 2]!) || 1
      out[i]! /= len
      out[i + 1]! /= len
      out[i + 2]! /= len
    }
    return out
  }

  const vCount = Math.floor(positions.length / 3)
  const triCount = Math.floor(indices.length / 3)
  const out = new Float32Array(positions.length)
  if (vCount === 0 || triCount === 0) return out

  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < vCount * 3; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)
  const invTol = 1 / Math.max(diag * 1e-5, 1e-7)

  const weldedOf = new Int32Array(vCount)
  const cellMap = new Map<string, number>()
  let uniqueCount = 0
  for (let v = 0; v < vCount; v++) {
    const x = Math.round(positions[v * 3]! * invTol)
    const y = Math.round(positions[v * 3 + 1]! * invTol)
    const z = Math.round(positions[v * 3 + 2]! * invTol)
    const key = `${x},${y},${z}`
    let id = cellMap.get(key)
    if (id === undefined) {
      id = uniqueCount++
      cellMap.set(key, id)
    }
    weldedOf[v] = id
  }

  const faceUnit = new Float32Array(triCount * 3)
  const cornerAngle = new Float32Array(triCount * 3)
  const incident: number[][] = Array.from({ length: uniqueCount }, () => [])

  for (let t = 0; t < triCount; t++) {
    const v0 = indices[t * 3]!
    const v1 = indices[t * 3 + 1]!
    const v2 = indices[t * 3 + 2]!
    const ia = v0 * 3, ib = v1 * 3, ic = v2 * 3
    const e01x = positions[ib]! - positions[ia]!
    const e01y = positions[ib + 1]! - positions[ia + 1]!
    const e01z = positions[ib + 2]! - positions[ia + 2]!
    const e02x = positions[ic]! - positions[ia]!
    const e02y = positions[ic + 1]! - positions[ia + 1]!
    const e02z = positions[ic + 2]! - positions[ia + 2]!
    const e12x = positions[ic]! - positions[ib]!
    const e12y = positions[ic + 1]! - positions[ib + 1]!
    const e12z = positions[ic + 2]! - positions[ib + 2]!
    const nx = e01y * e02z - e01z * e02y
    const ny = e01z * e02x - e01x * e02z
    const nz = e01x * e02y - e01y * e02x
    const len = Math.hypot(nx, ny, nz)
    if (len <= 1e-12) continue
    faceUnit[t * 3] = nx / len
    faceUnit[t * 3 + 1] = ny / len
    faceUnit[t * 3 + 2] = nz / len
    cornerAngle[t * 3] = Math.atan2(len, e01x * e02x + e01y * e02y + e01z * e02z)
    cornerAngle[t * 3 + 1] = Math.atan2(len, -(e01x * e12x + e01y * e12y + e01z * e12z))
    cornerAngle[t * 3 + 2] = Math.atan2(len, e02x * e12x + e02y * e12y + e02z * e12z)
    incident[weldedOf[v0]!]!.push(t * 3)
    incident[weldedOf[v1]!]!.push(t * 3 + 1)
    incident[weldedOf[v2]!]!.push(t * 3 + 2)
  }

  const CREASE_COS = Math.cos((42 * Math.PI) / 180)
  for (let t = 0; t < triCount; t++) {
    const fnx = faceUnit[t * 3]!, fny = faceUnit[t * 3 + 1]!, fnz = faceUnit[t * 3 + 2]!
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k]!
      const list = incident[weldedOf[v]!]!
      let sx = 0, sy = 0, sz = 0
      for (let m = 0; m < list.length; m++) {
        const ref = list[m]!
        const ot = Math.floor(ref / 3)
        const dot = fnx * faceUnit[ot * 3]! + fny * faceUnit[ot * 3 + 1]! + fnz * faceUnit[ot * 3 + 2]!
        if (dot >= CREASE_COS) {
          const w = cornerAngle[ref]!
          sx += faceUnit[ot * 3]! * w
          sy += faceUnit[ot * 3 + 1]! * w
          sz += faceUnit[ot * 3 + 2]! * w
        }
      }
      const sl = Math.hypot(sx, sy, sz) || 1
      out[v * 3]! += sx / sl
      out[v * 3 + 1]! += sy / sl
      out[v * 3 + 2]! += sz / sl
    }
  }
  for (let v = 0; v < vCount; v++) {
    const len = Math.hypot(out[v * 3]!, out[v * 3 + 1]!, out[v * 3 + 2]!) || 1
    out[v * 3]! /= len
    out[v * 3 + 1]! /= len
    out[v * 3 + 2]! /= len
  }
  return out
}

function smoothNormals(positions: Float32Array, indices: Uint32Array) {
  return computeAutoNormals(positions, indices)
}

function eigenSymmetric3x3(
  a00: number,
  a01: number,
  a02: number,
  a11: number,
  a12: number,
  a22: number,
): { values: [number, number, number]; smallestAxis: [number, number, number] } {
  const m = [
    [a00, a01, a02],
    [a01, a11, a12],
    [a02, a12, a22],
  ]
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  for (let sweep = 0; sweep < 14; sweep++) {
    let p = 0, q = 1
    let best = Math.abs(m[0]![1]!)
    if (Math.abs(m[0]![2]!) > best) { best = Math.abs(m[0]![2]!); p = 0; q = 2 }
    if (Math.abs(m[1]![2]!) > best) { best = Math.abs(m[1]![2]!); p = 1; q = 2 }
    if (best < 1e-11) break
    const app = m[p]![p]!, aqq = m[q]![q]!, apq = m[p]![q]!
    const tau = (aqq - app) / (2 * apq)
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau))
    const c = 1 / Math.hypot(1, t)
    const s = t * c
    m[p]![p] = app - t * apq
    m[q]![q] = aqq + t * apq
    m[p]![q] = 0
    m[q]![p] = 0
    for (let r = 0; r < 3; r++) {
      if (r === p || r === q) continue
      const mrp = m[r]![p]!, mrq = m[r]![q]!
      m[r]![p] = m[p]![r] = c * mrp - s * mrq
      m[r]![q] = m[q]![r] = s * mrp + c * mrq
    }
    for (let r = 0; r < 3; r++) {
      const vrp = v[r]![p]!, vrq = v[r]![q]!
      v[r]![p] = c * vrp - s * vrq
      v[r]![q] = s * vrp + c * vrq
    }
  }
  const order = [0, 1, 2].sort((i, j) => m[i]![i]! - m[j]![j]!)
  const i0 = order[0]!
  let ax = v[0]![i0]!, ay = v[1]![i0]!, az = v[2]![i0]!
  const len = Math.hypot(ax, ay, az) || 1
  ax /= len; ay /= len; az /= len
  if (ay < -1e-4 || (Math.abs(ay) <= 1e-4 && az < 0)) {
    ax = -ax; ay = -ay; az = -az
  }
  return {
    values: [m[order[0]!]![order[0]!]!, m[order[1]!]![order[1]!]!, m[order[2]!]![order[2]!]!],
    smallestAxis: [ax, ay, az],
  }
}

/**
 * Rotation-invariant geometric shape classifier for Three.js / GLB primitives.
 * Distinguishes full closed spheres (with analytic silhouette ring), arbitrary-axis
 * cylinders / cones / lathe cups (via 3×3 smooth-normal covariance eigendecomposition),
 * doubly-curved spherical caps / tori, and flat-faced polyhedra.
 */
export function inferPrimShape(
  positions: Float32Array,
  normals: Float32Array,
  indices: Uint32Array,
): InferredPrimShape {
  const vCount = Math.floor(positions.length / 3)
  const triCount = Math.floor(indices.length / 3)
  if (vCount < 4 || triCount < 2) {
    return { form: 'flat', outline: null, spanRadius: 0 }
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < vCount * 3; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const dx = maxX - minX
  const dy = maxY - minY
  const dz = maxZ - minZ
  const extents = [dx, dy, dz].sort((a, b) => a - b)
  const spanRadius = extents[1]! * 0.5

  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const cz = (minZ + maxZ) * 0.5
  const r = (dx + dy + dz) / 6
  if (vCount >= 18 && r > 1e-5 && (extents[2]! - extents[0]!) * 0.5 <= 0.08 * r && normals.length >= vCount * 3) {
    const step = Math.max(1, Math.floor(vCount / 96))
    let isSphere = true
    let snx = 0, sny = 0, snz = 0, samples = 0
    for (let v = 0; v < vCount; v += step) {
      const px = positions[v * 3]! - cx
      const py = positions[v * 3 + 1]! - cy
      const pz = positions[v * 3 + 2]! - cz
      const dist = Math.hypot(px, py, pz)
      if (Math.abs(dist - r) > 0.06 * r || dist <= 1e-7) {
        isSphere = false
        break
      }
      const nx = normals[v * 3]!, ny = normals[v * 3 + 1]!, nz = normals[v * 3 + 2]!
      const radialDot = (px * nx + py * ny + pz * nz) / dist
      if (radialDot < 0.88) {
        isSphere = false
        break
      }
      snx += nx; sny += ny; snz += nz; samples++
    }
    if (
      isSphere &&
      samples >= 12 &&
      Math.abs(snx / samples) < 0.25 &&
      Math.abs(sny / samples) < 0.25 &&
      Math.abs(snz / samples) < 0.25
    ) {
      return { form: 'sphere', outline: { x: cx, y: cy, z: cz, r }, spanRadius: r }
    }
  }

  if (normals.length < vCount * 3) {
    return { form: 'flat', outline: null, spanRadius }
  }

  let totalArea = 0
  let curvedArea = 0
  let c00 = 0, c01 = 0, c02 = 0, c11 = 0, c12 = 0, c22 = 0
  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3]! * 3
    const i1 = indices[t * 3 + 1]! * 3
    const i2 = indices[t * 3 + 2]! * 3
    const ux = positions[i1]! - positions[i0]!
    const uy = positions[i1 + 1]! - positions[i0 + 1]!
    const uz = positions[i1 + 2]! - positions[i0 + 2]!
    const vx = positions[i2]! - positions[i0]!
    const vy = positions[i2 + 1]! - positions[i0 + 1]!
    const vz = positions[i2 + 2]! - positions[i0 + 2]!
    const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
    if (area <= 1e-12) continue
    totalArea += area
    const n0x = normals[i0]!, n0y = normals[i0 + 1]!, n0z = normals[i0 + 2]!
    const n1x = normals[i1]!, n1y = normals[i1 + 1]!, n1z = normals[i1 + 2]!
    const n2x = normals[i2]!, n2y = normals[i2 + 1]!, n2z = normals[i2 + 2]!
    const d01 = Math.hypot(n0x - n1x, n0y - n1y, n0z - n1z)
    const d12 = Math.hypot(n1x - n2x, n1y - n2y, n1z - n2z)
    const d20 = Math.hypot(n2x - n0x, n2y - n0y, n2z - n0z)
    if (Math.max(d01, d12, d20) <= 0.025) continue
    let mx = n0x + n1x + n2x
    let my = n0y + n1y + n2y
    let mz = n0z + n1z + n2z
    const ml = Math.hypot(mx, my, mz)
    if (ml <= 1e-6) continue
    mx /= ml; my /= ml; mz /= ml
    curvedArea += area
    c00 += area * mx * mx
    c01 += area * mx * my
    c02 += area * mx * mz
    c11 += area * my * my
    c12 += area * my * mz
    c22 += area * mz * mz
  }

  if (totalArea <= 1e-9 || curvedArea < 0.16 * totalArea) {
    return { form: 'flat', outline: null, spanRadius }
  }
  const inv = 1 / curvedArea
  const eig = eigenSymmetric3x3(c00 * inv, c01 * inv, c02 * inv, c11 * inv, c12 * inv, c22 * inv)
  if (eig.values[0] <= 0.085 && eig.values[1] >= 0.28) {
    return { form: 'cylinder', outline: null, axis: eig.smallestAxis, spanRadius }
  }
  if (curvedArea >= 0.45 * totalArea) {
    return { form: 'sphere', outline: null, spanRadius }
  }
  return { form: 'flat', outline: null, spanRadius }
}

function buildModelFresh(node: MeshLayoutNode): ModelPrim[] {
  if (node.mesh.type !== 'model') return []
  const mesh = node.mesh
  let prims = heldModelPrims(mesh)
  if (!prims) {
    if (!mesh.file) return []
    const cached = readParsedGlb(mesh.file)
    if (!cached) return []
    prims = cached.prims
  }
  const useUnit = mesh.unit != null && mesh.unit > 0
  let rawMinX = Infinity
  let rawMinY = Infinity
  let rawMinZ = Infinity
  let rawMaxX = -Infinity
  let rawMaxY = -Infinity
  let rawMaxZ = -Infinity
  for (const prim of prims) {
    const src = prim.positions
    for (let i = 0; i < src.length; i += 3) {
      rawMinX = Math.min(rawMinX, src[i]!)
      rawMinY = Math.min(rawMinY, src[i + 1]!)
      rawMinZ = Math.min(rawMinZ, src[i + 2]!)
      rawMaxX = Math.max(rawMaxX, src[i]!)
      rawMaxY = Math.max(rawMaxY, src[i + 1]!)
      rawMaxZ = Math.max(rawMaxZ, src[i + 2]!)
    }
    if (prim.cerosScene?.freeCurves) {
      for (const fc of prim.cerosScene.freeCurves) {
        const pts = fc.pts
        for (let i = 0; i + 2 < pts.length; i += 3) {
          rawMinX = Math.min(rawMinX, pts[i]!)
          rawMinY = Math.min(rawMinY, pts[i + 1]!)
          rawMinZ = Math.min(rawMinZ, pts[i + 2]!)
          rawMaxX = Math.max(rawMaxX, pts[i]!)
          rawMaxY = Math.max(rawMaxY, pts[i + 1]!)
          rawMaxZ = Math.max(rawMaxZ, pts[i + 2]!)
        }
      }
    }
  }
  let cx = 0
  let cy = 0
  let cz = 0
  let s = useUnit ? mesh.unit! : 1
  let shiftX = 0
  let shiftY = 0
  if (useUnit && mesh.bounds) {
    const o = originOffset(node.origin, node.width, node.height)
    const localX = -mesh.bounds.minX * s
    const localY = mesh.bounds.maxY * s
    shiftX = localX - o.x
    shiftY = o.y - localY
  } else if (!useUnit) {
    const sizeX = rawMaxX - rawMinX
    const sizeY = rawMaxY - rawMinY
    const sx = sizeX > 1e-6 ? node.width / sizeX : Infinity
    const sy = sizeY > 1e-6 ? node.height / sizeY : Infinity
    s = Math.min(sx, sy)
    if (!Number.isFinite(s) || s <= 0) return []
    cx = (rawMinX + rawMaxX) / 2
    cy = (rawMinY + rawMaxY) / 2
    cz = (rawMinZ + rawMaxZ) / 2
    const o = originOffset(node.origin, node.width, node.height)
    shiftX = node.width / 2 - o.x
    shiftY = -(node.height / 2 - o.y)
  }
  const assemblyBounds: AssemblyBounds3D | undefined = Number.isFinite(rawMinX)
    ? {
        minX: (rawMinX - cx) * s + shiftX,
        minY: (rawMinY - cy) * s + shiftY,
        minZ: (rawMinZ - cz) * s,
        maxX: (rawMaxX - cx) * s + shiftX,
        maxY: (rawMaxY - cy) * s + shiftY,
        maxZ: (rawMaxZ - cz) * s,
      }
    : undefined
  const rawScene = prims[0]?.cerosScene
  const sceneUnitToMeters = rawScene?.unitToMeters ?? 0.001
  const cadUnitsPerPx = s > 1e-9 && sceneUnitToMeters > 0 ? 1 / (s * sceneUnitToMeters) : 1
  const selector = parsePartSelector(mesh.part)
  const activePrims = selector ? prims.filter((p) => matchesPartSelector(p.ceros, p.partName, selector)) : prims
  if (activePrims.length === 0) return []

  const out: ModelPrim[] = []
  for (const prim of activePrims) {
    const scaledCeros = prim.ceros ? scaleCerosMeshExtras(prim.ceros, cx, cy, cz, s, shiftX, shiftY) : undefined
    const src = prim.positions
    const positions = new Float32Array(src.length)
    for (let i = 0; i < src.length; i += 3) {
      positions[i] = (src[i]! - cx) * s + shiftX
      positions[i + 1] = (src[i + 1]! - cy) * s + shiftY
      positions[i + 2] = (src[i + 2]! - cz) * s
    }
    const count = Math.floor(positions.length / 3)
    if (prim.lines) {
      const pairs = prim.indices
      if (!pairs || pairs.length < 2) continue
      const ink = prim.color
      out.push({
        positions,
        normals: new Float32Array(positions.length),
        indices: pairs,
        color: [
          byte(ink[0] * 255),
          byte(ink[1] * 255),
          byte(ink[2] * 255),
          byte(ink[3] * node.opacity * 255),
        ],
        roughness: 1,
        metalness: 0,
        doubleSided: true,
        lines: true,
        linePx: prim.linePx && prim.linePx > 0 ? prim.linePx : 1,
        ...(prim.partName ? { partName: prim.partName } : {}),
        ...(assemblyBounds ? { assemblyBounds } : {}),
        cadUnitsPerPx,
      })
      continue
    }
    if (prim.points) {
      const ids = prim.indices
      if (!ids || ids.length < 1) continue
      const ink = prim.color
      out.push({
        positions,
        normals: new Float32Array(positions.length),
        indices: ids,
        color: [
          byte(ink[0] * 255),
          byte(ink[1] * 255),
          byte(ink[2] * 255),
          byte(ink[3] * node.opacity * 255),
        ],
        roughness: 1,
        metalness: 0,
        doubleSided: true,
        points: true,
        pointPx: prim.pointPx && prim.pointPx > 0 ? prim.pointPx : 1,
        ...(prim.partName ? { partName: prim.partName } : {}),
        ...(assemblyBounds ? { assemblyBounds } : {}),
        cadUnitsPerPx,
      })
      continue
    }
    const indices = prim.indices ?? Uint32Array.from({ length: count - (count % 3) }, (_, i) => i)
    if (indices.length < 3) continue
    const normals = prim.normals && prim.normals.length === src.length ? prim.normals : smoothNormals(positions, indices)
    const color = prim.color
    const shape = process.env.FLEX_P1_MODEL === '0' ? undefined : inferPrimShape(positions, normals, indices)
    out.push({
      positions,
      normals,
      indices,
      color: [
        byte(color[0] * 255),
        byte(color[1] * 255),
        byte(color[2] * 255),
        byte(color[3] * node.opacity * 255),
      ],
      roughness: Math.min(1, Math.max(0, prim.roughness)),
      metalness: Math.min(1, Math.max(0, prim.metalness)),
      doubleSided: prim.doubleSided,
      shade: prim.shade,
      uvs: prim.uvs,
      colors: prim.colors ? scaleVertexColors(prim.colors) : undefined,
      map: prim.map,
      emissive: prim.emissive,
      clearcoat: prim.clearcoat,
      clearcoatRoughness: prim.clearcoatRoughness,
      transmission: prim.transmission,
      ior: prim.ior,
      sheen: prim.sheen,
      anisotropy: prim.anisotropy,
      shape,
      ...(prim.curvatures ? { curvatures: prim.curvatures } : {}),
      ...(prim.partName ? { partName: prim.partName } : {}),
      ...(scaledCeros ? { ceros: scaledCeros } : {}),
      ...(assemblyBounds ? { assemblyBounds } : {}),
      cadUnitsPerPx,
    })
  }
  if (rawScene && out.length > 0) {
    let scaledScene = scaleCerosSceneExtras(rawScene, cx, cy, cz, s, shiftX, shiftY)
    if (selector) {
      let selMinX = Infinity, selMinY = Infinity, selMinZ = Infinity
      let selMaxX = -Infinity, selMaxY = -Infinity, selMaxZ = -Infinity
      for (const p of out) {
        const pos = p.positions
        for (let i = 0; i + 2 < pos.length; i += 3) {
          selMinX = Math.min(selMinX, pos[i]!)
          selMinY = Math.min(selMinY, pos[i + 1]!)
          selMinZ = Math.min(selMinZ, pos[i + 2]!)
          selMaxX = Math.max(selMaxX, pos[i]!)
          selMaxY = Math.max(selMaxY, pos[i + 1]!)
          selMaxZ = Math.max(selMaxZ, pos[i + 2]!)
        }
      }
      const diag = Number.isFinite(selMinX)
        ? Math.hypot(selMaxX - selMinX, selMaxY - selMinY, selMaxZ - selMinZ)
        : 0
      const tol = Math.max(2, diag * 0.06)
      const inSelBox = (pt: [number, number, number]) =>
        Number.isFinite(selMinX) &&
        pt[0] >= selMinX - tol &&
        pt[0] <= selMaxX + tol &&
        pt[1] >= selMinY - tol &&
        pt[1] <= selMaxY + tol &&
        pt[2] >= selMinZ - tol &&
        pt[2] <= selMaxZ + tol
      const metaStub = (objectId?: string, name?: string): CerosMeshExtras => ({
        ...(objectId ? { objectId } : {}),
        ...(name ? { name } : {}),
        edges: [],
        uvCurves: [],
        controlCages: [],
        controlPoints: [],
        centerlines: [],
      })
      scaledScene = {
        ...scaledScene,
        anchors: scaledScene.anchors.filter((a) => {
          if (a.ownerObjectId || a.ownerName) {
            return matchesPartSelector(metaStub(a.ownerObjectId, a.ownerName), a.ownerName, selector)
          }
          return inSelBox(a.point)
        }),
        freeCurves: scaledScene.freeCurves.filter((fc) => {
          if (fc.id || fc.name) {
            if (matchesPartSelector(metaStub(fc.id, fc.name), fc.name, selector)) return true
            if (!selector.exclude && fc.pts.length >= 3) {
              return inSelBox([fc.pts[0]!, fc.pts[1]!, fc.pts[2]!])
            }
            return false
          }
          return fc.pts.length >= 3 && inSelBox([fc.pts[0]!, fc.pts[1]!, fc.pts[2]!])
        }),
      }
    }
    out[0]!.cerosScene = scaledScene
  }
  return out
}

function geometryOfFresh(node: MeshLayoutNode): MeshGeometry | null {
  let geo: MeshGeometry | null = null
  if (node.mesh.type === 'sphere') geo = buildSphere(node)
  else if (node.mesh.type === 'box') geo = buildBox(node)
  else if (node.mesh.type === 'cylinder') geo = buildCylinder(node)
  else if (node.mesh.type === 'torus') geo = buildTorus(node)
  else if (node.mesh.type === 'tube') geo = buildTube(node)
  else if (node.mesh.type === 'extrude') geo = buildExtrude(node)
  return geo
}

function geometryOf(node: MeshLayoutNode): MeshGeometry | null {
  const key = geometryCacheKey(node)
  if (key && geometryCache.has(key)) {
    const hit = geometryCache.get(key) ?? null
    touchCache(geometryCache, key, hit, GEOMETRY_CAP)
    return hit
  }
  const geo = geometryOfFresh(node)
  if (key) touchCache(geometryCache, key, geo, GEOMETRY_CAP)
  return geo
}

function buildModel(node: MeshLayoutNode): ModelPrim[] {
  const key = modelCacheKey(node)
  if (key && modelCache.has(key)) {
    const hit = modelCache.get(key) ?? []
    touchCache(modelCache, key, hit, GEOMETRY_CAP)
    return hit
  }
  const built = buildModelFresh(node)
  if (key) touchCache(modelCache, key, built, GEOMETRY_CAP)
  return built
}

export type MeshPrim = {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  /** 0–255。几何体是不透明，模型图元用文件里的透明度。 */
  alpha: number
  doubleSided: boolean
  /** 每个顶点的 uv，模型图元才会带上。 */
  uvs?: Float32Array
  /** glb 里已经解码好的底色贴图。离线渲染器拿它当纹理。 */
  map?: GlbPrimitive['map']
  /** 模型图元的底色，0–255。几何体没有这一项，底色走 fill。 */
  baseColor?: [number, number, number]
  roughness?: number
  metalness?: number
  emissive?: [number, number, number]
  /**
   * 模型自带的物理通道。`meshPrims` 是离线渲染器唯一的数据入口，
   * 少传一个字段，玻璃就变成不透光的多面体、釉面就少了清漆高光，
   * 而这几个值在 `GlbPrimitive` 里本来都解析好了。
   */
  clearcoat?: number
  clearcoatRoughness?: number
  transmission?: number
  ior?: number
  sheen?: number
  anisotropy?: number
  /** 模型自带的自发光强度，和 `emissive` 的色值分开记。 */
  emissiveIntensity?: number
  /**
   * 模型图元自带的成形方式（three 材质已经判好 matte/plastic/metal/glass）。
   * 作者没在 JSX 上写 `material` 时，两个渲染器都以它为准；丢掉这一项，钻石的
   * `transmission 1 / ior 2.42` 会被压成一块不透光的灰多面体。
   */
  shade?: 'matte' | 'plastic' | 'metal' | 'glass'
  /** 装配体未筛选前的共享局部包围盒，保证 `#partSelector` 与 `clip-plane` 对齐。 */
  assemblyBounds?: AssemblyBounds3D
}

/** 提取任意三维网格节点在局部空间（与 MeshPrim 同坐标系）里的命名三维锚点，含 Ceros 导出锚点与自动包围盒基准点。 */
export function meshAnchorsLocal(node: MeshLayoutNode): { anchors: CerosAnchor3D[]; cadUnitsPerPx: number } {
  const anchors: CerosAnchor3D[] = []
  const seen = new Set<string>()
  let cadUnitsPerPx = 1
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

  if (node.mesh.type === 'model') {
    const prims = buildModel(node)
    if (prims[0]?.cadUnitsPerPx) cadUnitsPerPx = prims[0].cadUnitsPerPx
    for (const prim of prims) {
      const pos = prim.positions
      for (let i = 0; i + 2 < pos.length; i += 3) {
        minX = Math.min(minX, pos[i]!)
        minY = Math.min(minY, pos[i + 1]!)
        minZ = Math.min(minZ, pos[i + 2]!)
        maxX = Math.max(maxX, pos[i]!)
        maxY = Math.max(maxY, pos[i + 1]!)
        maxZ = Math.max(maxZ, pos[i + 2]!)
      }
      if (prim.cerosScene?.anchors) {
        for (const a of prim.cerosScene.anchors) {
          if (!seen.has(a.name)) {
            seen.add(a.name)
            anchors.push(a)
          }
        }
      }
    }
  } else {
    const geo = geometryOf(node)
    if (geo) {
      const pos = geo.positions
      for (let i = 0; i + 2 < pos.length; i += 3) {
        minX = Math.min(minX, pos[i]!)
        minY = Math.min(minY, pos[i + 1]!)
        minZ = Math.min(minZ, pos[i + 2]!)
        maxX = Math.max(maxX, pos[i]!)
        maxY = Math.max(maxY, pos[i + 1]!)
        maxZ = Math.max(maxZ, pos[i + 2]!)
      }
    }
  }

  if (Number.isFinite(minX)) {
    const mx = (minX + maxX) * 0.5
    const my = (minY + maxY) * 0.5
    const mz = (minZ + maxZ) * 0.5
    const fallbacks: CerosAnchor3D[] = [
      { name: 'center', kind: 'part', point: [mx, my, mz] },
      { name: 'top', kind: 'point', point: [mx, maxY, mz], normal: [0, 1, 0] },
      { name: 'bottom', kind: 'point', point: [mx, minY, mz], normal: [0, -1, 0] },
      { name: 'left', kind: 'point', point: [minX, my, mz], normal: [-1, 0, 0] },
      { name: 'right', kind: 'point', point: [maxX, my, mz], normal: [1, 0, 0] },
      { name: 'front', kind: 'point', point: [mx, my, maxZ], normal: [0, 0, 1] },
      { name: 'back', kind: 'point', point: [mx, my, minZ], normal: [0, 0, -1] },
      {
        name: 'bbox_dx',
        kind: 'dimension',
        point: [minX, minY, maxZ],
        pointB: [maxX, minY, maxZ],
        value: (maxX - minX) * cadUnitsPerPx,
        label: `${((maxX - minX) * cadUnitsPerPx).toFixed(1)} mm`,
      },
      {
        name: 'bbox_dy',
        kind: 'dimension',
        point: [maxX, minY, maxZ],
        pointB: [maxX, maxY, maxZ],
        value: (maxY - minY) * cadUnitsPerPx,
        label: `${((maxY - minY) * cadUnitsPerPx).toFixed(1)} mm`,
      },
      {
        name: 'bbox_dz',
        kind: 'dimension',
        point: [maxX, minY, minZ],
        pointB: [maxX, minY, maxZ],
        value: (maxZ - minZ) * cadUnitsPerPx,
        label: `${((maxZ - minZ) * cadUnitsPerPx).toFixed(1)} mm`,
      },
    ]
    for (const fb of fallbacks) {
      if (!seen.has(fb.name)) {
        seen.add(fb.name)
        anchors.push(fb)
      }
    }
  }
  return { anchors, cadUnitsPerPx }
}
export function meshPrims(node: MeshLayoutNode): MeshPrim[] {
  const glass = node.material?.kind === 'glass'
  const clear = node.fill === 'none' || node.fill === 'transparent'
  const fillNone = clear && !glass
  if (node.mesh.type === 'model') {
    return buildModel(node).map((prim) => ({
      positions: prim.positions,
      normals: prim.normals,
      indices: prim.lines || prim.points ? new Uint32Array(0) : prim.indices,
      alpha: fillNone ? 0 : prim.color[3],
      doubleSided: prim.doubleSided,
      ...(prim.uvs && prim.uvs.length > 0 ? { uvs: prim.uvs } : {}),
      ...(prim.map ? { map: prim.map } : {}),
      baseColor: [prim.color[0], prim.color[1], prim.color[2]] as [number, number, number],
      ...(prim.roughness != null ? { roughness: prim.roughness } : {}),
      ...(prim.metalness != null ? { metalness: prim.metalness } : {}),
      ...(prim.emissive ? { emissive: prim.emissive } : {}),
      ...(prim.clearcoat != null ? { clearcoat: prim.clearcoat } : {}),
      ...(prim.clearcoatRoughness != null ? { clearcoatRoughness: prim.clearcoatRoughness } : {}),
      ...(prim.transmission != null ? { transmission: prim.transmission } : {}),
      ...(prim.ior != null ? { ior: prim.ior } : {}),
      ...(prim.sheen != null ? { sheen: prim.sheen } : {}),
      ...(prim.anisotropy != null ? { anisotropy: prim.anisotropy } : {}),
      ...(prim.shade ? { shade: prim.shade } : {}),
      ...(prim.assemblyBounds ? { assemblyBounds: prim.assemblyBounds } : {}),
    }))
  }
  const geometry = geometryOf(node)
  if (!geometry) return []
  return [
    {
      positions: geometry.positions,
      normals: geometry.normals,
      indices: geometry.indices,
      alpha: fillNone ? 0 : 255,
      doubleSided: node.mesh.type === 'extrude',
    },
  ]
}

/** 和绘制同一套：不写深度的表面不挡住后面的棱；fill="none" 虽不铺底色但仍写深度遮挡隐藏线。 */
export function meshWritesDepth(node: MeshLayoutNode, opacity: number, primAlpha = 255): boolean {
  const glass = node.material?.kind === 'glass'
  const clear = node.fill === 'none' || node.fill === 'transparent'
  const fillNone = clear && !glass
  if (fillNone) return true
  if (node.mesh.type === 'model') return glass && primAlpha < 255 ? false : primAlpha >= 255
  const a = clear ? 0 : fillBytes(node.fill, opacity)[3]
  return glass && a < 255 ? false : a >= 255
}

function scaleVertexColors(colors: Float32Array): Float32Array {
  const out = new Float32Array(colors.length)
  for (let i = 0; i < colors.length; i++) out[i] = byte(colors[i]! * 255)
  return out
}


type RasterRect = { x: number; y: number; width: number; height: number }

let emptyCanvas: Canvas | null = null

function emptyMeshFrame(): MeshFrame {
  if (!emptyCanvas) emptyCanvas = createCanvas(1, 1)
  return { canvas: emptyCanvas, x: 0, y: 0, width: 0, height: 0 }
}


/** 采样格刚好铺满时，交给和画布 WebGL 同一份 resolveGrid。 */
function resolveExact(color: Uint8ClampedArray, sw: number, dw: number, dh: number, samples: number): Canvas | null {
  if (color.byteOffset % 4 !== 0) return null
  const out = createCanvas(dw, dh)
  const octx = out.getContext('2d')
  const image = octx.createImageData(dw, dh)
  const dst = image.data
  if (dst.byteOffset % 4 !== 0) return null
  if (!resolveGrid(color, sw, dw, dh, samples, dst)) return null
  octx.putImageData(image, 0, 0)
  return out
}

/** 把超采样缓冲区平均缩回目标像素。算法和 resolveSamples 相同，只读这块矩形。 */
function resolveColor(color: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number): Canvas {
  if (dw > 0 && dh > 0 && sw % dw === 0 && sh % dh === 0) {
    const sx = sw / dw
    const sy = sh / dh
    if (sx === sy && (sx === 1 || sx === 2 || sx === 4)) {
      const exact = resolveExact(color, sw, dw, dh, sx)
      if (exact) return exact
    }
  }
  const out = createCanvas(dw, dh)
  const octx = out.getContext('2d')
  const image = octx.createImageData(dw, dh)
  const dst = image.data
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor((y * sh) / dh)
    const y1 = Math.floor(((y + 1) * sh) / dh)
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor((x * sw) / dw)
      const x1 = Math.floor(((x + 1) * sw) / dw)
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let n = 0
      for (let iy = y0; iy < y1; iy++) {
        let si = (iy * sw + x0) * 4
        for (let ix = x0; ix < x1; ix++) {
          const ai = color[si + 3]!
          r += color[si]! * ai
          g += color[si + 1]! * ai
          b += color[si + 2]! * ai
          a += ai
          n++
          si += 4
        }
      }
      const di = (y * dw + x) * 4
      dst[di + 3] = n > 0 ? Math.round(a / n) : 0
      if (a > 0) {
        dst[di] = Math.round(r / a)
        dst[di + 1] = Math.round(g / a)
        dst[di + 2] = Math.round(b / a)
      }
    }
  }
  octx.putImageData(image, 0, 0)
  return out
}

function authoredVerts(batch: Batch): Vert[] {
  const count = batch.positions.length / 3
  const verts: Vert[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const p = transformPoint(
      batch.toLayer,
      batch.originX,
      batch.originY,
      batch.positions[i * 3]!,
      batch.positions[i * 3 + 1]!,
      batch.positions[i * 3 + 2]!,
    )
    const n = transformNormal(
      batch.toLayer,
      batch.normals[i * 3] ?? 0,
      batch.normals[i * 3 + 1] ?? 0,
      batch.normals[i * 3 + 2] ?? 0,
    )
    const u = batch.uvs ? batch.uvs[i * 2]! : 0
    const v = batch.uvs ? batch.uvs[i * 2 + 1]! : 0
    verts[i] = { x: p.x, y: p.y, z: p.z, nx: n.x, ny: n.y, nz: n.z, u, v }
  }
  return verts
}

type CadOverlayPass = {
  grounds: GroundDraw[]
  nurbsJobs: NurbsDrawJob[]
  sectionCaps: SectionCapGroup[]
}

/** 计算所有 Ceros NURBS 矢量叠加层（含高出实体底盘包围盒的自由空间曲线、控制网、中心线与剖切边界）投影后的 2D 屏幕包围盒。 */
function nurbsOverlayBounds(
  cadOverlays: CadOverlayPass | undefined,
  layer: LayerLayoutNode,
  perspective: Perspective,
  clip: RasterRect,
): RasterRect | null {
  if (!cadOverlays) return null
  const px = layer.width / 2 + (layer.vanishX ?? 0)
  const py = layer.height / 2 + (layer.vanishY ?? 0)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  const visitPoint = (
    toLayer: number[],
    originX: number,
    originY: number,
    x: number,
    y: number,
    z: number,
  ) => {
    const cam = transformPoint(toLayer, originX, originY, x, y, z)
    if (behindCamera(cam.z, perspective)) return
    const q = project(px, py, perspective, cam)
    if (!q || !Number.isFinite(q.x) || !Number.isFinite(q.y)) return
    if (q.x < minX) minX = q.x
    if (q.y < minY) minY = q.y
    if (q.x > maxX) maxX = q.x
    if (q.y > maxY) maxY = q.y
  }

  const visitFlat = (
    flat: Float32Array | number[] | undefined,
    stride: number,
    toLayer: number[],
    originX: number,
    originY: number,
  ) => {
    if (!flat) return
    for (let i = 0; i + 2 < flat.length; i += stride) {
      visitPoint(toLayer, originX, originY, flat[i]!, flat[i + 1]!, flat[i + 2]!)
    }
  }

  const visitCtrlPts = (
    pts: ReadonlyArray<[number, number, number, number]> | undefined,
    toLayer: number[],
    originX: number,
    originY: number,
  ) => {
    if (!pts) return
    for (const cp of pts) {
      visitPoint(toLayer, originX, originY, cp[0], cp[1], cp[2])
    }
  }

  for (const job of cadOverlays.nurbsJobs) {
    const { ceros, cerosScene, toLayer, originX, originY } = job
    if (cerosScene) {
      for (const fc of cerosScene.freeCurves) {
        visitFlat(fc.pts, 3, toLayer, originX, originY)
        visitFlat(fc.controlCage, 3, toLayer, originX, originY)
        visitCtrlPts(fc.controlPoints, toLayer, originX, originY)
      }
    }
    if (ceros) {
      for (const e of ceros.edges) visitFlat(e.pts, 3, toLayer, originX, originY)
      for (const uv of ceros.uvCurves) visitFlat(uv, 3, toLayer, originX, originY)
      for (const cage of ceros.controlCages) visitFlat(cage, 3, toLayer, originX, originY)
      visitCtrlPts(ceros.controlPoints, toLayer, originX, originY)
      for (const cl of ceros.centerlines) {
        visitPoint(toLayer, originX, originY, cl.a[0], cl.a[1], cl.a[2])
        visitPoint(toLayer, originX, originY, cl.b[0], cl.b[1], cl.b[2])
      }
    }
  }

  for (const group of cadOverlays.sectionCaps) {
    for (const seg of group.segments) {
      visitPoint(group.toLayer, group.originX, group.originY, seg.ax, seg.ay, seg.az)
      visitPoint(group.toLayer, group.originX, group.originY, seg.bx, seg.by, seg.bz)
    }
  }

  if (!Number.isFinite(minX)) return null
  const pad = 14
  const x0 = Math.max(clip.x, Math.floor(minX - pad))
  const y0 = Math.max(clip.y, Math.floor(minY - pad))
  const x1 = Math.min(clip.x + clip.width, Math.ceil(maxX + pad))
  const y1 = Math.min(clip.y + clip.height, Math.ceil(maxY + pad))
  if (x1 <= x0 || y1 <= y0) return null
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

/** Fill is native. Stroke geometry still uses paintMeshLines so canvas dashes match. */
function paintNativeLines(
  batches: Batch[],
  layer: LayerLayoutNode,
  perspective: Perspective,
  scale: number,
  samplesRequested: number,
  clip: RasterRect,
  grounds: Parameters<typeof rasterizeNative>[6],
  cadOverlays?: CadOverlayPass,
): MeshFrame {
  const frame = rasterizeNative(batches, layer, perspective, scale, samplesRequested, clip, grounds, true)
  const pw = frame.hiWidth ?? 0
  const ph = frame.hiHeight ?? 0
  const hasFill = pw > 0 && ph > 0 && Boolean(frame.pixels && frame.depth && frame.owners)
  const hasCadOverlays =
    cadOverlays != null &&
    (cadOverlays.nurbsJobs.length > 0 ||
      cadOverlays.sectionCaps.length > 0 ||
      cadOverlays.grounds.some((g) => g.node.grid != null || g.node.axes === true))
  const overlayRect = hasCadOverlays ? nurbsOverlayBounds(cadOverlays, layer, perspective, clip) : null
  if (!hasFill && !overlayRect) return emptyMeshFrame()

  const base = Math.max(scale, 1e-3)
  const frameViewW = frame.viewW ?? frame.width
  const frameViewH = frame.viewH ?? frame.height
  const needsExpand =
    !hasFill ||
    (overlayRect != null &&
      (overlayRect.x < frame.x - 0.5 ||
        overlayRect.y < frame.y - 0.5 ||
        overlayRect.x + overlayRect.width > frame.x + frameViewW + 0.5 ||
        overlayRect.y + overlayRect.height > frame.y + frameViewH + 0.5))

  let originX = frame.x
  let originY = frame.y
  let viewW = frameViewW
  let viewH = frameViewH
  const stroked = batches.some((batch) => batch.lines)
  const authored = hasFill ? batches.map(authoredVerts) : []
  const color = hasFill
    ? (frame.pixels instanceof Uint8ClampedArray ? frame.pixels : new Uint8ClampedArray(frame.pixels!))
    : new Uint8ClampedArray(0)
  const depth = hasFill
    ? (frame.depth instanceof Float32Array ? frame.depth : new Float32Array(frame.depth!))
    : new Float32Array(0)
  const owners = hasFill
    ? (frame.owners instanceof Int16Array ? frame.owners : new Int16Array(frame.owners!))
    : new Int16Array(0)
  const hiColor = color

  let canvas: Canvas
  if (!needsExpand) {
    const outW = Math.max(1, Math.round(frameViewW * base))
    const outH = Math.max(1, Math.round(frameViewH * base))
    canvas = pw >= outW && ph >= outH ? resolveColor(color, pw, ph, outW, outH) : resolveColor(color, pw, ph, pw, ph)
  } else {
    const uX0 = Math.max(clip.x, Math.floor(Math.min(hasFill ? frame.x : Infinity, overlayRect ? overlayRect.x : Infinity)))
    const uY0 = Math.max(clip.y, Math.floor(Math.min(hasFill ? frame.y : Infinity, overlayRect ? overlayRect.y : Infinity)))
    const uX1 = Math.min(
      clip.x + clip.width,
      Math.ceil(Math.max(hasFill ? frame.x + frameViewW : -Infinity, overlayRect ? overlayRect.x + overlayRect.width : -Infinity)),
    )
    const uY1 = Math.min(
      clip.y + clip.height,
      Math.ceil(Math.max(hasFill ? frame.y + frameViewH : -Infinity, overlayRect ? overlayRect.y + overlayRect.height : -Infinity)),
    )
    if (uX1 <= uX0 || uY1 <= uY0) return emptyMeshFrame()
    originX = uX0
    originY = uY0
    viewW = uX1 - uX0
    viewH = uY1 - uY0
    canvas = createCanvas(Math.max(1, Math.round(viewW * base)), Math.max(1, Math.round(viewH * base)))
    if (hasFill) {
      const fillOutW = Math.max(1, Math.round(frameViewW * base))
      const fillOutH = Math.max(1, Math.round(frameViewH * base))
      const fillCanvas =
        pw >= fillOutW && ph >= fillOutH
          ? resolveColor(color, pw, ph, fillOutW, fillOutH)
          : resolveColor(color, pw, ph, pw, ph)
      canvas.getContext('2d').drawImage(fillCanvas, Math.round((frame.x - originX) * base), Math.round((frame.y - originY) * base))
    }
  }

  if ((stroked && hasFill) || hasCadOverlays) {
    // Fill Pass and Vector Line Pass are decoupled: query the full high-res
    // (2×/4×) depth & owners buffer for sub-pixel visibility, draw cleaned
    // vector polylines onto an independent transparent Skia canvas with
    // analytical AA, then Alpha Over onto the resolved fill pass.
    const lineLayer = createCanvas(canvas.width, canvas.height)
    const lctx = lineLayer.getContext('2d')
    const hctx: HiDepthContext = {
      canvas: lineLayer,
      depth,
      owners,
      pw: hasFill ? pw : 0,
      ph: hasFill ? ph : 0,
      layer,
      perspective,
      originX,
      originY,
      viewW: canvas.width / base,
      viewH: canvas.height / base,
      depthOriginX: hasFill ? frame.x : 0,
      depthOriginY: hasFill ? frame.y : 0,
      depthViewW: hasFill ? frameViewW : 1,
      depthViewH: hasFill ? frameViewH : 1,
      transformPoint,
      transformNormal,
    }
    if (cadOverlays && hasFill) {
      paintGroundGridAndAxes(lctx, cadOverlays.grounds, hctx)
    }
    if (stroked && hasFill) {
      const strokeLayer = needsExpand
        ? createCanvas(Math.max(1, Math.round(frameViewW * base)), Math.max(1, Math.round(frameViewH * base)))
        : lineLayer
      paintMeshLines(
        strokeLayer,
        batches,
        authored,
        depth,
        owners,
        pw,
        ph,
        layer,
        perspective,
        hasFill ? frame.x : originX,
        hasFill ? frame.y : originY,
        needsExpand ? frameViewW : canvas.width / base,
        needsExpand ? frameViewH : canvas.height / base,
      )
      if (needsExpand) {
        lctx.drawImage(strokeLayer, Math.round((frame.x - originX) * base), Math.round((frame.y - originY) * base))
      }
    }
    if (cadOverlays) {
      paintNurbsOverlays(lctx, cadOverlays.nurbsJobs, hctx)
      paintSectionCaps(lctx, cadOverlays.sectionCaps, hctx)
    }
    canvas.getContext('2d').drawImage(lineLayer, 0, 0)
  }
  const plain: MeshFrame = { canvas, x: originX, y: originY, width: canvas.width / base, height: canvas.height / base }
  const dof = layer.dof
  if (!dof || typeof perspective !== 'number' || !hasFill || needsExpand) return plain
  const dw = canvas.width
  const dh = canvas.height
  const sampled = downsampleSurface(hiColor, depth, owners, pw, ph, dw, dh)
  const ctx = canvas.getContext('2d')
  const painted = ctx.getImageData(0, 0, dw, dh)
  coverStrokes(painted.data, sampled.depth, sampled.sharp, dw, dh)
  const blurred = applyDepthOfField({
    pixels: painted.data,
    width: dw,
    height: dh,
    depth: sampled.depth,
    sharp: sampled.sharp,
    focal: perspective,
    dof,
    pixelScale: base,
  })
  if (blurred.pad === 0) return plain
  const out = createCanvas(blurred.width, blurred.height)
  const octx = out.getContext('2d')
  const image = octx.createImageData(blurred.width, blurred.height)
  image.data.set(blurred.pixels)
  octx.putImageData(image, 0, 0)
  const pad = blurred.pad / base
  return { canvas: out, x: originX - pad, y: originY - pad, width: out.width / base, height: out.height / base }
}

function rasterize(
  batches: Batch[],
  layer: LayerLayoutNode,
  perspective: Perspective,
  scale: number,
  samplesRequested: number,
  clip: RasterRect,
  grounds: GroundDraw[] = [],
  cadOverlays?: CadOverlayPass,
): MeshFrame {
  const stroked = batches.some((batch) => batch.lines)
  const hasCadOverlays =
    cadOverlays != null &&
    (cadOverlays.nurbsJobs.length > 0 ||
      cadOverlays.sectionCaps.length > 0 ||
      grounds.some((g) => g.node.grid != null || g.node.axes === true))
  const nativeGrounds = grounds.map((ground) => {
    const opacity = (ground.opacity ?? 1) * ground.node.opacity
    const fill = ground.node.fill ? fillBytes(ground.node.fill, opacity) : null
    const ink = fillBytes(ground.node.shadowColor, opacity * ground.node.shadowOpacity)
    return {
      toLayer: ground.toLayer,
      opacity,
      hasFill: fill != null,
      fillR: fill ? fill[0] : 0,
      fillG: fill ? fill[1] : 0,
      fillB: fill ? fill[2] : 0,
      fillA: fill ? fill[3] : 0,
      inkR: ink[0],
      inkG: ink[1],
      inkB: ink[2],
      inkA: ink[3],
      shadowBlur: ground.node.shadowBlur,
      receiveShadow: ground.node.receiveShadow !== false,
    }
  })
  const useNativeAnalyticInk =
    !hasCadOverlays &&
    stroked &&
    !layer.dof &&
    lookDrawsLines(layer.shading) &&
    !batches.some((batch) => batch.lines && (batch.lines.halo > 0 || batch.a === 0))
  if (useNativeAnalyticInk) {
    for (const batch of batches) {
      const st = batch.lines
      if (!st) continue
      const outRgba = parseRgbaCss(st.css)
      if (!outRgba) continue
      const creaseRgba = st.creaseCss ? parseRgbaCss(st.creaseCss) ?? outRgba : outRgba
      const hidRgba = st.hiddenCss ? parseRgbaCss(st.hiddenCss) : null
      batch.inkEnabled = true
      batch.inkOutline = [outRgba[0], outRgba[1], outRgba[2], outRgba[3], st.widths[0]]
      batch.inkCrease = [creaseRgba[0], creaseRgba[1], creaseRgba[2], creaseRgba[3], st.widths[1]]
      if (hidRgba && st.widths[2] > 0) {
        batch.inkHidden = [hidRgba[0], hidRgba[1], hidRgba[2], hidRgba[3], st.widths[2]]
      }
    }
    return rasterizeNative(batches, layer, perspective, scale, samplesRequested, clip, nativeGrounds, false)
  }
  if (!stroked && !layer.dof && !hasCadOverlays) return rasterizeNative(batches, layer, perspective, scale, samplesRequested, clip, nativeGrounds)
  return paintNativeLines(batches, layer, perspective, scale, samplesRequested, clip, nativeGrounds, cadOverlays)
}

function parseRgbaCss(css: string): [number, number, number, number] | null {
  const m = css.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/)
  if (!m) return null
  const a = m[4] != null ? byte(Number(m[4]) * 255) : 255
  return [Number(m[1]), Number(m[2]), Number(m[3]), a]
}

function downsampleSurface(
  color: Uint8ClampedArray,
  depth: Float32Array,
  owners: Int16Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): { depth: Float32Array; sharp: Uint8Array } {
  return downsampleSurfaceNative(color, depth, owners, sw, sh, dw, dh)
}

/** 描边画在填充外面时，把旁边表面的深度借过来，否则这些像素没有景深。 */
function coverStrokes(color: Uint8ClampedArray, depth: Float32Array, sharp: Uint8Array, w: number, h: number) {
  const next = coverStrokesNative(color, depth, sharp, w, h)
  depth.set(next.depth)
  sharp.set(next.sharp)
}

function rgbaCss(r: number, g: number, b: number, a: number) {
  return `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`
}

const LOOK_INK = [28, 25, 21] as const
const LOOK_HIDDEN = [154, 143, 128] as const

function lookDrawsLines(shading: string | undefined): boolean {
  return shading === 'toon' || shading === 'technical' || shading === 'manga'
}

/** 零件投影半径大约是布局短边的一半。卡通和漫画按这个收线宽。 */
function lineScale(node: MeshLayoutNode): number {
  const r = Math.min(node.width, node.height) / 2
  if (!(r > 0)) return 1
  return Math.min(1, Math.max(0.55, Math.sqrt(r / 90)))
}

function formOf(node: MeshLayoutNode): 'sphere' | 'cylinder' | 'flat' {
  if (node.mesh.type === 'sphere') return 'sphere'
  if (node.mesh.type === 'cylinder' && node.mesh.axis !== 'z') return 'cylinder'
  return 'flat'
}


function lineStyleOf(
  node: MeshLayoutNode,
  opacity: number,
  shading?: string,
  fillRgbOverride?: [number, number, number],
  scaleOverride?: number,
): LineStyle | null {
  if (node.stroke !== 'none') {
    const widths = node.strokeWidths
    if (!(Math.max(widths[0], widths[1], widths[2]) > 0)) return null
    const [r, g, b, a] = fillBytes(node.stroke, opacity)
    if (a <= 0) return null
    let hiddenCss: string | null = null
    if (node.hidden !== 'none') {
      const [hr, hg, hb, ha] = fillBytes(node.hidden, opacity)
      if (ha > 0) hiddenCss = rgbaCss(hr, hg, hb, ha)
    }
    return { css: rgbaCss(r, g, b, a), hiddenCss, widths, halo: node.halo }
  }
  if (node.strokeOff || !lookDrawsLines(shading)) return null
  const a = byte(opacity * 255)
  if (a <= 0) return null
  const scale = shading === 'technical' ? 1 : (scaleOverride ?? lineScale(node))
  // Hidden was 1px and under-counted vs legacy once tol tightened to ±12
  // (QUALITY-5 §2). 1.9 clears the 0.7 ratio with headroom after look-round
  // metal desaturate / bevel lip changes shifted AA fringe out of ±12.
  const widths: [number, number, number] = shading === 'technical' ? [3, 2, 1.9] : [4 * scale, 2 * scale, 0]
  const css = rgbaCss(LOOK_INK[0], LOOK_INK[1], LOOK_INK[2], a)
  const hiddenCss = shading === 'technical' ? rgbaCss(LOOK_HIDDEN[0], LOOK_HIDDEN[1], LOOK_HIDDEN[2], a) : null
  let creaseCss: string | null = null
  if (shading === 'toon') {
    const [fr, fg, fb] = fillRgbOverride ?? fillBytes(node.fill, 1)
    creaseCss = rgbaCss(byte(fr * 0.45), byte(fg * 0.45), byte(fb * 0.45), a)
  }
  return { css, hiddenCss, creaseCss, widths, halo: 0 }
}

function sphereOutlineOf(node: MeshLayoutNode): SphereOutline | null {
  if (node.mesh.type !== 'sphere') return null
  const o = originOffset(node.origin, node.width, node.height)
  return { x: node.width / 2 - o.x, y: -(node.height / 2 - o.y), z: 0, r: node.mesh.r }
}

/** 按位置焊顶点，丢掉共面三角的对角线，留下折棱和边界。 */
function extractEdges(positions: Float32Array, indices: Uint32Array): MeshEdge[] {
  return meshExtractEdges(positions, indices)
}

const edgeCache = new Map<string, MeshEdge[]>()

/** 同一只网格的局部几何不变时，折棱表可以接着用。姿态变了也不用重算。 */
function geomKey(positions: Float32Array, indices: Uint32Array): string {
  let hash = 2166136261
  const pos = new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength)
  const idx = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength)
  for (let i = 0; i < pos.length; i++) hash = Math.imul(hash ^ pos[i]!, 16777619)
  for (let i = 0; i < idx.length; i++) hash = Math.imul(hash ^ idx[i]!, 16777619)
  return `${positions.length}:${indices.length}:${hash >>> 0}`
}

export function meshEdges(positions: Float32Array, indices: Uint32Array, silhouetteOnly = false): MeshEdge[] {
  if (indices.length < 3) return NO_EDGES
  const baseKey = geomKey(positions, indices)
  const key = silhouetteOnly ? `${baseKey}:sil` : baseKey
  const hit = edgeCache.get(key)
  if (hit) return hit
  let edges = edgeCache.get(baseKey)
  if (!edges) {
    edges = extractEdges(positions, indices)
    if (edgeCache.size > 192) edgeCache.clear()
    edgeCache.set(baseKey, edges)
  }
  if (!silhouetteOnly) return edges
  // B-Rep 独立裁剪面之间的接缝由 ceros.edges 精确绘制；三角网只保留同曲面内部两侧共边（n1 != null）且非硬折痕（!crease）的光滑曲面母线轮廓！
  const sil = edges.filter((e) => e.n1 != null && !e.crease)
  edgeCache.set(key, sil)
  return sil
}

type PrimLineOverrides = {
  fillRgb?: [number, number, number]
  scaleOverride?: number
  shape?: InferredPrimShape
  applyShape?: boolean
  /** Ceros B-Rep 接管内部折棱后，三角网只保留外轮廓与内圆孔母线（crease=false），彻底剔除曲面细分伪折痕并与 B-Rep 线宽墨色对齐。 */
  silhouetteOnly?: boolean
  nurbsStyle?: {
    visibleCss: string
    hiddenCss: string | null
  }
}

function meshLineFields(
  node: MeshLayoutNode,
  opacity: number,
  positions: Float32Array,
  indices: Uint32Array,
  owner: number,
  shading?: string,
  primOverrides?: PrimLineOverrides,
): Pick<Batch, 'edges' | 'lines' | 'outline' | 'owner' | 'form' | 'axis'> {
  let lines = lineStyleOf(
    node,
    opacity,
    shading,
    primOverrides?.fillRgb,
    primOverrides?.scaleOverride,
  )
  if (primOverrides?.silhouetteOnly && primOverrides.nurbsStyle && !node.strokeOff) {
    const ns = primOverrides.nurbsStyle
    const wantHid = ns.hiddenCss != null
    lines = {
      css: ns.visibleCss,
      hiddenCss: node.hidden !== 'none' && lines?.hiddenCss ? lines.hiddenCss : ns.hiddenCss,
      widths: [1.95, 1.3, wantHid ? 1.15 : 0],
      halo: lines?.halo ?? 0,
    }
  }
  const inferred = primOverrides?.applyShape ? primOverrides.shape : undefined
  const outline = inferred ? inferred.outline : sphereOutlineOf(node)
  const form = inferred ? inferred.form : formOf(node)
  const axis = inferred?.axis
  if (!lines) return { edges: NO_EDGES, lines: null, outline, owner, form, ...(axis ? { axis } : {}) }
  const edges = outline ? NO_EDGES : meshEdges(positions, indices, Boolean(primOverrides?.silhouetteOnly))
  return {
    edges,
    lines,
    outline,
    owner,
    form,
    ...(axis ? { axis } : {}),
  }
}



function paintRun(
  ctx: CanvasRenderingContext2D,
  points: Array<{ x: number; y: number }>,
  hidden: boolean,
  css: string,
  width: number,
  scale: number,
  dashOffset = 0,
) {
  if (points.length < 2 || !(width > 0)) return
  ctx.beginPath()
  ctx.moveTo(points[0]!.x, points[0]!.y)
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i]!.x, points[i]!.y)
  ctx.setLineDash(hidden ? [6 * scale, 4 * scale] : [])
  ctx.lineDashOffset = hidden ? dashOffset : 0
  ctx.lineCap = hidden ? 'butt' : 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = width * scale
  ctx.strokeStyle = css
  ctx.stroke()
}


export function sphereRing(center: { x: number; y: number; z: number }, radius: number, vx: number, vy: number, perspective: Perspective): Vert[] | null {
  const parallel = perspective === 'parallel'
  const ring = sphereRingPoints(center.x, center.y, center.z, radius, vx, vy, parallel, parallel ? 0 : perspective)
  if (!ring) return null
  return ring.map((point: { x: number; y: number; z: number }) => ({ x: point.x, y: point.y, z: point.z, nx: 0, ny: 0, nz: 1, u: 0, v: 0 }))
}

function roundSphere(batch: Batch): { x: number; y: number; z: number; radius: number } | null {
  const outline = batch.outline
  if (!outline) return null
  return uniformSphere(
    batch.toLayer,
    batch.originX,
    batch.originY,
    outline.x,
    outline.y,
    outline.z,
    outline.r,
  )
}

/** 三轴半径差不多时，轮廓用这个球，不再把细分三角的边当成折点。 */
export function layerSphere(node: MeshLayoutNode, toLayer: Mat4): { x: number; y: number; z: number; radius: number } | null {
  const outline = sphereOutlineOf(node)
  if (!outline) return null
  const origin = originOffset(node.origin, node.width, node.height)
  return uniformSphere(toLayer, origin.x, origin.y, outline.x, outline.y, outline.z, outline.r)
}

function uniformSphere(
  toLayer: Mat4,
  originX: number,
  originY: number,
  x: number,
  y: number,
  z: number,
  radius: number,
): { x: number; y: number; z: number; radius: number } | null {
  return uniformSphereNative(toLayer, originX, originY, x, y, z, radius)
}


function paintMeshLines(
  canvas: Canvas,
  batches: Batch[],
  authored: Vert[][],
  depth: Float32Array,
  owners: Int16Array,
  pw: number,
  ph: number,
  layer: LayerLayoutNode,
  perspective: Perspective,
  originX: number,
  originY: number,
  viewW: number,
  viewH: number,
) {
  if (!batches.some((batch) => batch.lines)) return
  const ctx = canvas.getContext('2d')
  const scaleX = canvas.width / Math.max(viewW, 1e-3)
  const scaleY = canvas.height / Math.max(viewH, 1e-3)
  const scale = (scaleX + scaleY) / 2
  const vx = layer.width / 2
  const vy = layer.height / 2
  const px = vx + (layer.vanishX ?? 0)
  const py = vy + (layer.vanishY ?? 0)
  const mapX = pw / canvas.width
  const mapY = ph / canvas.height
  const parallel = perspective === 'parallel'
  const strokeBatches: any[] = []
  batches.forEach((batch, index) => {
    const style = batch.lines
    const verts = authored[index]
    if (!style || !verts) return
    const round = roundSphere(batch)
    const packed = new Float64Array(verts.length * 3)
    for (let i = 0; i < verts.length; i++) {
      const vert = verts[i]!
      packed[i * 3] = vert.x
      packed[i * 3 + 1] = vert.y
      packed[i * 3 + 2] = vert.z
    }
    strokeBatches.push({
      verts: packed,
      indices: batch.indices,
      edges: batch.edges.map((edge) => ({
        a: edge.a,
        b: edge.b,
        n0X: edge.n0[0],
        n0Y: edge.n0[1],
        n0Z: edge.n0[2],
        hasN1: edge.n1 != null,
        n1X: edge.n1 ? edge.n1[0] : 0,
        n1Y: edge.n1 ? edge.n1[1] : 0,
        n1Z: edge.n1 ? edge.n1[2] : 0,
        crease: edge.crease,
      })),
      toLayer: Array.from(batch.toLayer),
      owner: batch.owner,
      width0: style.widths[0],
      width1: style.widths[1],
      width2: style.widths[2],
      halo: style.halo,
      css: style.css,
      hiddenCss: style.hiddenCss ?? '',
      ...(style.creaseCss ? { creaseCss: style.creaseCss } : {}),
      hasHidden: style.hiddenCss != null && style.hiddenCss !== '',
      hasOutline: batch.outline != null,
      hasRound: round != null,
      roundX: round?.x ?? 0,
      roundY: round?.y ?? 0,
      roundZ: round?.z ?? 0,
      roundR: round?.radius ?? 0,
    })
  })
  const runs = meshStrokeRuns(
    strokeBatches,
    depth,
    owners,
    pw,
    ph,
    parallel,
    parallel ? 0 : perspective,
    vx,
    vy,
    px,
    py,
    originX,
    originY,
    scaleX,
    scaleY,
    scale,
    mapX,
    mapY,
    canvas.width,
    canvas.height,
  )
  for (const run of runs) paintRun(ctx, run.points, run.hidden, run.css, run.width, scale, run.dashOffset)
  ctx.setLineDash([])
}

function uniformBytes(data: Uint8ClampedArray): { r: number; g: number; b: number; a: number } | null {
  const count = data.length
  if (count < 4) return null
  const r = data[0]!
  const g = data[1]!
  const b = data[2]!
  const a = data[3]!
  for (let i = 4; i < count; i += 4) {
    if (data[i] !== r || data[i + 1] !== g || data[i + 2] !== b || data[i + 3] !== a) return null
  }
  return { r, g, b, a }
}

function planeBatch(plane: SoftwareMeshInput['planes'][number], raster: SoftwareMeshInput['raster']): Batch | null {
  const painted = raster(plane.peeled, plane.toLayer)
  if (painted.logicalWidth <= 0 || painted.logicalHeight <= 0) return null
  const pixels = painted.canvas.getContext('2d').getImageData(0, 0, painted.canvas.width, painted.canvas.height)
  const solid = uniformBytes(pixels.data)
  const o = originOffset(plane.node.origin, plane.node.width, plane.node.height)
  const { localX, localY } = painted
  const corners: Array<[number, number]> = painted.polygon
    ? painted.polygon.map((point) => [point.u, point.v])
    : [
        [localX, localY],
        [localX + painted.logicalWidth, localY],
        [localX + painted.logicalWidth, localY + painted.logicalHeight],
        [localX, localY + painted.logicalHeight],
      ]
  if (corners.length < 3) return null
  // 四角沿用原来的绕序，正面朝镜头。裁过的多边形按同一绕序扇形切开，法线才不会翻到背面。
  const order = painted.polygon
    ? Array.from({ length: (corners.length - 2) * 3 }, (_, slot) => {
        const tri = Math.floor(slot / 3)
        const vert = slot % 3
        if (vert === 0) return 0
        return tri + (vert === 1 ? 2 : 1)
      })
    : [0, 2, 1, 0, 3, 2]
  const positions = new Float32Array(order.length * 3)
  const uvs = new Float32Array(order.length * 2)
  const normals = new Float32Array(order.length * 3)
  order.forEach((corner, slot) => {
    const [u, v] = corners[corner]!
    positions[slot * 3] = u - o.x
    positions[slot * 3 + 1] = -(v - o.y)
    positions[slot * 3 + 2] = 0
    uvs[slot * 2] = (u - localX) / painted.logicalWidth
    uvs[slot * 2 + 1] = 1 - (v - localY) / painted.logicalHeight
    normals[slot * 3 + 2] = 1
  })
  return {
    positions,
    normals,
    uvs,
    indices: Uint32Array.from(order.map((_, i) => i)),
    r: solid?.r ?? 255,
    g: solid?.g ?? 255,
    b: solid?.b ?? 255,
    a: solid?.a ?? 255,
    doubleSided: true,
    shaded: false,
    depthWrite: true,
    castShadow: plane.node.castShadow !== false,
    receiveShadow: false,
    material: 'lambert',
    roughness: 1,
    matcap: null,
    texture: solid ? null : pixels.data,
    tw: solid ? 0 : painted.canvas.width,
    th: solid ? 0 : painted.canvas.height,
    toLayer: plane.toLayer,
    originX: o.x,
    originY: o.y,
    owner: 0,
    edges: NO_EDGES,
    lines: null,
    outline: null,
  }
}

/**
 * 磨砂和没写 material 走同一套 Lambert 明暗，其余 finish 一律进物理着色。
 * 名字原样交给内核：内核按同一张预设表取粗糙度、金属度、清漆、环境 mip 和
 * 细节纹理，所以 `clay` 和 `clay 0.6` 只是同一个档位的两个数字。
 */
function shadeMaterial(kind: NonNullable<MeshLayoutNode['material']>['kind'] | undefined): Batch['material'] {
  if (!kind || kind === 'matte') return 'lambert'
  return kind
}

/** A written metalness, coat, sheen, or anisotropy leaves the matte Lambert path. */
function surfaceMaterial(material: MeshLayoutNode['material'] | undefined): Batch['material'] {
  const base = shadeMaterial(material?.kind)
  if (base !== 'lambert' || !material) return base
  const metal = material.metalness
  if (metal == null && material.clearcoat == null && material.sheen == null && material.anisotropy == null && material.transmission == null) return base
  if ((material.transmission ?? 0) >= 0.5) return 'glass'
  return (metal ?? 0) >= 0.5 ? 'metal' : 'plastic'
}

/**
 * The scalars a batch carries: written ones first, then the model's own.
 *
 * A written `material` is the author's answer to "what is this surface", so a
 * mesh's own `metalness` must not override it. It used to: `metal 0.2` on a
 * `<model>` kept the glb's `metalness 0`, and because the kernel reads the
 * scalar rather than the name, the body painted as plastic. §E's mapping test
 * caught it — `material="metal 0.2"` and a `MeshPhongMaterial` rendered
 * bit-identically, which is only possible if the metal never reached the shader.
 * Leaving the field undefined instead lets the material name supply its own
 * default, which is what a written `metal`/`plastic`/`glass` means.
 */
function surfaceScalars(material: MeshLayoutNode['material'] | undefined, prim?: ModelPrim) {
  const own = material ? undefined : prim
  return {
    metalness: material?.metalness ?? own?.metalness,
    clearcoat: material?.clearcoat ?? own?.clearcoat,
    clearcoatRoughness: own?.clearcoatRoughness,
    sheen: material?.sheen ?? own?.sheen,
    anisotropy: material?.anisotropy ?? own?.anisotropy,
    transmission: material?.transmission ?? own?.transmission,
    ior: material?.ior ?? own?.ior,
  }
}

/**
 * 给每个网格批次定倒角半径，**世界单位**，全场景统一。
 *
 * 半径不在内核里猜：内核只看得到一个批次的包围盒，不知道「这个场景里一个正常
 * 物体多大」，于是短轴/120 这种拍脑袋的常数会让笔记本的 28 单位侧壁拿到一个
 * 远小于可见宽度的半径——倒角做出来了，但压在一像素里，看上去等于没有。
 *
 * 这里改用 `bevel-recommend.ts` 的统计：
 *   1. 参考尺度 = 所有**闭合**网格（筛掉地板、天幕、背景板）代表尺寸的
 *      面积加权中位；
 *   2. 全局锚点 = 参考尺度 / 除数；
 *   3. 逐物体再和自身最薄边 × 钳制系数取小，薄板不会被磨穿。
 *
 * 内核拿到世界半径后只做一件事：按该批次所在深度折成像素。
 */
function assignBevelRadii(batches: Batch[]): void {
  /* 光面金属拥有完整圆角高光；P1 起对具备一定壁厚（最薄边 >= 3.2）的光滑硬质塑料 /
   * 清漆电介质（roughness <= 0.34 或 clearcoat >= 0.25）同步开启微圆角菲涅尔亮边与
   * 内凹暗缝，同时自动跳过薄键帽（depth <= 4 且粗糙）与哑光橡胶，避免把键盘画成网格。 */
  const p1 = process.env.FLEX_P1_MODEL !== '0'
  const isMetalBevel = (batch: Batch) =>
    batch.material === 'metal' || batch.material === 'mirror' || batch.material === 'brushed'
  const isGlossyDielectricBevel = (batch: Batch) => {
    if (!p1 || batch.material !== 'plastic') return false
    const glossy = batch.roughness <= 0.34 || (batch.clearcoat ?? 0) >= 0.25
    if (!glossy) return false
    let minX = Infinity, minY = Infinity, minZ = Infinity
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
    const pos = batch.positions
    for (let i = 0; i + 2 < pos.length; i += 3) {
      const x = pos[i]!, y = pos[i + 1]!, z = pos[i + 2]!
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (z < minZ) minZ = z
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (z > maxZ) maxZ = z
    }
    const minExtent = Math.min(maxX - minX, maxY - minY, maxZ - minZ)
    return minExtent >= 3.2
  }
  const eligible = batches.filter(
    (batch) =>
      batch.a > 0 &&
      batch.positions.length >= 9 &&
      batch.indices.length >= 3 &&
      batch.indices.length <= 18000 &&
      (isMetalBevel(batch) || isGlossyDielectricBevel(batch)),
  )
  if (!eligible.length) return
  const recommendation = recommendBevels(
    eligible.map((batch) => ({ positions: batch.positions, indices: batch.indices })),
  )
  for (let i = 0; i < eligible.length; i++) {
    const baseRadius = recommendation.meshes[i]?.radius ?? null
    if (baseRadius != null && baseRadius > 0) {
      eligible[i]!.bevelWorld = isMetalBevel(eligible[i]!) ? baseRadius : baseRadius * 0.78
    } else {
      eligible[i]!.bevelWorld = null
    }
  }
}

function groupDepth(group: Batch[]): number {
  let sum = 0
  let n = 0
  for (const batch of group) {
    const count = batch.positions.length / 3
    for (let i = 0; i < count; i++) {
      const p = transformPoint(
        batch.toLayer,
        batch.originX,
        batch.originY,
        batch.positions[i * 3]!,
        batch.positions[i * 3 + 1]!,
        batch.positions[i * 3 + 2]!,
      )
      sum += p.z
      n++
    }
  }
  return n === 0 ? 0 : sum / n
}

/** 景深按物体分开糊。合成进同一张图之后，被挡住的颜色已经没了，糊边会漏出底。 */
function rasterizeDofObjects(
  batches: Batch[],
  layer: LayerLayoutNode,
  perspective: Perspective,
  scale: number,
  samples: number,
  clip: RasterRect,
): MeshFrame {
  const groups: Array<{ batches: Batch[]; index: number; z: number }> = []
  const byOwner = new Map<number, Batch[]>()
  batches.forEach((batch, index) => {
    let list = byOwner.get(batch.owner)
    if (!list) {
      list = []
      byOwner.set(batch.owner, list)
      groups.push({ batches: list, index, z: 0 })
    }
    list.push(batch)
  })
  for (const group of groups) group.z = groupDepth(group.batches)
  groups.sort((a, b) => a.z - b.z || a.index - b.index)
  const sprites: MeshFrame[] = []
  for (const group of groups) {
    const frame = rasterize(group.batches, layer, perspective, scale, samples, clip)
    if (frame.width > 0 && frame.height > 0) sprites.push(frame)
  }
  return compositeSprites(sprites)
}

function compositeSprites(sprites: MeshFrame[]): MeshFrame {
  if (sprites.length === 0) return emptyMeshFrame()
  if (sprites.length === 1) return sprites[0]!
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const sprite of sprites) {
    minX = Math.min(minX, sprite.x)
    minY = Math.min(minY, sprite.y)
    maxX = Math.max(maxX, sprite.x + sprite.width)
    maxY = Math.max(maxY, sprite.y + sprite.height)
  }
  const base = sprites[0]!.canvas.width / sprites[0]!.width
  const pw = Math.max(1, Math.round((maxX - minX) * base))
  const ph = Math.max(1, Math.round((maxY - minY) * base))
  const canvas = createCanvas(pw, ph)
  const ctx = canvas.getContext('2d')
  for (const sprite of sprites) {
    ctx.drawImage(sprite.canvas, (sprite.x - minX) * base, (sprite.y - minY) * base)
  }
  return { canvas, x: minX, y: minY, width: pw / base, height: ph / base }
}

export function renderMeshSoftware(input: SoftwareMeshInput): MeshFrame {
  const { layer, perspective, meshes, planes, scale, raster } = input
  const grounds = input.grounds ?? []
  const samples = input.samples === 1 || input.samples === 2 || input.samples === MESH_SAMPLES ? input.samples : MESH_SAMPLES
  const clip = input.clip ?? { x: 0, y: 0, width: layer.width, height: layer.height }
  const batches: Batch[] = []
  const nurbsJobs: NurbsDrawJob[] = []
  const sectionCaps: SectionCapGroup[] = []
  let nextOwner = 1
  for (const instance of meshes) {
    const node = instance.node
    if (node.width <= 0 && node.mesh.type !== 'extrude') continue
    const o = originOffset(node.origin, node.width, node.height)
    if (behindCamera(applyPoseMatrix(instance.toLayer, o.x, o.y, 0).z, perspective)) continue
    const ownerId = nextOwner++
    const owner = node.sharp ? -(ownerId + 1) : ownerId
    const opacity = (instance.opacity ?? 1) * node.opacity
    const effectiveSurface = node.surface ?? layer.surface
    const effectiveClipSpec = node.clipPlane ?? layer.clipPlane
    if (node.mesh.type === 'model') {
      const modelPrims = buildModel(node)
      const p1Enabled = process.env.FLEX_P1_MODEL !== '0'
      const splitSubOwners = p1Enabled && !layer.dof
      const applyPrimShape = p1Enabled && (lookDrawsLines(layer.shading) || node.stroke !== 'none')
      const multiPartModel = modelPrims.length > 1
      const modelClear = node.fill === 'none' || node.fill === 'transparent'
      const modelFillNone = modelClear && node.material?.kind !== 'glass'
      const hasExplicitFill = !modelClear && Boolean(node.attr?.fill && node.attr.fill.trim() !== '')
      const hasCeros = modelPrims.some(
        (p) =>
          p.cerosScene != null ||
          (p.ceros != null &&
            (p.ceros.edges.length > 0 ||
              p.ceros.uvCurves.length > 0 ||
              p.ceros.controlCages.length > 0 ||
              p.ceros.centerlines.length > 0)),
      )
      const effectiveNurbs = resolveEffectiveNurbs(node, layer, hasCeros, modelFillNone)
      const strokeParsed = node.stroke !== 'none' ? fillBytes(node.stroke, 1) : null
      const strokeRgb: [number, number, number] | undefined =
        strokeParsed && strokeParsed[3] > 0 ? [strokeParsed[0], strokeParsed[1], strokeParsed[2]] : undefined
      const resolvedClip = effectiveClipSpec ? resolveModelClipPlane(effectiveClipSpec, modelPrims) : null
      const curvRange =
        !modelFillNone && (effectiveSurface?.kind === 'curvature' || effectiveSurface?.kind === 'gaussian')
          ? computeCurvatureRange(modelPrims.map((p) => p.curvatures))
          : { maxAbsH: 1, maxAbsK: 1 }
      let firstPrim = true
      for (const prim of modelPrims) {
        if (prim.lines) {
          batches.push({
            positions: prim.positions,
            normals: prim.normals,
            uvs: null,
            indices: new Uint32Array(0),
            r: prim.color[0],
            g: prim.color[1],
            b: prim.color[2],
            a: byte(prim.color[3] * (instance.opacity ?? 1)),
            doubleSided: true,
            shaded: false,
            depthWrite: prim.color[3] >= 255,
            castShadow: false,
            receiveShadow: false,
            material: 'lambert',
            roughness: 1,
            matcap: null,
            texture: null,
            tw: 0,
            th: 0,
            toLayer: instance.toLayer,
            originX: o.x,
            originY: o.y,
            owner,
            edges: NO_EDGES,
            lines: null,
            outline: null,
            segmentIndices: prim.indices,
            linePx: prim.linePx ?? 1,
          })
          continue
        }
        if (prim.points) {
          batches.push({
            positions: prim.positions,
            normals: prim.normals,
            uvs: null,
            indices: new Uint32Array(0),
            r: prim.color[0],
            g: prim.color[1],
            b: prim.color[2],
            a: byte(prim.color[3] * (instance.opacity ?? 1)),
            doubleSided: true,
            shaded: false,
            depthWrite: prim.color[3] >= 255,
            castShadow: false,
            receiveShadow: false,
            material: 'lambert',
            roughness: 1,
            matcap: null,
            texture: null,
            tw: 0,
            th: 0,
            toLayer: instance.toLayer,
            originX: o.x,
            originY: o.y,
            owner,
            edges: NO_EDGES,
            lines: null,
            outline: null,
            pointIndices: prim.indices,
            pointPx: prim.pointPx ?? 1,
          })
          continue
        }
        const primOwnerId = !splitSubOwners || firstPrim ? ownerId : nextOwner++
        firstPrim = false
        const primOwner = node.sharp ? -(primOwnerId + 1) : primOwnerId
        let paintedPos = prim.positions
        let paintedNor = prim.normals
        let paintedIdx = prim.indices
        let paintedUvs = prim.uvs && prim.uvs.length >= (prim.positions.length / 3) * 2 ? prim.uvs : undefined
        let paintedColors = prim.colors
        let paintedCurv = prim.curvatures
        const baseAlpha = byte(prim.color[3] * (instance.opacity ?? 1))
        const baseRgba: [number, number, number, number] = [prim.color[0], prim.color[1], prim.color[2], baseAlpha]

        if (resolvedClip) {
          const clipped = clipMeshByPlane({
            positions: paintedPos,
            normals: paintedNor,
            indices: paintedIdx,
            uvs: paintedUvs,
            colors: paintedColors,
            curvatures: paintedCurv,
            plane: resolvedClip,
          })
          paintedPos = clipped.positions
          paintedNor = clipped.normals
          paintedIdx = clipped.indices
          paintedUvs = clipped.uvs
          paintedColors = clipped.colors
          paintedCurv = clipped.curvatures
          if (clipped.cutSegments.length > 0) {
            sectionCaps.push({
              plane: resolvedClip,
              segments: clipped.cutSegments,
              color: baseRgba,
              ...(modelFillNone ? { fillNone: true } : {}),
              toLayer: instance.toLayer,
              originX: o.x,
              originY: o.y,
              owner: primOwner,
            })
          }
        }

        if (effectiveNurbs && (prim.ceros || prim.cerosScene)) {
          nurbsJobs.push({
            ceros: prim.ceros,
            cerosScene: prim.cerosScene,
            nurbs: effectiveNurbs,
            ...(resolvedClip ? { clipPlane: resolvedClip } : {}),
            toLayer: instance.toLayer,
            originX: o.x,
            originY: o.y,
            owner: primOwner,
            baseRgba,
            opacity,
            ...(modelFillNone ? { fillNone: true } : {}),
            ...(strokeRgb ? { strokeRgb } : {}),
          })
        }

        if (paintedIdx.length < 3) continue

        const authored = node.material
        const defaultMat = authored ? surfaceMaterial(authored) : prim.shade ? shadeMaterial(prim.shade) : prim.metalness >= 0.5 ? 'metal' : 'plastic'
        const defaultRoughness = authored ? authored.roughness : prim.roughness
        const scalars = surfaceScalars(authored, prim)
        const glass = (authored?.kind ?? prim.shade) === 'glass'
        const glow = authored?.emissive ? emissiveBytes(authored.emissive) : null
        let creaseFillRgb: [number, number, number] | undefined
        if (p1Enabled) {
          if (authored?.color) {
            const [cr, cg, cb] = fillBytes(authored.color, 1)
            creaseFillRgb = [cr, cg, cb]
          } else if (hasExplicitFill) {
            const [cr, cg, cb] = fillBytes(node.fill, 1)
            creaseFillRgb = [cr, cg, cb]
          } else {
            creaseFillRgb = [prim.color[0], prim.color[1], prim.color[2]]
          }
        }
        const scaleOverride =
          p1Enabled && multiPartModel && prim.shape && prim.shape.spanRadius > 0
            ? Math.min(1, Math.max(0.55, Math.sqrt(prim.shape.spanRadius / 90)))
            : undefined

        const surfOverride =
          effectiveSurface && !modelFillNone
            ? buildSurfaceOverride({
                spec: effectiveSurface,
                positions: paintedPos,
                normals: paintedNor,
                indices: paintedIdx,
                curvatures: paintedCurv,
                curvRange,
                baseRgba,
                toLayer: instance.toLayer,
                originX: o.x,
                originY: o.y,
                layer,
                perspective,
                transformPoint,
                transformNormal,
              })
            : null

        const effectiveShading =
          !modelFillNone && (effectiveSurface?.kind === 'blueprint' || effectiveSurface?.kind === 'xray')
            ? layer.shading ?? 'technical'
            : layer.shading

        const isBrepSilhouette = Boolean(effectiveNurbs && prim.ceros && prim.ceros.edges.length > 0)
        let nurbsStyle: PrimLineOverrides['nurbsStyle']
        if (isBrepSilhouette && opacity > 0.01) {
          const op = Math.min(1, Math.max(0, opacity))
          const sKind = effectiveSurface?.kind
          const lum = 0.299 * baseRgba[0] + 0.587 * baseRgba[1] + 0.114 * baseRgba[2]
          const onZebra = sKind === 'zebra'
          const onHeat = sKind === 'curvature' || sKind === 'gaussian' || sKind === 'overhang'
          const darkPart = !onZebra && !onHeat && sKind !== 'blueprint' && lum < 82
          const visibleCss = strokeRgb
            ? `rgba(${strokeRgb[0]},${strokeRgb[1]},${strokeRgb[2]},${(0.94 * op).toFixed(3)})`
            : modelFillNone
              ? `rgba(37,99,235,${(0.92 * op).toFixed(3)})`
              : onZebra
                ? `rgba(14,165,233,${(0.92 * op).toFixed(3)})`
                : darkPart
                  ? `rgba(241,245,249,${(0.9 * op).toFixed(3)})`
                  : `rgba(24,24,27,${(0.92 * op).toFixed(3)})`
          const wantHiddenSil =
            effectiveShading === 'technical' ||
            sKind === 'xray' ||
            sKind === 'blueprint' ||
            modelFillNone
          const hiddenCss = wantHiddenSil
            ? strokeRgb
              ? `rgba(${strokeRgb[0]},${strokeRgb[1]},${strokeRgb[2]},${((modelFillNone ? 0.54 : 0.34) * op).toFixed(3)})`
              : modelFillNone
                ? `rgba(56,189,248,${(0.54 * op).toFixed(3)})`
                : darkPart
                  ? `rgba(148,163,184,${(0.28 * op).toFixed(3)})`
                  : `rgba(100,116,139,${(0.42 * op).toFixed(3)})`
            : null
          nurbsStyle = { visibleCss, hiddenCss }
        }

        batches.push({
          positions: paintedPos,
          normals: paintedNor,
          uvs: modelFillNone ? null : (surfOverride?.uvs ?? paintedUvs ?? null),
          indices: paintedIdx,
          r: modelFillNone ? 0 : (surfOverride ? surfOverride.r : prim.color[0]),
          g: modelFillNone ? 0 : (surfOverride ? surfOverride.g : prim.color[1]),
          b: modelFillNone ? 0 : (surfOverride ? surfOverride.b : prim.color[2]),
          a: modelFillNone ? 0 : (surfOverride ? surfOverride.a : baseAlpha),
          doubleSided: resolvedClip || effectiveSurface?.kind === 'xray' ? true : prim.doubleSided,
          shaded: modelFillNone ? false : (surfOverride ? surfOverride.shaded : true),
          depthWrite: modelFillNone
            ? true
            : surfOverride
              ? surfOverride.depthWrite
              : glass && prim.color[3] < 255
                ? false
                : prim.color[3] >= 255,
          castShadow: modelFillNone
            ? false
            : surfOverride
              ? surfOverride.castShadow && node.castShadow !== false
              : node.castShadow !== false,
          receiveShadow: false,
          material: modelFillNone ? 'lambert' : (surfOverride ? surfOverride.material : defaultMat),
          roughness: modelFillNone ? 1 : (surfOverride ? surfOverride.roughness : defaultRoughness),
          ...(modelFillNone || surfOverride ? {} : scalars),
          texture: modelFillNone ? null : (surfOverride?.texture ?? null),
          tw: modelFillNone ? 0 : (surfOverride?.tw ?? 0),
          th: modelFillNone ? 0 : (surfOverride?.th ?? 0),
          albedoMap: modelFillNone ? undefined : (surfOverride ? surfOverride.albedoMap : prim.map),
          colors: modelFillNone || surfOverride ? undefined : paintedColors,
          emissiveR: modelFillNone || surfOverride ? 0 : glow ? glow[0] : prim.emissive ? byte(prim.emissive[0] * 255) : 0,
          emissiveG: modelFillNone || surfOverride ? 0 : glow ? glow[1] : prim.emissive ? byte(prim.emissive[1] * 255) : 0,
          emissiveB: modelFillNone || surfOverride ? 0 : glow ? glow[2] : prim.emissive ? byte(prim.emissive[2] * 255) : 0,
          toLayer: instance.toLayer,
          originX: o.x,
          originY: o.y,
          ...meshLineFields(node, opacity, paintedPos, paintedIdx, primOwner, effectiveShading, {
            fillRgb: creaseFillRgb,
            scaleOverride,
            shape: isBrepSilhouette || resolvedClip ? undefined : prim.shape,
            applyShape: applyPrimShape && !resolvedClip && !isBrepSilhouette,
            silhouetteOnly: isBrepSilhouette,
            ...(nurbsStyle ? { nurbsStyle } : {}),
          }),
        })
      }
      continue
    }
    const geometry = geometryOf(node)
    if (!geometry) continue
    let paintedPos = geometry.positions
    let paintedNor = geometry.normals
    let paintedIdx = geometry.indices
    const glass = node.material?.kind === 'glass'
    const clear = node.fill === 'none' || node.fill === 'transparent'
    const fillNone = clear && !glass
    const [r, g, b, a] = fillNone ? [0, 0, 0, 0] : clear ? [255, 255, 255, 0] : fillBytes(node.fill, opacity)
    const baseRgba: [number, number, number, number] = [r, g, b, a]
    const resolvedClip = effectiveClipSpec ? resolveModelClipPlane(effectiveClipSpec, [{ positions: paintedPos }]) : null
    if (resolvedClip) {
      const clipped = clipMeshByPlane({
        positions: paintedPos,
        normals: paintedNor,
        indices: paintedIdx,
        plane: resolvedClip,
      })
      paintedPos = clipped.positions
      paintedNor = clipped.normals
      paintedIdx = clipped.indices
      if (clipped.cutSegments.length > 0) {
        sectionCaps.push({
          plane: resolvedClip,
          segments: clipped.cutSegments,
          color: baseRgba,
          toLayer: instance.toLayer,
          originX: o.x,
          originY: o.y,
          owner,
        })
      }
    }
    if (paintedIdx.length < 3) continue
    const surfOverride =
      effectiveSurface && !fillNone
        ? buildSurfaceOverride({
            spec: effectiveSurface,
            positions: paintedPos,
            normals: paintedNor,
            indices: paintedIdx,
            curvRange: { maxAbsH: 0.08, maxAbsK: 0.005 },
            baseRgba,
            toLayer: instance.toLayer,
            originX: o.x,
            originY: o.y,
            layer,
            perspective,
            transformPoint,
            transformNormal,
          })
        : null
    const effectiveShading =
      effectiveSurface?.kind === 'blueprint' || effectiveSurface?.kind === 'xray'
        ? layer.shading ?? 'technical'
        : layer.shading
    const glow = emissiveBytes(node.material?.emissive)
    batches.push({
      positions: paintedPos,
      normals: paintedNor,
      uvs: surfOverride?.uvs ?? null,
      indices: paintedIdx,
      r: surfOverride ? surfOverride.r : r,
      g: surfOverride ? surfOverride.g : g,
      b: surfOverride ? surfOverride.b : b,
      a: surfOverride ? surfOverride.a : a,
      doubleSided: resolvedClip || effectiveSurface?.kind === 'xray' ? true : node.mesh.type === 'extrude',
      shaded: surfOverride ? surfOverride.shaded : !fillNone,
      depthWrite: surfOverride ? surfOverride.depthWrite : glass && a < 255 ? false : fillNone || a >= 255,
      castShadow: surfOverride ? surfOverride.castShadow && node.castShadow !== false : node.castShadow !== false,
      receiveShadow: false,
      material: surfOverride ? surfOverride.material : surfaceMaterial(node.material),
      roughness: surfOverride ? surfOverride.roughness : node.material?.roughness ?? 1,
      ...(surfOverride ? {} : surfaceScalars(node.material)),
      texture: surfOverride?.texture ?? null,
      tw: surfOverride?.tw ?? 0,
      th: surfOverride?.th ?? 0,
      albedoMap: surfOverride?.albedoMap,
      emissiveR: surfOverride ? 0 : glow?.[0] ?? 0,
      emissiveG: surfOverride ? 0 : glow?.[1] ?? 0,
      emissiveB: surfOverride ? 0 : glow?.[2] ?? 0,
      toLayer: instance.toLayer,
      originX: o.x,
      originY: o.y,
      ...meshLineFields(node, opacity, paintedPos, paintedIdx, owner, effectiveShading, {
        applyShape: !resolvedClip,
      }),
    })
  }
  for (const plane of planes) {
    const batch = planeBatch(plane, raster)
    if (!batch) continue
    const ownerId = nextOwner++
    batch.owner = plane.node.sharp ? -(ownerId + 1) : ownerId
    batches.push(batch)
  }
  if (
    grounds.length === 0 &&
    planes.length === 0 &&
    nurbsJobs.length === 0 &&
    sectionCaps.length === 0 &&
    batches.every((b) => b.a === 0 && !b.lines && !b.segmentIndices && !b.pointIndices)
  ) {
    return emptyMeshFrame()
  }
  /* 打磨机：给光面金属定一个世界半径，内核按射线探测把棱法线转成圆弧。
   * 几何倒角那条路已经从 buildExtrudeMesh 撤掉，这里不动任何顶点。 */
  if (!layer.surface) assignBevelRadii(batches)
  const cadOverlays: CadOverlayPass = { grounds, nurbsJobs, sectionCaps }
  if (layer.dof && perspective !== 'parallel' && grounds.length === 0 && nurbsJobs.length === 0 && sectionCaps.length === 0) {
    return rasterizeDofObjects(batches, layer, perspective, scale, samples, clip)
  }
  return rasterize(batches, layer, perspective, scale, samples, clip, grounds, cadOverlays)
}
