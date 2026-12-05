import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GlobalFonts } from '@napi-rs/canvas'
import { DEFAULT_FONT, REGISTERED_FONTS } from './font-catalog.js'
import { loadFontCoverage } from './font-cmap.js'
import { extractCollectionFace } from './ttc.js'
import { extractZipEntry } from './zip-entry.js'

export const DEFAULT_FONT_FAMILY = DEFAULT_FONT.family
const DEFAULT_FONT_URL = DEFAULT_FONT.faces[0]!.url
const DEFAULT_FONT_FILE = DEFAULT_FONT.faces[0]!.file

const registered = new Set<string>()
const fontFiles = new Map<string, string>()
let freshFontLoads = 0

/** 真正读过或下载过的字体次数。已经记住的名字不会再加。 */
export function freshFontLoadsCount(): number {
  return freshFontLoads
}

let cacheDirOverride: string | undefined

export function setFontsCacheDir(dir: string | undefined): void {
  cacheDirOverride = dir
}

export function getFontsCacheDir(): string {
  return cacheDirOverride ?? join(homedir(), '.cache', 'flexlayer', 'fonts')
}

/** 缺文件时在子进程里下载，调用方不用 await。同一地址落到缓存后不再下。 */
function downloadSync(url: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true })
  let buf: Buffer
  try {
    buf = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const res = await fetch(${JSON.stringify(url)}); if (!res.ok) { process.stderr.write(String(res.status)); process.exit(2) } process.stdout.write(new Uint8Array(await res.arrayBuffer()))`,
      ],
      { encoding: 'buffer', maxBuffer: 80 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (err) {
    const failure = err as { stderr?: Buffer }
    const status = failure.stderr?.toString().trim()
    throw new Error(`字体下载失败 ${url}: ${status || '网络错误'}`)
  }
  writeFileSync(dest, buf)
}

/** 没写字体时的那一款，以及它的别名，例如「黑体」。 */
export function isDefaultFontName(family: string): boolean {
  const key = family.trim().toLowerCase()
  if (!key) return false
  if (key === DEFAULT_FONT_FAMILY.toLowerCase()) return true
  return DEFAULT_FONT.aliases.some((alias) => alias.trim().toLowerCase() === key)
}

export function ensureDefaultFontSync(): string {
  const dest = join(getFontsCacheDir(), DEFAULT_FONT_FILE)
  if (registered.has(DEFAULT_FONT_FAMILY)) return dest
  if (!existsSync(dest)) downloadSync(DEFAULT_FONT_URL, dest)
  registerFontPath(DEFAULT_FONT_FAMILY, dest)
  return dest
}

export async function ensureDefaultFont(): Promise<string> {
  return ensureDefaultFontSync()
}

export function registerFontPath(family: string, filePath: string): void {
  if (registered.has(family)) return
  fontFiles.set(family, filePath)
  const key = GlobalFonts.registerFromPath(filePath, family)
  if (!key) throw new Error(`字体注册失败: ${filePath}`)
  registered.add(family)
  freshFontLoads += 1
}

/** 这个 family 名对应的字体文件。排版量过字之后才有。 */
export function registeredFontFiles(): Array<{ family: string; path: string }> {
  return [...fontFiles.entries()].map(([family, path]) => ({ family, path }))
}

/**
 * 绘制要用的文件。目录字体按最近的一档，默认黑体用可变文件。
 * 返回的 family 是画布上注册的名字。
 */
export function fontFileFor(family: string, weight = 400): { family: string; path: string } {
  const requested = family.trim() || DEFAULT_FONT_FAMILY
  const resolved = isDefaultFontName(requested) ? DEFAULT_FONT_FAMILY : requested
  const builtin = builtinFont(resolved)
  if (builtin) {
    const face = nearestFace(builtin, weight)
    ensureFaceSync(face)
    const path = fontFiles.get(face.registeredAs) ?? materializeFace(face)
    fontFiles.set(face.registeredAs, path)
    fontFiles.set(requested, path)
    return { family: face.registeredAs, path }
  }
  const known = fontFiles.get(resolved)
  if (known) return { family: resolved, path: known }
  const path = ensureDefaultFontSync()
  return { family: DEFAULT_FONT_FAMILY, path }
}

/** `字体.ttc#2` 的 `#2` 是从 0 开始的字形序号，不是文件名。 */
function splitFaceIndex(src: string): { href: string; index: number | null } {
  const match = /#(\d+)$/.exec(src)
  if (!match || match.index == null) return { href: src, index: null }
  return { href: src.slice(0, match.index).trim(), index: Number(match[1]) }
}

function resolveFontFileSync(src: string, baseDir: string): string {
  if (/^https?:\/\//i.test(src)) {
    const hash = createHash('sha256').update(src).digest('hex').slice(0, 16)
    const ext = src.match(/\.(ttf|otf|woff2?|ttc|otc)(\?|$)/i)?.[1] ?? 'ttf'
    const dest = join(getFontsCacheDir(), `${hash}.${ext}`)
    if (!existsSync(dest)) downloadSync(src, dest)
    return dest
  }
  const local = isAbsolute(src) ? src : resolve(baseDir, src)
  if (!existsSync(local)) throw new Error(`字体文件不存在: ${local}`)
  return local
}

function materializeCollectionFace(file: string, index: number): string {
  const data = readFileSync(file)
  if (data.length < 4 || data.toString('ascii', 0, 4) !== 'ttcf') {
    if (index === 0) return file
    throw new Error(`这不是字体集合，不能写 #${index}: ${file}`)
  }
  const st = statSync(file)
  const key = createHash('sha256')
    .update(file)
    .update('\0')
    .update(String(st.size))
    .update('\0')
    .update(String(st.mtimeMs))
    .update('\0')
    .update(String(index))
    .digest('hex')
    .slice(0, 16)
  const dest = join(getFontsCacheDir(), `${key}.ttf`)
  if (existsSync(dest)) return dest
  let face: Buffer
  try {
    face = extractCollectionFace(data, index)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`${message}: ${file}`)
  }
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, face)
    renameSync(tmp, dest)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件可能还没写出来。
    }
    throw err
  }
  return dest
}

