import Link from 'next/link'
import type { EngineError } from '../../lib/player/mkv-playback-engine'
import { outlineBtn } from '../../lib/ui'

// Explains why an MKV could not be played, names the codec when known, and offers ways forward.
export default function EngineErrorBox({ error, offerLocal }: { error: EngineError; offerLocal: boolean }) {
  return (
    <div role="alert" className="mt-4 rounded-2xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
      <p>{error.message}</p>
      {error.canConvertLocally && (
        <div className="mt-3 space-y-2 text-xs text-red-100/90">
          <p>
            To watch it anyway, convert it on your own computer (free, nothing is uploaded):{' '}
            <code className="rounded bg-black/30 px-1.5 py-0.5">ffmpeg -i input.mkv -c copy output.mp4</code>
          </p>
          <p>If the sound is not AAC, use <code className="rounded bg-black/30 px-1.5 py-0.5">-c:v copy -c:a aac</code> instead of <code className="rounded bg-black/30 px-1.5 py-0.5">-c copy</code>.</p>
        </div>
      )}
      {offerLocal && (
        <Link href="/play" className={`${outlineBtn} mt-3 !px-4 !py-2 !text-xs`}>Play a file from this device instead</Link>
      )}
    </div>
  )
}
