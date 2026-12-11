// The MKV playback engine (runs in the page; the heavy reading and converting runs in a Web Worker).
//
// How it works: the worker reads the MKV in pieces and re-packages its frames into small fragmented-MP4 pieces
// WITHOUT decoding them. This engine feeds those pieces to the browser's own player through Media Source
// Extensions. The <video> element therefore stays a normal video element, so play, seek, volume, fullscreen,
// speed, picture-in-picture, subtitles and resume all keep working through the existing player controls.
//
// Honest limits: the browser must be able to decode the codecs itself (this engine does not decode anything),
// and the file must be readable in pieces (a local file, or a web address that supports HTTP Range requests and,
// for other websites, CORS). iPhones have no Media Source Extensions at all.
import type { Cue, TrackSummary } from './mkv/remux'

export type EngineSource = { url?: string; file?: Blob }

export type EngineErrorCode = 'no_mse' | 'unsupported_video' | 'unsupported_codec' | 'no_range' | 'network' | 'parse' | 'decode' | 'http' | 'aborted'
export type EngineError = { code: EngineErrorCode; message: string; codecs?: string[]; canConvertLocally: boolean }

export type AudioOption = { track: number; label: string; language: string; playable: boolean; reason?: string }
export type SubtitleTrackInfo = { track: number; label: string; language: string }

export type EngineEvents = {
  onTracks?: (info: { audio: AudioOption[]; selectedAudio: number | null; subtitles: SubtitleTrackInfo[]; notice: string; shiftSec: number }) => void
  onSubtitles?: (track: number, cues: Cue[]) => void
  onError?: (e: EngineError) => void
  onReady?: () => void
}

const AHEAD_MAX = 45 // seconds of video to keep buffered ahead before the worker is told to wait
const AHEAD_MIN = 20
const KEEP_BEHIND = 25

const typeOk = (mime: string) => typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime)

const lang = (t: TrackSummary) => (t.language && t.language !== 'und' ? t.language : '')
const trackLabel = (t: TrackSummary, i: number) => [t.name || `Track ${i + 1}`, lang(t), t.label].filter(Boolean).join(', ')

export class MkvPlaybackEngine {
  private worker: Worker | null = null
  private ms: MediaSource | null = null
  private sb: SourceBuffer | null = null
  private objectUrl: string | null = null
  private queue: ArrayBuffer[] = []
  private init: ArrayBuffer | null = null
  private gen = 0
  private paused = false
  private ended = false
  private destroyed = false
  private flushing = false
  private shift = 0
  private durationSec: number | null = null
  private tracks: TrackSummary[] = []
  private audioTrack: number | null = null
  private mime = ''
  private opened: ((m: { tracks: TrackSummary[]; durationSec: number | null } | null) => void) | null = null
  private readyResolve: ((m: ReadyMessage | null) => void) | null = null
  private readonly onSeeking = () => this.handleSeeking()
  private readonly onTime = () => this.manageBuffer()
  private readonly onVideoError = () => this.handleVideoError()

  constructor(private video: HTMLVideoElement, private source: EngineSource, private events: EngineEvents = {}) {}

  get shiftSec() {
    return this.shift
  }

  async start(opts: { audioTrack?: number | null; startSec?: number } = {}): Promise<void> {
    try {
      if (typeof MediaSource === 'undefined' || typeof Worker === 'undefined') {
        return this.fail('no_mse', 'This browser cannot play MKV files directly (it has no Media Source Extensions, which is the case on iPhones). Convert the file to MP4, or use a computer or an Android phone.')
      }
      this.worker = new Worker(new URL('./mkv/mkv-worker.ts', import.meta.url), { type: 'module' })
      this.worker.onmessage = (e: MessageEvent) => this.onWorker(e.data)
      this.worker.onerror = () => {
        this.releaseWaiters()
        this.fail('parse', 'The MKV reader stopped unexpectedly.')
      }
      const info = await new Promise<{ tracks: TrackSummary[]; durationSec: number | null } | null>((resolve) => {
        this.opened = resolve
        this.worker!.postMessage({ type: 'open', url: this.source.url, file: this.source.file })
      })
      if (!info || this.destroyed) return
      this.tracks = info.tracks
      this.durationSec = info.durationSec
      const audio = opts.audioTrack !== undefined ? opts.audioTrack : this.chooseAudio()
      await this.begin(audio, opts.startSec ?? 0)
    } catch {
      // errors are reported through onWorker / fail
    }
  }