export function resolveFontSrcSync(src: string, baseDir: string): string {
  const trimmed = src.trim()
  const { href, index } = splitFaceIndex(trimmed)
  if (!href) throw new Error(`字体文件不存在: ${trimmed}`)
  const file = resolveFontFileSync(href, baseDir)
  if (index == null) return file
  return materializeCollectionFace(file, index)
}

export async function resolveFontSrc(src: string, baseDir: string): Promise<string> {
  return resolveFontSrcSync(src, baseDir)
}

export function registerFontsFromDocumentSync(fontNodes: Array<{ family: string; src: string }>, baseDir: string): void {
  ensureDefaultFontSync()
  for (const f of fontNodes) {
    registerFontPath(f.family, resolveFontSrcSync(f.src, baseDir))
  }
}

export async function registerFontsFromDocument(
  fontNodes: Array<{ family: string; src: string }>,
  baseDir: string,
): Promise<void> {
  registerFontsFromDocumentSync(fontNodes, baseDir)
}

type FontFace = { file: string; weight: number; url: string; registeredAs: string; entry?: string }

type BuiltinFont = { cssFamily: string; faces: FontFace[] }

const BUILTIN_FONTS: BuiltinFont[] = REGISTERED_FONTS.map((font) => ({
  cssFamily: font.family,
  faces: font.faces,
}))

const FONT_ALIASES: Record<string, BuiltinFont> = {}
for (const font of REGISTERED_FONTS) {
  const builtin = BUILTIN_FONTS.find((item) => item.cssFamily === font.family)!
  FONT_ALIASES[font.family.toLowerCase()] = builtin
  for (const alias of font.aliases) FONT_ALIASES[alias.trim().toLowerCase()] = builtin
}

export function builtinFont(family: string): BuiltinFont | undefined {
  return FONT_ALIASES[family.trim().toLowerCase()]
}

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
])

