// EBML is the container format Matroska (.mkv) is built from: nested elements with a variable-length id and size.

export const ID = {
  EBML: 0x1a45dfa3, DocType: 0x4282,
  Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Duration: 0x4489,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackUID: 0x73c5, TrackType: 0x83,
  FlagEnabled: 0xb9, FlagDefault: 0x88, FlagForced: 0x55aa, DefaultDuration: 0x23e383,
  Name: 0x536e, Language: 0x22b59c, LanguageBCP47: 0x22b59d, CodecID: 0x86, CodecPrivate: 0x63a2,
  CodecDelay: 0x56aa, SeekPreRoll: 0x56bb,
  Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba, Audio: 0xe1, SamplingFrequency: 0xb5, Channels: 0x9f, BitDepth: 0x6264,
  ContentEncodings: 0x6d80, ContentEncoding: 0x6240, ContentCompression: 0x5034, ContentCompAlgo: 0x4254,
  ContentCompSettings: 0x4255, ContentEncryption: 0x5035,
  Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, BlockDuration: 0x9b,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, CueClusterPosition: 0xf1,
  Tags: 0x1254c367, Chapters: 0x1043a770, Attachments: 0x1941a469,
} as const

// Elements that can only appear at the top level of a Segment (they end an unknown-size cluster).
export const TOP_LEVEL = new Set<number>([ID.Cluster, ID.Cues, ID.Tags, ID.Chapters, ID.Attachments, ID.SeekHead, ID.Info, ID.Tracks])

export type Header = { id: number; size: number | null; headerLength: number } // size null = unknown size

/** Reads an element header at `pos` inside `buf`. Returns null when the buffer is too short or the data is invalid. */
export function readHeader(buf: Uint8Array, pos = 0): Header | null {
  if (pos >= buf.length) return null
  const first = buf[pos]
  let idLen = 1
  while (idLen <= 4 && !(first & (0x80 >> (idLen - 1)))) idLen++
  if (idLen > 4 || pos + idLen > buf.length) return null
  let id = 0
  for (let i = 0; i < idLen; i++) id = id * 256 + buf[pos + i]

  const at = pos + idLen
  if (at >= buf.length) return null
  const s = buf[at]
  let sizeLen = 1
  while (sizeLen <= 8 && !(s & (0x80 >> (sizeLen - 1)))) sizeLen++
  if (sizeLen > 8 || at + sizeLen > buf.length) return null
  let size = s & (0xff >> sizeLen)
  let allOnes = size === 0xff >> sizeLen
  for (let i = 1; i < sizeLen; i++) {
    const b = buf[at + i]
    if (b !== 0xff) allOnes = false
    size = size * 256 + b
  }
  return { id, size: allOnes ? null : size, headerLength: idLen + sizeLen }
}

/** Reads a variable-length integer (used for track numbers inside blocks). */
export function readVint(buf: Uint8Array, pos: number): { value: number; length: number } | null {
  if (pos >= buf.length) return null
  const first = buf[pos]
  let len = 1
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++
  if (len > 8 || pos + len > buf.length) return null
  let value = first & (0xff >> len)
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i]
  return { value, length: len }
}

export const readUInt = (b: Uint8Array): number => {
  let v = 0
  for (let i = 0; i < b.length; i++) v = v * 256 + b[i]
  return v
}

export function readFloat(b: Uint8Array): number {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  return b.length === 4 ? dv.getFloat32(0) : b.length === 8 ? dv.getFloat64(0) : 0
}

export const readString = (b: Uint8Array): string => {
  let end = b.length
  while (end > 0 && b[end - 1] === 0) end--
  return new TextDecoder('utf-8').decode(b.subarray(0, end))
}

/** Walks the direct children of an element held completely in `buf`. */
export function* children(buf: Uint8Array): Generator<{ id: number; data: Uint8Array }> {
  let pos = 0
  while (pos < buf.length) {
    const h = readHeader(buf, pos)
    if (!h) return
    const start = pos + h.headerLength
    const end = h.size === null ? buf.length : Math.min(buf.length, start + h.size)
    yield { id: h.id, data: buf.subarray(start, end) }
    pos = end
  }
}
