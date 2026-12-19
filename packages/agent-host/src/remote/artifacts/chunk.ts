import { Buffer } from 'node:buffer'
import { REMOTE_BINARY_MESSAGE_LIMIT } from '@superagent-studio/contracts/remote-protocol'

// One WebSocket message: ASCII DSH, version, UUID bytes, uint64 BE offset, then raw file bytes.
const PREFIX = Buffer.from([0x44, 0x53, 0x48, 1])
const HEADER_BYTES = 28
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const ARTIFACT_CHUNK_LIMIT = REMOTE_BINARY_MESSAGE_LIMIT - HEADER_BYTES

export interface ArtifactChunk {
  readonly transferId: string
  readonly offset: number
  readonly bytes: Uint8Array
}

function validateRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + length)) {
    throw new RangeError('Invalid artifact chunk offset')
  }
  if (length < 1 || length > ARTIFACT_CHUNK_LIMIT) throw new RangeError('Invalid artifact chunk size')
}

export function encodeArtifactChunk(chunk: ArtifactChunk): Uint8Array {
  const { transferId, offset, bytes } = chunk
  if (!UUID.test(transferId)) throw new TypeError('Invalid artifact transfer ID')
  validateRange(offset, bytes.byteLength)
  const frame = Buffer.allocUnsafe(HEADER_BYTES + bytes.byteLength)
  frame.set(PREFIX)
  frame.set(Buffer.from(transferId.replaceAll('-', ''), 'hex'), 4)
  frame.writeBigUInt64BE(BigInt(offset), 20)
  frame.set(bytes, HEADER_BYTES)
  return frame
}

export function decodeArtifactChunk(frame: Uint8Array): ArtifactChunk {
  const payloadSize = frame.byteLength - HEADER_BYTES
  validateRange(0, payloadSize)
  const data = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
  if (!data.subarray(0, PREFIX.length).equals(PREFIX)) throw new TypeError('Unsupported artifact chunk header')
  const rawId = data.toString('hex', 4, 20)
  const transferId = [rawId.slice(0, 8), rawId.slice(8, 12), rawId.slice(12, 16), rawId.slice(16, 20), rawId.slice(20)].join('-')
  const offset = Number(data.readBigUInt64BE(20))
  validateRange(offset, payloadSize)
  return { transferId, offset, bytes: data.subarray(HEADER_BYTES) }
}
