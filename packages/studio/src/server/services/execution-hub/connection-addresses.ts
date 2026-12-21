import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { ExecutionHubConnectionAddress } from '../../../shared/types.js'

/** Returns connectable local interface addresses for the configured listener. */
export function listHubConnectionAddresses(
  host: string,
  port: number,
  protocol: 'ws' | 'wss',
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): ExecutionHubConnectionAddress[] {
  const result = new Map<string, ExecutionHubConnectionAddress>()
  const add = (name: string, address: string, explicit = false) => {
    const version = isIP(address)
    const local = explicit && (address === 'localhost' || address === '::1' || (version === 4 && address.startsWith('127.')))
    if (!local && (version ? isUnusableAddress(address, version) : !explicit || !isHostname(address))) return
    const interfaceName = local ? '本机' : name
    const authority = version === 6 ? `[${address}]` : address
    const url = `${protocol}://${authority}:${port}`
    result.set(`${interfaceName}\0${address}`, { interfaceName, address, url })
  }

  if (isWildcardHost(host)) {
    for (const [interfaceName, entries] of Object.entries(interfaces)) {
      for (const entry of entries ?? []) {
        if (!entry.internal && (host !== '0.0.0.0' || isIP(entry.address) === 4)) add(interfaceName, entry.address)
      }
    }
  } else {
    add('已配置地址', host, true)
  }

  return [...result.values()].sort((a, b) => a.interfaceName.localeCompare(b.interfaceName) || a.address.localeCompare(b.address))
}

function isHostname(host: string): boolean {
  return host.length <= 253 && /[a-z]/i.test(host)
    && host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
}

function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '::0'
}

function isUnusableAddress(address: string, version: number): boolean {
  const normalized = address.toLowerCase()
  if (address === '0.0.0.0' || address === '::' || address === '::0' || address === '::1'
    || normalized.startsWith('127.') || normalized.startsWith('169.254.')
    || normalized.startsWith('ff')) return true
  if (version === 4) {
    const firstOctet = Number(address.split('.')[0])
    return firstOctet === 0 || firstOctet >= 224
  }
  const firstSegment = Number.parseInt(normalized.split(':')[0] || '0', 16)
  return (firstSegment & 0xffc0) === 0xfe80
}
