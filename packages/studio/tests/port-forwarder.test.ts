import { once } from 'node:events'
import { type AddressInfo, type Server, createConnection, createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createPortForwarder, readPortForwardConfig } from '../src/server/services/port-forwarder.js'

const openServer = async (server: Server, port = 0, host = '127.0.0.1') => {
  server.listen(port, host)
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

const closeServer = async (server: Server) => {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}

describe('Manager 端口转发配置', () => {
  it('所有平台默认关闭，必须显式启用并配置非 loopback 监听地址', () => {
    expect(
      readPortForwardConfig({
        env: { SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48' },
      }),
    ).toBeNull()
    expect(readPortForwardConfig({ env: {} })).toBeNull()
    expect(
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48',
          SUPERAGENT_MANAGER_PORT_FORWARD_START: '21000',
          SUPERAGENT_MANAGER_PORT_FORWARD_END: '21001',
        },
      }),
    ).toEqual({ listenHost: '10.1.102.48', targetHost: '127.0.0.1', startPort: 21000, endPort: 21001 })
    expect(
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '0',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48',
        },
      }),
    ).toBeNull()
  })

  it('启用时拒绝缺少监听地址、loopback 地址和非法端口配置', () => {
    expect(() => readPortForwardConfig({ env: { SUPERAGENT_MANAGER_PORT_FORWARD: '1' } })).toThrow(
      '必须显式设置为 IPv4 或 IPv6 地址',
    )
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '127.0.0.1',
        },
      }),
    ).toThrow('非 loopback')
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: 'localhost',
        },
      }),
    ).toThrow('IPv4 或 IPv6 地址')
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '0.0.0.0',
        },
      }),
    ).toThrow('具体网卡 IP')
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48',
          SUPERAGENT_MANAGER_PORT_FORWARD_TARGET_HOST: '0.0.0.0',
        },
      }),
    ).toThrow('目标地址必须是具体 IP')
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48',
          SUPERAGENT_MANAGER_PORT_FORWARD_START: '22000',
          SUPERAGENT_MANAGER_PORT_FORWARD_END: '22000',
        },
        startPort: 22002,
        endPort: 22001,
      }),
    ).toThrow('不能大于')
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48',
        },
        startPort: 70000,
        endPort: 70000,
      }),
    ).toThrow('1024 到 65535')
    expect(() =>
      readPortForwardConfig({
        env: {
          SUPERAGENT_MANAGER_PORT_FORWARD: '1',
          SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '10.1.102.48',
        },
        startPort: 22000,
        endPort: 22128,
      }),
    ).toThrow('不能超过 128')
  })
})

describe('Manager 端口转发器', () => {
  let forwarder: ReturnType<typeof createPortForwarder> | undefined
  let target: Server | undefined
  let client: ReturnType<typeof createConnection> | undefined

  afterEach(async () => {
    client?.destroy()
    await forwarder?.close()
    if (target) await closeServer(target)
    client = undefined
    forwarder = undefined
    target = undefined
  })

  it('双向转发 TCP 数据、关闭活动连接并允许安全重启', async () => {
    target = createServer((socket) => socket.on('data', (data) => socket.write(data)))
    const port = await openServer(target, 0, '127.0.0.2')
    forwarder = createPortForwarder({
      listenHost: '127.0.0.1',
      targetHost: '127.0.0.2',
      startPort: port,
      endPort: port,
    })
    await forwarder.start()

    client = createConnection({ host: '127.0.0.1', port })
    await once(client, 'connect')
    client.write(Buffer.from('studio-forward'))
    const [reply] = await once(client, 'data')
    expect(Buffer.from(reply as Buffer).toString()).toBe('studio-forward')
    expect(forwarder.activePorts).toEqual([port])

    const firstClose = once(client, 'close')
    await forwarder.close()
    await firstClose
    await forwarder.close()
    expect(forwarder.activePorts).toEqual([])

    await forwarder.start()
    const restartedClient = createConnection({ host: '127.0.0.1', port })
    client = restartedClient
    await once(restartedClient, 'connect')
    restartedClient.write(Buffer.from('restart-ok'))
    const [restartedReply] = await once(restartedClient, 'data')
    expect(Buffer.from(restartedReply as Buffer).toString()).toBe('restart-ok')
  })

  it('单个端口冲突时保留其它可用转发端口', async () => {
    const conflict = createServer()
    const firstPort = await openServer(conflict)
    const nextPort = firstPort + 1
    const probe = createServer()
    try {
      await openServer(probe, nextPort)
      await closeServer(probe)
    } catch (error) {
      await closeServer(probe)
      await closeServer(conflict)
      throw error
    }

    try {
      forwarder = createPortForwarder({
        listenHost: '127.0.0.1',
        targetHost: '127.0.0.2',
        startPort: firstPort,
        endPort: nextPort,
      })
      await forwarder.start()
      expect(forwarder.activePorts).toEqual([nextPort])
      expect(forwarder.failures.map(({ port }) => port)).toEqual([firstPort])
    } finally {
      await closeServer(conflict)
    }
  })
})
