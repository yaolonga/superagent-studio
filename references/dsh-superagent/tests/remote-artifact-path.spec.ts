import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveRemoteInboundAttachment } from '../src/app/remote-artifact-path.ts'

let dir: string
let ticketDir: string
let attachmentDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remote-artifact-path-'))
  ticketDir = join(dir, 'ticket')
  attachmentDir = join(ticketDir, '.dsh-attachments')
  mkdirSync(attachmentDir, { recursive: true })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('remote inbound artifact path boundary', () => {
  it('allows a regular file in the current Ticket attachment directory', () => {
    const image = join(attachmentDir, 'photo.png')
    writeFileSync(image, 'image')
    expect(resolveRemoteInboundAttachment(ticketDir, image)).toBe(image)
  })

  it('rejects control-plane state files even when they belong to the same Profile', () => {
    const secret = join(dir, 'credentials.json')
    writeFileSync(secret, 'secret')
    expect(() => resolveRemoteInboundAttachment(ticketDir, secret)).toThrow('ARTIFACT_PATH_DENIED')
  })

  it('rejects traversal, missing files, missing Ticket workspaces, and directories', () => {
    writeFileSync(join(dir, 'credentials.json'), 'secret')
    expect(() => resolveRemoteInboundAttachment(ticketDir, join(attachmentDir, '..', '..', 'credentials.json')))
      .toThrow('ARTIFACT_PATH_DENIED')
    expect(() => resolveRemoteInboundAttachment(ticketDir, join(attachmentDir, 'missing.png')))
      .toThrow('ARTIFACT_NOT_FOUND')
    expect(() => resolveRemoteInboundAttachment(undefined, join(attachmentDir, 'photo.png')))
      .toThrow('ARTIFACT_TICKET_WORKSPACE_REQUIRED')
    const nestedDir = join(attachmentDir, 'nested')
    mkdirSync(nestedDir)
    expect(() => resolveRemoteInboundAttachment(ticketDir, nestedDir)).toThrow('ARTIFACT_NOT_FILE')
  })
})