  /** Picks the audio track the browser can decode: the default one if possible, then the first playable one. */
  private chooseAudio(): number | null {
    const video = this.tracks.find((t) => t.kind === 'video' && t.supported)
    const audios = this.tracks.filter((t) => t.kind === 'audio')
    const playable = (t: TrackSummary) => t.supported && !!t.codecString && typeOk(`audio/mp4; codecs="${t.codecString}"`)
    const pick = audios.find((t) => t.isDefault && playable(t)) ?? audios.find(playable) ?? null
    const options: AudioOption[] = audios.map((t, i) => ({
      track: t.number, label: trackLabel(t, i), language: lang(t), playable: playable(t),
      reason: playable(t) ? undefined : t.supported ? `${t.label} sound is not supported by this browser.` : t.reason,
    }))
    const unplayable = audios.filter((t) => !playable(t))
    let notice = ''
    if (video && !pick && audios.length > 0) {
      notice = `This file has no sound this browser can play (${unplayable.map((t) => t.label).join(', ')}). The video plays without sound. Convert the sound to AAC on your computer to hear it.`
    } else if (unplayable.length > 0) {
      notice = `Some sound tracks are not supported by this browser: ${unplayable.map((t) => t.label).join(', ')}.`
    }
    this.events.onTracks?.({
      audio: options, selectedAudio: pick ? pick.number : null, notice, shiftSec: this.shift,
      subtitles: this.tracks.filter((t) => t.kind === 'subtitle' && t.supported).map((t, i) => ({ track: t.number, label: trackLabel(t, i), language: lang(t) })),
    })
    return pick ? pick.number : null
  }

  private async begin(audioTrack: number | null, startSec: number) {
    if (!this.worker) return
    this.audioTrack = audioTrack
    this.gen++
    const gen = this.gen
    const ready = await new Promise<ReadyMessage | null>((resolve) => {
      this.readyResolve = resolve
      this.worker!.postMessage({ type: 'start', audioTrack, startSec, gen })
    })
    if (!ready || this.destroyed || gen !== this.gen) return
    this.shift = ready.shiftSec
    this.mime = ready.mime
    this.init = ready.init
    this.events.onTracks?.({
      audio: this.currentAudioOptions(), selectedAudio: audioTrack, notice: '', shiftSec: this.shift, subtitles: this.tracks.filter((t) => t.kind === 'subtitle' && t.supported).map((t, i) => ({ track: t.number, label: trackLabel(t, i), language: lang(t) })),
    })

    // Is the browser able to decode what the file contains? Name the codec that is the problem.
    const vOk = !ready.videoCodec || typeOk(`video/mp4; codecs="${ready.videoCodec}"`)
    if (!vOk) {
      const label = this.tracks.find((t) => t.kind === 'video')?.label ?? ready.videoCodec ?? 'video'
      return this.fail('unsupported_video', `This browser cannot play ${label} video (${ready.videoCodec}). Try another browser (HEVC works in Edge and Safari; AV1 in recent Chrome, Edge and Firefox), or convert the video to H.264.`, [ready.videoCodec!])
    }
    if (!typeOk(this.mime)) {
      return this.fail('unsupported_codec', `This browser cannot play this combination of codecs (${this.mime}). Convert the file to MP4 (H.264 + AAC).`, [this.mime])
    }
    this.attachMediaSource()
  }

