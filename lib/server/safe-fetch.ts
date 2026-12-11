import 'server-only'
import dns from 'node:dns'
import net from 'node:net'
import { Agent, fetch as undiciFetch, type Response as UResponse } from 'undici'
import { AppError, bad } from './errors'

// ---------------------------------------------------------------------------------------------
// Fetching addresses that people typed in is dangerous: a link can point at the server's own
// network (localhost, cloud metadata, private offices). Everything here refuses non-public
// addresses, checks every redirect, and checks the address at the moment of connecting too.
// ---------------------------------------------------------------------------------------------

const blocked = new net.BlockList()
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as [string, number][]) blocked.addSubnet(addr, prefix, 'ipv4')
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as [string, number][]) blocked.addSubnet(addr, prefix, 'ipv6')

// An IPv4 address written inside an IPv6 address (::ffff:127.0.0.1 or ::ffff:7f00:1) is judged as that IPv4 address.
function mappedV4(ip: string): string | null {
  const lower = ip.toLowerCase()
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  if (dotted) return dotted[1]
  const hex = /^(?:::|(?:0{1,4}:){5})ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  return null
}

export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip)
  if (!family) return false
  if (family === 6) {
    const v4 = mappedV4(ip)
    if (v4) return isPublicAddress(v4)
  }
  return !blocked.check(ip, family === 6 ? 'ipv6' : 'ipv4')
}

export type SafeOptions = {
  // Only used by tests, never by the app: lets a test talk to its own local server.
  allowAddress?: (ip: string) => boolean
  allowHttp?: boolean
  allowAnyPort?: boolean
}

const unsafe = () => new AppError(400, 'unsafe_url', 'That address is not allowed. Use a normal public https:// link.')

export function assertSafeUrl(raw: string, opts: SafeOptions = {}): URL {
  if (typeof raw !== 'string' || raw.length > 2000 || /[\u0000-\u001f\u007f]/.test(raw)) throw bad('That does not look like a valid link.')
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw bad('That does not look like a valid link. It should start with https://')
  }
  const okProtocol = url.protocol === 'https:' || (opts.allowHttp === true && url.protocol === 'http:')
  if (!okProtocol) throw bad('The link must start with https://')
  if (url.username || url.password) throw unsafe()
  if (!opts.allowAnyPort && url.port && url.port !== '443') throw unsafe()
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !net.isIP(host)) throw unsafe()
  const allow = opts.allowAddress ?? isPublicAddress
  if (net.isIP(host) && !allow(host)) throw unsafe()
  return url
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void

// Checked again at connect time, so a name that changes its answer between check and use cannot sneak through.
// If ANY address a name resolves to is not public, the connection is refused.
export function guardedLookup(allow: (ip: string) => boolean, lookup: typeof dns.lookup = dns.lookup) {
  return (hostname: string, options: dns.LookupOptions, cb: LookupCb) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return cb(err, '', 0)
      const list = addresses as unknown as dns.LookupAddress[]
      if (list.length === 0 || list.some((a) => !allow(a.address))) return cb(Object.assign(new Error('blocked_address'), { code: 'EBLOCKED' }), '', 0)
      if (options.all) return cb(null, list)
      return cb(null, list[0].address, list[0].family)
    })
  }
}

export function makeAgent(opts: SafeOptions = {}): Agent {
  return new Agent({ connect: { lookup: guardedLookup(opts.allowAddress ?? isPublicAddress) as never, timeout: 8000 } })
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])
export const MAX_REDIRECTS = 3

export async function safeGet(
  raw: string,
  headers: Record<string, string>,
  opts: SafeOptions = {}
): Promise<{ res: UResponse; finalUrl: URL }> {
  let url = assertSafeUrl(raw, opts)
  const agent = makeAgent(opts)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: UResponse
    try {
      res = await undiciFetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'SyncFlix-link-check', ...headers },
        dispatcher: agent,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      })
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause
      if (cause?.code === 'EBLOCKED' || cause?.message === 'blocked_address') throw unsafe()
      throw new AppError(502, 'unreachable', 'Could not reach that address. Check the link and try again.')
    }
    if (REDIRECTS.has(res.status)) {
      const location = res.headers.get('location')
      await res.body?.cancel()
      if (!location) throw new AppError(502, 'bad_redirect', 'The link redirects nowhere.')
      let next: string
      try {
        next = new URL(location, url).toString()
      } catch {
        throw new AppError(502, 'bad_redirect', 'The link redirects to an invalid address.')
      }
      url = assertSafeUrl(next, opts) // every hop is checked again
      continue
    }
    return { res, finalUrl: url }
  }
  throw new AppError(502, 'too_many_redirects', 'That link redirects too many times.')
}

// Reads at most `max` bytes, then stops downloading.
export async function readUpTo(res: UResponse, max: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = res.body?.getReader()
  if (!reader) return { bytes: new Uint8Array(), truncated: false }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
    if (total > max) {
      truncated = true
      await reader.cancel()
      break
    }
  }
  const all = new Uint8Array(Math.min(total, max))
  let offset = 0
  for (const c of chunks) {
    const take = Math.min(c.length, all.length - offset)
    all.set(c.subarray(0, take), offset)
    offset += take
    if (offset >= all.length) break
  }
  return { bytes: all, truncated }
}
