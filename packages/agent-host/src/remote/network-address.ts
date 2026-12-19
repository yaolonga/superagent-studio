/** Detects the primary reachable LAN IP address for an AgentHost node. */
import { isIP } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'

const VIRTUAL_INTERFACE = /(?:^|[\s_-])(?:docker|br-|veth|virbr|cni|flannel|kube|cali|vmnet|vboxnet|vethernet|wsl|hyper-v|default switch|loopback|tailscale|zerotier|zt|utun|tun|tap|wg)/i

function isPrivateIpv4(address: string): boolean {
  return address.startsWith('10.')
    || address.startsWith('192.168.')
    || /^172\.(?:1[6-9]|2\d|3[01])\./.test(address)
}

function isUsableAddress(address: string): boolean {
  if (!address || isIP(address) === 0) return false
  return !/^(?:0\.|127\.|169\.254\.|fe[89ab][0-9a-f]:|::1?$)/i.test(address)
}

/** Validates an IP string received across a remote protocol boundary. */
export function validNodeIp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64 || isIP(trimmed) === 0) return undefined
  return trimmed
}

/**
 * Selects the best display IP for this machine, preferring non-virtual LAN IPv4
 * interfaces over Docker/WSL/Hyper-V virtual adapters and IPv6 addresses.
 */
export function detectNodeIp(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | undefined {
  const candidates: Array<{ address: string; rank: number; name: string }> = []
  for (const [name, entries] of Object.entries(interfaces)) {
    const virtual = VIRTUAL_INTERFACE.test(name)
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      const address = entry.address.split('%')[0] ?? ''
      if (!isUsableAddress(address)) continue
      const ipv4 = entry.family === 'IPv4' || String(entry.family) === '4' || isIP(address) === 4
      const rank = ipv4
        ? (virtual ? 2 : isPrivateIpv4(address) ? 0 : 1)
        : (virtual ? 4 : 3)
      candidates.push({ address, rank, name })
    }
  }
  candidates.sort((left, right) => left.rank - right.rank || left.name.localeCompare(right.name) || left.address.localeCompare(right.address))
  return candidates[0]?.address
}
