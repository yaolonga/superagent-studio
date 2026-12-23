import { lazy, Suspense } from 'react'
import type { LocalAgentAuthTerminalDialogProps } from './LocalAgentAuthTerminalDialog'

const LocalAgentAuthTerminalDialog = lazy(() =>
  import('./LocalAgentAuthTerminalDialog').then(({ LocalAgentAuthTerminalDialog: Dialog }) => ({
    default: Dialog,
  })),
)

/** Keep xterm and its terminal styles out of the initial Studio bundle until a login starts. */
export function LazyLocalAgentAuthTerminalDialog(props: LocalAgentAuthTerminalDialogProps) {
  const credentialLocation = props.credentialLocation ?? props.location
  return (
    <Suspense
      fallback={
        <div className="modal open">
          <section
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-busy="true"
            aria-labelledby="local-agent-auth-loading-title"
          >
            <header className="modal-head">
              <div>
                <h2 id="local-agent-auth-loading-title">{props.agentName} · CLI 登录</h2>
                <small className="muted">凭据写入：{credentialLocation}</small>
              </div>
            </header>
            <div className="modal-body" role="status" aria-live="polite">
              <span className="spinner" />
              <span>正在加载登录终端…</span>
            </div>
          </section>
        </div>
      }
    >
      <LocalAgentAuthTerminalDialog {...props} />
    </Suspense>
  )
}
