import { createConnection, createServer } from 'node:net'

const listenHost = process.argv[2] || '10.1.102.48'
const targetHost = process.argv[3] || '127.0.0.1'
const startPort = Number(process.argv[4] || 19830)
const endPort = Number(process.argv[5] || 19840)

const servers = []

for (let port = startPort; port <= endPort; port++) {
  const server = createServer((client) => {
    const upstream = createConnection({ host: targetHost, port })
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  server.on('error', (error) => {
    console.error(`[port-forward] ${listenHost}:${port} error: ${error.message}`)
  })
  server.listen(port, listenHost, () => {
    console.log(`[port-forward] ${listenHost}:${port} -> ${targetHost}:${port}`)
  })
  servers.push(server)
}

const shutdown = () => {
  for (const server of servers) server.close()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
