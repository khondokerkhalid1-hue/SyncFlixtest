import { AppError, bad, jsonError, jsonOk } from '../../../../lib/server/errors'
import { sha256 } from '../../../../lib/server/crypto'
import { clientIp, limit, readJson, requireUser } from '../../../../lib/server/request'
import { supabaseStore } from '../../../../lib/server/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const REASONS = ['copyright', 'illegal', 'broken', 'other']

// Anyone can report a video link, signed in or not (copyright owners are rarely users of the site).
// Reports go to the admins. Limits: 10 per person per hour, and 30 per link per day.
export async function POST(req: Request) {
  try {
    const store = supabaseStore()
    const body = await readJson(req, 4000)
    const token = typeof body.token === 'string' ? body.token : ''
    const reason = typeof body.reason === 'string' ? body.reason : ''
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new AppError(404, 'not_available', 'This video link is not available.')
    if (!REASONS.includes(reason)) throw bad('Choose a reason for the report.')
    if (description.length > 1000) throw bad('The description can be up to 1000 characters.')

    let reporterId: string | null = null
    if (req.headers.get('authorization')) {
      try {
        reporterId = (await requireUser(req)).id
      } catch {
        reporterId = null // a bad login must not stop a report
      }
    }
    await limit(store, `report:ip:${sha256(clientIp(req)).slice(0, 16)}`, 10, 3600)
    await limit(store, `report:tok:${token.slice(0, 16)}`, 30, 86400)
    await store.createMediaReport({ token, reporterId, reason, description })
    return jsonOk({ ok: true }, 201)
  } catch (e) {
    return jsonError(e)
  }
}
