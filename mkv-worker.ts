// Runs in a Web Worker so reading and converting a large MKV never freezes the page.
import { FileSource, HttpRangeSource, SourceError, type ByteSource } from './byte-source'
import { RemuxSession, type OutSegment, type OutSubtitles } from './remux'

type Ctx = { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent) => void) | null }
const ctx = self as unknown as Ctx

type In =
  | { type: 'open'; url?: string; file?: Blob }
  | { type: 'start'; audioTrack: number | null; startSec: number; gen: number }
  | { type: 'seek'; startSec: number; gen: number }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'close' }

let session: RemuxSession | null = null
let source: ByteSource | null = null
let run = 0
let paused = false
let wake: (() => void) | null = null
let current: AsyncGenerator<OutSegment | OutSubtitles> | null = null

const fail = (e: unknown) => {
  const code = e instanceof SourceError ? e.code : 'parse'
  ctx.postMessage({ type: 'error', code, message: e instanceof Error ? e.message : 'The file could not be read.' })
}

async function pump(startSec: number, gen: number) {
  const mine = ++run
  try {
    await current?.return(undefined)
  } catch {}
  current = session!.segments(startSec)
  try {
    for (;;) {
      const next = await current.next()
      if (mine !== run) return
      if (next.done) break
      while (paused && mine === run) await new Promise<void>((r) => (wake = r)) // back-pressure from the page
      if (mine !== run) return
      const o = next.value
      if (o.kind === 'segment') ctx.postMessage({ type: 'segment', gen, data: o.data.buffer, startSec: o.startSec, endSec: o.endSec }, [o.data.buffer as ArrayBuffer])
      else ctx.postMessage({ type: 'subtitles', gen, track: o.track, cues: o.cues })
      // Return to the worker's event loop between pieces, so 'pause' and 'seek' messages from the page are handled promptly.
      await new Promise<void>((r) => setTimeout(r, 0))
    }
    if (mine === run) ctx.postMessage({ type: 'eos', gen })
  } catch (e) {
    if (mine === run) fail(e)
  }
}

ctx.onmessage = async (ev: MessageEvent<In>) => {
  const m = ev.data
  try {
    if (m.type === 'open') {
      source = m.file ? new FileSource(m.file) : new HttpRangeSource(m.url!)
      // HttpRangeSource learns the file size from the first answer
      session = await RemuxSession.open(source, m.file ? 1024 * 1024 : 8 * 1024 * 1024)
      ctx.postMessage({ type: 'opened', tracks: session.tracks, durationSec: session.info.durationSec, size: source.size })
    } else if (m.type === 'start') {
      const prep = session!.prepare(m.audioTrack)
      ctx.postMessage({ type: 'ready', gen: m.gen, ...prep, init: prep.init.buffer }, [prep.init.buffer as ArrayBuffer])
      paused = false
      void pump(m.startSec, m.gen)
    } else if (m.type === 'seek') {
      paused = false
      wake?.()
      void pump(m.startSec, m.gen)
    } else if (m.type === 'pause') {
      paused = true
    } else if (m.type === 'resume') {
      paused = false
      wake?.()
    } else if (m.type === 'close') {
      run++
      paused = false
      wake?.()
      await current?.return(undefined).catch(() => {})
      session?.close()
      session = null
    }
  } catch (e) {
    fail(e)
  }
}
