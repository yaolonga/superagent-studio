import { describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { detectNodeIp, validNodeIp } from '../src/execution/remote/network-address.ts'

const iface = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
  family,
  mac: '00:00:00:00:00:00',
  internal,
  cidr: `${address}/${family === 'IPv4' ? 24 : 64}`,
  ...(family === 'IPv6' ? { scopeid: 0 } : {}),
}) as NetworkInterfaceInfo

describe('remote node IP detection', () => {
  it('prefers physical LAN IPv4 over loopback, link-local, Docker, WSL, and IPv6', () => {
    expect(detectNodeIp({
      lo: [iface('127.0.0.1', 'IPv4', true), iface('::1', 'IPv6', true)],
      docker0: [iface('172.17.0.1')],
      'vEthernet (WSL)': [iface('172.28.112.1')],
      eth0: [iface('fe80::1', 'IPv6'), iface('10.1.30.63')],
    })).toBe('10.1.30.63')

    expect(detectNodeIp({
      'vEthernet (Default Switch)': [iface('172.24.16.1')],
      以太网: [iface('169.254.1.2'), iface('10.1.102.48')],
    })).toBe('10.1.102.48')
  })

  it('validates IP addresses received across remote protocol boundaries', () => {
    expect(validNodeIp('10.1.30.63')).toBe('10.1.30.63')
    expect(validNodeIp('2001:db8::1')).toBe('2001:db8::1')
    expect(validNodeIp('localhost.localdomain')).toBeUndefined()
    expect(validNodeIp('')).toBeUndefined()
  })
})
