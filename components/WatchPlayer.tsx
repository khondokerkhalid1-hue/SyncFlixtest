'use client'

import { FormEvent, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import Logo from './Logo'
import PlayerTools from './player/PlayerTools'
import EngineErrorBox from './player/EngineErrorBox'
import { useContainer } from './player/useContainer'
import { useMkv } from './player/useMkv'
import { useHls } from './player/useHls'
import { useResume } from './player/useResume'
import { useAuth } from './AuthProvider'
import { getSupabase } from '../lib/supabase'
import { formatBytes } from '../lib/drive-client'
import { formatClock } from '../lib/subtitles'
import { inputClass, outlineBtn, primaryBtn } from '../lib/ui'

type Info = { title: string; size_bytes: number }

const REASONS = [
  { value: 'copyright', label: 'Copyright infringement' },
  { value: 'illegal', label: 'Illegal content' },
  { value: 'broken', label: 'The video does not work' },
  { value: 'other', label: 'Something else' },
]

function ReportBox({ token }: { token: string }) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('copyright')
  const [description, setDescription] = useState('')
  const [state, setState] = useState<'idle' | 'sending' | 'done'>('idle')
  const [error, setError] = useState('')

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setState('sending')
    try {
      const session = (await getSupabase()?.auth.getSession())?.data.session
      const res = await fetch('/api/media/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}) },
        body: JSON.stringify({ token, reason, description }),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => null)
        setError(j?.error?.message ?? 'The report could not be sent. Please try again.')
        return setState('idle')
      }
      setState('done')
    } catch {
      setError('The report could not be sent. Check your connection.')
      setState('idle')
    }
  }

  if (state === 'done') return <p role="status" className="mt-6 text-sm text-emerald-300">Thank you. Your report was sent to the site admins.</p>
  return (
    <div className="mt-6">
      <button type="button" onClick={() => setOpen(!open)} className="text-xs text-muted underline underline-offset-2 hover:text-foreground">Report this video</button>
      {open && (
        <form onSubmit={submit} className="mt-3 max-w-lg space-y-3 rounded-2xl border border-line bg-card p-4" noValidate>
          <div>
            <label htmlFor="report-reason" className="text-sm font-medium">Reason</label>
            <select id="report-reason" className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)}>
              {REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="report-text" className="text-sm font-medium">Details (optional)</label>
            <textarea id="report-text" className={`${inputClass} min-h-20`} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} placeholder="For copyright reports: what work is this, and who owns it?" />
          </div>
          {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
          <button type="submit" disabled={state === 'sending'} className={primaryBtn}>{state === 'sending' ? 'Sending...' : 'Send report'}</button>
        </form>
      )}
    </div>
  )
}

