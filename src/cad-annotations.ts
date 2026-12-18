import { cameraItems } from './camera.js'
import { h } from './h.js'
import { originOffset } from './matrix.js'
import { collectMeshInstances } from './mesh.js'
import { clipMeshByPlane, resolveModelClipPlane } from './nurbs.js'
import type { LayerNode } from './parse.js'
import { behindCamera, cameraSceneCustom, hasPerspective, poseMatrix, project, type Perspective } from './perspective.js'
import { meshAnchorsLocal, meshPrims, meshWritesDepth, transformNormal, transformPoint } from './software-mesh.js'
import type { LayerLayoutNode, MeshLayoutNode } from './types.js'

/** 三维空间锚点在当前镜头 layer 坐标系下的精确二维投影与遮挡状态。 */
export type ProjectedAnchor = {
  name: string
  kind: string
  x: number
  y: number
  /** 相机空间深度 z（数值越大离镜头越近）。 */
  depth: number
  /** 当前深度下的透视放大倍率，平行投影恒为 1。 */
  scale: number
  /** 未被前景三维几何遮挡时为 true。 */
  visible: boolean
  label?: string
  value?: number
  /** 法线投影到二维屏幕上的外指单位方向。 */
  outward?: { x: number; y: number }
  /** 双点尺寸型锚点的第二端点二维投影。 */
  pointB?: { x: number; y: number; depth: number; visible: boolean }
}

export type MeshAnchorProjectionSet = {
  node: MeshLayoutNode
  toLayer: number[]
  originX: number
  originY: number
  cadUnitsPerPx: number
  anchors: Record<string, ProjectedAnchor>
  localPoints: Map<string, { point: [number, number, number]; pointB?: [number, number, number]; value?: number; label?: string }>
}

type Pt3 = { x: number; y: number; z: number }

const MAX_DEPTH_SIDE = 560

type AnchorSampleSlot = {
  ix: number
  iy: number
  depth: number
  owner: number
}

type ProjectedSampleVert = {
  z: number
  sx: number
  sy: number
  invW: number
}

function projectSampleVert(
  px: number,
  py: number,
  perspective: number | 'parallel',
  padL: number,
  padT: number,
  scale: number,
  p: Pt3,
): ProjectedSampleVert | null {
  if (behindCamera(p.z, perspective)) return null
  const q = project(px, py, perspective, p)
  if (!q) return null
  const invW = perspective === 'parallel' ? 1 : 1 / Math.max(1e-4, 1 - p.z / perspective)
  return {
    z: p.z,
    sx: (q.x + padL) * scale,
    sy: (q.y + padT) * scale,
    invW,
  }
}

function sampleTriAtSlots(
  slots: AnchorSampleSlot[],
  parallel: boolean,
  sa: ProjectedSampleVert,
  sb: ProjectedSampleVert,
  sc: ProjectedSampleVert,
  owner: number,
  doubleSided: boolean,
  gMinX: number,
  gMaxX: number,
  gMinY: number,
  gMaxY: number,
) {
  const minX = Math.floor(Math.min(sa.sx, sb.sx, sc.sx))
  const maxX = Math.ceil(Math.max(sa.sx, sb.sx, sc.sx))
  if (maxX < gMinX || minX > gMaxX) return
  const minY = Math.floor(Math.min(sa.sy, sb.sy, sc.sy))
  const maxY = Math.ceil(Math.max(sa.sy, sb.sy, sc.sy))
  if (maxY < gMinY || minY > gMaxY) return

  const area = (sb.sx - sa.sx) * (sc.sy - sa.sy) - (sb.sy - sa.sy) * (sc.sx - sa.sx)
  if (Math.abs(area) < 1e-8) return
  if (area > 0 && !doubleSided) return

  const e0x = (sb.sy - sc.sy) / area
  const e0y = (sc.sx - sb.sx) / area
  const e1x = (sc.sy - sa.sy) / area
  const e1y = (sa.sx - sc.sx) / area

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!
    if (slot.ix < minX || slot.ix > maxX || slot.iy < minY || slot.iy > maxY) continue
    const sx = slot.ix + 0.5 - sc.sx
    const sy = slot.iy + 0.5 - sc.sy
    const w0 = e0x * sx + e0y * sy
    if (w0 < -1e-4) continue
    const w1 = e1x * sx + e1y * sy
    if (w1 < -1e-4) continue
    const w2 = 1 - w0 - w1
    if (w2 < -1e-4) continue
    let z: number
    if (parallel) {
      z = w0 * sa.z + w1 * sb.z + w2 * sc.z
    } else {
      const iw = w0 * sa.invW + w1 * sb.invW + w2 * sc.invW
      z = iw > 1e-8 ? (w0 * sa.z * sa.invW + w1 * sb.z * sb.invW + w2 * sc.z * sc.invW) / iw : -1e30
    }
    if (z >= slot.depth - 1e-4) {
      slot.depth = z
      slot.owner = owner
    }
  }
}

