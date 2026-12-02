/** @jsxImportSource flexlayer */
import * as THREE from 'three'

/**
 * 纯标准 Three.js 几何体拼装的产品桌面测试场景（零 <light> 专用灯光、零贴图、零手工倒角几何体）。
 *
 * 用于验证 AI 仅使用 BoxGeometry / CylinderGeometry / SphereGeometry / TorusGeometry / LatheGeometry
 * 及部分缺失法线的原始非索引网格（deleteAttribute('normal')）建模时，flexlayer-render P0–P3 管线的直出表现：
 *   - P0：单张预烘焙 BakedGround 地面柔影 + 溢色 + 多核 LUT 编码
 *   - P1：无显式法线网格的 42° 内角加权折痕焊接法线 + 光面/清漆硬塑料自动微倒角 + Group 子件独立归属
 *   - P2：大平面虚拟顶置柔光箱视差扫光 + 64×64 阳极氧化微晶 + 掠射双瓣金属光泽 + 锐利清漆高光
 *   - P3：多核屏幕空间跨部件接触暗缝（旋钮底座、键帽井、镜头卡口、杯底）+ 窄高光微晕
 */

const std = (color: string, roughness: number, metalness = 0) =>
  new THREE.MeshStandardMaterial({ color, roughness, metalness })

const coat = (color: string, roughness: number, clearcoat = 0.85, clearcoatRoughness = 0.06, metalness = 0) =>
  new THREE.MeshPhysicalMaterial({ color, roughness, metalness, clearcoat, clearcoatRoughness })

/** 模拟 AI 生成的原始无索引三角汤（无显式顶点法线），直接检验 P1 computeAutoNormals。 */
function stripNormals(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const raw = geo.index ? geo.toNonIndexed() : geo.clone()
  raw.deleteAttribute('normal')
  return raw
}

function addMesh(
  parent: THREE.Object3D,
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
  rx = 0,
  ry = 0,
  rz = 0,
) {
  const m = new THREE.Mesh(geo, mat)
  m.position.set(x, y, z)
  if (rx || ry || rz) m.rotation.set(rx, ry, rz)
  parent.add(m)
  return m
}

