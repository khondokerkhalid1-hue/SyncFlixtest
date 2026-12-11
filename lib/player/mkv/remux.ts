// Re-packages the frames of an MKV file into small fragmented-MP4 pieces, without decoding or re-encoding
// anything. The browser then plays them natively, so all normal player controls keep working.
import { ChunkedReader, SourceError, type ByteSource } from './byte-source'
import { describeTrack, type CodecOk, type Described } from './codecs'
import { buildFragment, buildInit, type FragmentPart, type Sample, type TrackSetup } from './fmp4'
import { findCue, loadCues, readBlocks, readMatroskaHeader, type Block, type MatroskaInfo, type TrackInfo, type TrackKind } from './matroska'

export type TrackSummary = {
  number: number
  kind: TrackKind
  codecId: string
  label: string
  language: string
  name: string
  isDefault: boolean
  isForced: boolean
  supported: boolean
  reason?: string
  codecString?: string
}
export type Cue = { start: number; end: number; text: string }
export type OutSegment = { kind: 'segment'; data: Uint8Array; startSec: number; endSec: number }
export type OutSubtitles = { kind: 'subtitles'; track: number; cues: Cue[] }
export type Prepared = {
  init: Uint8Array
  mime: string
  videoCodec: string | null
  audioCodec: string | null
  audioTrack: number | null
  shiftSec: number // the timeline is moved later by this much so that no frame starts before zero
  durationSec: number | null
  hasVideo: boolean
}

const TEXT_SUBS = new Set(['S_TEXT/UTF8', 'S_TEXT/ASCII', 'S_TEXT/ASS', 'S_TEXT/SSA', 'S_TEXT/WEBVTT'])
const MIN_FRAGMENT_SECONDS = 1
const VIDEO_TIMESCALE = 90000

// Matroska stores presentation times only. MP4 also needs decode times; with B-frames they differ.
// This hands out decode times the same way FFmpeg does: a small sorted buffer of recent presentation times.
export class DtsAssigner {
  private buf: number[] = []
  constructor(reorder: number, frameNs: number, firstPts: number) {
    for (let k = reorder; k >= 1; k--) this.buf.push(firstPts - k * frameNs)
  }
  next(pts: number): number {
    this.buf.push(pts)
    this.buf.sort((a, b) => a - b)
    return this.buf.shift()!
  }
}

/** How many frames come before a frame in file order but after it on screen (B-frame depth). */
export function reorderDepth(ptsInFileOrder: number[]): number {
  let depth = 0
  for (let i = 0; i < ptsInFileOrder.length; i++) {
    let n = 0
    for (let j = 0; j < i; j++) if (ptsInFileOrder[j] > ptsInFileOrder[i]) n++
    depth = Math.max(depth, n)
  }
  return Math.min(depth, 16)
}

function parseSubtitle(t: TrackInfo, b: Block): Cue | null {
  let text = new TextDecoder('utf-8').decode(b.data)
  if (t.codecId === 'S_TEXT/ASS' || t.codecId === 'S_TEXT/SSA') {
    let at = -1
    for (let i = 0; i < 8; i++) at = text.indexOf(',', at + 1)
    if (at < 0) return null
    text = text.slice(at + 1).replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n')
  }
  text = text.trim()
  if (!text) return null
  const start = b.timeNs / 1e9
  return { start, end: start + (b.durationNs ? b.durationNs / 1e9 : 2), text }
}

type Pending = Sample & { dts: number }

export class RemuxSession {
  info!: MatroskaInfo
  tracks: TrackSummary[] = []
  private reader: ChunkedReader
  private videoTrack: TrackInfo | null = null
  private described = new Map<number, Described>()
  private reorder = 0
  private trackStartNs = new Map<number, number>() // earliest time seen per track (sound often starts slightly before zero)
  private frameNs = 41_708_333
  private prepared: Prepared | null = null

  private constructor(reader: ChunkedReader) {
    this.reader = reader
  }

  /** Bytes actually read from the file so far (to show that big files are not loaded whole). */
  get bytesRead() {
    return this.reader.bytesRequested
  }

  static async open(source: ByteSource, chunkBytes = 2 * 1024 * 1024): Promise<RemuxSession> {
    const s = new RemuxSession(new ChunkedReader(source, chunkBytes))
    await s.init()
    return s
  }