/** font-family 里第一个具体的字体名。通用族和 inherit 返回 null。 */
export function primaryFontFamily(raw: string | undefined): string | null {
  if (!raw) return null
  const first = raw.split(',')[0]?.trim() ?? ''
  const name = first.replace(/^['"]|['"]$/g, '').trim()
  if (!name || GENERIC_FAMILIES.has(name.toLowerCase())) return null
  return name
}

/** 这个名字现在能不能拿来量尺寸。没注册时画布会悄悄换成备用字体。 */
export function fontReady(family: string): boolean {
  const name = family.trim()
  if (!name) return true
  if (isDefaultFontName(name)) return registered.has(DEFAULT_FONT_FAMILY) || GlobalFonts.has(DEFAULT_FONT_FAMILY)
  const builtin = builtinFont(name)
  if (builtin) return registered.has(builtin.cssFamily) || GlobalFonts.has(builtin.cssFamily)
  return GlobalFonts.has(name)
}

function isVariableFamily(family: string): boolean {
  return isDefaultFontName(family)
}

function nearestFace(font: BuiltinFont, weight: number): FontFace {
  return font.faces.reduce((best, face) => (Math.abs(face.weight - weight) < Math.abs(best.weight - weight) ? face : best))
}

/** 可变的默认黑体保留字重。目录里的静态字体按最近的一档，只有一档就用那一档。 */
export function effectiveFontWeight(family: string, weight: number): number {
  if (isVariableFamily(family)) return weight
  const builtin = builtinFont(family)
  if (builtin) return nearestFace(builtin, weight).weight
  return 400
}

/**
 * 画布的 font 简写只认 100–900 的整百。
 * 450 会被当成字号，测量宽高跟着变成十几倍，排版就散了。
 * 精确字重另写在 wght 轴上。
 */
function canvasFontWeight(weight: number): number {
  const snapped = Math.round(weight / 100) * 100
  return Math.min(900, Math.max(100, snapped))
}

export function buildFontString(family: string, weight: number, sizePx: number, fontStyle?: 'normal' | 'italic'): string {
  const slant = fontStyle === 'italic' ? 'italic ' : ''
  const builtin = builtinFont(family)
  if (builtin) {
    const face = nearestFace(builtin, weight)
    return `${slant}400 ${sizePx}px ${face.registeredAs}, ${DEFAULT_FONT_FAMILY}, sans-serif`
  }
  const w = canvasFontWeight(effectiveFontWeight(family, weight))
  return `${slant}${w} ${sizePx}px ${family}, ${DEFAULT_FONT_FAMILY}, sans-serif`
}

const WGHT_TAG = 0x77676874
const axisCache = new Map<string, { min: number; max: number } | null>()

/** 可变字体的 wght 轴。静态字体返回 null。字体还没注册时不缓存，避免第一次测量锁死。 */
function wghtAxis(family: string): { min: number; max: number } | null {
  const key = family.trim()
  if (axisCache.has(key)) return axisCache.get(key) ?? null
  if (!GlobalFonts.has(key)) return null
  let axis: { min: number; max: number } | null = null
  try {
    if (GlobalFonts.hasVariations(key, 400, 5, 0)) {
      const found = GlobalFonts.getVariationAxes(key, 400, 5, 0).find((item) => item.tag === WGHT_TAG)
      if (found) axis = { min: found.min, max: found.max }
    }
  } catch {
    axis = null
  }
  axisCache.set(key, axis)
  return axis
}

/**
 * 只写 `ctx.font` 的数字字重时，可变字体会被收成常规和粗体两档。
 * 这里把字重写进 wght 轴，测量和绘制共用。
 */
export function applyCanvasFont(
  ctx: { font: string; fontVariationSettings: string },
  family: string,
  weight: number,
  sizePx: number,
  fontStyle?: 'normal' | 'italic',
): void {
  const resolved = isDefaultFontName(family) ? DEFAULT_FONT_FAMILY : family
  ctx.font = buildFontString(resolved, weight, sizePx, fontStyle)
  const axis = wghtAxis(resolved)
  if (!axis) {
    ctx.fontVariationSettings = 'normal'
    return
  }
  const value = Math.min(axis.max, Math.max(axis.min, weight))
  ctx.fontVariationSettings = `'wght' ${value}`
}

function materializeFace(face: FontFace): string {
  const dest = join(getFontsCacheDir(), face.file)
  if (existsSync(dest)) return dest
  mkdirSync(dirname(dest), { recursive: true })
  if (!face.entry) {
    downloadSync(face.url, dest)
    return dest
  }
  const zipPath = join(getFontsCacheDir(), `${createHash('sha256').update(face.url).digest('hex').slice(0, 16)}.zip`)
  if (!existsSync(zipPath)) downloadSync(face.url, zipPath)
  const bytes = extractZipEntry(readFileSync(zipPath), face.entry)
  const tmp = `${dest}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, bytes)
    renameSync(tmp, dest)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件可能还没写出来。
    }
    throw err
  }
  return dest
}

function ensureFaceSync(face: FontFace): void {
  if (registered.has(face.registeredAs)) return
  registerFontPath(face.registeredAs, materializeFace(face))
}

/** 按字体名准备目录里的字体。已经记住的名字直接跳过。 */
export function ensureBuiltinFontsSync(families: Iterable<string>): void {
  const seen = new Set<string>()
  for (const family of families) {
    if (isDefaultFontName(family)) {
      ensureDefaultFontSync()
      continue
    }
    const font = builtinFont(family)
    if (!font || seen.has(font.cssFamily) || registered.has(font.cssFamily)) continue
    seen.add(font.cssFamily)
    for (const face of font.faces) ensureFaceSync(face)
    registered.add(font.cssFamily)
  }
}

export async function ensureBuiltinFonts(families: Iterable<string>): Promise<void> {
  ensureBuiltinFontsSync(families)
}

export type OutlineFont = {
  /** 调用方认识的名字，如 ChillKai */
  family: string
  /** 写进 SVG 的字体名。粗楷是 KaiBold 这种已经注册的文件名 */
  canvasFamily: string
  /** 轮廓实际对应的字重 */
  weight: number
  /** 这一档不在默认实例上，取轮廓时要写 wght 轴 */
  variation: boolean
}

type WghtAxis = { min: number; max: number; def: number }

function variationWeight(family: string): WghtAxis | null {
  try {
    if (!GlobalFonts.hasVariations(family, 400, 5, 0)) return null
    const found = GlobalFonts.getVariationAxes(family, 400, 5, 0).find((item) => item.tag === WGHT_TAG)
    return found ? { min: found.min, max: found.max, def: found.def } : null
  } catch {
    return null
  }
}

/** 没写字重用默认实例。写出了轴外的值就夹到两端，和绘制一样。 */
function clampAxis(axis: WghtAxis, weight: number | undefined): number {
  const requested = weight ?? axis.def
  return Math.min(axis.max, Math.max(axis.min, requested))
}

function variableFace(family: string, canvasFamily: string, axis: WghtAxis, weight: number | undefined): OutlineFont {
  const clamped = clampAxis(axis, weight)
  return { family, canvasFamily, weight: clamped, variation: clamped !== axis.def }
}

/**
 * 轮廓用哪一个字体文件。
 * 目录里的静态字体按最近的一档。可变字体按 wght 轴，超出轴的两端会夹住。
 */
export function resolveOutlineFont(family: string | undefined, weight: number | undefined): OutlineFont {
  ensureDefaultFontSync()
  const requested = family?.trim() || DEFAULT_FONT_FAMILY
  if (isDefaultFontName(requested)) {
    const axis = variationWeight(DEFAULT_FONT_FAMILY)
    if (axis) return variableFace(DEFAULT_FONT_FAMILY, DEFAULT_FONT_FAMILY, axis, weight)
    return { family: DEFAULT_FONT_FAMILY, canvasFamily: DEFAULT_FONT_FAMILY, weight: 300, variation: false }
  }
  const builtin = builtinFont(requested)
  if (builtin) {
    ensureBuiltinFontsSync([requested])
    const face = nearestFace(builtin, weight ?? 400)
    return { family: builtin.cssFamily, canvasFamily: face.registeredAs, weight: face.weight, variation: false }
  }
  const name = requested
  if (!GlobalFonts.has(name)) {
    throw new Error(`字体未注册: ${requested}。可用字体见 resources.fonts，默认字体是 ${DEFAULT_FONT_FAMILY}`)
  }
  const axis = variationWeight(name)
  if (axis) return variableFace(name, name, axis, weight)
  return { family: name, canvasFamily: name, weight: effectiveFontWeight(name, weight ?? 400), variation: false }
}

/**
 * 准备默认字体，再按名字准备目录里的字体。
 * 下载失败或名字不在目录里会抛出。测量和绘制要在这之后。
 */
export async function initFonts(families?: Iterable<string>): Promise<void> {
  ensureDefaultFontSync()
  if (!families) return
  const names = [...families].map((family) => family.trim()).filter((family) => family.length > 0)
  const missing = names.filter((family) => !isDefaultFontName(family) && !builtinFont(family))
  if (missing.length > 0) {
    throw new Error(`字体未登记: ${missing.join('、')}。可用字体见 resources.fonts，默认字体是 ${DEFAULT_FONT_FAMILY}`)
  }
  ensureBuiltinFontsSync(names)
}

/** 测量用：若默认字体未注册则尝试读缓存路径（测试可预先放入字体） */
export async function initFontsForMeasure(options?: { fontsCacheDir?: string }): Promise<boolean> {
  if (options?.fontsCacheDir) setFontsCacheDir(options.fontsCacheDir)
  if (registered.has(DEFAULT_FONT_FAMILY)) return true
  try {
    ensureDefaultFontSync()
    return true
  } catch {
    return false
  }
}

/** 字体链（请求字体 + 默认回退字体）是否包含该码位字形；无法确定时返回 null。 */
export function fontCoversCodePoint(family: string, weight: number, codePoint: number): boolean | null {
  const trimmed = family.trim()
  let primaryPath: string | undefined
  if (!trimmed || isDefaultFontName(trimmed)) {
    primaryPath = fontFiles.get(DEFAULT_FONT_FAMILY)
  } else {
    const builtin = builtinFont(trimmed)
    if (builtin) {
      primaryPath = fontFiles.get(nearestFace(builtin, weight).registeredAs)
    } else {
      primaryPath = fontFiles.get(trimmed)
    }
  }
  if (!primaryPath) return null
  const primaryCov = loadFontCoverage(primaryPath)
  if (!primaryCov) return null
  if (primaryCov.has(codePoint)) return true

  const defaultPath = fontFiles.get(DEFAULT_FONT_FAMILY)
  if (!defaultPath || defaultPath === primaryPath) return false
  const defaultCov = loadFontCoverage(defaultPath)
  if (!defaultCov) return null
  return defaultCov.has(codePoint)
}

export function packageDir(): string {
  return dirname(fileURLToPath(import.meta.url))
}