function queryAnchorVisibleSparse(
  slotLookup: Map<number, AnchorSampleSlot>,
  pw: number,
  ph: number,
  s: ProjectedSampleVert | null,
  selfOwner: number,
): boolean {
  if (!s) return false
  const ix = Math.round(s.sx)
  const iy = Math.round(s.sy)
  if (ix < 0 || iy < 0 || ix >= pw || iy >= ph) return true
  for (let dy = -1; dy <= 1; dy++) {
    const yy = iy + dy
    if (yy < 0 || yy >= ph) continue
    for (let dx = -1; dx <= 1; dx++) {
      const xx = ix + dx
      if (xx < 0 || xx >= pw) continue
      const slot = slotLookup.get(yy * pw + xx)
      if (!slot || slot.depth < -1e20) return true
      const tol = slot.owner === selfOwner ? 5.5 : 2.2
      if (s.z >= slot.depth - tol) return true
    }
  }
  return false
}

function collectAllCameraMeshes(layer: LayerLayoutNode): Array<{ node: MeshLayoutNode; toLayer: number[]; opacity: number }> {
  if (!hasPerspective(layer.perspective)) return []
  if (cameraSceneCustom(layer) || layer.perspective === 'parallel') {
    const out: Array<{ node: MeshLayoutNode; toLayer: number[]; opacity: number }> = []
    for (const item of cameraItems(layer)) {
      if (item.behind || item.kind !== 'mesh') continue
      out.push({ node: item.node as MeshLayoutNode, toLayer: item.toLayer, opacity: item.opacity })
    }
    return out
  }
  const collected = collectMeshInstances(layer)
  if (collected.length > 0) return collected
  const fallback: Array<{ node: MeshLayoutNode; toLayer: number[]; opacity: number }> = []
  for (const ch of layer.children) {
    if (ch.kind === 'mesh') fallback.push({ node: ch, toLayer: poseMatrix(ch), opacity: 1 })
  }
  return fallback
}