  private async init() {
    this.info = await readMatroskaHeader(this.reader)
    if (this.info.firstClusterPos === null) throw new SourceError('http', 'This MKV file contains no video or sound data.')
    const videos = this.info.tracks.filter((t) => t.kind === 'video')
    this.videoTrack = videos.find((t) => t.isDefault) ?? videos[0] ?? null

    // A short look at the start of the file: B-frame depth, frame duration, the first keyframe, and where each
    // track starts. Kept small on purpose, because high-bitrate files make even a few seconds large.
    let firstKey: Uint8Array | null = null
    {
      const pts: number[] = []
      let clusters = 0
      let seen = 0
      for await (const item of readBlocks(this.reader, this.info, this.info.firstClusterPos)) {
        if (item.kind === 'cluster') {
          if (++clusters > 3) break
          continue
        }
        const known = this.trackStartNs.get(item.track)
        if (known === undefined || item.timeNs < known) this.trackStartNs.set(item.track, item.timeNs)
        if (!this.videoTrack) {
          if (++seen > 40) break
          continue
        }
        if (item.track !== this.videoTrack.number) continue
        if (!firstKey && item.keyframe) firstKey = item.data.slice()
        pts.push(item.timeNs)
        if (pts.length >= 48) break
      }
      if (this.videoTrack) {
        this.reorder = reorderDepth(pts)
        const gaps: number[] = []
        const sorted = [...pts].sort((a, b) => a - b)
        for (let i = 1; i < sorted.length; i++) if (sorted[i] > sorted[i - 1]) gaps.push(sorted[i] - sorted[i - 1])
        gaps.sort((a, b) => a - b)
        this.frameNs = this.videoTrack.defaultDurationNs ?? (gaps.length ? gaps[Math.floor(gaps.length / 2)] : this.frameNs)
      }
    }

    for (const t of this.info.tracks) {
      let d: Described
      if (t.kind === 'subtitle') {
        d = TEXT_SUBS.has(t.codecId)
          ? { ok: true, kind: 'audio', label: t.codecId, codecString: '', entry: new Uint8Array(), timescale: 0 }
          : { ok: false, kind: 'subtitle', label: t.codecId, reason: 'Image subtitles cannot be shown. Only text subtitles are supported.' }
      } else if (t.kind === 'video' && t !== this.videoTrack) {
        d = { ok: false, kind: 'video', label: t.codecId, reason: 'Only one video track is played.' }
      } else {
        d = describeTrack(t, t === this.videoTrack ? firstKey : null)
      }
      this.described.set(t.number, d)
      this.tracks.push({
        number: t.number, kind: t.kind, codecId: t.codecId, label: d.label, language: t.language, name: t.name,
        isDefault: t.isDefault, isForced: t.isForced, supported: d.ok,
        reason: d.ok ? undefined : d.reason, codecString: d.ok && t.kind !== 'subtitle' ? d.codecString : undefined,
      })
    }
  }

  prepare(audioTrackNumber: number | null): Prepared {
    const vd = this.videoTrack ? this.described.get(this.videoTrack.number) : null
    if (this.videoTrack && vd && !vd.ok) throw new SourceError('http', vd.reason)
    const ad = audioTrackNumber !== null ? this.described.get(audioTrackNumber) : null
    const audio = ad && ad.ok && this.info.tracks.find((t) => t.number === audioTrackNumber)?.kind === 'audio' ? (ad as CodecOk) : null
    if (!vd && !audio) throw new SourceError('http', 'There is no playable video or sound in this file.')

    const setups: TrackSetup[] = []
    if (this.videoTrack && vd && vd.ok) {
      setups.push({ trackId: 1, kind: 'video', timescale: VIDEO_TIMESCALE, entry: vd.entry, width: this.videoTrack.video?.width, height: this.videoTrack.video?.height, language: this.videoTrack.language })
    }
    if (audio) {
      const t = this.info.tracks.find((x) => x.number === audioTrackNumber)!
      setups.push({ trackId: 2, kind: 'audio', timescale: audio.timescale, entry: audio.entry, language: t.language })
    }
    const codecs = [vd && vd.ok ? vd.codecString : null, audio ? audio.codecString : null].filter(Boolean) as string[]
    // The timeline moves later by the B-frame delay, and by enough to keep sound that begins before zero from going negative.
    const audioStart = audio ? (this.trackStartNs.get(audioTrackNumber as number) ?? 0) : 0
    const shiftSec = Math.max((this.reorder * this.frameNs) / 1e9, -audioStart / 1e9, 0)
    this.prepared = {
      init: buildInit(setups),
      mime: `${vd ? 'video' : 'audio'}/mp4; codecs="${codecs.join(',')}"`,
      videoCodec: vd && vd.ok ? vd.codecString : null,
      audioCodec: audio ? audio.codecString : null,
      audioTrack: audio ? audioTrackNumber : null,
      shiftSec,
      durationSec: this.info.durationSec === null ? null : this.info.durationSec + shiftSec,
      hasVideo: Boolean(vd),
    }
    return this.prepared
  }

