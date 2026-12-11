import { jsonError, jsonOk } from '../../../../lib/server/errors'
import { probeVideoUrl } from '../../../../lib/server/probe'
import { limit, readJson, requireUser } from '../../../../lib/server/request'
import { supabaseStore } from '../../../../lib/server/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// "Is this link a real, public, playable video?" Signed-in people only, 30 checks an hour.
export async function POST(req: Request) {
  try {
    const store = supabaseStore()
    const user = await requireUser(req)
    await limit(store, `media-check:${user.id}`, 30, 3600)
    const body = await readJson(req, 3000)
    return jsonOk(await probeVideoUrl(typeof body.url === 'string' ? body.url : ''))
  } catch (e) {
    return jsonError(e)
  }
}