export default function WatchPlayer({ token }: { token: string }) {
  const { user, loading: authLoading } = useAuth()
  const videoRef = useRef<HTMLVideoElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const [info, setInfo] = useState<Info | null>(null)
  const [problem, setProblem] = useState('')
  const [loading, setLoading] = useState(true)
  const [sig, setSig] = useState('')
  const [needsLogin, setNeedsLogin] = useState(false)
  const streamUrl = info ? `/api/v/${token}/stream${sig ? `?${sig}` : ''}` : null
  const det = useContainer(streamUrl)
  const hls = useHls(videoRef, streamUrl, det.engine === 'hls')
  const mkv = useMkv(videoRef, streamUrl ? { url: streamUrl } : null, det.engine === 'mkv')
  const { resumedAt, clearResume } = useResume(videoRef, token, { signedIn: Boolean(user), ready: !authLoading, enabled: Boolean(info) })

  const userId = user?.id

  // Private videos need a signed address, which only the logged-in owner can get.
  useEffect(() => {
    if (authLoading) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setProblem('')
      setNeedsLogin(false)
      try {
        let query = ''
        let res = await fetch(`/api/v/${token}/info`)
        let json = await res.json()
        if (!res.ok && json?.error?.code === 'private') {
          if (!userId) {
            if (!cancelled) setNeedsLogin(true)
            return
          }
          const session = (await getSupabase()?.auth.getSession())?.data.session
          const p = await fetch('/api/drive/play-url', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token ?? ''}` }, body: JSON.stringify({ token }) })
          const pj = await p.json()
          if (!p.ok) {
            if (!cancelled) setProblem(pj?.error?.message ?? 'This video is private.')
            return
          }
          query = pj.query
          res = await fetch(`/api/v/${token}/info?${query}`)
          json = await res.json()
        }
        if (cancelled) return
        if (res.ok) {
          setInfo(json)
          setSig(query)
        } else {
          setProblem(json?.error?.message ?? 'This video is not available.')
        }
      } catch {
        if (!cancelled) setProblem('Could not load the video. Check your connection.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [token, authLoading, userId])

  // When playback fails, ask the server WHY (deleted file, Google limits, format) instead of showing a blank player.
  async function explain() {
    try {
      const r = await fetch(`/api/v/${token}/info?check=1${sig ? `&${sig}` : ''}`)
      const j = await r.json()
      const detail = j?.error?.detail ? ` (Google said: ${j.error.detail})` : ''
      setProblem(r.ok ? (j.note ?? 'The video could not be played.') : (j?.error?.message ?? 'The video could not be played.') + detail)
    } catch {
      setProblem('The video could not be played. Check your connection.')
    }
  }

  // Keyboard shortcuts work anywhere on the page, except while typing in a form field or when a button or
  // the video itself has focus (they handle their own keys).
  useEffect(() => {
    if (!info) return
    function onKey(e: globalThis.KeyboardEvent) {
      const v = videoRef.current
      const target = e.target as HTMLElement | null
      if (!v || e.ctrlKey || e.metaKey || e.altKey) return
      if (target && (target === v || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName) || target.isContentEditable)) return
      const keys: Record<string, () => void> = {
        ' ': () => (v.paused ? void v.play() : v.pause()),
        k: () => (v.paused ? void v.play() : v.pause()),
        ArrowRight: () => (v.currentTime += 5),
        ArrowLeft: () => (v.currentTime -= 5),
        l: () => (v.currentTime += 10),
        j: () => (v.currentTime -= 10),
        ArrowUp: () => (v.volume = Math.min(1, v.volume + 0.1)),
        ArrowDown: () => (v.volume = Math.max(0, v.volume - 0.1)),
        m: () => (v.muted = !v.muted),
        f: () => (document.fullscreenElement ? void document.exitFullscreen() : void frameRef.current?.requestFullscreen?.()),
      }
      const action = keys[e.key]
      if (action) {
        e.preventDefault()
        action()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [info])

  return (
    <main className="mx-auto min-h-screen max-w-4xl px-4 py-8 sm:px-6">
      <Link href="/" aria-label="SyncFlix home" className="inline-block rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        <Logo />
      </Link>

      {loading && <p className="mt-10 text-sm text-muted" role="status">Loading...</p>}

      {info && (
        <div className="mt-8">
          <h1 className="break-words text-2xl font-extrabold tracking-tight">{info.title || 'Video'}</h1>
          <p className="mt-1 text-sm text-muted">{formatBytes(info.size_bytes)}, shared from Google Drive through SyncFlix</p>
          <div ref={frameRef} className="mt-6 overflow-hidden rounded-2xl border border-line bg-black">
            {/* Videos come from the owner's Google Drive, which gives us no caption files; viewers can add their own below. */}
            <video ref={videoRef} className="aspect-video w-full" controls playsInline preload="metadata" src={det.nativeSrc} onError={det.engine === 'native' ? explain : undefined} />
          </div>
          {resumedAt !== null && (
            <p role="status" className="mt-3 text-sm text-muted">
              Resumed from {formatClock(resumedAt)}.{' '}
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => { if (videoRef.current) videoRef.current.currentTime = 0; clearResume() }}>Start over</button>
            </p>
          )}
          {det.engine === 'mkv' && mkv.error && <EngineErrorBox error={mkv.error} offerLocal={mkv.error.code !== 'decode'} />}
          <PlayerTools
            videoRef={videoRef}
            resetKey={token}
            signedIn={Boolean(user)}
            showSpeed
            levels={hls.levels}
            audio={det.engine === 'mkv' ? mkv.audio.map((a) => ({ index: a.track, name: a.label, disabled: !a.playable })) : hls.audio}
            audioValue={det.engine === 'mkv' ? mkv.selectedAudio : undefined}
            onQuality={hls.setQuality}
            onAudio={det.engine === 'mkv' ? mkv.setAudio : hls.setAudioTrack}
            embedded={det.engine === 'mkv' ? mkv.subtitles : []}
            notice={det.engine === 'mkv' ? mkv.notice : ''}
          />
          <p className="mt-3 text-xs text-muted">Keyboard: space play or pause, left and right 5 seconds, j and l 10 seconds, up and down volume, m mute, f fullscreen.</p>
        </div>
      )}

      {needsLogin && (
        <div className="mt-8 max-w-md rounded-2xl border border-line bg-card p-6">
          <h1 className="text-xl font-extrabold">This video is private</h1>
          <p className="mt-2 text-sm text-muted">Only its owner can watch it. If it is yours, log in.</p>
          <a href="/login" onClick={() => { try { sessionStorage.setItem('syncflix_next', window.location.pathname) } catch {} }} className={`${primaryBtn} mt-4`}>Log in</a>
        </div>
      )}

      {problem && (
        <p role="alert" className="mt-6 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{problem}</p>
      )}

      {info && <ReportBox token={token} />}
    </main>
  )
}
