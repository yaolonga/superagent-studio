import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef, useState } from 'react'
import { AgentStrategyIcon } from '../../components/agent-icons'
import '@xterm/xterm/css/xterm.css'
import '../../styles/local-agent-auth-terminal.css'

export interface LocalAgentAuthTerminalDialogProps {
  agentId: string
  agentName: string
  location: string
  socketUrl?: string
  credentialLocation?: string
  onClose(): void
}

type ControlMessage =
  | { type: 'ready'; instructions: string; cols: number; rows: number }
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode: number; signal: number }
  | { type: 'error'; message: string }

export function LocalAgentAuthTerminalDialog({
  agentId, agentName, location, socketUrl, credentialLocation = location, onClose,
}: LocalAgentAuthTerminalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const terminalHostRef = useRef<HTMLDivElement>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const [status, setStatus] = useState('正在连接 SuperAgent Studio 登录终端…')
  const closedRef = useRef(false)

  useEffect(() => {
    const dialog = dialogRef.current
    const host = terminalHostRef.current
    if (!dialog || !host) return
    dialog.showModal()

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 3000,
      convertEol: false,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: { background: '#10131a', foreground: '#e7eaf0', cursor: '#f4f6fb' },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    requestAnimationFrame(() => fit.fit())

    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(socketUrl ?? `${scheme}//${window.location.host}/ws/local-agent-auth/${encodeURIComponent(agentId)}`)
    socketRef.current = socket
    let ready = false
    const sendResize = () => {
      if (socket.readyState === WebSocket.OPEN && ready) {
        socket.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }))
      }
    }
    const resize = new ResizeObserver(() => {
      fit.fit()
      sendResize()
    })
    resize.observe(host)
    const terminalInput = terminal.onData((data) => {
      if (socket.readyState === WebSocket.OPEN && ready) socket.send(JSON.stringify({ type: 'input', data }))
    })

    socket.addEventListener('open', () => setStatus('终端已连接，等待 CLI 启动…'))
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      let message: ControlMessage
      try {
        message = JSON.parse(event.data) as ControlMessage
      } catch {
        return
      }
      if (message.type === 'ready') {
        ready = true
        setStatus('登录终端运行中')
        terminal.writeln(`\x1b[90m${message.instructions}\x1b[0m`)
        terminal.writeln('')
        fit.fit()
        sendResize()
      } else if (message.type === 'output') {
        terminal.write(message.data)
      } else if (message.type === 'exit') {
        ready = false
        setStatus(
          `CLI 已退出（退出码 ${message.exitCode}${message.signal ? `，信号 ${message.signal}` : ''}）。关闭窗口后会重新检测认证状态。`,
        )
      } else if (message.type === 'error') {
        ready = false
        setStatus(message.message)
        terminal.writeln(`\r\n\x1b[31m[SuperAgent Studio] ${message.message}\x1b[0m`)
      }
    })
    socket.addEventListener('close', (event) => {
      ready = false
      if (event.code !== 1000 && event.code !== 1001)
        setStatus('登录终端连接已关闭；请检查 SuperAgent Studio 是否仍在运行。')
    })
    socket.addEventListener('error', () =>
      setStatus('无法连接登录终端，请确认已登录 SuperAgent Studio 并刷新页面后重试。'),
    )

    return () => {
      resize.disconnect()
      terminalInput.dispose()
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
        socket.close(1000, 'Dialog closed')
      socketRef.current = null
      terminal.dispose()
      dialog.close()
    }
  }, [agentId, socketUrl])

  const close = () => {
    if (closedRef.current) return
    closedRef.current = true
    socketRef.current?.close(1000, 'User closed terminal')
    dialogRef.current?.close()
    onClose()
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-card local-agent-auth-terminal"
      aria-labelledby="local-agent-auth-title"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <header className="modal-head">
        <AgentStrategyIcon id={agentId} size={26} />
        <div className="local-agent-auth-heading">
          <h2 id="local-agent-auth-title">{agentName} · CLI 登录</h2>
          <small className="muted">{location} · 登录凭据由 {credentialLocation} 上的 CLI 写入其配置目录</small>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭登录终端" onClick={close}>
          ✕
        </button>
      </header>
      <div className="modal-body-scroll local-agent-auth-body">
        <output className="muted">{status}</output>
        <div
          ref={terminalHostRef}
          className="local-agent-auth-terminal-host"
          aria-label={`${agentName} 登录终端`}
        />
        <p className="local-agent-auth-footnote">
          终端内容只在当前连接中转发，不会写入 SuperAgent Studio
          日志或配置。完成登录后可关闭此窗口；关闭或断开连接会终止登录 CLI。
        </p>
      </div>
      <footer className="modal-foot">
        <button type="button" onClick={close}>
          关闭并结束 CLI
        </button>
      </footer>
    </dialog>
  )
}
