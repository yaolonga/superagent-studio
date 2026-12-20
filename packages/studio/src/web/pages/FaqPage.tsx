import { useState } from 'react'

interface FaqPageProps {
  onToast: (msg: string, err?: boolean) => void
}

const SSH_TUNNEL_CMD = 'ssh -L <端口>:127.0.0.1:<端口> <用户名>@<服务器IP>'

export function FaqPage({ onToast }: FaqPageProps) {
  const [copied, setCopied] = useState(false)

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(SSH_TUNNEL_CMD)
      setCopied(true)
      onToast('已复制 SSH 端口转发命令模板')
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      onToast('复制失败，请手动选中命令复制', true)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="card">
        <div className="card-head">
          <h2>1 · 远程访问时，DSH 面板点击登录跳转认证页后很快关闭并提示失败</h2>
          <span className="spacer" />
          <span className="tag warn">高频问题</span>
        </div>
        <p className="muted" style={{ margin: '0 0 10px', lineHeight: 1.7 }}>
          <b>原因：</b>DSH 的 DeepSeek 账号 OAuth 登录插件硬编码只允许本机回环地址（
          <code>http://127.0.0.1:&lt;端口&gt;</code> 或 <code>http://localhost:&lt;端口&gt;</code>
          ）作为回调地址。通过远程地址或反代地址发起登录时，DSH 后端会直接拒绝请求，前端随即关闭刚打开的认证标签页。
        </p>
        <p style={{ margin: '0 0 8px', fontWeight: 500 }}>解决方法（首次登录执行一次即可）：</p>
        <ol style={{ margin: '0 0 12px', paddingLeft: 20, lineHeight: 1.8 }}>
          <li>
            在你的<b>本地电脑</b>终端执行 SSH 端口转发，将远程服务器上的 profile 端口映射到本机：
            <div className="row" style={{ marginTop: 6, marginBottom: 4, gap: 8, alignItems: 'center' }}>
              <pre style={{ margin: 0, flex: 1, padding: '8px 12px' }}>{SSH_TUNNEL_CMD}</pre>
              <button type="button" className="sm" onClick={copyCommand}>
                {copied ? '已复制' : '复制模板'}
              </button>
            </div>
            <span className="muted" style={{ fontSize: 12 }}>
              将 <code>&lt;端口&gt;</code> 替换为该 profile 对应的端口（如 <code>3082</code>），
              <code>&lt;用户名&gt;</code> 和 <code>&lt;服务器IP&gt;</code> 替换为实际 SSH 登录信息。
            </span>
          </li>
          <li>
            在左侧进入该 profile 的「面板」，暂时关闭顶栏右侧的<b>「反代」开关</b>，再点击顶栏的<b>「原始」地址</b>
            （会打开 <code>http://127.0.0.1:&lt;端口&gt;/?token=...</code>）。
          </li>
          <li>
            在打开的 <code>127.0.0.1:&lt;端口&gt;</code> 页面中点击登录并完成 DeepSeek 账号授权。此时 OAuth 回调会经由 SSH
            隧道送达远程服务器的 DSH，并将登录凭证持久化保存。
          </li>
          <li>
            登录成功后即可断开 SSH 隧道，重新打开顶栏的<b>「反代」开关</b>，后续在远程地址即可正常使用。
          </li>
        </ol>
        <div className="banner info" style={{ margin: 0 }}>
          <span>
            如果不依赖 DeepSeek 官方账号登录，也可以直接在左侧 <a href="#/g/models">共享模型</a> 中配置自定义 Provider 与
            API Key。
          </span>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>2 · 飞书来源状态显示 error（Feishu event consumer exited (2)）怎么办？</h2>
          <span className="spacer" />
          <span className="tag warn">高频问题</span>
        </div>
        <p className="muted" style={{ margin: '0 0 10px', lineHeight: 1.7 }}>
          <b>原因：</b>飞书事件长连接（<code>lark-cli event consume</code>）为防止消息重复投递，<b>同一个飞书应用（App ID）全局只允许 1 个事件总线长连接在线</b>（报错{' '}
          <code>another event bus is already connected to this app (online_instance_cnt=1)</code>）。当本机与云服务器（或同一台机器的多个非共享总线进程）同时使用同一个飞书应用时，后启动的一方会被拒绝并以退出码{' '}
          <code>2</code> 退出。
        </p>
        <p style={{ margin: '0 0 8px', fontWeight: 500 }}>解决方法（二选一）：</p>
        <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.8 }}>
          <li>
            <b>仅在一台机器运行该应用：</b>停止另一台设备上占用同一飞书应用的 profile 或 <code>lark-cli event</code>{' '}
            进程，等待约数十秒飞书侧释放旧连接后，在当前设备上点击「重启服务」即可恢复为 <code>ready</code>。
          </li>
          <li>
            <b>多台机器同时运行：</b>在飞书开放平台为不同服务器分别创建独立的飞书自建应用（独立的 App ID / App Secret），在左侧{' '}
            <a href="#/g/identity">机器人身份</a> 中填入新应用凭据即可互不抢占连接。
          </li>
        </ul>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>3 · 为什么每个 Profile 都固定监听 127.0.0.1，不能直接绑定局域网 IP？</h2>
        </div>
        <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.8 }}>
          <li>
            DSH 内置的 <code>webserver</code> 禁止绑定 <code>0.0.0.0</code> / <code>::</code> 通配符地址。
          </li>
          <li>
            <code>dsh-superagent</code> 插件强制要求 <code>webserver.host === &quot;127.0.0.1&quot;</code>，且管理接口{' '}
            <code>/orchestrator/api/*</code> 仅放行来自本机回环地址的同源请求。
          </li>
          <li>
            因此所有 profile 统一监听 <code>127.0.0.1:&lt;端口&gt;</code>，远程访问由 SuperAgent Studio 入口端口的{' '}
            <code>/panel/&lt;profile&gt;/</code> 统一反向代理（支持 HTTP 与 WebSocket），服务器防火墙只需放行 SuperAgent Studio
            单一入口端口即可。
          </li>
        </ul>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>4 · 面板顶栏的「反代」开关什么时候开启或关闭？</h2>
        </div>
        <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.8 }}>
          <li>
            <b>开启（默认）：</b>通过 SuperAgent Studio 单一入口地址（<code>/panel/&lt;profile&gt;/</code>）反代访问，适合远程服务器部署、无需开放额外端口，并复用 SuperAgent Studio 登录鉴权。
          </li>
          <li>
            <b>关闭：</b>面板与「新标签打开」切换为直连 <code>http://127.0.0.1:&lt;端口&gt;/</code>，适合本机直接使用或配合 SSH 端口转发完成首次账号登录。
          </li>
        </ul>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>5 · 插件市场加载失败或 GitHub 访问超时怎么办？</h2>
        </div>
        <p className="muted" style={{ margin: 0, lineHeight: 1.75 }}>
          请前往左侧 <a href="#/g/doctor">环境</a> 页面配置网络代理并点击测试连通性。保存后，一键初始化、插件市场索引与下载、版本更新检查以及{' '}
          <code>gh</code> CLI 都会自动使用该代理；如需在 profile 运行时也走代理，可启用内置的 <code>dsh-network-proxy</code> 插件。
        </p>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>6 · 修改模型、同步插件或更新版本后为什么没有立刻生效？</h2>
        </div>
        <p className="muted" style={{ margin: 0, lineHeight: 1.75 }}>
          为避免中断正在执行中的任务，SuperAgent Studio <b>不会自动重启</b>正在运行的 profile。配置变更后顶部会出现「待重启生效」提示条，确认任务空闲后手动点击对应 profile 的「重启服务」即可生效。
        </p>
      </div>
    </div>
  )
}