  async *segments(startSec: number): AsyncGenerator<OutSegment | OutSubtitles> {
    const p = this.prepared
    if (!p) throw new Error('prepare() must be called first')
    const info = this.info
    const startNs = Math.max(0, startSec) * 1e9
    let pos = info.firstClusterPos!
    let scanMode = false
    if (startNs > 5e7) {
      const cues = await loadCues(this.reader, info)
      const cue = findCue(cues, startNs)
      if (cue) pos = cue.clusterPos
      else scanMode = true // no seek index: read from the start and skip forward
    }

    const shiftNs = p.shiftSec * 1e9
    const audioDesc = p.audioTrack !== null ? (this.described.get(p.audioTrack) as CodecOk) : null
    const audioScale = audioDesc?.timescale ?? 1
    const videoNumber = p.hasVideo ? this.videoTrack!.number : -1
    const subs = new Map(info.tracks.filter((t) => t.kind === 'subtitle' && TEXT_SUBS.has(t.codecId)).map((t) => [t.number, t]))
    const toTicks = (ns: number, scale: number) => Math.round(((ns + shiftNs) * scale) / 1e9)

    let seq = 1
    let started = !p.hasVideo
    let firstVideoNs = 0
    let assigner: DtsAssigner | null = null
    let video: Pending[] = []
    let audio: Pending[] = []
    let fragStartNs = 0
    const preAudio: Block[] = [] // sound that is stored in the file just before the first video frame
    const subBatch = new Map<number, Cue[]>()
    const lastDur = (arr: Pending[], fallback: number) => (arr.length > 1 ? arr[arr.length - 2].duration : fallback)

    const flush = (): OutSegment | null => {
      if (video.length === 0 && audio.length === 0) return null
      if (video.length) video[video.length - 1].duration ||= Math.round((this.frameNs * VIDEO_TIMESCALE) / 1e9)
      if (audio.length) audio[audio.length - 1].duration ||= lastDur(audio, 1024)
      const parts: FragmentPart[] = []
      if (video.length) parts.push({ trackId: 1, baseDts: video[0].dts, samples: video })
      if (audio.length) parts.push({ trackId: 2, baseDts: audio[0].dts, samples: audio })
      const starts: number[] = []
      const ends: number[] = []
      if (video.length) {
        starts.push(video[0].dts / VIDEO_TIMESCALE)
        ends.push((video[video.length - 1].dts + video[video.length - 1].duration) / VIDEO_TIMESCALE)
      }
      if (audio.length) {
        starts.push(audio[0].dts / audioScale)
        ends.push((audio[audio.length - 1].dts + audio[audio.length - 1].duration) / audioScale)
      }
      const data = buildFragment(seq++, parts)
      video = []
      audio = []
      return { kind: 'segment', data, startSec: Math.min(...starts), endSec: Math.max(...ends) }
    }
    const addAudio = (b: Block) => {
      if (p.hasVideo && b.timeNs < firstVideoNs - 5e7) return
      const dts = toTicks(b.timeNs, audioScale)
      if (audio.length) audio[audio.length - 1].duration = dts - audio[audio.length - 1].dts
      audio.push({ dts, duration: 0, size: b.data.length, cto: 0, sync: true, data: b.data })
    }
    const takeSubs = function* (): Generator<OutSubtitles> {
      for (const [track, cues] of subBatch) if (cues.length) yield { kind: 'subtitles', track, cues: cues.splice(0) }
    }

    for await (const item of readBlocks(this.reader, info, pos)) {
      if (item.kind === 'cluster') continue

      const sub = subs.get(item.track)
      if (sub) {
        const cue = parseSubtitle(sub, item)
        if (cue) {
          const arr = subBatch.get(sub.number) ?? []
          arr.push(cue)
          subBatch.set(sub.number, arr)
        }
        continue
      }

      if (item.track === videoNumber) {
        if (!started) {
          if (!item.keyframe || (scanMode && item.timeNs < startNs)) continue
          started = true
          firstVideoNs = item.timeNs
          assigner = new DtsAssigner(this.reorder, this.frameNs, item.timeNs)
          for (const a of preAudio.splice(0)) addAudio(a)
        }
        const dtsNs = assigner!.next(item.timeNs)
        const dts = toTicks(dtsNs, VIDEO_TIMESCALE)
        const cto = toTicks(item.timeNs, VIDEO_TIMESCALE) - dts
        if (video.length) video[video.length - 1].duration = dts - video[video.length - 1].dts
        if (item.keyframe && video.length > 0 && (dtsNs - fragStartNs) / 1e9 >= MIN_FRAGMENT_SECONDS) {
          const seg = flush()
          for (const s of takeSubs()) yield s
          if (seg) yield seg
        }
        if (video.length === 0) fragStartNs = dtsNs
        video.push({ dts, duration: 0, size: item.data.length, cto, sync: item.keyframe, data: item.data })
        continue
      }

      if (audioDesc && item.track === p.audioTrack) {
        if (!started) {
          if (preAudio.length < 400) preAudio.push(item)
          continue
        }
        addAudio(item)
        if (!p.hasVideo && audio.length > 1 && (audio[audio.length - 1].dts - audio[0].dts) / audioScale >= MIN_FRAGMENT_SECONDS) {
          const seg = flush()
          for (const s of takeSubs()) yield s
          if (seg) yield seg
        }
      }
    }
    const seg = flush()
    for (const s of takeSubs()) yield s
    if (seg) yield seg
  }

  close() {
    this.reader.source.close?.()
  }
}