/** 计算镜头 layer 内所有三维实体锚点在当前相机姿态下的二维投影坐标与真实深度可见性。 */
export function projectCameraAnchors(layer: LayerLayoutNode): Map<string, MeshAnchorProjectionSet> {
  const result = new Map<string, MeshAnchorProjectionSet>()
  const perspective = layer.perspective
  if (!hasPerspective(perspective) || layer.width <= 0 || layer.height <= 0) return result
  const instances = collectAllCameraMeshes(layer)
  if (instances.length === 0) return result

  const px = layer.width / 2 + (layer.vanishX ?? 0)
  const py = layer.height / 2 + (layer.vanishY ?? 0)
  let minX = 0, minY = 0, maxX = layer.width, maxY = layer.height

  type PrimBatch = {
    camVerts: Pt3[]
    qVerts: Array<{ x: number; y: number } | null>
    idx: Uint32Array
    owner: number
    doubleSided: boolean
  }
  const batches: PrimBatch[] = []
  const instanceOwners = new Map<string, number>()
  const instAnchorsCache = new Map<string, ReturnType<typeof meshAnchorsLocal>>()
  let totalRawAnchors = 0
  let nextOwner = 1

  for (const inst of instances) {
    const node = inst.node
    const owner = nextOwner++
    instanceOwners.set(node.path, owner)
    const anchorInfo = meshAnchorsLocal(node)
    instAnchorsCache.set(node.path, anchorInfo)
    totalRawAnchors += anchorInfo.anchors.length
  }

  if (totalRawAnchors > 0) {
    for (const inst of instances) {
      const node = inst.node
      const owner = instanceOwners.get(node.path) ?? 1
      const origin = originOffset(node.origin, node.width, node.height)
      const opacity = inst.opacity * node.opacity
      const prims = meshPrims(node)
      const clipSpec = node.clipPlane ?? layer.clipPlane
      const resolvedClip = clipSpec ? resolveModelClipPlane(clipSpec, prims) : null

      for (const prim of prims) {
        if (!meshWritesDepth(node, opacity, prim.alpha) || prim.indices.length < 3) continue
        let pos = prim.positions
        let idx = prim.indices
        const nor = prim.normals
        if (resolvedClip) {
          const clipped = clipMeshByPlane({ positions: pos, normals: nor, indices: idx, plane: resolvedClip })
          pos = clipped.positions
          idx = clipped.indices
        }
        const vCount = Math.floor(pos.length / 3)
        const camVerts: Pt3[] = new Array(vCount)
        const qVerts: Array<{ x: number; y: number } | null> = new Array(vCount)
        for (let i = 0; i < vCount; i++) {
          const cp = transformPoint(inst.toLayer, origin.x, origin.y, pos[i * 3]!, pos[i * 3 + 1]!, pos[i * 3 + 2]!)
          camVerts[i] = cp
          const q = behindCamera(cp.z, perspective) ? null : project(px, py, perspective, cp)
          qVerts[i] = q
          if (q) {
            minX = Math.min(minX, q.x)
            minY = Math.min(minY, q.y)
            maxX = Math.max(maxX, q.x)
            maxY = Math.max(maxY, q.y)
          }
        }
        const doubleSided = resolvedClip ? true : prim.doubleSided
        batches.push({ camVerts, qVerts, idx, owner, doubleSided })
      }
    }
  }

  const padL = Math.max(0, Math.ceil(-minX + 2))
  const padT = Math.max(0, Math.ceil(-minY + 2))
  const padR = Math.max(0, Math.ceil(maxX - layer.width + 2))
  const padB = Math.max(0, Math.ceil(maxY - layer.height + 2))
  const viewW = Math.max(1, layer.width + padL + padR)
  const viewH = Math.max(1, layer.height + padT + padB)
  const scale = Math.min(1, MAX_DEPTH_SIDE / Math.max(viewW, viewH))
  const pw = Math.max(1, Math.round(viewW * scale))
  const ph = Math.max(1, Math.round(viewH * scale))

  const slots: AnchorSampleSlot[] = []
  const slotLookup = new Map<number, AnchorSampleSlot>()
  let gMinX = pw, gMaxX = -1, gMinY = ph, gMaxY = -1

  const registerSampleNeighborhood = (s: ProjectedSampleVert | null) => {
    if (!s) return
    const ix = Math.round(s.sx)
    const iy = Math.round(s.sy)
    if (ix < 0 || iy < 0 || ix >= pw || iy >= ph) return
    for (let dy = -1; dy <= 1; dy++) {
      const yy = iy + dy
      if (yy < 0 || yy >= ph) continue
      for (let dx = -1; dx <= 1; dx++) {
        const xx = ix + dx
        if (xx < 0 || xx >= pw) continue
        const key = yy * pw + xx
        if (!slotLookup.has(key)) {
          const slot: AnchorSampleSlot = { ix: xx, iy: yy, depth: -1e30, owner: -1 }
          slotLookup.set(key, slot)
          slots.push(slot)
          if (xx < gMinX) gMinX = xx
          if (xx > gMaxX) gMaxX = xx
          if (yy < gMinY) gMinY = yy
          if (yy > gMaxY) gMaxY = yy
        }
      }
    }
  }

  for (const inst of instances) {
    const node = inst.node
    const origin = originOffset(node.origin, node.width, node.height)
    const rawAnchors = instAnchorsCache.get(node.path)?.anchors ?? []
    for (const a of rawAnchors) {
      const cam = transformPoint(inst.toLayer, origin.x, origin.y, a.point[0], a.point[1], a.point[2])
      registerSampleNeighborhood(projectSampleVert(px, py, perspective, padL, padT, scale, cam))
      if (a.pointB) {
        const camB = transformPoint(inst.toLayer, origin.x, origin.y, a.pointB[0], a.pointB[1], a.pointB[2])
        registerSampleNeighborhood(projectSampleVert(px, py, perspective, padL, padT, scale, camB))
      }
    }
  }

  if (slots.length > 0) {
    const parallel = perspective === 'parallel'
    for (const batch of batches) {
      const { camVerts, qVerts, idx, owner, doubleSided } = batch
      const pVerts: Array<ProjectedSampleVert | null> = new Array(camVerts.length)
      for (let i = 0; i < camVerts.length; i++) {
        const q = qVerts[i]
        if (!q) {
          pVerts[i] = null
          continue
        }
        const cp = camVerts[i]!
        pVerts[i] = {
          z: cp.z,
          sx: (q.x + padL) * scale,
          sy: (q.y + padT) * scale,
          invW: parallel ? 1 : 1 / Math.max(1e-4, 1 - cp.z / perspective),
        }
      }
      for (let i = 0; i + 2 < idx.length; i += 3) {
        const sa = pVerts[idx[i]!]
        const sb = pVerts[idx[i + 1]!]
        const sc = pVerts[idx[i + 2]!]
        if (sa && sb && sc) {
          sampleTriAtSlots(slots, parallel, sa, sb, sc, owner, doubleSided, gMinX, gMaxX, gMinY, gMaxY)
        }
      }
    }
  }

  for (const inst of instances) {
    const node = inst.node
    const owner = instanceOwners.get(node.path) ?? 1
    const origin = originOffset(node.origin, node.width, node.height)
    const { anchors: rawAnchors, cadUnitsPerPx } = instAnchorsCache.get(node.path) ?? meshAnchorsLocal(node)
    const projectedMap: Record<string, ProjectedAnchor> = {}
    const localPoints = new Map<string, { point: [number, number, number]; pointB?: [number, number, number]; value?: number; label?: string }>()

    for (const a of rawAnchors) {
      localPoints.set(a.name, {
        point: a.point,
        ...(a.pointB ? { pointB: a.pointB } : {}),
        ...(a.value != null ? { value: a.value } : {}),
        ...(a.label ? { label: a.label } : {}),
      })
      const cam = transformPoint(inst.toLayer, origin.x, origin.y, a.point[0], a.point[1], a.point[2])
      if (behindCamera(cam.z, perspective)) continue
      const xy = project(px, py, perspective, cam)
      if (!xy) continue
      const pScale = perspective === 'parallel' ? 1 : 1 / Math.max(1e-4, 1 - cam.z / perspective)
      const sCam = projectSampleVert(px, py, perspective, padL, padT, scale, cam)
      const vis = queryAnchorVisibleSparse(slotLookup, pw, ph, sCam, owner)

      let outward: { x: number; y: number } | undefined
      if (a.normal) {
        const cn = transformNormal(inst.toLayer, a.normal[0], a.normal[1], a.normal[2])
        const tip = project(px, py, perspective, { x: cam.x + cn.x * 24, y: cam.y + cn.y * 24, z: cam.z + cn.z * 24 })
        if (tip) {
          const dx = tip.x - xy.x
          const dy = tip.y - xy.y
          const dl = Math.hypot(dx, dy)
          if (dl > 1e-3) outward = { x: dx / dl, y: dy / dl }
        }
      }

      let pointB: ProjectedAnchor['pointB']
      if (a.pointB) {
        const camB = transformPoint(inst.toLayer, origin.x, origin.y, a.pointB[0], a.pointB[1], a.pointB[2])
        const xyB = behindCamera(camB.z, perspective) ? null : project(px, py, perspective, camB)
        if (xyB) {
          const sCamB = projectSampleVert(px, py, perspective, padL, padT, scale, camB)
          pointB = {
            x: xyB.x,
            y: xyB.y,
            depth: camB.z,
            visible: queryAnchorVisibleSparse(slotLookup, pw, ph, sCamB, owner),
          }
        }
      }

      projectedMap[a.name] = {
        name: a.name,
        kind: a.kind,
        x: xy.x,
        y: xy.y,
        depth: cam.z,
        scale: pScale,
        visible: vis,
        ...(a.label ? { label: a.label } : {}),
        ...(a.value != null ? { value: a.value } : {}),
        ...(outward ? { outward } : {}),
        ...(pointB ? { pointB } : {}),
      }
    }

    result.set(node.path, {
      node,
      toLayer: inst.toLayer,
      originX: origin.x,
      originY: origin.y,
      cadUnitsPerPx,
      anchors: projectedMap,
      localPoints,
    })
  }
  return result
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 同坐标系三维转二维现场标注组件展开器（<cad-callout> & <cad-dimension>）
// ─────────────────────────────────────────────────────────────────────────────

function fmt(n: number): string {
  return Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1)
}

