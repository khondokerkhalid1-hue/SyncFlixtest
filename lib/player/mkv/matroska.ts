import { ChunkedReader, SourceError } from './byte-source'
import { children, ID, readFloat, readHeader, readString, readUInt, readVint, TOP_LEVEL } from './ebml'

export type TrackKind = 'video' | 'audio' | 'subtitle' | 'other'

export type TrackInfo = {
  number: number
  kind: TrackKind
  codecId: string
  codecPrivate: Uint8Array | null
  language: string
  name: string
  isDefault: boolean
  isForced: boolean
  defaultDurationNs: number | null
  codecDelayNs: number
  video?: { width: number; height: number }
  audio?: { sampleRate: number; channels: number; bitDepth: number | null }
  compression: { algo: number; settings: Uint8Array | null } | null
  encrypted: boolean
}

export type CuePoint = { timeNs: number; clusterPos: number }

export type MatroskaInfo = {
  docType: string
  timecodeScaleNs: number
  durationSec: number | null
  tracks: TrackInfo[]
  segmentStart: number // file offset where the Segment's data begins (all other positions are relative to it)
  segmentEnd: number | null
  firstClusterPos: number | null // absolute file offset
  cuesPos: number | null // absolute file offset
  cues: CuePoint[] | null
}

export type Block = {
  kind: 'block'
  track: number
  timeNs: number
  keyframe: boolean
  data: Uint8Array
  durationNs: number | null
}
export type ClusterMark = { kind: 'cluster'; pos: number; timeNs: number }

const TRACK_KINDS: Record<number, TrackKind> = { 1: 'video', 2: 'audio', 17: 'subtitle' }

function parseTrack(data: Uint8Array): TrackInfo | null {
  const t: TrackInfo = {
    number: 0, kind: 'other', codecId: '', codecPrivate: null, language: 'und', name: '', isDefault: false, isForced: false,
    defaultDurationNs: null, codecDelayNs: 0, compression: null, encrypted: false,
  }
  let enabled = true
  for (const c of children(data)) {
    switch (c.id) {
      case ID.TrackNumber: t.number = readUInt(c.data); break
      case ID.TrackType: t.kind = TRACK_KINDS[readUInt(c.data)] ?? 'other'; break
      case ID.FlagEnabled: enabled = readUInt(c.data) !== 0; break
      case ID.FlagDefault: t.isDefault = readUInt(c.data) !== 0; break
      case ID.FlagForced: t.isForced = readUInt(c.data) !== 0; break
      case ID.DefaultDuration: t.defaultDurationNs = readUInt(c.data); break
      case ID.Name: t.name = readString(c.data); break
      case ID.Language: if (t.language === 'und') t.language = readString(c.data); break
      case ID.LanguageBCP47: t.language = readString(c.data); break
      case ID.CodecID: t.codecId = readString(c.data); break
      case ID.CodecPrivate: t.codecPrivate = c.data.slice(); break
      case ID.CodecDelay: t.codecDelayNs = readUInt(c.data); break
      case ID.Video: {
        const v = { width: 0, height: 0 }
        for (const x of children(c.data)) {
          if (x.id === ID.PixelWidth) v.width = readUInt(x.data)
          if (x.id === ID.PixelHeight) v.height = readUInt(x.data)
        }
        t.video = v
        break
      }
      case ID.Audio: {
        const a = { sampleRate: 8000, channels: 1, bitDepth: null as number | null }
        for (const x of children(c.data)) {
          if (x.id === ID.SamplingFrequency) a.sampleRate = readFloat(x.data)
          if (x.id === ID.Channels) a.channels = readUInt(x.data)
          if (x.id === ID.BitDepth) a.bitDepth = readUInt(x.data)
        }
        t.audio = a
        break
      }
      case ID.ContentEncodings:
        for (const enc of children(c.data)) {
          if (enc.id !== ID.ContentEncoding) continue
          for (const part of children(enc.data)) {
            if (part.id === ID.ContentEncryption) t.encrypted = true
            if (part.id === ID.ContentCompression) {
              let algo = 0
              let settings: Uint8Array | null = null
              for (const x of children(part.data)) {
                if (x.id === ID.ContentCompAlgo) algo = readUInt(x.data)
                if (x.id === ID.ContentCompSettings) settings = x.data.slice()
              }
              t.compression = { algo, settings }
            }
          }
        }
        break
    }
  }
  return t.number > 0 && enabled ? t : null
}

