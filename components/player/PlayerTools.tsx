'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { getSupabase } from '../../lib/supabase'
import { parseSubtitles, type Cue } from '../../lib/subtitles'
import { outlineBtn } from '../../lib/ui'

type SubTrack = { id: string; label: string; cues: Cue[] }

type Props = {
  videoRef: RefObject<HTMLVideoElement | null>
  resetKey: string | null | undefined // when the video changes, added subtitles and speed are cleared
  signedIn: boolean
  showSpeed: boolean // speed is left out in watch rooms, where everyone must stay in sync
  levels?: { index: number; height: number }[]
  audio?: { index: number; name: string; disabled?: boolean }[]
  audioValue?: number | null
  onQuality?: (index: number) => void
  onAudio?: (index: number) => void
  embedded?: SubTrack[] // subtitles found inside the video file itself (MKV)
  notice?: string
}

const select = 'rounded-lg border border-line bg-surface px-2 py-1.5 text-xs text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary'
const small = `${outlineBtn} !px-3 !py-1.5 !text-xs`

// Subtitles, picture-in-picture, speed, and quality / audio choices (HLS and MKV), shown under the video.
export default function PlayerTools({ videoRef, resetKey, signedIn, showSpeed, levels = [], audio = [], audioValue, onQuality, onAudio, embedded = [], notice }: Props) {
  const [added, setAdded] = useState<SubTrack[]>([])
  const [active, setActive] = useState('')
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState('')
  const [showUrl, setShowUrl] = useState(false)
  const [subUrl, setSubUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [pip, setPip] = useState(false)
  const holder = useRef<{ video: HTMLVideoElement; track: TextTrack } | null>(null)

  const all = useMemo<SubTrack[]>(() => [...embedded.map((e) => ({ ...e, label: `${e.label} (in the file)` })), ...added], [embedded, added])
  const chosen = all.find((s) => s.id === active) ?? null

  useEffect(() => {
    setAdded([])
    setActive('')
    setOffset(0)
    setError('')
    const v = videoRef.current
    if (v) v.playbackRate = 1
  }, [resetKey, videoRef])

  useEffect(() => {
    setPip(typeof document !== 'undefined' && 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled)
  }, [])

  // Show the chosen subtitle track on the video, shifted by the chosen offset.
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (!holder.current || holder.current.video !== video) {
      holder.current = { video, track: video.addTextTrack('subtitles', 'SyncFlix subtitles', 'und') }
    }
    const { track } = holder.current
    Array.from(track.cues ?? []).forEach((c) => track.removeCue(c))
    if (!chosen) {
      track.mode = 'disabled'
      return
    }
    for (const c of chosen.cues) {
      const start = Math.max(0, c.start + offset)
      track.addCue(new VTTCue(start, Math.max(start + 0.01, c.end + offset), c.text))
    }
    track.mode = 'showing'
  }, [chosen, offset, videoRef, resetKey])

  const add = useCallback((label: string, text: string) => {
    const cues = parseSubtitles(text)
    if (cues.length === 0) return setError('No subtitles found in that file. Use an .srt or .vtt file saved as UTF-8.')
    setError('')
    const id = `added:${Date.now()}`
    setAdded((prev) => [...prev, { id, label, cues }])
    setActive(id)
  }, [])

  async function onFile(file: File | undefined) {
    if (!file) return
    if (file.size > 2 * 1024 * 1024) return setError('That subtitle file is too large (the limit is 2 MB).')
    add(file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Subtitles', await file.text())
  }

  async function onUrl() {
    setError('')
    setBusy(true)
    try {
      const session = (await getSupabase()?.auth.getSession())?.data.session
      const res = await fetch(`/api/media/subtitle?url=${encodeURIComponent(subUrl.trim())}`, { headers: { Authorization: `Bearer ${session?.access_token ?? ''}` } })
      if (!res.ok) {
        const j = await res.json().catch(() => null)
        return setError(j?.error?.message ?? 'The subtitle file could not be downloaded.')
      }
      add('Subtitles from link', await res.text())
      setSubUrl('')
      setShowUrl(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3 rounded-2xl border border-line bg-card p-3" aria-label="Player tools">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1.5">
          <span className="text-muted">Subtitles</span>
          <select className={select} value={active} onChange={(e) => setActive(e.target.value)}>
            <option value="">Off</option>
            {all.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        <label className={`${small} cursor-pointer`}>
          Add file
          <input type="file" accept=".srt,.vtt,text/vtt,application/x-subrip,text/plain" className="sr-only" onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        {signedIn && <button type="button" onClick={() => setShowUrl(!showUrl)} className={small}>Add from link</button>}
        {chosen && (
          <span className="flex items-center gap-1" role="group" aria-label="Subtitle timing">
            <button type="button" onClick={() => setOffset(Math.round((offset - 0.5) * 10) / 10)} className={small} aria-label="Show subtitles 0.5 seconds earlier">-0.5s</button>
            <span className="min-w-[3.5rem] text-center text-muted">{offset > 0 ? '+' : ''}{offset}s</span>
            <button type="button" onClick={() => setOffset(Math.round((offset + 0.5) * 10) / 10)} className={small} aria-label="Show subtitles 0.5 seconds later">+0.5s</button>
          </span>
        )}
        {showSpeed && (
          <label className="flex items-center gap-1.5">
            <span className="text-muted">Speed</span>
            <select className={select} defaultValue="1" onChange={(e) => { if (videoRef.current) videoRef.current.playbackRate = Number(e.target.value) }}>
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => <option key={r} value={r}>{r}x</option>)}
            </select>
          </label>
        )}
        {levels.length > 1 && (
          <label className="flex items-center gap-1.5">
            <span className="text-muted">Quality</span>
            <select className={select} defaultValue={-1} onChange={(e) => onQuality?.(Number(e.target.value))}>
              <option value={-1}>Auto</option>
              {levels.map((l) => <option key={l.index} value={l.index}>{l.height}p</option>)}
            </select>
          </label>
        )}
        {audio.length > 1 && (
          <label className="flex items-center gap-1.5">
            <span className="text-muted">Audio</span>
            <select className={select} {...(audioValue !== undefined && audioValue !== null ? { value: audioValue } : {})} onChange={(e) => onAudio?.(Number(e.target.value))}>
              {audio.map((a) => <option key={a.index} value={a.index} disabled={a.disabled}>{a.name}{a.disabled ? ' (not supported)' : ''}</option>)}
            </select>
          </label>
        )}
        {pip && <button type="button" onClick={() => videoRef.current?.requestPictureInPicture().catch(() => setError('Picture-in-picture is not available for this video.'))} className={small}>Picture-in-picture</button>}
      </div>
      {showUrl && (
        <div className="mt-3 flex gap-2">
          <label htmlFor="sub-url" className="sr-only">Subtitle link</label>
          <input id="sub-url" className="w-full rounded-lg border border-line bg-surface px-3 py-1.5 text-xs" value={subUrl} onChange={(e) => setSubUrl(e.target.value)} placeholder="https://example.com/subtitles.srt" inputMode="url" />
          <button type="button" disabled={busy || !subUrl.trim()} onClick={onUrl} className={small}>{busy ? 'Loading...' : 'Load'}</button>
        </div>
      )}
      {notice && <p role="status" className="mt-2 text-xs text-yellow-300">{notice}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
    </div>
  )
}
