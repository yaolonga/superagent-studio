import type { IncomingMessage, ServerResponse } from 'node:http'

export interface ResourceRouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  readBody: (req: IncomingMessage) => Promise<any>
  readRawBody: (req: IncomingMessage) => Promise<Buffer>
  json: (res: ServerResponse, status: number, body: unknown) => void
  assertProfileName: (raw: string) => string
}