function parseCues(data: Uint8Array, segmentStart: number, scaleNs: number): CuePoint[] {
  const cues: CuePoint[] = []
  for (const cp of children(data)) {
    if (cp.id !== ID.CuePoint) continue
    let time = 0
    let pos = -1
    for (const x of children(cp.data)) {
      if (x.id === ID.CueTime) time = readUInt(x.data)
      if (x.id === ID.CueTrackPositions && pos < 0) for (const y of children(x.data)) if (y.id === ID.CueClusterPosition) pos = readUInt(y.data)
    }
    if (pos >= 0) cues.push({ timeNs: time * scaleNs, clusterPos: segmentStart + pos })
  }
  return cues.sort((a, b) => a.timeNs - b.timeNs)
}

/** Reads everything before the first Cluster: file info, track list, and where seeking information lives. */
export async function readMatroskaHeader(r: ChunkedReader): Promise<MatroskaInfo> {
  const head = await r.get(0, 64)
  const ebml = readHeader(head, 0)
  if (!ebml || ebml.id !== ID.EBML || ebml.size === null) throw new SourceError('http', 'This file is not a Matroska (MKV) file.')
  const ebmlData = await r.need(ebml.headerLength, ebml.size)
  let docType = 'matroska'
  for (const c of children(ebmlData)) if (c.id === ID.DocType) docType = readString(c.data)

  let pos = ebml.headerLength + ebml.size
  const seg = readHeader(await r.get(pos, 16), 0)
  if (!seg || seg.id !== ID.Segment) throw new SourceError('http', 'The MKV file has no data segment.')
  const segmentStart = pos + seg.headerLength
  const segmentEnd = seg.size === null ? (r.size ?? null) : segmentStart + seg.size
  pos = segmentStart

  const info: MatroskaInfo = {
    docType, timecodeScaleNs: 1_000_000, durationSec: null, tracks: [], segmentStart, segmentEnd,
    firstClusterPos: null, cuesPos: null, cues: null,
  }
  const seekPositions = new Map<number, number>()
  let durationTicks: number | null = null

  while (segmentEnd === null || pos < segmentEnd) {
    const h = readHeader(await r.get(pos, 16), 0)
    if (!h) break
    if (h.id === ID.Cluster) {
      info.firstClusterPos = pos
      break
    }
    if (h.size === null) break
    const bodyAt = pos + h.headerLength
    if (h.id === ID.SeekHead || h.id === ID.Info || h.id === ID.Tracks || h.id === ID.Cues) {
      if (h.size > 64 * 1024 * 1024) throw new SourceError('http', 'The MKV header is unusually large; refusing to read it.')
      const body = await r.need(bodyAt, h.size)
      if (h.id === ID.SeekHead) {
        for (const s of children(body)) {
          if (s.id !== ID.Seek) continue
          let sid = 0
          let spos = -1
          for (const x of children(s.data)) {
            if (x.id === ID.SeekID) sid = readUInt(x.data)
            if (x.id === ID.SeekPosition) spos = readUInt(x.data)
          }
          if (spos >= 0) seekPositions.set(sid, segmentStart + spos)
        }
      } else if (h.id === ID.Info) {
        for (const x of children(body)) {
          if (x.id === ID.TimecodeScale) info.timecodeScaleNs = readUInt(x.data) || 1_000_000
          if (x.id === ID.Duration) durationTicks = readFloat(x.data)
        }
      } else if (h.id === ID.Tracks) {
        for (const x of children(body)) if (x.id === ID.TrackEntry) {
          const t = parseTrack(x.data)
          if (t) info.tracks.push(t)
        }
      } else if (h.id === ID.Cues) {
        info.cuesPos = pos
        info.cues = parseCues(body, segmentStart, info.timecodeScaleNs)
      }
    }
    pos = bodyAt + h.size
  }
  if (durationTicks !== null) info.durationSec = (durationTicks * info.timecodeScaleNs) / 1e9
  if (info.cuesPos === null && seekPositions.has(ID.Cues)) info.cuesPos = seekPositions.get(ID.Cues)!
  if (info.tracks.length === 0 && seekPositions.has(ID.Tracks)) {
    const at = seekPositions.get(ID.Tracks)!
    const h = readHeader(await r.get(at, 16), 0)
    if (h && h.size !== null) for (const x of children(await r.need(at + h.headerLength, h.size))) if (x.id === ID.TrackEntry) {
      const t = parseTrack(x.data)
      if (t) info.tracks.push(t)
    }
  }
  if (info.tracks.length === 0) throw new SourceError('http', 'No tracks were found in this MKV file.')
  return info
}

