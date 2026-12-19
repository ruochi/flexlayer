import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { h } from './h.js'
import { create } from './canvas.js'
import { parseGlb } from './glb.js'
import { renderLayer } from './render.js'

function pad4(buf: Buffer, fill: number): Buffer {
  const extra = (4 - (buf.length % 4)) % 4
  return extra === 0 ? buf : Buffer.concat([buf, Buffer.alloc(extra, fill)])
}

/** 构造带完整 Ceros NURBS 微分几何、拓扑棱线、有理控制网、孔中心线与三维锚点的标准 glTF 2.0 二进制模型。 */
function buildMockCerosNurbsGlb(): Buffer {
  const segU = 18
  const segV = 12
  const R = 0.08
  const H = 0.16
  const positions: number[] = []
  const normals: number[] = []
  const curvatures: number[] = []
  const indices: number[] = []

  for (let iv = 0; iv <= segV; iv++) {
    const v = iv / segV
    const y = (v - 0.5) * H
    // 中段收腰双曲面，兼具正/负高斯曲率与悬垂斜率
    const waist = 1 - 0.25 * Math.sin(v * Math.PI)
    const r = R * waist
    for (let iu = 0; iu <= segU; iu++) {
      const u = (iu / segU) * Math.PI * 2
      const cx = Math.cos(u)
      const cz = Math.sin(u)
      positions.push(r * cx, y, r * cz)
      normals.push(cx, 0.18 * Math.cos(v * Math.PI), cz)
      const meanH = 1 / Math.max(0.01, r)
      const gaussK = -4.5 * Math.sin(v * Math.PI)
      curvatures.push(meanH, gaussK)
    }
  }
  const stride = segU + 1
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const a = iv * stride + iu
      const b = a + 1
      const c = a + stride
      const d = c + 1
      indices.push(a, c, b, b, c, d)
    }
  }

  const posBuf = Buffer.alloc(positions.length * 4)
  const norBuf = Buffer.alloc(normals.length * 4)
  const curBuf = Buffer.alloc(curvatures.length * 4)
  const idxBuf = Buffer.alloc(indices.length * 4)
  positions.forEach((n, i) => posBuf.writeFloatLE(n, i * 4))
  normals.forEach((n, i) => norBuf.writeFloatLE(n, i * 4))
  curvatures.forEach((n, i) => curBuf.writeFloatLE(n, i * 4))
  indices.forEach((n, i) => idxBuf.writeUInt32LE(n, i * 4))
  const bin = pad4(Buffer.concat([posBuf, norBuf, curBuf, idxBuf]), 0)

  const ringPts = (yy: number, rr: number) => {
    const pts: number[] = []
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * Math.PI * 2
      pts.push(rr * Math.cos(a), yy, rr * Math.sin(a))
    }
    return pts
  }

  const json = {
    asset: { version: '2.0', generator: 'ceros-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'Nozzle' }],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.76, 0.8, 0.86, 1],
          metallicFactor: 0.75,
          roughnessFactor: 0.28,
        },
        doubleSided: true,
      },
    ],
    meshes: [
      {
        name: 'Nozzle',
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, _CEROS_CURVATURE: 2 },
            indices: 3,
            material: 0,
          },
        ],
        extras: {
          ceros: {
            objectId: 'obj-1',
            name: 'Nozzle',
            kind: 'brep',
            edges: [
              { role: 'sharp', pts: ringPts(H / 2, R) },
              { role: 'sharp', pts: ringPts(-H / 2, R) },
              { role: 'tangent', pts: ringPts(0, R * 0.75) },
            ],
            uvCurves: [
              ringPts(H * 0.25, R * 0.82),
              [-R, -H / 2, 0, -R * 0.75, 0, 0, -R, H / 2, 0],
            ],
            controlCages: [
              [-R, -H / 2, R, R, -H / 2, R, R, H / 2, R, -R, H / 2, R],
            ],
            controlPoints: [
              [-R, -H / 2, R, 1],
              [0, 0, R, 0.7071],
              [R, H / 2, R, 1],
            ],
            centerlines: [
              { a: [0, -H * 0.65, 0], b: [0, H * 0.65, 0], radius: R, kind: 'cylinder' },
            ],
          },
        },
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: normals.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: curvatures.length / 2, type: 'VEC2' },
      { bufferView: 3, componentType: 5125, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length },
      { buffer: 0, byteOffset: posBuf.length, byteLength: norBuf.length },
      { buffer: 0, byteOffset: posBuf.length + norBuf.length, byteLength: curBuf.length },
      { buffer: 0, byteOffset: posBuf.length + norBuf.length + curBuf.length, byteLength: idxBuf.length },
    ],
    buffers: [{ byteLength: bin.length }],
    extras: {
      ceros: {
        version: 1,
        unitToMeters: 0.001,
        freeCurves: [
          {
            name: 'spine',
            pts: [0, -H / 2, 0, 0, 0, 0, 0, H / 2, 0],
          },
        ],
        anchors: [
          {
            name: 'throat',
            kind: 'custom',
            point: [R * 0.75, 0, 0],
            normal: [1, 0, 0],
            label: '喉口收腰特征',
          },
          {
            name: 'top_port',
            kind: 'hole',
            point: [0, H / 2, R],
            normal: [0, 1, 0],
            label: 'Ø160.0',
            value: 160,
          },
          {
            name: 'span_w',
            kind: 'dimension',
            point: [-R, -H / 2, R],
            pointB: [R, -H / 2, R],
            value: 160,
            label: '160.0 mm',
          },
        ],
      },
    },
  }

  const jsonBuf = pad4(Buffer.from(JSON.stringify(json)), 0x20)
  const header = Buffer.alloc(12)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8)
  const jh = Buffer.alloc(8)
  jh.writeUInt32LE(jsonBuf.length, 0)
  jh.writeUInt32LE(0x4e4f534a, 4)
  const bh = Buffer.alloc(8)
  bh.writeUInt32LE(bin.length, 0)
  bh.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, jh, jsonBuf, bh, bin])
}