// 1. 中央主件：桌面合成器 / 音频控制器（纯 Box + Cylinder 拼装）
const synthController = (() => {
  const g = new THREE.Group()
  const footH = 0.045
  const bodyH = 0.30
  const bodyW = 3.36
  const bodyD = 1.88
  const topY = footH + bodyH

  const alumSilver = std('#cfd4dc', 0.27, 0.92)
  const alumDark = std('#363a42', 0.30, 0.86)
  const brass = std('#dfc394', 0.22, 0.94)
  const rubber = std('#1d1f23', 0.88, 0.0)
  const wellMat = std('#121418', 0.82, 0.0)
  const keyLight = coat('#e9e6df', 0.22, 0.65, 0.08)
  const keyCharcoal = coat('#2a2d34', 0.28, 0.45, 0.12)
  const keyCoral = coat('#e35b35', 0.16, 0.9, 0.05)
  const screenGlass = coat('#0a0d12', 0.08, 1.0, 0.03)

  // 四角硅胶脚垫（让铝机身底部自然悬出接触暗缝）
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      addMesh(
        g,
        new THREE.CylinderGeometry(0.14, 0.14, footH, 24),
        rubber,
        sx * (bodyW / 2 - 0.26),
        footH / 2,
        sz * (bodyD / 2 - 0.24),
      )
    }
  }

  // 一体阳极氧化铝主壳体（纯直角 BoxGeometry，故意删掉法线验证 90° 硬棱保持与自动微倒角）
  addMesh(
    g,
    stripNormals(new THREE.BoxGeometry(bodyW, bodyH, bodyD)),
    alumSilver,
    0,
    footH + bodyH / 2,
    0,
  )

  // 左上 OLED 显示窗凹框 + 清漆黑晶面板 + 发光电平柱
  const scrX = -0.78
  const scrZ = -0.44
  addMesh(g, new THREE.BoxGeometry(1.38, 0.04, 0.66), wellMat, scrX, topY - 0.005, scrZ)
  addMesh(g, new THREE.BoxGeometry(1.32, 0.045, 0.60), screenGlass, scrX, topY + 0.006, scrZ)

  const meterColors = ['#47d7ac', '#47d7ac', '#58b8ff', '#ffbe55', '#ff6b4a']
  meterColors.forEach((col, i) => {
    const len = 0.16 + ((i * 3 + 2) % 5) * 0.07
    const barMat = new THREE.MeshStandardMaterial({
      color: col,
      emissive: col,
      emissiveIntensity: 0.75,
      roughness: 0.3,
    })
    addMesh(
      g,
      new THREE.BoxGeometry(0.11, 0.016, len),
      barMat,
      scrX - 0.44 + i * 0.18,
      topY + 0.031,
      scrZ + 0.16 - len / 2,
    )
  })
  // 屏幕右侧小状态圆环
  addMesh(
    g,
    new THREE.TorusGeometry(0.11, 0.022, 16, 32),
    new THREE.MeshStandardMaterial({ color: '#ff8243', emissive: '#ff6a2b', emissiveIntensity: 0.7, roughness: 0.3 }),
    scrX + 0.44,
    topY + 0.03,
    scrZ,
    Math.PI / 2,
    0,
    0,
  )

  // 右上四枚旋转编码器（其中前两枚删掉法线，测试无索引 32 边形圆柱平滑焊接 + 顶盖硬棱倒角）
  const knobSpecs: Array<[number, THREE.Material, boolean]> = [
    [0.24, alumSilver, true],
    [0.62, alumDark, true],
    [1.00, brass, false],
    [1.38, keyCoral, false],
  ]
  for (const [kx, kMat, rawNoNormals] of knobSpecs) {
    addMesh(g, new THREE.CylinderGeometry(0.175, 0.185, 0.03, 28), wellMat, kx, topY + 0.012, scrZ)
    const capGeo = new THREE.CylinderGeometry(0.155, 0.162, 0.24, 32)
    addMesh(g, rawNoNormals ? stripNormals(capGeo) : capGeo, kMat, kx, topY + 0.135, scrZ)
    // 旋钮顶部刻度线
    addMesh(g, new THREE.BoxGeometry(0.026, 0.018, 0.10), coat('#f7f7f5', 0.25, 0.6), kx, topY + 0.26, scrZ + 0.04)
  }

  // 下半部键盘暗井 + 双排 14 颗高光机械键帽（壁厚充足，触发 P1 清漆塑料微倒角 + P3 键井暗缝）
  const kbZ = 0.38
  addMesh(g, new THREE.BoxGeometry(3.02, 0.05, 0.82), wellMat, 0, topY - 0.01, kbZ)
  const cols = 7
  const pitchX = 0.415
  const startX = -((cols - 1) * pitchX) / 2
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < cols; c++) {
      const isAccent = r === 1 && c === 6
      const isDark = r === 0 && (c === 1 || c === 3 || c === 5)
      const mat = isAccent ? keyCoral : isDark ? keyCharcoal : keyLight
      addMesh(
        g,
        new THREE.BoxGeometry(0.355, 0.12, 0.33),
        mat,
        startX + c * pitchX,
        topY + 0.048,
        kbZ + (r - 0.5) * 0.38,
      )
    }
  }

  // 右侧壁金属音频接口护圈与 USB-C 凹口（测试侧壁跨网格接触暗缝）
  for (const jz of [-0.42, 0.06]) {
    addMesh(
      g,
      new THREE.CylinderGeometry(0.075, 0.075, 0.05, 24),
      alumDark,
      bodyW / 2 + 0.018,
      footH + bodyH * 0.52,
      jz,
      0,
      0,
      Math.PI / 2,
    )
    addMesh(
      g,
      new THREE.CylinderGeometry(0.042, 0.042, 0.055, 20),
      wellMat,
      bodyW / 2 + 0.022,
      footH + bodyH * 0.52,
      jz,
      0,
      0,
      Math.PI / 2,
    )
  }
  addMesh(
    g,
    new THREE.BoxGeometry(0.04, 0.048, 0.14),
    wellMat,
    bodyW / 2 + 0.005,
    footH + bodyH * 0.52,
    0.48,
  )

  g.rotation.y = -0.16
  return g
})()