/** Loads the seek index (Cues) when it sits after the clusters, which is common. */
export async function loadCues(r: ChunkedReader, info: MatroskaInfo): Promise<CuePoint[]> {
  if (info.cues) return info.cues
  info.cues = []
  if (info.cuesPos === null) return info.cues
  const h = readHeader(await r.get(info.cuesPos, 16), 0)
  if (!h || h.id !== ID.Cues || h.size === null || h.size > 64 * 1024 * 1024) return info.cues
  info.cues = parseCues(await r.need(info.cuesPos + h.headerLength, h.size), info.segmentStart, info.timecodeScaleNs)
  return info.cues
}

export function findCue(cues: CuePoint[], timeNs: number): CuePoint | null {
  let best: CuePoint | null = null
  for (const c of cues) {
    if (c.timeNs <= timeNs) best = c
    else break
  }
  return best
}

const i16 = (b: Uint8Array, p: number) => ((b[p] << 8) | b[p + 1]) << 16 >> 16

function splitLaces(data: Uint8Array, lacing: number): Uint8Array[] {
  if (lacing === 0) return [data]
  const count = data[0] + 1
  let p = 1
  const sizes: number[] = []
  if (lacing === 2) {
    const each = Math.floor((data.length - 1) / count)
    for (let i = 0; i < count; i++) sizes.push(each)
  } else if (lacing === 1) {
    for (let i = 0; i < count - 1; i++) {
      let s = 0
      while (p < data.length) {
        const b = data[p++]
        s += b
        if (b !== 255) break
      }
      sizes.push(s)
    }
  } else {
    const first = readVint(data, p)
    if (!first) return [data]
    p += first.length
    sizes.push(first.value)
    for (let i = 1; i < count - 1; i++) {
      const v = readVint(data, p)
      if (!v) return [data]
      p += v.length
      const bias = Math.pow(2, 7 * v.length - 1) - 1
      sizes.push(sizes[i - 1] + (v.value - bias))
    }
  }
  const used = sizes.reduce((a, b) => a + b, 0)
  if (lacing !== 2) sizes.push(data.length - p - used)
  const frames: Uint8Array[] = []
  for (const s of sizes) {
    if (s < 0 || p + s > data.length) break
    frames.push(data.subarray(p, p + s))
    p += s
  }
  return frames
}