/**
 * 构造双零件装配体 GLB：
 * - Mesh 0 (`outer_housing`, role `housing`)：蓝色金属外壳空心圆筒，带 Ceros B-Rep 棱线、DFM 统计与爆炸向量
 * - Mesh 1 (`nurbs_impeller`, role `rotor`)：包裹在外壳内部的金色黄铜实心叶轮芯轴（仅用 glTF node.name + Ceros 元数据）
 */
function buildMockCerosAssemblyGlb(): Buffer {
  const buildClosedCylinder = (r: number, hLen: number, segs: number) => {
    const pos: number[] = []
    const nor: number[] = []
    const idx: number[] = []
    // Side wall
    for (let iv = 0; iv <= 1; iv++) {
      const y = (iv - 0.5) * hLen
      for (let iu = 0; iu <= segs; iu++) {
        const a = (iu / segs) * Math.PI * 2
        const cx = Math.cos(a)
        const cz = Math.sin(a)
        pos.push(r * cx, y, r * cz)
        nor.push(cx, 0, cz)
      }
    }
    const stride = segs + 1
    for (let iu = 0; iu < segs; iu++) {
      const a = iu
      const b = iu + 1
      const c = stride + iu
      const d = stride + iu + 1
      idx.push(a, c, b, b, c, d)
    }
    // Top & bottom caps
    for (const dir of [1, -1] as const) {
      const y = dir * 0.5 * hLen
      const centerIdx = pos.length / 3
      pos.push(0, y, 0)
      nor.push(0, dir, 0)
      const ringStart = pos.length / 3
      for (let iu = 0; iu <= segs; iu++) {
        const a = (iu / segs) * Math.PI * 2
        pos.push(r * Math.cos(a), y, r * Math.sin(a))
        nor.push(0, dir, 0)
      }
      for (let iu = 0; iu < segs; iu++) {
        if (dir > 0) idx.push(centerIdx, ringStart + iu + 1, ringStart + iu)
        else idx.push(centerIdx, ringStart + iu, ringStart + iu + 1)
      }
    }
    return { pos, nor, idx }
  }

  const buildHollowClosedShell = (rOut: number, rIn: number, hLen: number, segs: number) => {
    const pos: number[] = []
    const nor: number[] = []
    const idx: number[] = []
    const halfH = 0.5 * hLen
    const innerHalfH = 0.5 * hLen - (rOut - rIn) * 0.45

    // 1) Outer cylindrical wall (outward normal)
    const outBase = pos.length / 3
    for (let iv = 0; iv <= 1; iv++) {
      const y = iv === 0 ? -halfH : halfH
      for (let iu = 0; iu <= segs; iu++) {
        const a = (iu / segs) * Math.PI * 2
        pos.push(rOut * Math.cos(a), y, rOut * Math.sin(a))
        nor.push(Math.cos(a), 0, Math.sin(a))
      }
    }
    const stride = segs + 1
    for (let iu = 0; iu < segs; iu++) {
      const a = outBase + iu
      const b = a + 1
      const c = a + stride
      const d = c + 1
      idx.push(a, c, b, b, c, d)
    }

    // 2) Inner cavity cylindrical wall (inward normal)
    const inBase = pos.length / 3
    for (let iv = 0; iv <= 1; iv++) {
      const y = iv === 0 ? -innerHalfH : innerHalfH
      for (let iu = 0; iu <= segs; iu++) {
        const a = (iu / segs) * Math.PI * 2
        pos.push(rIn * Math.cos(a), y, rIn * Math.sin(a))
        nor.push(-Math.cos(a), 0, -Math.sin(a))
      }
    }
    for (let iu = 0; iu < segs; iu++) {
      const a = inBase + iu
      const b = a + 1
      const c = a + stride
      const d = c + 1
      idx.push(a, b, c, b, d, c)
    }

    // 3) Outer top & bottom caps + inner cavity top & bottom ceilings (fully enclosed hollow shell)
    for (const [y, ny, r, flip] of [
      [halfH, 1, rOut, false],
      [-halfH, -1, rOut, true],
      [innerHalfH, -1, rIn, true],
      [-innerHalfH, 1, rIn, false],
    ] as const) {
      const centerIdx = pos.length / 3
      pos.push(0, y, 0)
      nor.push(0, ny, 0)
      const ringStart = pos.length / 3
      for (let iu = 0; iu <= segs; iu++) {
        const a = (iu / segs) * Math.PI * 2
        pos.push(r * Math.cos(a), y, r * Math.sin(a))
        nor.push(0, ny, 0)
      }
      for (let iu = 0; iu < segs; iu++) {
        if (!flip) idx.push(centerIdx, ringStart + iu + 1, ringStart + iu)
        else idx.push(centerIdx, ringStart + iu, ringStart + iu + 1)
      }
    }
    return { pos, nor, idx }
  }

  const housingGeo = buildHollowClosedShell(0.11, 0.074, 0.18, 24)
  const impellerGeo = buildClosedCylinder(0.056, 0.125, 20)

  const packF32 = (arr: number[]) => {
    const b = Buffer.alloc(arr.length * 4)
    arr.forEach((n, i) => b.writeFloatLE(n, i * 4))
    return b
  }
  const packU32 = (arr: number[]) => {
    const b = Buffer.alloc(arr.length * 4)
    arr.forEach((n, i) => b.writeUInt32LE(n, i * 4))
    return b
  }

  const chunks = [
    packF32(housingGeo.pos),
    packF32(housingGeo.nor),
    packU32(housingGeo.idx),
    packF32(impellerGeo.pos),
    packF32(impellerGeo.nor),
    packU32(impellerGeo.idx),
  ]
  const views: Array<{ buffer: number; byteOffset: number; byteLength: number }> = []
  let offset = 0
  for (const ch of chunks) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: ch.length })
    offset += ch.length
  }
  const bin = pad4(Buffer.concat(chunks), 0)

  const ringPts = (yy: number, rr: number) => {
    const pts: number[] = []
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * Math.PI * 2
      pts.push(rr * Math.cos(a), yy, rr * Math.sin(a))
    }
    return pts
  }

  const json = {
    asset: { version: '2.0', generator: 'ceros-assembly-test' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { mesh: 0, name: 'outer_housing' },
      { mesh: 1, name: 'nurbs_impeller' },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.14, 0.36, 0.82, 1],
          metallicFactor: 0.35,
          roughnessFactor: 0.32,
        },
        doubleSided: true,
      },
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.94, 0.72, 0.14, 1],
          metallicFactor: 0.65,
          roughnessFactor: 0.25,
        },
        doubleSided: true,
      },
    ],
    meshes: [
      {
        name: 'outer_housing',
        primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }],
        extras: {
          ceros: {
            objectId: 'part-housing',
            name: 'outer_housing',
            layer: 'shell',
            partRole: 'housing',
            explodeOffset: [0, 0.12, 0],
            explodeOrder: 2,
            dfm: { overhangRatio: 0.08, maxOverhangDeg: 52.5, bedContactAreaMm2: 1420 },
            edges: [
              { role: 'sharp', pts: ringPts(0.09, 0.11) },
              { role: 'sharp', pts: ringPts(-0.09, 0.11) },
            ],
          },
        },
      },
      {
        // 故意省略 ceros.name，验证 glTF node.name 回退到 ceros.name 与 partName
        primitives: [{ attributes: { POSITION: 3, NORMAL: 4 }, indices: 5, material: 1 }],
        extras: {
          ceros: {
            objectId: 'part-rotor',
            partRole: 'rotor',
            explodeOffset: [0, -0.06, 0],
            explodeOrder: 1,
          },
        },
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: housingGeo.pos.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: housingGeo.nor.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5125, count: housingGeo.idx.length, type: 'SCALAR' },
      { bufferView: 3, componentType: 5126, count: impellerGeo.pos.length / 3, type: 'VEC3' },
      { bufferView: 4, componentType: 5126, count: impellerGeo.nor.length / 3, type: 'VEC3' },
      { bufferView: 5, componentType: 5125, count: impellerGeo.idx.length, type: 'SCALAR' },
    ],
    bufferViews: views,
    buffers: [{ byteLength: bin.length }],
    extras: {
      ceros: {
        version: 2,
        unitToMeters: 0.001,
        teardown: { assemblyType: 'turbopump', stages: 2 },
        anchors: [
          {
            name: 'housing_rim',
            kind: 'feature',
            point: [-0.11, 0.09, 0],
            ownerObjectId: 'part-housing',
            ownerName: 'outer_housing',
            label: '泵壳上端法兰',
          },
          {
            name: 'rotor_tip',
            kind: 'feature',
            point: [0, 0.04, 0.052],
            ownerObjectId: 'part-rotor',
            ownerName: 'nurbs_impeller',
            label: '叶轮芯轴前缘',
          },
        ],
      },
    },
  }

  const jsonBuf = pad4(Buffer.from(JSON.stringify(json)), 0x20)
  const header = Buffer.alloc(12)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8)
  const jh = Buffer.alloc(8)
  jh.writeUInt32LE(jsonBuf.length, 0)
  jh.writeUInt32LE(0x4e4f534a, 4)
  const bh = Buffer.alloc(8)
  bh.writeUInt32LE(bin.length, 0)
  bh.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, jh, jsonBuf, bh, bin])
}

