import { AppError, jsonError, jsonOk } from '../../../../lib/server/errors'
import { signStream, STREAM_SIG_TTL_SECONDS } from '../../../../lib/server/crypto'
import { limit, readJson, requireUser } from '../../../../lib/server/request'
import { supabaseStore } from '../../../../lib/server/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// A signed address for watching a PRIVATE video. Only the owner, logged in, can get one; it expires in 12 hours.
export async function POST(req: Request) {
  try {
    const store = supabaseStore()
    const user = await requireUser(req)
    await limit(store, `play-url:${user.id}`, 120, 3600)
    const body = await readJson(req, 500)
    const token = typeof body.token === 'string' ? body.token : ''
    const link = /^[A-Za-z0-9_-]{43}$/.test(token) ? await store.getLinkByToken(token) : null
    if (!link || link.status !== 'active' || link.owner_id !== user.id) {
      throw new AppError(403, 'private', 'This video is private. Only its owner can watch it, after logging in.')
    }
    const exp = Math.floor(Date.now() / 1000) + STREAM_SIG_TTL_SECONDS
    return jsonOk({ query: `e=${exp}&s=${signStream(token, exp)}`, expires_in: STREAM_SIG_TTL_SECONDS })
  } catch (e) {
    return jsonError(e)
  }
}