function parseBlock(data: Uint8Array, clusterTicks: number, scaleNs: number, group: { durationTicks: number | null; hasRef: boolean } | null, tracks: Map<number, TrackInfo>, out: Block[]) {
  const tn = readVint(data, 0)
  if (!tn || data.length < tn.length + 3) return
  const track = tracks.get(tn.value)
  if (!track) return
  const rel = i16(data, tn.length)
  const flags = data[tn.length + 2]
  const keyframe = group ? !group.hasRef : (flags & 0x80) !== 0
  const lacing = (flags >> 1) & 3
  let frames = splitLaces(data.subarray(tn.length + 3), lacing)
  if (track.compression?.algo === 3 && track.compression.settings) {
    // "header stripping": the same first bytes were removed from every frame and must be put back
    const s = track.compression.settings
    frames = frames.map((f) => {
      const o = new Uint8Array(s.length + f.length)
      o.set(s)
      o.set(f, s.length)
      return o
    })
  }
  const base = (clusterTicks + rel) * scaleNs
  const perFrame = track.defaultDurationNs ?? (group?.durationTicks && frames.length ? (group.durationTicks * scaleNs) / frames.length : 0)
  frames.forEach((f, i) =>
    out.push({
      kind: 'block', track: track.number, timeNs: base + i * perFrame, keyframe: (keyframe && i === 0) || (keyframe && lacing !== 0 && track.kind === 'audio'),
      data: f, durationNs: group?.durationTicks != null ? group.durationTicks * scaleNs : track.defaultDurationNs,
    })
  )
}

/**
 * Reads blocks (frames) one cluster at a time, starting at a file position. Only the cluster being read is
 * held in memory. Works for clusters of known and unknown size.
 */
export async function* readBlocks(r: ChunkedReader, info: MatroskaInfo, startPos: number): AsyncGenerator<Block | ClusterMark> {
  const tracks = new Map(info.tracks.map((t) => [t.number, t]))
  const scale = info.timecodeScaleNs
  let pos = startPos
  const end = info.segmentEnd ?? r.size
  while (end === null || pos < end) {
    const h = readHeader(await r.get(pos, 16), 0)
    if (!h) return
    if (h.id !== ID.Cluster) {
      if (h.size === null) return
      pos += h.headerLength + h.size
      continue
    }
    const clusterPos = pos
    let at = pos + h.headerLength
    const clusterEnd = h.size === null ? null : at + h.size
    let clusterTicks = 0
    let marked = false
    const blocks: Block[] = []
    while (clusterEnd === null || at < clusterEnd) {
      const ch = readHeader(await r.get(at, 16), 0)
      if (!ch) break
      if (clusterEnd === null && TOP_LEVEL.has(ch.id)) break // an unknown-size cluster ends where the next top-level element starts
      if (ch.size === null) break
      const bodyAt = at + ch.headerLength
      if (ch.id === ID.Timecode) {
        clusterTicks = readUInt(await r.need(bodyAt, ch.size))
        if (!marked) {
          marked = true
          yield { kind: 'cluster', pos: clusterPos, timeNs: clusterTicks * scale }
        }
      } else if (ch.id === ID.SimpleBlock) {
        parseBlock(await r.need(bodyAt, ch.size), clusterTicks, scale, null, tracks, blocks)
      } else if (ch.id === ID.BlockGroup) {
        const body = await r.need(bodyAt, ch.size)
        const group = { durationTicks: null as number | null, hasRef: false }
        let blockData: Uint8Array | null = null
        for (const x of children(body)) {
          if (x.id === ID.Block) blockData = x.data
          if (x.id === ID.BlockDuration) group.durationTicks = readUInt(x.data)
          if (x.id === 0xfb) group.hasRef = true // ReferenceBlock: this frame depends on others, so it is not a keyframe
        }
        if (blockData) parseBlock(blockData, clusterTicks, scale, group, tracks, blocks)
      }
      at = bodyAt + ch.size
      if (blocks.length >= 400) {
        for (const b of blocks.splice(0)) yield b
      }
    }
    for (const b of blocks) yield b
    pos = clusterEnd ?? at
  }
}
