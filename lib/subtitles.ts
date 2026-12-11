// Reads .srt and .vtt subtitle text into cues (start, end, text). Runs in the browser.

export type Cue = { start: number; end: number; text: string }

function seconds(stamp: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(stamp.trim())
  if (!m) return null
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000
}

export function parseSubtitles(raw: string): Cue[] {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const blocks = text.split(/\n{2,}/)
  const cues: Cue[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at === -1) continue // headers like WEBVTT, NOTE and STYLE blocks have no timing line
    const [from, rest] = lines[at].split('-->')
    const start = seconds(from)
    const end = seconds((rest ?? '').trim().split(/\s+/)[0] ?? '')
    if (start === null || end === null || end <= start) continue
    const body = lines.slice(at + 1).join('\n').replace(/\{\\[^}]*\}/g, '').trim() // drops {\an8} style tags
    if (body) cues.push({ start, end, text: body })
    if (cues.length >= 20000) break
  }
  return cues
}

export function formatClock(total: number): string {
  const s = Math.max(0, Math.floor(total))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

// Decides where playback should resume: not for the first few seconds, and not when nearly finished.
export function resumePoint(position: number | null | undefined, duration: number | null | undefined): number | null {
  if (!position || !Number.isFinite(position) || position < 5) return null
  if (duration && Number.isFinite(duration) && position > duration - 15) return null
  return position
}
