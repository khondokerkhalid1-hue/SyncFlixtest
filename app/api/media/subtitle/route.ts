import { jsonError } from '../../../../lib/server/errors'
import { fetchSubtitleText } from '../../../../lib/server/probe'
import { limit, requireUser } from '../../../../lib/server/request'
import { supabaseStore } from '../../../../lib/server/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Downloads an .srt or .vtt file from a link for the signed-in person (the server does the download,
// with the same address protections as the link check). 60 a hour.
export async function GET(req: Request) {
  try {
    const store = supabaseStore()
    const user = await requireUser(req)
    await limit(store, `subtitle:${user.id}`, 60, 3600)
    const text = await fetchSubtitleText(new URL(req.url).searchParams.get('url') ?? '')
    return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
  } catch (e) {
    return jsonError(e)
  }
}
