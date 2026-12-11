// Small helpers for writing MP4 boxes.
import { concat } from './byte-source'

export const cat = (...parts: Uint8Array[]) => concat(parts)
export const u8 = (...n: number[]) => Uint8Array.from(n)
export const u16 = (n: number) => u8((n >> 8) & 255, n & 255)
export const u32 = (n: number) => u8(Math.floor(n / 16777216) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255)
export const i32 = (n: number) => u32(n < 0 ? n + 4294967296 : n)
export const u64 = (n: number) => cat(u32(Math.floor(n / 4294967296)), u32(n % 4294967296))
export const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255)

export function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = cat(...parts)
  return cat(u32(8 + body.length), ascii(type), body)
}

export const fullBox = (type: string, version: number, flags: number, ...parts: Uint8Array[]) =>
  box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts)