  private currentAudioOptions(): AudioOption[] {
    return this.tracks.filter((t) => t.kind === 'audio').map((t, i) => {
      const playable = t.supported && !!t.codecString && typeOk(`audio/mp4; codecs="${t.codecString}"`)
      return { track: t.number, label: trackLabel(t, i), language: lang(t), playable, reason: playable ? undefined : t.supported ? `${t.label} sound is not supported by this browser.` : t.reason }
    })
  }

  private attachMediaSource() {
    const ms = new MediaSource()
    this.ms = ms
    this.objectUrl = URL.createObjectURL(ms)
    this.video.src = this.objectUrl
    this.video.addEventListener('seeking', this.onSeeking)
    this.video.addEventListener('timeupdate', this.onTime)
    this.video.addEventListener('error', this.onVideoError)
    ms.addEventListener('sourceopen', () => {
      if (this.destroyed || this.ms !== ms || this.sb) return
      try {
        const sb = ms.addSourceBuffer(this.mime)
        this.sb = sb
        if (this.durationSec !== null) ms.duration = this.durationSec + this.shift
        sb.addEventListener('updateend', () => this.pump())
        sb.addEventListener('error', () => this.fail('decode', 'The browser rejected part of this video. The file may be damaged or use an unusual encoding.'))
        this.queue.unshift(this.init!.slice(0))
        this.pump()
        this.events.onReady?.()
      } catch {
        this.fail('unsupported_codec', `This browser cannot play this combination of codecs (${this.mime}).`, [this.mime])
      }
    })
  }

  private onWorker(m: WorkerMessage) {
    if (this.destroyed) return
    switch (m.type) {
      case 'opened':
        this.opened?.(m)
        this.opened = null
        break
      case 'ready':
        this.readyResolve?.(m)
        this.readyResolve = null
        break
      case 'segment':
        if (m.gen !== this.gen) return
        this.queue.push(m.data)
        this.pump()
        break
      case 'subtitles':
        if (m.gen !== this.gen) return
        this.events.onSubtitles?.(m.track, m.cues.map((c) => ({ ...c, start: c.start + this.shift, end: c.end + this.shift })))
        break
      case 'eos':
        if (m.gen === this.gen) {
          this.ended = true
          this.pump()
        }
        break
      case 'error':
        this.releaseWaiters()
        this.fail(m.code === 'no_range' ? 'no_range' : m.code === 'network' ? 'network' : m.code === 'aborted' ? 'aborted' : 'parse', m.message)
        break
    }
  }

  /** Lets start() and begin() finish when the reader reports a problem, instead of waiting for ever. */
  private releaseWaiters() {
    this.opened?.(null)
    this.opened = null
    this.readyResolve?.(null)
    this.readyResolve = null
  }

  private pump() {
    const sb = this.sb
    if (!sb || sb.updating || this.destroyed || !this.ms || this.ms.readyState === 'closed') return
    if (this.flushing) {
      // after a jump the old buffer is emptied and the format header is sent again
      this.flushing = false
      try {
        sb.remove(0, Infinity)
        this.queue.unshift(this.init!.slice(0))
        return
      } catch {}
    }
    const next = this.queue.shift()
    if (next) {
      try {
        sb.appendBuffer(next)
      } catch (e) {
        if ((e as DOMException).name === 'QuotaExceededError') {
          this.queue.unshift(next)
          this.trimBehind(true)
          this.setPaused(true)
        } else {
          this.fail('decode', 'The browser could not accept this video data.')
        }
      }
      return
    }
    if (this.ended && this.ms.readyState === 'open') {
      try {
        this.ms.endOfStream()
      } catch {}
    }
    this.manageBuffer()
  }

  private bufferedRange(at: number): [number, number] | null {
    const b = this.video.buffered
    for (let i = 0; i < b.length; i++) if (at >= b.start(i) - 0.15 && at <= b.end(i) + 0.05) return [b.start(i), b.end(i)]
    return null
  }

  private setPaused(p: boolean) {
    if (p === this.paused) return
    this.paused = p
    this.worker?.postMessage({ type: p ? 'pause' : 'resume' })
  }

