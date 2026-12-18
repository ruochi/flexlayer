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

describe('Ceros NURBS 工程图渲染与 3D↔2D 同坐标系标注', () => {
  let tempDir = ''
  let glbPath = ''

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'flexlayer-nurbs-'))
    glbPath = join(tempDir, 'nozzle.glb')
    writeFileSync(glbPath, buildMockCerosNurbsGlb())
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
})
