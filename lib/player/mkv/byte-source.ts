// Reading a video file in pieces, from a file on the device or from a web address that supports
// HTTP Range requests. The whole file is never loaded into memory.

export interface ByteSource {
  size: number | null
  /** Returns up to `length` bytes starting at `offset` (fewer at the end of the file). */
  read(offset: number, length: number): Promise<Uint8Array>
  close?(): void
}

export class SourceError extends Error {
  constructor(public code: 'no_range' | 'http' | 'network' | 'aborted', message: string) {
    super(message)
  }
}

export class BufferSource implements ByteSource {
  size: number
  constructor(private data: Uint8Array) {
    this.size = data.length
  }
  async read(offset: number, length: number) {
    return this.data.subarray(offset, Math.min(this.data.length, offset + length))
  }
}

export class FileSource implements ByteSource {
  size: number
  constructor(private file: Blob) {
    this.size = file.size
  }
  async read(offset: number, length: number) {
    if (offset >= this.size) return new Uint8Array(0)
    return new Uint8Array(await this.file.slice(offset, Math.min(this.size, offset + length)).arrayBuffer())
  }
}

// Remote files: needs the server to answer Range requests (and, for another website's files, to allow
// other sites to read them: CORS). Nothing here bypasses any login or permission.
export class HttpRangeSource implements ByteSource {
  size: number | null = null
  private controller = new AbortController()
  constructor(private url: string) {}

  async read(offset: number, length: number) {
    if (this.size !== null && offset >= this.size) return new Uint8Array(0)
    let res: Response
    try {
      res = await fetch(this.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, signal: this.controller.signal })
    } catch {
      if (this.controller.signal.aborted) throw new SourceError('aborted', 'Stopped.')
      throw new SourceError('network', 'The video could not be reached. The website may block other sites from reading it (CORS), or you are offline.')
    }
    if (res.status === 416) return new Uint8Array(0)
    if (res.status === 200) {
      await res.body?.cancel()
      throw new SourceError('no_range', 'This server does not support partial downloads (HTTP Range), which are needed to play MKV files without downloading them completely.')
    }
    if (res.status !== 206) {
      await res.body?.cancel()
      throw new SourceError('http', `The server answered with an error (${res.status}).`)
    }
    const total = /\/(\d+)$/.exec(res.headers.get('content-range') ?? '')
    if (total) this.size = Number(total[1])
    return new Uint8Array(await res.arrayBuffer())
  }
  close() {
    this.controller.abort()
  }
}

// Sits between the parser and a ByteSource: reads ahead in chunks so many tiny reads do not become many requests.
export class ChunkedReader {
  private buf: Uint8Array = new Uint8Array(0)
  private start = 0
  bytesRequested = 0 // how much was really read from the source (used by tests and diagnostics)

  constructor(public source: ByteSource, private chunk = 1 << 20) {}

  get size() {
    return this.source.size
  }

  async get(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0)
    const end = this.start + this.buf.length
    if (offset >= this.start && offset + length <= end) return this.buf.subarray(offset - this.start, offset - this.start + length)
    const want = Math.max(length, this.chunk)
    const data = await this.source.read(offset, want)
    this.bytesRequested += data.length
    this.buf = data
    this.start = offset
    return data.subarray(0, Math.min(length, data.length))
  }

  /** Same as get, but fails when the file ends early. */
  async need(offset: number, length: number): Promise<Uint8Array> {
    const data = await this.get(offset, length)
    if (data.length < length) throw new SourceError('http', 'The file ends unexpectedly (it may be damaged or incomplete).')
    return data
  }
}

export const concat = (parts: Uint8Array[]): Uint8Array => {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