function estimateTextWidthPx(text: string, fontSize: number): number {
  let units = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp > 0x2e80) units += 1.02
    else if (cp >= 0x41 && cp <= 0x5a) units += 0.66
    else units += 0.56
  }
  return Math.ceil(units * fontSize)
}

function resolveTargetRef(
  raw: string | undefined,
  sets: MeshAnchorProjectionSet[],
): { set: MeshAnchorProjectionSet; anchor: ProjectedAnchor; local?: [number, number, number] } | null {
  if (!raw || !raw.trim() || sets.length === 0) return null
  const trimmed = raw.trim()
  let modelId: string | null = null
  let anchorName = trimmed
  if (trimmed.includes(':')) {
    const [left, right] = trimmed.split(':', 2)
    modelId = (left ?? '').replace(/^#/, '').trim() || null
    anchorName = (right ?? '').trim()
  } else if (trimmed.startsWith('#')) {
    modelId = trimmed.slice(1).trim()
    anchorName = 'center'
  }
  const chosenSet =
    (modelId ? sets.find((s) => s.node.id === modelId) : undefined) ?? sets[0]!
  const anchor = chosenSet.anchors[anchorName]
  if (!anchor) return null
  return {
    set: chosenSet,
    anchor,
    local: chosenSet.localPoints.get(anchorName)?.point,
  }
}

function resolveAtAttr(
  raw: string | undefined,
  layer: LayerLayoutNode,
  sets: MeshAnchorProjectionSet[],
): { x: number; y: number } | null {
  if (!raw || !raw.trim()) return null
  const nums = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n))
  if (nums.length === 2) {
    return { x: nums[0]!, y: nums[1]! }
  }
  if (nums.length >= 3 && sets.length > 0 && hasPerspective(layer.perspective)) {
    // 归一化包围盒坐标 [-1..1] -> 模型局部像素 -> 相机投影
    const set = sets[0]!
    const left = set.localPoints.get('left')?.point
    const right = set.localPoints.get('right')?.point
    const bottom = set.localPoints.get('bottom')?.point
    const top = set.localPoints.get('top')?.point
    const back = set.localPoints.get('back')?.point
    const front = set.localPoints.get('front')?.point
    if (left && right && bottom && top && back && front) {
      const gx = (left[0] + right[0]) * 0.5 + nums[0]! * ((right[0] - left[0]) * 0.5)
      const gy = (bottom[1] + top[1]) * 0.5 + nums[1]! * ((top[1] - bottom[1]) * 0.5)
      const gz = (back[2] + front[2]) * 0.5 + nums[2]! * ((front[2] - back[2]) * 0.5)
      const cam = transformPoint(set.toLayer, set.originX, set.originY, gx, gy, gz)
      if (!behindCamera(cam.z, layer.perspective)) {
        const px = layer.width / 2 + (layer.vanishX ?? 0)
        const py = layer.height / 2 + (layer.vanishY ?? 0)
        return project(px, py, layer.perspective, cam)
      }
    }
  }
  return null
}