// 2. 左侧副件：旁轴微单相机（纯 Box 机身 + Cylinder 镜头组 + 玻璃前组镜片）
const rangefinderCamera = (() => {
  const g = new THREE.Group()
  const bodyW = 1.92
  const lowerH = 0.84
  const topH = 0.27
  const bodyD = 0.68
  const baseLift = 0.02

  const gripBlack = std('#202227', 0.78, 0.04)
  const topPlateAlum = std('#d4d8df', 0.25, 0.94)
  const barrelBlack = std('#1d2026', 0.29, 0.88)
  const chromeRing = std('#dfe3ea', 0.19, 0.96)
  const brass = std('#e2c48f', 0.20, 0.95)
  const redBadge = coat('#d93829', 0.15, 0.9, 0.04)
  const lensGlass = new THREE.MeshPhysicalMaterial({
    color: '#d9f2ff',
    roughness: 0.025,
    metalness: 0,
    transmission: 0.92,
    ior: 1.56,
    thickness: 0.6,
    clearcoat: 1,
    clearcoatRoughness: 0.02,
  })

  // 底板薄金属层 + 哑光蒙皮中框 + 无显式法线 CNC 银色顶盖
  addMesh(g, new THREE.BoxGeometry(bodyW, 0.06, bodyD), topPlateAlum, 0, baseLift + 0.03, 0)
  addMesh(g, new THREE.BoxGeometry(bodyW - 0.02, lowerH, bodyD - 0.02), gripBlack, 0, baseLift + 0.06 + lowerH / 2, 0)
  addMesh(
    g,
    stripNormals(new THREE.BoxGeometry(bodyW, topH, bodyD)),
    topPlateAlum,
    0,
    baseLift + 0.06 + lowerH + topH / 2,
    0,
  )

  // 取景器窗 + 红标圆点 + 顶盖快门拨盘与黄铜快门钮
  const topSurface = baseLift + 0.06 + lowerH + topH
  addMesh(g, new THREE.BoxGeometry(0.36, 0.13, 0.05), chromeRing, -0.56, topSurface - 0.13, bodyD / 2 + 0.015)
  addMesh(g, new THREE.BoxGeometry(0.30, 0.09, 0.055), lensGlass, -0.56, topSurface - 0.13, bodyD / 2 + 0.02)
  addMesh(
    g,
    new THREE.CylinderGeometry(0.085, 0.085, 0.03, 24),
    redBadge,
    -0.52,
    baseLift + 0.06 + lowerH * 0.66,
    bodyD / 2 + 0.008,
    Math.PI / 2,
    0,
    0,
  )

  addMesh(g, new THREE.CylinderGeometry(0.20, 0.20, 0.11, 28), topPlateAlum, 0.34, topSurface + 0.055, -0.02)
  addMesh(g, new THREE.CylinderGeometry(0.15, 0.15, 0.09, 28), barrelBlack, 0.72, topSurface + 0.045, 0.04)
  addMesh(g, new THREE.CylinderGeometry(0.075, 0.075, 0.14, 24), brass, 0.72, topSurface + 0.09, 0.04)

  // 多阶定焦镜头桶（沿 +Z 朝前伸出）
  const lz = bodyD / 2
  const ly = baseLift + 0.06 + lowerH * 0.50
  const lx = 0.08
  addMesh(g, stripNormals(new THREE.CylinderGeometry(0.50, 0.52, 0.12, 36)), chromeRing, lx, ly, lz + 0.06, Math.PI / 2, 0, 0)
  addMesh(g, new THREE.CylinderGeometry(0.46, 0.48, 0.28, 36), barrelBlack, lx, ly, lz + 0.26, Math.PI / 2, 0, 0)
  addMesh(g, new THREE.TorusGeometry(0.465, 0.022, 14, 40), chromeRing, lx, ly, lz + 0.32)
  addMesh(g, new THREE.CylinderGeometry(0.43, 0.45, 0.24, 36), barrelBlack, lx, ly, lz + 0.52, Math.PI / 2, 0, 0)
  addMesh(g, new THREE.CylinderGeometry(0.37, 0.42, 0.06, 36), std('#101216', 0.7, 0.2), lx, ly, lz + 0.63, Math.PI / 2, 0, 0)
  // 前组凸透镜球冠
  const frontLens = new THREE.SphereGeometry(0.36, 32, 20, 0, Math.PI * 2, 0, Math.PI * 0.38)
  addMesh(g, frontLens, lensGlass, lx, ly, lz + 0.44, Math.PI / 2, 0, 0)

  g.rotation.y = 0.42
  return g
})()

