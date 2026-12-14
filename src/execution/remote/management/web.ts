import { createServer } from 'node:http'
import { isIP, type AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'
import { readAgentHostConfig, resolveConfigPath, writeAgentHostConfig } from './config.ts'
import { agentHostStatus, restartAgentHost, startAgentHost, stopAgentHost } from './process.ts'

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentHost 管理</title><style>
:root{font:15px/1.55 system-ui,"Microsoft YaHei",sans-serif;color:#18202b;background:#f5f6f8}*{box-sizing:border-box}body{margin:0}.shell{max-width:980px;margin:32px auto;padding:0 18px}.card{background:white;border:1px solid #e2e5e9;border-radius:12px;padding:22px;margin-bottom:16px;box-shadow:0 1px 3px #00000008}.head{display:flex;align-items:center;gap:12px}.head h1{font-size:20px;margin:0}.spacer{flex:1}.muted{color:#667085;font-size:13px}.status{padding:4px 10px;border-radius:99px;background:#f1f2f4;font-size:13px}.status.on{background:#e8f6ee;color:#18794e}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}.field label{font-size:13px;color:#475467;font-weight:600}input,textarea{font:inherit;width:100%;border:1px solid #d0d5dd;border-radius:7px;padding:9px 11px;background:white;color:inherit}textarea{min-height:180px;font:13px/1.5 ui-monospace,Consolas,monospace;resize:vertical}button{font:inherit;border:1px solid #d0d5dd;border-radius:7px;background:white;padding:8px 13px;cursor:pointer}button.primary{background:#171a20;border-color:#171a20;color:white}button.danger{color:#b42318}.actions{display:flex;gap:8px;flex-wrap:wrap}.message{min-height:22px;color:#475467;font-size:13px;margin-top:10px}@media(max-width:650px){.grid{grid-template-columns:1fr}.head{flex-wrap:wrap}.shell{margin:16px auto}}
</style><body><main class="shell"><section class="card"><div class="head"><h1>AgentHost 管理</h1><span class="spacer"></span><span id="status" class="status">检查状态中</span></div><p class="muted">配置本机执行器节点并管理 AgentHost 进程。管理页面默认只监听本机地址。</p><div class="actions"><button class="primary" onclick="control('start')">Start</button><button onclick="control('restart')">Restart</button><button class="danger" onclick="control('stop')">Stop</button><span id="pid" class="muted"></span></div><div id="message" class="message"></div></section>
<section class="card"><div class="head"><h2>连接配置</h2><span class="spacer"></span><button class="primary" onclick="save()">保存配置</button></div><p class="muted">修改 stateDir、SuperAgent servers、Manager Hub 或直连监听配置。servers 和 hub 可同时配置。</p><div class="grid"><div class="field"><label for="stateDir">State 文件夹</label><input id="stateDir" placeholder="~/.dsh-agent-host"></div><div class="field"><label for="nodeId">节点 ID（留空自动生成）</label><input id="nodeId" placeholder="自动生成并持久化"></div></div><div class="field"><label for="servers">SuperAgent 直连 Servers（JSON 数组）</label><textarea id="servers" spellcheck="false" placeholder='[{"url":"ws://superagent:19830/ws/nodes","token":"..."}]'></textarea></div><div class="grid"><div class="field"><label for="hubUrl">Manager Hub 地址</label><input id="hubUrl" placeholder="wss://manager:3090/ws/execution-hub/node"></div><div class="field"><label for="hubToken">Manager Hub Token</label><input id="hubToken" type="password"></div></div><details><summary>高级：AgentHost 直连服务端模式</summary><div class="grid" style="margin-top:14px"><div class="field"><label for="listenHost">监听 Host</label><input id="listenHost" placeholder="127.0.0.1"></div><div class="field"><label for="listenPort">监听 Port</label><input id="listenPort" type="number" placeholder="19830"></div></div><div class="field"><label for="listenToken">监听 Token</label><input id="listenToken" type="password"></div></details></section></main><script>
const $=id=>document.getElementById(id);async function request(path,method='GET',body){const r=await fetch(path,{method,headers:{'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok)throw Error(data.error||r.statusText);return data}function message(text){$('message').textContent=text}async function load(){try{const c=await request('/api/config');$('stateDir').value=c.stateDir||'';$('nodeId').value=c.nodeId||'';$('servers').value=JSON.stringify(c.servers||[],null,2);$('hubUrl').value=c.hub?.endpointUrl||'';$('hubToken').value=c.hub?.token||'';$('listenHost').value=c.listen?.host||'';$('listenPort').value=c.listen?.port||'';$('listenToken').value=c.listen?.token||'';await refreshStatus()}catch(e){message(e.message)}}
async function refreshStatus(){
  try {
    const s=await request('/api/status')
    $('status').textContent=({starting:'启动中',running:'运行中',stopping:'停止中',stopped:'已停止'})[s.state]||'状态未知'
    $('status').className='status '+(s.running?'on':'')
    $('pid').textContent=s.pid?'PID '+s.pid:''
  }catch(e){
    $('status').textContent='状态未知'
    $('status').className='status'
    $('pid').textContent=''
    message(e.message)
  }
}
async function save(){try{let servers=JSON.parse($('servers').value||'[]');const hubUrl=$('hubUrl').value.trim(),hubToken=$('hubToken').value.trim(),listenHost=$('listenHost').value.trim(),listenPort=Number($('listenPort').value),listenToken=$('listenToken').value.trim();const config={stateDir:$('stateDir').value.trim(),nodeId:$('nodeId').value.trim(),servers,...(hubUrl||hubToken?{hub:{endpointUrl:hubUrl,token:hubToken}}:{}),...(listenHost||listenPort||listenToken?{listen:{host:listenHost,port:listenPort,token:listenToken}}:{})};await request('/api/config','PUT',config);message('配置已保存；运行中的 AgentHost 请执行 Restart 使配置生效')}catch(e){message(e.message)}}async function control(action){try{const r=await request('/api/'+action,'POST');message(r.message||'操作完成');setTimeout(refreshStatus,500)}catch(e){message(e.message)}}load();setInterval(refreshStatus,3000);
</script></body></html>`

export function startAgentHostWeb(configPathInput: string | undefined, entryFile: string, host = '127.0.0.1', port = 19831) {
  if (host !== 'localhost' && !(isIP(host) === 4 && host.startsWith('127.')) && host !== '::1') {
    throw new Error('AgentHost 管理界面仅允许绑定 localhost 或 loopback IP')
  }
  const configPath = resolveConfigPath(configPathInput)
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const json = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }
    try {
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return }
      if (req.method === 'GET' && url.pathname === '/api/config') { json(200, readAgentHostConfig(configPath)); return }
      if (req.method === 'GET' && url.pathname === '/api/status') { json(200, await agentHostStatus(configPath)); return }
      if (req.method === 'PUT' && url.pathname === '/api/config') {
        const body = await readBody(req)
        json(200, { config: writeAgentHostConfig(body, configPath) }); return
      }
      if (req.method === 'POST' && url.pathname === '/api/start') { const pid = await startAgentHost(configPath, entryFile, true); json(200, { ok: true, pid, message: 'AgentHost 已启动' }); return }
      if (req.method === 'POST' && url.pathname === '/api/restart') { const pid = await restartAgentHost(configPath, entryFile, true); json(200, { ok: true, pid, message: 'AgentHost 已重启' }); return }
      if (req.method === 'POST' && url.pathname === '/api/stop') { const stopped = await stopAgentHost(configPath); json(200, { ok: true, message: stopped ? 'AgentHost 已停止' : 'AgentHost 当前未运行' }); return }
      json(404, { error: 'Not Found' })
    } catch (error) { json(400, { error: error instanceof Error ? error.message : String(error) }) }
  })
  server.listen(port, host, () => {
    const address = server.address() as AddressInfo | null
    const actualHost = host === '::1' ? '[::1]' : host
    console.log(`[dsh-agent-host] 管理界面：http://${actualHost}:${address?.port ?? port}`)
  })
  const shutdown = () => server.close()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return server
}

async function readBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

export function isAgentHostWebEntry(entryFile: string): boolean { return import.meta.url === pathToFileURL(entryFile).href }