  private trimBehind(force = false) {
    const sb = this.sb
    if (!sb || sb.updating || this.video.buffered.length === 0) return
    const start = this.video.buffered.start(0)
    const cut = this.video.currentTime - KEEP_BEHIND
    if (cut - start > (force ? 1 : 15)) {
      try {
        sb.remove(start, cut)
      } catch {}
    }
  }

  /** Keeps about 20 to 45 seconds buffered ahead (so memory stays small), and drops what was already watched. */
  private manageBuffer() {
    if (this.destroyed || !this.sb) return
    const range = this.bufferedRange(this.video.currentTime)
    const ahead = range ? range[1] - this.video.currentTime : 0
    if (ahead > AHEAD_MAX) this.setPaused(true)
    else if (ahead < AHEAD_MIN && !this.ended) this.setPaused(false)
    this.trimBehind()
  }

  private handleSeeking() {
    const t = this.video.currentTime
    if (this.bufferedRange(t)) {
      this.manageBuffer()
      return
    }
    // The wanted moment is not buffered: tell the worker to start there (using the file's seek index).
    this.gen++
    this.queue = []
    this.ended = false
    this.paused = false
    this.flushing = true
    try {
      if (this.sb?.updating) this.sb.abort()
    } catch {}
    this.worker?.postMessage({ type: 'seek', gen: this.gen, startSec: Math.max(0, t - this.shift) })
    this.pump()
  }

  private handleVideoError() {
    const code = this.video.error?.code
    if (code === 3 || code === 4) {
      const codecs = this.mime.replace(/^.*codecs="/, '').replace(/"$/, '').split(',')
      this.fail('decode', `The browser could not decode this video (${codecs.join(', ')}). The file may use an encoding profile this browser does not support.`, codecs)
    }
  }

  /** Switches the sound track by restarting playback at the current position. */
  async setAudioTrack(track: number) {
    if (this.destroyed || track === this.audioTrack) return
    const t = Math.max(0, this.video.currentTime - this.shift)
    const wasPlaying = !this.video.paused
    this.teardownMediaSource()
    this.queue = []
    this.ended = false
    this.paused = false
    this.sb = null
    await this.begin(track, t)
    const resume = () => {
      this.video.removeEventListener('loadedmetadata', resume)
      this.video.currentTime = t + this.shift
      if (wasPlaying) void this.video.play().catch(() => {})
    }
    this.video.addEventListener('loadedmetadata', resume)
  }

  private fail(code: EngineErrorCode, message: string, codecs?: string[]) {
    if (this.destroyed) return
    this.events.onError?.({ code, message, codecs, canConvertLocally: code !== 'aborted' })
  }

  private teardownMediaSource() {
    this.video.removeEventListener('seeking', this.onSeeking)
    this.video.removeEventListener('timeupdate', this.onTime)
    this.video.removeEventListener('error', this.onVideoError)
    try {
      if (this.ms && this.ms.readyState === 'open') this.ms.endOfStream()
    } catch {}
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl)
    this.objectUrl = null
    this.ms = null
  }

  /** Frees everything: the worker, the buffers, the memory address and the file reader. */
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.worker?.postMessage({ type: 'close' })
    this.worker?.terminate()
    this.worker = null
    this.teardownMediaSource()
    this.queue = []
    this.init = null
    this.sb = null
    this.video.removeAttribute('src')
    try {
      this.video.load()
    } catch {}
  }
}

type ReadyMessage = { type: 'ready'; gen: number; mime: string; init: ArrayBuffer; videoCodec: string | null; audioCodec: string | null; shiftSec: number; durationSec: number | null }
type WorkerMessage =
  | { type: 'opened'; tracks: TrackSummary[]; durationSec: number | null }
  | ReadyMessage
  | { type: 'segment'; gen: number; data: ArrayBuffer }
  | { type: 'subtitles'; gen: number; track: number; cues: Cue[] }
  | { type: 'eos'; gen: number }
  | { type: 'error'; code: string; message: string }