// 3. 右前副件：白釉浓缩咖啡杯 + 胡桃木杯垫 + 薄荷绿清漆耳机盒
const espressoCup = (() => {
  const g = new THREE.Group()
  const coasterH = 0.08
  addMesh(g, new THREE.CylinderGeometry(0.68, 0.70, coasterH, 36), coat('#8b5e3c', 0.48, 0.22, 0.25), 0, coasterH / 2, 0)

  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.0, coasterH),
    new THREE.Vector2(0.34, coasterH),
    new THREE.Vector2(0.42, coasterH + 0.08),
    new THREE.Vector2(0.48, coasterH + 0.42),
    new THREE.Vector2(0.50, coasterH + 0.84),
    new THREE.Vector2(0.45, coasterH + 0.88),
    new THREE.Vector2(0.43, coasterH + 0.82),
    new THREE.Vector2(0.40, coasterH + 0.24),
    new THREE.Vector2(0.0, coasterH + 0.22),
  ]
  const glaze = coat('#f5f1e8', 0.12, 1.0, 0.04)
  addMesh(g, new THREE.LatheGeometry(profile, 48), glaze, 0, 0, 0)

  // C 形圆环杯把 + 浓缩咖啡液面
  const handle = new THREE.TorusGeometry(0.22, 0.055, 18, 32, Math.PI * 1.18)
  addMesh(g, handle, glaze, 0.47, coasterH + 0.50, 0, 0, 0, -Math.PI * 0.58)
  addMesh(
    g,
    new THREE.CylinderGeometry(0.435, 0.435, 0.02, 32),
    coat('#24150e', 0.06, 1.0, 0.02),
    0,
    coasterH + 0.68,
    0,
  )
  g.rotation.y = -0.52
  return g
})()

const earbudCase = (() => {
  const g = new THREE.Group()
  const shell = coat('#dce5df', 0.17, 0.92, 0.05)
  const seam = std('#6d7671', 0.65, 0.1)
  // 下仓 + 分模暗缝 + 上盖（纯 BoxGeometry 直角拼装，检验清漆电介质自动微倒角与盖缝接触阴影）
  addMesh(g, new THREE.BoxGeometry(0.96, 0.26, 0.68), shell, 0, 0.13, 0)
  addMesh(g, new THREE.BoxGeometry(0.94, 0.02, 0.66), seam, 0, 0.27, 0)
  addMesh(g, new THREE.BoxGeometry(0.96, 0.18, 0.68), shell, 0, 0.37, 0)
  addMesh(
    g,
    new THREE.SphereGeometry(0.022, 14, 10),
    new THREE.MeshStandardMaterial({ color: '#5be38c', emissive: '#3ad474', emissiveIntensity: 0.9, roughness: 0.25 }),
    0,
    0.16,
    0.345,
  )
  g.rotation.y = -0.38
  return g
})()

const GROUND_Y = 672
const UNIT = 154

export default (
  <layer width="1280" height="900" background="#f4f0e8" color="#1f1c18" min-font="print" noise="0.01">
    <rect x="0" y="0" width="1280" height="900" fill="linear-gradient(180deg, #f7f4ed 0%, #eae2d6 100%)" />
    {/* 注意：此处不放任何 <light> 标签，完全使用渲染器默认影棚环境与 P0–P3 管线直出 */}
    <layer width="1280" height="900" camera="fov 26, orbit -17 22, distance 1880, at 640 560 0">
      <ground y={GROUND_Y} rotateX="90" fill="#ebe3d7" shadow-blur="44" shadow-opacity="0.92" />
      <model object={synthController} unit={UNIT} x="685" y={GROUND_Y} z="-95" />
      <model object={rangefinderCamera} unit={UNIT} x="222" y={GROUND_Y} z="95" />
      <model object={espressoCup} unit={UNIT} x="1065" y={GROUND_Y} z="15" />
      <model object={earbudCase} unit={UNIT} x="840" y={GROUND_Y} z="210" />
    </layer>
    <layer x="64" y="46">
      <p style="font-family:Inter; font-size:12px; font-weight:700; letter-spacing:3.2px; color:#b85d38">
        ZERO CUSTOM LIGHTS · PLAIN THREE.JS PRIMITIVES
      </p>
    </layer>
    <layer x="62" y="72">
      <h1 style="font-size:40px; font-weight:700; letter-spacing:-0.8px; color:#1f1c18">
        原生几何体直出影棚质感测试
      </h1>
    </layer>
    <layer x="64" y="124">
      <p style="font-size:15px; color:#665e54">
        仅使用 Box / Cylinder / Sphere / Torus / Lathe 拼装 · 无手工倒角 · 无贴图 · 无外部打光
      </p>
    </layer>
  </layer>
)