export type PendingCadAnnotation = {
  node: LayerNode
  index: number
  path: string
}

/**
 * 在镜头 `<layer camera="...">` 完成三维子元素排版与相机解算后，
 * 把同一坐标系内的 `<cad-callout>` 与 `<cad-dimension>` 自动投射并避让排布成高清二维矢量 HUD 子树。
 */
export function buildCadAnnotationNodes(
  pending: ReadonlyArray<PendingCadAnnotation>,
  layer: LayerLayoutNode,
  minFontFloorPx: number,
  isDarkTheme: boolean,
): Array<{ generated: LayerNode; path: string; sourceNode: LayerNode }> {
  if (pending.length === 0 || layer.width <= 0 || layer.height <= 0) return []
  const projMap = projectCameraAnchors(layer)
  const sets = [...projMap.values()]

  type CalloutPlan = {
    item: PendingCadAnnotation
    ax: number
    ay: number
    side: 'left' | 'right'
    title: string
    sub?: string
    cardW: number
    cardH: number
    cardX: number
    cardY: number
    fontSize: number
    subSize: number
    accent: string
    color: string
    bg: string
    borderColor: string
    dotR: number
    manualDy?: number
    manualDx?: number
  }

  const callouts: CalloutPlan[] = []
  const dimBoxes: Array<{ x: number; y: number; w: number; h: number }> = []
  const outputs: Array<{ generated: LayerNode; path: string; sourceNode: LayerNode }> = []

  const defaultBg = isDarkTheme ? 'rgba(15,23,42,0.92)' : 'rgba(255,255,255,0.95)'
  const defaultText = isDarkTheme ? '#f8fafc' : '#0f172a'
  const defaultBorder = isDarkTheme ? '#334155' : '#cbd5e1'
  const defaultAccent = '#2563eb'

  for (const item of pending) {
    const attrs = item.node.attrs
    if (item.node.tag === 'cad-callout') {
      const resolved = resolveTargetRef(attrs.target, sets)
      const pt = resolved ? { x: resolved.anchor.x, y: resolved.anchor.y } : resolveAtAttr(attrs.at, layer, sets)
      if (!pt) continue
      const ax = Math.min(layer.width - 8, Math.max(8, pt.x))
      const ay = Math.min(layer.height - 8, Math.max(8, pt.y))
      const rawSide = (attrs.side ?? 'auto').trim().toLowerCase()
      const side: 'left' | 'right' =
        rawSide === 'left' ? 'left' : rawSide === 'right' ? 'right' : ax < layer.width * 0.5 ? 'left' : 'right'

      const inlineText = item.node.children
        .map((c) => (typeof c === 'string' ? c : ''))
        .join('')
        .trim()
      const title = (attrs.label ?? (inlineText || undefined) ?? resolved?.anchor.label ?? resolved?.anchor.name ?? 'CAD 特征').trim()
      const sub = attrs.sub?.trim() || undefined

      const requestedFs = attrs['font-size'] ? Number(attrs['font-size'].replace(/px$/i, '')) : NaN
      const fontSize = Number.isFinite(requestedFs) && requestedFs > 0 ? requestedFs : Math.max(minFontFloorPx, 16)
      const subSize = Math.max(minFontFloorPx, Math.round(fontSize * 0.86))

      const padX = 12
      const padY = 8
      const gapY = sub ? 3 : 0
      const textW = Math.max(
        estimateTextWidthPx(title, fontSize),
        sub ? estimateTextWidthPx(sub, subSize) : 0,
      )
      const safePadX = Math.max(18, Math.ceil(layer.width * 0.055))
      const maxAllowedW = Math.max(120, Math.floor(layer.width * 0.43))
      const cardW = Math.min(maxAllowedW, Math.max(112, textW + padX * 2 + 16))
      const innerAvailW = Math.max(48, cardW - padX * 2 - 8)
      const titleLines = Math.max(1, Math.ceil(estimateTextWidthPx(title, fontSize) / innerAvailW))
      const subLines = sub ? Math.max(1, Math.ceil(estimateTextWidthPx(sub, subSize) / innerAvailW)) : 0
      const cardH = Math.ceil(padY * 2 + 4 + titleLines * fontSize * 1.26 + (sub ? gapY + subLines * subSize * 1.24 : 0))

      const manualDx = attrs.dx != null && attrs.dx.trim() !== '' ? Number(attrs.dx) : undefined
      const manualDy = attrs.dy != null && attrs.dy.trim() !== '' ? Number(attrs.dy) : undefined
      const cardX =
        manualDx != null && Number.isFinite(manualDx)
          ? Math.min(layer.width - cardW - safePadX, Math.max(safePadX, ax + manualDx - (side === 'left' ? cardW : 0)))
          : side === 'left'
            ? safePadX
            : Math.max(safePadX, layer.width - safePadX - cardW)

      callouts.push({
        item,
        ax,
        ay,
        side,
        title,
        sub,
        cardW,
        cardH,
        cardX,
        cardY: manualDy != null && Number.isFinite(manualDy) ? ay + manualDy - cardH / 2 : ay - cardH / 2,
        fontSize,
        subSize,
        accent: attrs.accent?.trim() || defaultAccent,
        color: attrs.color?.trim() || defaultText,
        bg: attrs.bg?.trim() || defaultBg,
        borderColor: attrs['border-color']?.trim() || defaultBorder,
        dotR: attrs['dot-radius'] ? Math.max(2, Number(attrs['dot-radius'])) : 4.5,
        manualDx,
        manualDy,
      })
      continue
    }

    if (item.node.tag === 'cad-dimension') {
      let p1: { x: number; y: number } | null = null
      let p2: { x: number; y: number } | null = null
      let autoMm: number | undefined

      if (attrs.target) {
        const ref = resolveTargetRef(attrs.target, sets)
        if (ref?.anchor.pointB) {
          p1 = { x: ref.anchor.x, y: ref.anchor.y }
          p2 = { x: ref.anchor.pointB.x, y: ref.anchor.pointB.y }
          autoMm = ref.anchor.value
        }
      }
      if (!p1 || !p2) {
        const r1 = resolveTargetRef(attrs.from, sets)
        const r2 = resolveTargetRef(attrs.to, sets)
        const a1 = r1 ? { x: r1.anchor.x, y: r1.anchor.y } : resolveAtAttr(attrs.from, layer, sets)
        const a2 = r2 ? { x: r2.anchor.x, y: r2.anchor.y } : resolveAtAttr(attrs.to, layer, sets)
        if (a1 && a2) {
          p1 = a1
          p2 = a2
          if (r1?.local && r2?.local && r1.set === r2.set) {
            const distPx = Math.hypot(
              r2.local[0] - r1.local[0],
              r2.local[1] - r1.local[1],
              r2.local[2] - r1.local[2],
            )
            autoMm = distPx * r1.set.cadUnitsPerPx
          } else {
            autoMm = Math.hypot(a2.x - a1.x, a2.y - a1.y)
          }
        }
      }
      if (!p1 || !p2) continue
      const spanScreen = Math.hypot(p2.x - p1.x, p2.y - p1.y)
      if (spanScreen < 12) continue

      const tx = (p2.x - p1.x) / spanScreen
      const ty = (p2.y - p1.y) / spanScreen
      // 法向默认朝远离画面中心的外侧延伸
      let nx = -ty
      let ny = tx
      const mid0X = (p1.x + p2.x) * 0.5
      const mid0Y = (p1.y + p2.y) * 0.5
      if (nx * (mid0X - layer.width * 0.5) + ny * (mid0Y - layer.height * 0.5) < 0) {
        nx = -nx
        ny = -ny
      }
      const offsetRaw = attrs.offset != null ? Number(attrs.offset) : 44
      const offset = Number.isFinite(offsetRaw) ? offsetRaw : 44
      const extraDx = attrs.dx != null && Number.isFinite(Number(attrs.dx)) ? Number(attrs.dx) : 0
      const extraDy = attrs.dy != null && Number.isFinite(Number(attrs.dy)) ? Number(attrs.dy) : 0
      const shiftX = nx * offset + extraDx
      const shiftY = ny * offset + extraDy
      const shiftLen = Math.hypot(shiftX, shiftY) || 1
      const ux = shiftX / shiftLen
      const uy = shiftY / shiftLen

      const safePadX = Math.max(16, Math.ceil(layer.width * 0.055))
      const safePadY = Math.max(16, Math.ceil(layer.height * 0.055))
      const clampX = (v: number, m = 6) => Math.min(layer.width - m, Math.max(m, v))
      const clampY = (v: number, m = 6) => Math.min(layer.height - m, Math.max(m, v))

      const d1x = clampX(p1.x + shiftX, 16)
      const d1y = clampY(p1.y + shiftY, 16)
      const d2x = clampX(p2.x + shiftX, 16)
      const d2y = clampY(p2.y + shiftY, 16)

      const decimals = attrs.decimals != null && Number.isFinite(Number(attrs.decimals)) ? Math.max(0, Math.round(Number(attrs.decimals))) : 1
      const unit = attrs.unit != null ? attrs.unit.trim() : 'mm'
      const labelText =
        attrs.label?.trim() ||
        `${(autoMm ?? spanScreen).toFixed(decimals)}${unit ? ` ${unit}` : ''}`

      const requestedFs = attrs['font-size'] ? Number(attrs['font-size'].replace(/px$/i, '')) : NaN
      const fontSize = Number.isFinite(requestedFs) && requestedFs > 0 ? requestedFs : Math.max(minFontFloorPx, 16)
      const strokeColor = attrs.color?.trim() || (isDarkTheme ? '#38bdf8' : '#0f172a')
      const badgeBg = attrs.bg?.trim() || (isDarkTheme ? 'rgba(15,23,42,0.94)' : 'rgba(255,255,255,0.96)')

      const mx = (d1x + d2x) * 0.5
      const my = (d1y + d2y) * 0.5
      const badgeW = Math.max(76, estimateTextWidthPx(labelText, fontSize) + 24)
      const badgeH = Math.ceil(fontSize * 1.5 + 10)
      const bx = clampX(mx - badgeW / 2, safePadX)
      const by = clampY(my - badgeH / 2, safePadY)
      dimBoxes.push({ x: bx, y: by, w: badgeW, h: badgeH })

      const dimNode = h(
        'layer',
        {
          x: '0',
          y: '0',
          width: fmt(layer.width),
          height: fmt(layer.height),
          hud: 'true',
          ...(attrs.id ? { id: attrs.id } : {}),
        },
        // 两条尺寸界线（Extension Lines）
        h('line', {
          x1: fmt(clampX(p1.x + ux * 5)),
          y1: fmt(clampY(p1.y + uy * 5)),
          x2: fmt(clampX(d1x + ux * 6)),
          y2: fmt(clampY(d1y + uy * 6)),
          stroke: strokeColor,
          'stroke-width': '1.3',
          opacity: '0.72',
        }),
        h('line', {
          x1: fmt(clampX(p2.x + ux * 5)),
          y1: fmt(clampY(p2.y + uy * 5)),
          x2: fmt(clampX(d2x + ux * 6)),
          y2: fmt(clampY(d2y + uy * 6)),
          stroke: strokeColor,
          'stroke-width': '1.3',
          opacity: '0.72',
        }),
        // 双向尺寸箭头（从中心向两端打出）
        h('arrow', {
          x1: fmt(mx),
          y1: fmt(my),
          x2: fmt(d1x),
          y2: fmt(d1y),
          stroke: strokeColor,
          'stroke-width': '1.8',
          head: '9',
        }),
        h('arrow', {
          x1: fmt(mx),
          y1: fmt(my),
          x2: fmt(d2x),
          y2: fmt(d2y),
          stroke: strokeColor,
          'stroke-width': '1.8',
          head: '9',
        }),
        // 居中读数铭牌
        h(
          'layer',
          { x: fmt(bx), y: fmt(by), width: fmt(badgeW), height: fmt(badgeH) },
          h(
            'div',
            {
              style: [
                'display:flex',
                'align-items:center',
                'justify-content:center',
                `width:${fmt(badgeW)}px`,
                `height:${fmt(badgeH)}px`,
                'box-sizing:border-box',
                `background:${badgeBg}`,
                `border:1.5px solid ${strokeColor}`,
                'border-radius:6px',
              ].join('; '),
            },
            h(
              'p',
              {
                style: `font-size:${fmt(fontSize)}px; font-weight:700; color:${strokeColor}; line-height:1.1; text-align:center`,
              },
              labelText,
            ),
          ),
        ),
      )
      outputs.push({ generated: dimNode, path: item.path, sourceNode: item.node })
    }
  }

  // 先避让所有 <cad-dimension> 尺寸读数铭牌，再对左右两侧的 <cad-callout> 按垂直位置排序去重叠
  const safeMarginY = Math.max(16, Math.ceil(layer.height * 0.055))
  for (const c of callouts) {
    for (const db of dimBoxes) {
      const overlapX = c.cardX < db.x + db.w + 12 && c.cardX + c.cardW + 12 > db.x
      const overlapY = c.cardY < db.y + db.h + 10 && c.cardY + c.cardH + 10 > db.y
      if (overlapX && overlapY) {
        const aboveY = db.y - c.cardH - 12
        const belowY = db.y + db.h + 12
        if (aboveY >= safeMarginY) {
          c.cardY = aboveY
        } else if (belowY + c.cardH <= layer.height - safeMarginY) {
          c.cardY = belowY
        }
      }
    }
  }
  for (const side of ['left', 'right'] as const) {
    const group = callouts.filter((c) => c.side === side).sort((a, b) => a.cardY - b.cardY)
    if (group.length === 0) continue
    const minTop = safeMarginY
    const maxBottom = layer.height - safeMarginY
    const gap = 12
    // 正向推开重叠卡片
    let cursor = minTop
    for (const c of group) {
      if (c.cardY < cursor) c.cardY = cursor
      cursor = c.cardY + c.cardH + gap
    }
    // 若底部溢出则整体回推
    let bottomCursor = maxBottom
    for (let i = group.length - 1; i >= 0; i--) {
      const c = group[i]!
      if (c.cardY + c.cardH > bottomCursor) {
        c.cardY = Math.max(minTop, bottomCursor - c.cardH)
      }
      bottomCursor = c.cardY - gap
    }
  }

  for (const c of callouts) {
    const attachX = c.side === 'left' ? c.cardX + c.cardW : c.cardX
    const attachY = c.cardY + c.cardH * 0.5
    const shelfLen = 18
    const elbowX = c.side === 'left' ? Math.min(c.ax, attachX + shelfLen) : Math.max(c.ax, attachX - shelfLen)
    const subColor = isDarkTheme ? '#93c5fd' : '#475569'

    const textChildren: LayerNode[] = [
      h(
        'p',
        {
          style: `font-size:${fmt(c.fontSize)}px; font-weight:700; color:${c.color}; line-height:1.2`,
        },
        c.title,
      ),
    ]
    if (c.sub) {
      textChildren.push(
        h(
          'p',
          {
            style: `font-size:${fmt(c.subSize)}px; font-weight:500; color:${subColor}; line-height:1.18`,
          },
          c.sub,
        ),
      )
    }

    const borderSide = c.side === 'left' ? `border-right:4px solid ${c.accent}` : `border-left:4px solid ${c.accent}`
    const calloutNode = h(
      'layer',
      {
        x: '0',
        y: '0',
        width: fmt(layer.width),
        height: fmt(layer.height),
        hud: 'true',
        ...(c.item.node.attrs.id ? { id: c.item.node.attrs.id } : {}),
      },
      // 折线引出线：(ax, ay) -> (elbowX, attachY) -> (attachX, attachY)
      h('polyline', {
        points: `${fmt(c.ax)},${fmt(c.ay)} ${fmt(elbowX)},${fmt(attachY)} ${fmt(attachX)},${fmt(attachY)}`,
        fill: 'none',
        stroke: c.accent,
        'stroke-width': '1.85',
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
      }),
      // 锚点靶标外圈与实心圆心
      h('circle', {
        cx: fmt(c.ax),
        cy: fmt(c.ay),
        r: fmt(c.dotR + 3),
        fill: 'none',
        stroke: c.accent,
        'stroke-width': '1.5',
        opacity: '0.68',
      }),
      h('circle', {
        cx: fmt(c.ax),
        cy: fmt(c.ay),
        r: fmt(c.dotR),
        fill: c.accent,
        stroke: '#ffffff',
        'stroke-width': '1.5',
      }),
      // 标注铭牌卡片
      h(
        'layer',
        { x: fmt(c.cardX), y: fmt(c.cardY), width: fmt(c.cardW), height: fmt(c.cardH) },
        h(
          'div',
          {
            style: [
              'display:flex',
              'flex-direction:column',
              'gap:3px',
              `width:${fmt(c.cardW)}px`,
              'padding:8px 12px',
              'box-sizing:border-box',
              `background:${c.bg}`,
              `border:1px solid ${c.borderColor}`,
              borderSide,
              'border-radius:6px',
            ].join('; '),
          },
          ...textChildren,
        ),
      ),
    )
    outputs.push({ generated: calloutNode, path: c.item.path, sourceNode: c.item.node })
  }
  return outputs
}
