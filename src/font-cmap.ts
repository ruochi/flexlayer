import { readFileSync } from 'node:fs'

export type FontCoverage = {
  has(codePoint: number): boolean
}

const coverageCache = new Map<string, FontCoverage | null>()

type Format12Group = { start: number; end: number }

type Format4Table = {
  endCodes: Uint16Array
  startCodes: Uint16Array
  idDeltas: Int16Array
  idRangeOffsets: Uint16Array
  idRangeBaseOffset: number
  buf: Buffer
}

function parseFormat12(buf: Buffer, offset: number): FontCoverage | null {
  if (offset + 16 > buf.length) return null
  const numGroups = buf.readUInt32BE(offset + 12)
  const endBytes = offset + 16 + numGroups * 12
  if (endBytes > buf.length) return null
  const groups: Format12Group[] = []
  for (let i = 0; i < numGroups; i++) {
    const pos = offset + 16 + i * 12
    const start = buf.readUInt32BE(pos)
    const end = buf.readUInt32BE(pos + 4)
    if (start <= end) groups.push({ start, end })
  }
  groups.sort((a, b) => a.start - b.start)
  return {
    has(cp: number): boolean {
      let lo = 0
      let hi = groups.length - 1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const g = groups[mid]!
        if (cp < g.start) hi = mid - 1
        else if (cp > g.end) lo = mid + 1
        else return true
      }
      return false
    },
  }
}

function parseFormat4(buf: Buffer, offset: number): FontCoverage | null {
  if (offset + 14 > buf.length) return null
  const segCountX2 = buf.readUInt16BE(offset + 6)
  const segCount = segCountX2 >>> 1
  if (segCount === 0) return null
  const endCodeBase = offset + 14
  const startCodeBase = endCodeBase + segCountX2 + 2
  const idDeltaBase = startCodeBase + segCountX2
  const idRangeBaseOffset = idDeltaBase + segCountX2
  if (idRangeBaseOffset + segCountX2 > buf.length) return null

  const endCodes = new Uint16Array(segCount)
  const startCodes = new Uint16Array(segCount)
  const idDeltas = new Int16Array(segCount)
  const idRangeOffsets = new Uint16Array(segCount)
  for (let i = 0; i < segCount; i++) {
    endCodes[i] = buf.readUInt16BE(endCodeBase + i * 2)
    startCodes[i] = buf.readUInt16BE(startCodeBase + i * 2)
    idDeltas[i] = buf.readInt16BE(idDeltaBase + i * 2)
    idRangeOffsets[i] = buf.readUInt16BE(idRangeBaseOffset + i * 2)
  }

  const table: Format4Table = { endCodes, startCodes, idDeltas, idRangeOffsets, idRangeBaseOffset, buf }
  return {
    has(cp: number): boolean {
      if (cp < 0 || cp > 0xffff) return false
      let lo = 0
      let hi = table.endCodes.length - 1
      let found = -1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const endC = table.endCodes[mid]!
        if (cp > endC) {
          lo = mid + 1
        } else {
          found = mid
          hi = mid - 1
        }
      }
      if (found < 0 || cp < table.startCodes[found]!) return false
      const startC = table.startCodes[found]!
      const ro = table.idRangeOffsets[found]!
      const delta = table.idDeltas[found]!
      if (ro === 0) {
        return ((cp + delta) & 0xffff) !== 0
      }
      const glyphAddr = table.idRangeBaseOffset + found * 2 + ro + (cp - startC) * 2
      if (glyphAddr + 2 > table.buf.length) return false
      const rawGlyph = table.buf.readUInt16BE(glyphAddr)
      if (rawGlyph === 0) return false
      return ((rawGlyph + delta) & 0xffff) !== 0
    },
  }
}

function parseCmapCoverage(buf: Buffer): FontCoverage | null {
  if (buf.length < 12) return null
  const magic = buf.readUInt32BE(0)
  let sfntOffset = 0
  if (magic === 0x74746366) {
    // 'ttcf' TrueType collection -> face 0
    if (buf.length < 16) return null
    sfntOffset = buf.readUInt32BE(12)
  } else if (magic !== 0x00010000 && magic !== 0x4f54544f && magic !== 0x74727565) {
    // 跳过 wOFF / 未知容器，避免误报缺字
    return null
  }
  if (sfntOffset + 12 > buf.length) return null
  const numTables = buf.readUInt16BE(sfntOffset + 4)
  if (sfntOffset + 12 + numTables * 16 > buf.length) return null

  let cmapOffset = -1
  let cmapLength = 0
  for (let i = 0; i < numTables; i++) {
    const rec = sfntOffset + 12 + i * 16
    if (buf.toString('ascii', rec, rec + 4) === 'cmap') {
      cmapOffset = buf.readUInt32BE(rec + 8)
      cmapLength = buf.readUInt32BE(rec + 12)
      break
    }
  }
  if (cmapOffset < 0 || cmapOffset + 4 > buf.length || cmapOffset + cmapLength > buf.length) return null

  const numSubtables = buf.readUInt16BE(cmapOffset + 2)
  if (cmapOffset + 4 + numSubtables * 8 > buf.length) return null

  let f12Offset = -1
  let f4Offset = -1
  let f4Priority = -1
  for (let i = 0; i < numSubtables; i++) {
    const rec = cmapOffset + 4 + i * 8
    const platformId = buf.readUInt16BE(rec)
    const encodingId = buf.readUInt16BE(rec + 2)
    const subOffset = cmapOffset + buf.readUInt32BE(rec + 4)
    if (subOffset + 2 > buf.length) continue
    const format = buf.readUInt16BE(subOffset)
    if (format === 12) {
      if (f12Offset < 0 || (platformId === 3 && encodingId === 10)) f12Offset = subOffset
    } else if (format === 4) {
      const prio = platformId === 3 && encodingId === 1 ? 3 : platformId === 0 ? 2 : 1
      if (prio > f4Priority) {
        f4Priority = prio
        f4Offset = subOffset
      }
    }
  }
  if (f12Offset >= 0) {
    const cov = parseFormat12(buf, f12Offset)
    if (cov) return cov
  }
  if (f4Offset >= 0) return parseFormat4(buf, f4Offset)
  return null
}

/** 读取本地 TTF/OTF/TTC 字体 `cmap` 覆盖表，支持 O(log n) 查询码位是否存在字形。 */
export function loadFontCoverage(filePath: string): FontCoverage | null {
  const cached = coverageCache.get(filePath)
  if (cached !== undefined) return cached
  let result: FontCoverage | null = null
  try {
    result = parseCmapCoverage(readFileSync(filePath))
  } catch {
    result = null
  }
  coverageCache.set(filePath, result)
  return result
}