describe('Ceros NURBS 工程图渲染与 3D↔2D 同坐标系标注', () => {
  let tempDir = ''
  let glbPath = ''
  let assemblyGlbPath = ''

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'flexlayer-nurbs-'))
    glbPath = join(tempDir, 'nozzle.glb')
    assemblyGlbPath = join(tempDir, 'turbopump.glb')
    writeFileSync(glbPath, buildMockCerosNurbsGlb())
    writeFileSync(assemblyGlbPath, buildMockCerosAssemblyGlb())
  })

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  it('无损解析 _CEROS_CURVATURE、B-Rep 拓扑棱线、控制网与三维空间锚点', () => {
    const prims = parseGlb(buildMockCerosNurbsGlb())
    expect(prims.length).toBe(1)
    const p = prims[0]!
    expect(p.curvatures).toBeInstanceOf(Float32Array)
    expect(p.curvatures!.length).toBe((p.positions.length / 3) * 2)
    expect(p.ceros?.edges.map((e) => e.role)).toEqual(['sharp', 'sharp', 'tangent'])
    expect(p.ceros?.uvCurves.length).toBe(2)
    expect(p.ceros?.controlPoints[1]?.[3]).toBeCloseTo(0.7071, 3)
    expect(p.ceros?.centerlines.length).toBe(1)
    expect(p.cerosScene?.anchors.map((a) => a.name)).toContain('throat')
  })

  it('PlacedElement.anchors 暴露带深度可见性与物理尺寸的三维投影锚点', () => {
    const doc = create(
      h(
        'layer',
        {
          width: '640',
          height: '480',
          camera: 'fov 36, orbit 28 20, distance 820',
          shading: 'technical',
        },
        h('model', { id: 'nozzle', src: glbPath, x: '160', y: '80', width: '320', height: '320' }),
      ),
      { baseDir: tempDir },
    )
    expect(doc.issues).toEqual([])
    const modelEl = doc.elements.find((e) => e.id === 'nozzle')
    expect(modelEl?.anchors).toBeDefined()
    expect(modelEl!.anchors!.throat).toBeDefined()
    expect(modelEl!.anchors!.throat!.x).toBeGreaterThan(200)
    expect(modelEl!.anchors!.throat!.y).toBeGreaterThan(100)
    expect(modelEl!.anchors!.span_w?.pointB).toBeDefined()
    expect(modelEl!.anchors!.span_w?.value).toBe(160)
  })

  it('同坐标系混合渲染工程图、斑马纹、三维剖切、基准网格、三维半透明平面与二维矢量标注且零告警', async () => {
    const modes = ['zebra', 'zebra-metal', 'curvature', 'gaussian', 'overhang', 'blueprint', 'xray'] as const
    for (const mode of modes) {
      const res = await renderLayer(
        h(
          'layer',
          { width: '720', height: '540', background: '#f8fafc', 'min-font': 'print' },
          h(
            'layer',
            {
              x: '0',
              y: '0',
              width: '720',
              height: '540',
              camera: 'fov 35, orbit 34 22, distance 920',
              shading: 'technical',
              surface: mode,
              nurbs: 'all',
              'nurbs-grow': '0.85',
              ...(mode === 'blueprint' ? { 'clip-plane': 'x 0.05' } : {}),
            },
            h('ground', { y: '410', rotateX: '76', grid: '32 5 #64748b', axes: 'true', 'shadow-opacity': '0.2' }),
            // 同坐标系三维 Z 缓冲半透明基准平面
            h(
              'layer',
              { x: '200', y: '160', width: '320', height: '220', rotateX: '76', z: '-10' },
              h('div', {
                style:
                  'width:320px; height:220px; background:rgba(37,99,235,0.10); border:1.5px solid rgba(37,99,235,0.45)',
              }),
            ),
            h('model', { id: 'nozzle', src: glbPath, x: '200', y: '110', width: '320', height: '300' }),
            // 同坐标系三维锚点驱动的二维高清矢量现场标注
            h('cad-callout', {
              target: '#nozzle:throat',
              label: '双曲喉口 G1 过渡',
              sub: 'R60.0 · 有理权重 w=0.707',
              side: 'right',
            }),
            h('cad-callout', {
              target: '#nozzle:top_port',
              label: '上法兰端口',
              sub: 'Ø160.0 H7',
              side: 'left',
            }),
            h('cad-dimension', {
              target: '#nozzle:span_w',
              offset: '42',
              unit: 'mm',
            }),
          ),
        ),
        { baseDir: tempDir, format: 'rgba' },
      )
      expect(res.report.issues, `surface=${mode} issues`).toEqual([])
      expect(res.width).toBe(720)
      expect(res.height).toBe(540)
      expect(res.rgba.length).toBe(720 * 540 * 4)
    }
  })

  it('无损解析装配体 Ceros 扩展元数据（explodeOffset / explodeOrder / partRole / dfm / owner / teardown 与 node.name 回退）', () => {
    const prims = parseGlb(buildMockCerosAssemblyGlb())
    expect(prims.length).toBe(2)
    const housing = prims[0]!
    const rotor = prims[1]!
    expect(housing.partName).toBe('outer_housing')
    expect(housing.ceros?.partRole).toBe('housing')
    expect(housing.ceros?.explodeOffset).toEqual([0, 0.12, 0])
    expect(housing.ceros?.explodeOrder).toBe(2)
    expect(housing.ceros?.dfm).toEqual({
      overhangRatio: 0.08,
      maxOverhangDeg: 52.5,
      bedContactAreaMm2: 1420,
    })
    // Mesh 1 省略了 ceros.name，应自动从 glTF node.name 回退到 partName 与 ceros.name
    expect(rotor.partName).toBe('nurbs_impeller')
    expect(rotor.ceros?.name).toBe('nurbs_impeller')
    expect(rotor.ceros?.partRole).toBe('rotor')
    expect(rotor.ceros?.explodeOrder).toBe(1)
    expect(housing.cerosScene?.teardown).toEqual({ assemblyType: 'turbopump', stages: 2 })
    expect(housing.cerosScene?.anchors[0]?.ownerObjectId).toBe('part-housing')
    expect(housing.cerosScene?.anchors[1]?.ownerName).toBe('nurbs_impeller')
  })

  it('<model fill="none" nurbs="all"> 输出零底色透明深度遮挡线框，并可通过双层 <layer camera> + <mask> + blend="screen" 无缝扫描叠印', async () => {
    const cam = 'fov 35, orbit 34 22, distance 900'

    // 1) 独立无背景渲染 fill="none"：验证无墨迹区域 alpha === 0，且存在受深度遮挡的 NURBS/B-Rep 矢量线墨迹
    const wireOnly = await renderLayer(
      h(
        'layer',
        { width: '640', height: '480' },
        h(
          'layer',
          { x: '0', y: '0', width: '640', height: '480', camera: cam },
          h('model', { src: glbPath, x: '160', y: '80', width: '320', height: '320', fill: 'none', nurbs: 'all' }),
        ),
      ),
      { baseDir: tempDir, format: 'rgba' },
    )
    expect(wireOnly.report.issues).toEqual([])

    let transparentInterior = 0
    let inkPixels = 0
    for (let y = 140; y < 340; y++) {
      for (let x = 230; x < 410; x++) {
        const a = wireOnly.rgba[(y * 640 + x) * 4 + 3]!
        if (a === 0) transparentInterior++
        else if (a > 80) inkPixels++
      }
    }
    // 零件投影中心区域内：既有清晰的 NURBS 线墨迹，也有大片完全透明（alpha === 0）的无底色空隙
    expect(inkPixels).toBeGreaterThan(250)
    expect(transparentInterior).toBeGreaterThan(8000)

    // 2) 双层 <layer camera> 叠印：底层 shading="studio"，上层 <mask><rect 右半屏/></mask> + blend="screen" + fill="none"
    const studioOnly = await renderLayer(
      h(
        'layer',
        { width: '640', height: '480', background: '#0b1120' },
        h(
          'layer',
          { x: '0', y: '0', width: '640', height: '480', camera: cam },
          h('model', { src: glbPath, x: '160', y: '80', width: '320', height: '320' }),
        ),
      ),
      { baseDir: tempDir, format: 'rgba' },
    )
    expect(studioOnly.report.issues).toEqual([])

    const dualPass = await renderLayer(
      h(
        'layer',
        { width: '640', height: '480', background: '#0b1120' },
        h(
          'layer',
          { x: '0', y: '0', width: '640', height: '480', camera: cam },
          h('model', { src: glbPath, x: '160', y: '80', width: '320', height: '320' }),
        ),
        h(
          'layer',
          { x: '0', y: '0', width: '640', height: '480', camera: cam, blend: 'screen' },
          h('mask', {}, h('rect', { x: '320', y: '0', width: '320', height: '480' })),
          h('model', { src: glbPath, x: '160', y: '80', width: '320', height: '320', fill: 'none', nurbs: 'all' }),
        ),
      ),
      { baseDir: tempDir, format: 'rgba' },
    )
    expect(dualPass.report.issues).toEqual([])

    let leftDiffs = 0
    let rightBrightened = 0
    let rightUnchangedStudio = 0
    for (let y = 130; y < 350; y++) {
      for (let x = 200; x < 440; x++) {
        const off = (y * 640 + x) * 4
        const dr = dualPass.rgba[off]! - studioOnly.rgba[off]!
        const dg = dualPass.rgba[off + 1]! - studioOnly.rgba[off + 1]!
        const db = dualPass.rgba[off + 2]! - studioOnly.rgba[off + 2]!
        const delta = Math.abs(dr) + Math.abs(dg) + Math.abs(db)
        if (x < 316) {
          if (delta > 2) leftDiffs++
        } else if (x > 324) {
          const studioLuma = studioOnly.rgba[off]! + studioOnly.rgba[off + 1]! + studioOnly.rgba[off + 2]!
          if (dr + dg + db > 25) rightBrightened++
          else if (delta <= 2 && studioLuma > 120) rightUnchangedStudio++
        }
      }
    }
    // 左半屏严格保持纯 Studio PBR 材质；右半屏在线条间隙完整透出底层 Studio 明暗，且沿 NURBS 骨架线做 Screen 增亮
    expect(leftDiffs).toBe(0)
    expect(rightBrightened).toBeGreaterThan(120)
    expect(rightUnchangedStudio).toBeGreaterThan(1200)
  })

  it('支持 src="assembly.glb#selector" 与 "#!selector" 在共享三维装配坐标系下选择性剖切外壳并保持内部芯轴完整', async () => {
    const cam = 'fov 34, orbit 24 20, distance 900'

    // 验证 #!housing 过滤后的 PlacedElement.anchors 仅包含归属 rotor 的锚点与芯轴自身包围盒锚点
    const doc = create(
      h(
        'layer',
        { width: '720', height: '540', camera: cam },
        h('model', { id: 'housing', src: `${assemblyGlbPath}#housing`, x: '160', y: '90', width: '400', height: '360', 'clip-plane': 'z 0' }),
        h('model', { id: 'core', src: `${assemblyGlbPath}#!housing`, x: '160', y: '90', width: '400', height: '360' }),
      ),
    )
    expect(doc.issues).toEqual([])
    const housingEl = doc.elements.find((e) => e.id === 'housing')
    const coreEl = doc.elements.find((e) => e.id === 'core')
    expect(housingEl?.anchors?.housing_rim).toBeDefined()
    expect(housingEl?.anchors?.rotor_tip).toBeUndefined()
    expect(coreEl?.anchors?.rotor_tip).toBeDefined()
    expect(coreEl?.anchors?.housing_rim).toBeUndefined()
    expect(coreEl?.anchors?.center).toBeDefined()

    // 对照 1：未剖切完整装配体 -> 蓝色外壳完全包住内部金色叶轮，画面中不应露出金色芯轴
    const uncutFull = await renderLayer(
      h(
        'layer',
        { width: '720', height: '540', background: '#f8fafc' },
        h(
          'layer',
          { x: '0', y: '0', width: '720', height: '540', camera: cam },
          h('model', { src: assemblyGlbPath, x: '160', y: '90', width: '400', height: '360' }),
        ),
      ),
      { baseDir: tempDir, format: 'rgba' },
    )
    expect(uncutFull.report.issues).toEqual([])

    // 实验组：#housing 沿 z=0 剖切 + #!housing 保持 100% 完整不剖切 + 同坐标系现场引出标注
    const selectiveCut = await renderLayer(
      h(
        'layer',
        { width: '720', height: '540', background: '#f8fafc', 'min-font': 'print' },
        h(
          'layer',
          { x: '0', y: '0', width: '720', height: '540', camera: cam },
          h('model', {
            id: 'housing',
            src: `${assemblyGlbPath}#housing`,
            x: '160',
            y: '90',
            width: '400',
            height: '360',
            'clip-plane': 'z 0',
          }),
          h('model', {
            id: 'core',
            src: `${assemblyGlbPath}#!housing`,
            x: '160',
            y: '90',
            width: '400',
            height: '360',
          }),
          h('cad-callout', {
            target: '#housing:housing_rim',
            label: '蓝色泵壳（Z=0 半剖）',
            side: 'left',
          }),
          h('cad-callout', {
            target: '#core:rotor_tip',
            label: '金色叶轮芯轴（完整保留）',
            side: 'right',
          }),
        ),
      ),
      { baseDir: tempDir, format: 'rgba' },
    )
    expect(selectiveCut.report.issues).toEqual([])

    const countColors = (rgba: Uint8Array | Uint8ClampedArray) => {
      let gold = 0
      let blue = 0
      for (let y = 140; y < 410; y++) {
        for (let x = 220; x < 500; x++) {
          const off = (y * 720 + x) * 4
          const r = rgba[off]!
          const g = rgba[off + 1]!
          const b = rgba[off + 2]!
          if (r > 150 && g > 105 && r - b > 65) gold++
          if (b > 125 && b - r > 45) blue++
        }
      }
      return { gold, blue }
    }

    const beforeStats = countColors(uncutFull.rgba)
    const afterStats = countColors(selectiveCut.rgba)
    // 未剖切时金色叶轮被蓝色外壳完全遮挡；选择性剖切 #housing 后，蓝色后半壳与完整的金色内部芯轴同时清晰可见！
    expect(beforeStats.blue).toBeGreaterThan(4000)
    expect(beforeStats.gold).toBe(0)
    expect(afterStats.blue).toBeGreaterThan(1500)
    expect(afterStats.gold).toBeGreaterThan(1200)
  })

  it('薄壁多面 B-Rep 连续推进剖切 20 帧不丢剖面斜线封口', async () => {
    // 构造带未焊接接缝微隙（0.4% 对角线）的薄壁空心壳体 GLB，模拟 Ceros 裁剪 B-Rep 导出特性
    const pos: number[] = []
    const nor: number[] = []
    const idx: number[] = []
    const segs = 28
    const rOut = 0.09
    const rIn = 0.072
    const xLen = 0.22
    const pushQuad = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      d: [number, number, number],
      n: [number, number, number],
    ) => {
      const base = pos.length / 3
      pos.push(...a, ...b, ...c, ...d)
      nor.push(...n, ...n, ...n, ...n)
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
    }
    for (let i = 0; i < segs; i++) {
      // 每隔 7 段故意引入微小未焊接接缝间隙，模拟未跨面缝合的裁剪曲面
      const gap = i % 7 === 0 ? 0.0005 : 0
      const a0 = (i / segs) * Math.PI * 2
      const a1 = ((i + 1) / segs) * Math.PI * 2
      const c0 = Math.cos(a0), s0 = Math.sin(a0)
      const c1 = Math.cos(a1), s1 = Math.sin(a1)
      // 外壁
      pushQuad(
        [-xLen / 2, rOut * c0 + gap, rOut * s0],
        [xLen / 2, rOut * c0 + gap, rOut * s0],
        [xLen / 2, rOut * c1, rOut * s1],
        [-xLen / 2, rOut * c1, rOut * s1],
        [0, c0, s0],
      )
      // 内壁（反向法向）
      pushQuad(
        [-xLen / 2, rIn * c1, rIn * s1],
        [xLen / 2, rIn * c1, rIn * s1],
        [xLen / 2, rIn * c0 + gap, rIn * s0],
        [-xLen / 2, rIn * c0 + gap, rIn * s0],
        [0, -c0, -s0],
      )
      // 左右端盖
      pushQuad(
        [xLen / 2, rIn * c0, rIn * s0],
        [xLen / 2, rOut * c0, rOut * s0],
        [xLen / 2, rOut * c1, rOut * s1],
        [xLen / 2, rIn * c1, rIn * s1],
        [1, 0, 0],
      )
      pushQuad(
        [-xLen / 2, rIn * c1, rIn * s1],
        [-xLen / 2, rOut * c1, rOut * s1],
        [-xLen / 2, rOut * c0, rOut * s0],
        [-xLen / 2, rIn * c0, rIn * s0],
        [-1, 0, 0],
      )
    }
    const posBuf = Buffer.alloc(pos.length * 4)
    const norBuf = Buffer.alloc(nor.length * 4)
    const idxBuf = Buffer.alloc(idx.length * 4)
    pos.forEach((n, i) => posBuf.writeFloatLE(n, i * 4))
    nor.forEach((n, i) => norBuf.writeFloatLE(n, i * 4))
    idx.forEach((n, i) => idxBuf.writeUInt32LE(n, i * 4))
    const bin = pad4(Buffer.concat([posBuf, norBuf, idxBuf]), 0)
    const json = {
      asset: { version: '2.0', generator: 'ceros-test' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: 'unwelded_shell' }],
      materials: [{
        pbrMetallicRoughness: { baseColorFactor: [0.95, 0.34, 0.14, 1], metallicFactor: 0.25, roughnessFactor: 0.35 },
        doubleSided: true,
      }],
      meshes: [{
        name: 'unwelded_shell',
        primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }],
        extras: { ceros: { objectId: 'shell-1', name: 'unwelded_shell', kind: 'brep' } },
      }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: nor.length / 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5125, count: idx.length, type: 'SCALAR' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBuf.length },
        { buffer: 0, byteOffset: posBuf.length, byteLength: norBuf.length },
        { buffer: 0, byteOffset: posBuf.length + norBuf.length, byteLength: idxBuf.length },
      ],
      buffers: [{ byteLength: bin.length }],
    }
    const jsonBuf = pad4(Buffer.from(JSON.stringify(json)), 0x20)
    const header = Buffer.alloc(12)
    header.write('glTF', 0)
    header.writeUInt32LE(2, 4)
    header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8)
    const jh = Buffer.alloc(8)
    jh.writeUInt32LE(jsonBuf.length, 0)
    jh.writeUInt32LE(0x4e4f534a, 4)
    const bh = Buffer.alloc(8)
    bh.writeUInt32LE(bin.length, 0)
    bh.writeUInt32LE(0x004e4942, 4)
    const shellGlbPath = join(tempDir, 'unwelded-shell.glb')
    writeFileSync(shellGlbPath, Buffer.concat([header, jh, jsonBuf, bh, bin]))

    // 以接近掠射视角连续推进 20 帧 -x 剖切面（0.82 -> 0.44），每帧都必须稳定画出深色 45° 剖面斜线封口像素
    const frameHatchCounts: number[] = []
    for (let f = 0; f < 20; f++) {
      const offset = 0.82 - (f / 19) * 0.38
      const out = await renderLayer(
        h(
          'layer',
          { width: '360', height: '270', background: '#f8fafc' },
          h(
            'layer',
            { x: '0', y: '0', width: '360', height: '270', camera: `fov 33, orbit ${286 + f * 1.4} 22, distance 540` },
            h('model', {
              src: shellGlbPath,
              x: '60',
              y: '35',
              width: '240',
              height: '200',
              'clip-plane': `-x ${offset.toFixed(4)}`,
            }),
          ),
        ),
        { baseDir: tempDir, format: 'rgba' },
      )
      expect(out.report.issues).toEqual([])
      let darkHatchPx = 0
      for (let i = 0; i < out.rgba.length; i += 4) {
        const r = out.rgba[i]!
        const g = out.rgba[i + 1]!
        const b = out.rgba[i + 2]!
        // 45° 剖面斜线像素为深炭灰（rgb ≈ 20,27,41），与亮橙外壳与纯白背景明显区分
        if (r < 75 && g < 85 && b < 105 && r + g + b < 245) darkHatchPx++
      }
      frameHatchCounts.push(darkHatchPx)
    }
    const zeroFrames = frameHatchCounts.filter((n) => n < 40).length
    expect(zeroFrames).toBe(0)
  })

  it('自由空间 NURBS 构造曲线高出实体底盘包围盒时完整绘制不被顶边截断', async () => {
    // 构造仅有扁平底盘实体（y ∈ [-0.05, -0.042]）+ 高耸自由空间弓形曲线（最高到 y = +0.085）的 GLB
    const pos: number[] = []
    const nor: number[] = []
    const idx: number[] = []
    const x0 = -0.10, x1 = 0.10, y0 = -0.05, y1 = -0.042, z0 = -0.05, z1 = 0.05
    const addFace = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      d: [number, number, number],
      n: [number, number, number],
    ) => {
      const base = pos.length / 3
      pos.push(...a, ...b, ...c, ...d)
      nor.push(...n, ...n, ...n, ...n)
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
    }
    addFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0])
    addFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0])
    addFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1])
    addFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1])
    addFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0])
    addFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0])

    // 3 道高耸三阶样条弓形曲线（最高拱至 y = +0.085，远高出底盘顶面 y = -0.042）
    const archCurves = [-0.05, 0, 0.05].map((xc, ci) => {
      const pts: number[] = []
      for (let i = 0; i <= 24; i++) {
        const t = i / 24
        const z = z0 + (z1 - z0) * t
        const y = y1 + 0.125 * Math.sin(t * Math.PI)
        pts.push(xc, y, z)
      }
      return { name: `arch_${ci}`, pts }
    })

    const posBuf = Buffer.alloc(pos.length * 4)
    const norBuf = Buffer.alloc(nor.length * 4)
    const idxBuf = Buffer.alloc(idx.length * 4)
    pos.forEach((n, i) => posBuf.writeFloatLE(n, i * 4))
    nor.forEach((n, i) => norBuf.writeFloatLE(n, i * 4))
    idx.forEach((n, i) => idxBuf.writeUInt32LE(n, i * 4))
    const bin = pad4(Buffer.concat([posBuf, norBuf, idxBuf]), 0)
    const json = {
      asset: { version: '2.0', generator: 'ceros-test' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: 'baseplate' }],
      materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.95, 0.96, 0.98, 1], metallicFactor: 0.2, roughnessFactor: 0.4 }, doubleSided: true }],
      meshes: [{
        name: 'baseplate',
        primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }],
        extras: { ceros: { objectId: 'bp-1', name: 'baseplate', kind: 'brep' } },
      }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: nor.length / 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5125, count: idx.length, type: 'SCALAR' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBuf.length },
        { buffer: 0, byteOffset: posBuf.length, byteLength: norBuf.length },
        { buffer: 0, byteOffset: posBuf.length + norBuf.length, byteLength: idxBuf.length },
      ],
      buffers: [{ byteLength: bin.length }],
      extras: {
        ceros: {
          version: 1,
          unitToMeters: 0.001,
          freeCurves: archCurves,
          anchors: [],
        },
      },
    }
    const jsonBuf = pad4(Buffer.from(JSON.stringify(json)), 0x20)
    const header = Buffer.alloc(12)
    header.write('glTF', 0)
    header.writeUInt32LE(2, 4)
    header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8)
    const jh = Buffer.alloc(8)
    jh.writeUInt32LE(jsonBuf.length, 0)
    jh.writeUInt32LE(0x4e4f534a, 4)
    const bh = Buffer.alloc(8)
    bh.writeUInt32LE(bin.length, 0)
    bh.writeUInt32LE(0x004e4942, 4)
    const archGlbPath = join(tempDir, 'flat-plate-tall-arches.glb')
    writeFileSync(archGlbPath, Buffer.concat([header, jh, jsonBuf, bh, bin]))

    const W = 480
    const H = 360
    const out = await renderLayer(
      h(
        'layer',
        { width: String(W), height: String(H), background: '#080B11' },
        h(
          'layer',
          { x: '0', y: '0', width: String(W), height: String(H), camera: 'fov 33, orbit 38 18, distance 620', shading: 'technical', surface: 'blueprint', nurbs: 'all' },
          h('model', { src: archGlbPath, x: '90', y: '70', width: '300', height: '240' }),
        ),
      ),
      { baseDir: tempDir, format: 'rgba' },
    )
    expect(out.report.issues).toEqual([])

    // 找到白色底盘实体顶边（高亮度像素最小 y）
    let plateTopY = H
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const off = (y * W + x) * 4
        const r = out.rgba[off]!
        const g = out.rgba[off + 1]!
        const b = out.rgba[off + 2]!
        if (r > 200 && g > 200 && b > 200) {
          plateTopY = y
          break
        }
      }
      if (plateTopY < H) break
    }
    expect(plateTopY).toBeGreaterThan(80)
    expect(plateTopY).toBeLessThan(H - 60)

    // 在底盘顶边上方至少 25px 处，必须仍能看到完整的青色自由空间弓形曲线像素！
    let archAbovePlate = 0
    for (let y = 0; y < plateTopY - 25; y++) {
      for (let x = 0; x < W; x++) {
        const off = (y * W + x) * 4
        const r = out.rgba[off]!
        const g = out.rgba[off + 1]!
        const b = out.rgba[off + 2]!
        if (b > 110 && b > r + 40) archAbovePlate++
      }
    }
    expect(archAbovePlate).toBeGreaterThan(80)
  })
})
