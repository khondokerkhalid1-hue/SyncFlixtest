'use client'

import { DragEvent, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import Logo from '../../components/Logo'
import PlayerTools from '../../components/player/PlayerTools'
import EngineErrorBox from '../../components/player/EngineErrorBox'
import { useMkv } from '../../components/player/useMkv'
import { useResume } from '../../components/player/useResume'
import { useAuth } from '../../components/AuthProvider'
import { detectFile, pickEngine, type Detection } from '../../lib/player/detect'
import { formatBytes } from '../../lib/drive-client'
import { formatClock } from '../../lib/subtitles'

const NAMES: Record<string, string> = { mp4: 'MP4', webm: 'WebM', mkv: 'MKV (Matroska)', hls: 'HLS playlist', html: 'a web page', unknown: 'an unknown format' }

export default function PlayPage() {
  const { user, loading: authLoading } = useAuth()
  const videoRef = useRef<HTMLVideoElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [det, setDet] = useState<Detection | null>(null)
  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [dragging, setDragging] = useState(false)

  const engine = det ? pickEngine(det.container) : 'none'
  const mkv = useMkv(videoRef, file && det?.container === 'mkv' ? { file } : null, engine === 'mkv')
  const fileKey = file ? `local:${file.name}:${file.size}:${file.lastModified}` : ''
  const { resumedAt, clearResume } = useResume(videoRef, fileKey, { signedIn: Boolean(user), ready: !authLoading, enabled: Boolean(det) && engine !== 'none' })

  async function choose(f: File | undefined) {
    if (!f) return
    setFile(f)
    setDet(null)
    setMessage('')
    const d = await detectFile(f)
    setDet(d)
    const e = pickEngine(d.container)
    if (e === 'hls') setMessage('This is a streaming playlist (.m3u8). It only works with a web address, because the video pieces are separate files. Paste its address into a watch room instead.')
    else if (e === 'none') setMessage(`This does not look like a video file (it looks like ${NAMES[d.container]}). Choose an MP4, WebM or MKV file.`)
  }

  // MP4 and WebM files are played by the browser itself; the file never leaves this device.
  useEffect(() => {
    if (!file || !det || pickEngine(det.container) !== 'native') {
      setObjectUrl(null)
      return
    }
    const url = URL.createObjectURL(file)
    setObjectUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file, det])

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    setDragging(false)
    void choose(e.dataTransfer.files?.[0])
  }

  const showPlayer = Boolean(file && det && engine !== 'none' && engine !== 'hls')

  return (
    <main className="mx-auto min-h-screen max-w-4xl px-4 py-8 sm:px-6">
      <Link href="/" aria-label="SyncFlix home" className="inline-block rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        <Logo />
      </Link>
      <h1 className="mt-8 text-3xl font-extrabold tracking-tight">Play a file from this device</h1>
      <p className="mt-2 max-w-2xl text-muted">
        Choose a video on your computer or phone: MP4, WebM or MKV. It plays right here and is <strong className="text-foreground">never uploaded</strong>. Only use videos you own or may watch.
      </p>

      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`mt-6 rounded-2xl border border-dashed p-6 text-center ${dragging ? 'border-primary bg-primary/10' : 'border-line bg-card'}`}
      >
        <label className="inline-flex cursor-pointer items-center justify-center rounded-xl bg-brand-gradient px-5 py-3 text-sm font-semibold text-white shadow-lg shadow-primary/25 focus-within:ring-2 focus-within:ring-primary">
          Choose a video file
          <input type="file" accept="video/*,.mkv,.mka,.mp4,.m4v,.webm,.mov" className="sr-only" onChange={(e) => void choose(e.target.files?.[0])} />
        </label>
        <p className="mt-3 text-xs text-muted">or drag a file here</p>
      </div>

      {file && (
        <p className="mt-4 text-sm text-muted" role="status">
          {file.name}, {formatBytes(file.size)}
          {det ? `, detected as ${NAMES[det.container]} from ${det.via === 'signature' ? 'the file contents' : det.via === 'mime' ? 'its type label' : 'its name'}` : ', checking...'}
        </p>
      )}
      {message && <p role="alert" className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{message}</p>}

      {showPlayer && (
        <div className="mt-6">
          <div className="overflow-hidden rounded-2xl border border-line bg-black">
            {/* A file from the person's own device has no caption file we could attach; they can add subtitles below. */}
            <video
              ref={videoRef}
              className="aspect-video w-full"
              controls
              playsInline
              preload="metadata"
              src={engine === 'native' ? (objectUrl ?? undefined) : undefined}
              onError={engine === 'native' ? () => setMessage('This browser could not play that file. It may use a format or codec the browser does not support.') : undefined}
            />
          </div>
          {resumedAt !== null && (
            <p role="status" className="mt-3 text-sm text-muted">
              Resumed from {formatClock(resumedAt)}.{' '}
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => { if (videoRef.current) videoRef.current.currentTime = 0; clearResume() }}>Start over</button>
            </p>
          )}
          {engine === 'mkv' && mkv.error && <EngineErrorBox error={mkv.error} offerLocal={false} />}
          <PlayerTools
            videoRef={videoRef}
            resetKey={fileKey}
            signedIn={Boolean(user)}
            showSpeed
            audio={engine === 'mkv' ? mkv.audio.map((a) => ({ index: a.track, name: a.label, disabled: !a.playable })) : []}
            audioValue={engine === 'mkv' ? mkv.selectedAudio : undefined}
            onAudio={mkv.setAudio}
            embedded={engine === 'mkv' ? mkv.subtitles : []}
            notice={engine === 'mkv' ? mkv.notice : ''}
          />
        </div>
      )}
    </main>
  )
}
