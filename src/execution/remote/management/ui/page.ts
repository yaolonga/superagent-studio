import { script } from './script.ts'

export const page = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentHost 管理</title>
<style>
:root{
  --bg:#ffffff;--sidebar-bg:#fafafa;--surface:#ffffff;--surface-subtle:#f6f6f8;--surface-hover:#f1f1f4;
  --nav-active:#ebebef;--segment-bg:#f2f2f5;--segment-active:#ffffff;
  --text:#111827;--text-secondary:#4b5563;--text-muted:#71717a;--text-faint:#9ca3af;
  --border:#e5e7eb;--border-subtle:#ececef;--border-strong:#d4d4d8;
  --accent:#18181b;--accent-hover:#27272a;--accent-fg:#ffffff;
  --danger:#b42318;--danger-bg:#fef2f2;--danger-border:#fecaca;
  --shadow-xs:0 1px 2px rgba(0,0,0,.04);
  font:13.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
  color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased
}
:root[data-theme="dark"]{
  --bg:#0e0e11;--sidebar-bg:#141418;--surface:#16161a;--surface-subtle:#1d1d22;--surface-hover:#24242b;
  --nav-active:#26262e;--segment-bg:#1e1e24;--segment-active:#2b2b33;
  --text:#f4f4f5;--text-secondary:#a1a1aa;--text-muted:#71717a;--text-faint:#52525b;
  --border:#27272f;--border-subtle:#202028;--border-strong:#3f3f48;
  --accent:#fafafa;--accent-hover:#e4e4e7;--accent-fg:#111827;
  --danger:#f87171;--danger-bg:rgba(248,113,113,.12);--danger-border:rgba(248,113,113,.3);
  --shadow-xs:0 1px 2px rgba(0,0,0,.35)
}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--text)}
h1,h2,h3,p{margin:0}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}

/* Workbench shell */
.app{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh}
.sidebar{
  background:var(--sidebar-bg);border-right:1px solid var(--border-subtle);
  padding:14px 12px 12px;display:flex;flex-direction:column;gap:14px;
  position:sticky;top:0;height:100vh;user-select:none
}
.brand{display:flex;align-items:center;gap:8px;padding:4px 6px}
.brand-logo{width:20px;height:20px;flex:none;color:var(--text);display:inline-flex;align-items:center;justify-content:center}
.brand-name{font-size:13.5px;font-weight:650;letter-spacing:-.01em;color:var(--text)}
.brand-sub{font-size:12px;font-weight:500;color:var(--text-muted)}
.brand-actions{display:flex;flex-direction:column;gap:8px;padding:0 2px}
.side-primary{width:100%;height:34px;border-radius:8px;font-size:13px;font-weight:500}
.side-status{
  display:flex;align-items:center;justify-content:space-between;gap:8px;
  padding:4px 8px;border-radius:8px;background:var(--surface-subtle);border:1px solid var(--border-subtle);
  font-size:12px
}

.nav-scroll{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:14px}
.nav-group{display:flex;flex-direction:column;gap:2px}
.nav-label{padding:4px 8px;font-size:11.5px;font-weight:500;color:var(--text-faint)}
.nav-item{
  width:100%;height:34px;padding:0 10px;border-radius:8px;border:none;
  background:transparent;color:var(--text-secondary);font-size:13px;font-weight:500;
  display:flex;align-items:center;justify-content:flex-start;gap:9px;text-align:left;cursor:pointer;
  transition:background .12s ease,color .12s ease
}
.nav-item svg{width:15px;height:15px;flex:none;opacity:.75}
.nav-item:hover:not([aria-current="page"]){background:var(--surface-hover);color:var(--text)}
.nav-item[aria-current="page"]{background:var(--nav-active);color:var(--text);font-weight:600}
.nav-item[aria-current="page"] svg{opacity:1}
.nav-badge{margin-left:auto;font-size:11.5px;color:var(--text-muted);font-variant-numeric:tabular-nums}

.sidebar-foot{display:flex;flex-direction:column;gap:8px;padding-top:10px;border-top:1px solid var(--border-subtle)}
.sidebar-path{
  padding:0 6px;font-size:11px;color:var(--text-faint);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap
}
.theme-bar{
  display:grid;grid-template-columns:repeat(3,1fr);gap:2px;padding:3px;
  border-radius:8px;background:var(--segment-bg);border:1px solid var(--border-subtle)
}
.theme-btn{
  height:26px;padding:0 4px;border:none;border-radius:6px;background:transparent;
  color:var(--text-muted);font-size:11.5px;font-weight:500;cursor:pointer
}
.theme-btn:hover{color:var(--text)}
.theme-btn[aria-pressed="true"]{background:var(--segment-active);color:var(--text);box-shadow:var(--shadow-xs)}

/* Right main workbench */
.main{display:flex;flex-direction:column;min-width:0;background:var(--bg)}
.topbar{
  height:52px;padding:0 28px;border-bottom:1px solid var(--border-subtle);
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  position:sticky;top:0;background:var(--bg);z-index:10
}
.topbar-left{display:flex;align-items:center;gap:10px;min-width:0}
.topbar-title{font-size:15px;font-weight:600;color:var(--text)}
.topbar-node{
  padding:2px 8px;border-radius:6px;background:var(--surface-subtle);border:1px solid var(--border-subtle);
  font-size:12px;color:var(--text-muted);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap
}
.topbar-right{display:flex;align-items:center;gap:8px}
.workspace{padding:22px 28px 44px;flex:1;min-width:0}

/* Manager-style headings, bars, buttons */
.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.section-head-left{display:flex;flex-direction:column;gap:4px}
.section-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.section-title-row h2{font-size:15px;font-weight:600}
.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.spacer{flex:1}
.muted{color:var(--text-muted);font-size:12.5px}

.segmented{
  display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:9px;
  background:var(--segment-bg);margin-bottom:14px;flex-wrap:wrap
}
.seg-btn{
  height:28px;padding:0 12px;border:none;border-radius:7px;background:transparent;
  color:var(--text-muted);font-size:12.5px;font-weight:500;cursor:pointer
}
.seg-btn:hover{color:var(--text)}
.seg-btn[aria-selected="true"]{background:var(--segment-active);color:var(--text);box-shadow:var(--shadow-xs)}

.info-bar{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:11px 14px;border-radius:10px;background:var(--surface-subtle);border:1px solid var(--border-subtle);
  margin-bottom:14px
}
.kv-strip{display:flex;align-items:center;gap:18px;flex-wrap:wrap;font-size:12.5px}
.kv-item{display:inline-flex;align-items:center;gap:6px;color:var(--text-secondary)}
.kv-label{color:var(--text-muted)}
.kv-val{color:var(--text);font-weight:500}

.status{
  display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;
  background:var(--surface);border:1px solid var(--border);
  font-size:12px;font-weight:500;color:var(--text-muted)
}
.status::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--text-faint)}
.status.on{border-color:var(--border-strong);color:var(--text)}
.status.on::before{background:var(--accent)}

button{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  height:32px;padding:0 13px;border-radius:8px;border:1px solid var(--border);
  background:var(--surface);color:var(--text);font:inherit;font-size:13px;font-weight:500;
  cursor:pointer;transition:background .12s ease,border-color .12s ease,color .12s ease
}
button:hover:not(:disabled){background:var(--surface-hover);border-color:var(--border-strong)}
button:disabled{opacity:.45;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
button.primary:hover:not(:disabled){background:var(--accent-hover);border-color:var(--accent-hover)}
button.danger{color:var(--text-secondary)}
button.danger:hover:not(:disabled){color:var(--danger);background:var(--danger-bg);border-color:var(--danger-border)}
button.sm{height:28px;padding:0 11px;font-size:12.5px}

/* Form controls */
.grid,.server{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}
.server{grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;align-items:end;margin-bottom:10px}
.field{display:flex;flex-direction:column;gap:5px;font-size:12.5px;color:var(--text-secondary);font-weight:500}
input,select{
  width:100%;height:34px;font:inherit;font-size:13px;min-width:0;
  color:var(--text);background:var(--surface);border:1px solid var(--border);
  border-radius:8px;padding:0 11px;transition:border-color .15s ease,box-shadow .15s ease
}
input:focus,select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px rgba(128,128,128,.16)}
#stateDir,#nodeId,#listenHost,#listenPort,#hubUrl,.url,#listenExample{
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px
}

/* Row cards (Manager executor rows) */
#providers,#unavailableItems{display:flex;flex-direction:column;gap:8px}
.provider{
  border:1px solid var(--border);border-radius:10px;background:var(--surface);
  padding:12px 16px;overflow-wrap:anywhere;transition:border-color .12s ease,background .12s ease
}
.provider:hover{border-color:var(--border-strong)}
.provider summary{cursor:pointer;display:flex;align-items:center;gap:10px;list-style:none;font-weight:500;font-size:13.5px}
.provider summary::-webkit-details-marker{display:none}
.provider summary::before{
  content:'›';font-size:16px;line-height:1;color:var(--text-muted);width:12px;text-align:center;
  transition:transform .15s ease;flex:none
}
.provider[open] summary::before{transform:rotate(90deg)}
.provider summary img{border-radius:4px;flex:none}
.provider .muted,.provider .error{margin:8px 0 0 22px;font-size:12.5px;line-height:1.5}
.provider .actions{margin:10px 0 0 22px}
#unavailableProviders{margin-top:14px}
#unavailableProviders>summary{
  cursor:pointer;color:var(--text-secondary);font-size:13px;font-weight:500;
  padding:6px 2px;user-select:none
}
#unavailableItems{margin-top:8px;max-height:360px;overflow-y:auto}

/* Mode blocks & summary list */
.row-list{display:flex;flex-direction:column;gap:8px}
.row-card{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:12px 16px;border:1px solid var(--border);border-radius:10px;background:var(--surface)
}
.row-card-main{display:flex;flex-direction:column;gap:3px;min-width:0}
.row-card-title{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:500}
section.mode{
  border:1px solid var(--border);border-radius:10px;padding:14px 18px;
  margin-top:10px;background:var(--surface)
}
section.mode h3{font-size:13.5px;font-weight:600}
section.mode p.muted{margin:4px 0 0}
section.mode>div:not([hidden]){margin-top:14px;padding-top:14px;border-top:1px solid var(--border-subtle)}
.switch{display:flex;justify-content:space-between;align-items:center;gap:12px;cursor:pointer;user-select:none}
input[type=checkbox]{
  appearance:none;width:36px;height:20px;border:none;background:var(--border-strong);
  padding:2px;border-radius:999px;cursor:pointer;flex:none;transition:background .18s ease
}
input[type=checkbox]::before{
  content:"";display:block;width:16px;height:16px;border-radius:50%;
  background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18);transition:transform .18s ease
}
:root[data-theme="dark"] input[type=checkbox]::before{background:#18181b}
input[type=checkbox]:checked{background:var(--accent)}
input[type=checkbox]:checked::before{transform:translateX(16px)}

.footer{
  border-top:1px solid var(--border-subtle);padding-top:16px;margin-top:18px;
  display:flex;gap:12px;align-items:center;justify-content:space-between
}
.feedback{font-size:12.5px;overflow-wrap:anywhere}.feedback:not(:empty){
  margin:0 0 12px;padding:9px 12px;border-radius:8px;
  background:var(--surface-subtle);border:1px solid var(--border);color:var(--text-secondary)
}
.error{color:var(--danger)}
.feedback.error:not(:empty){background:var(--danger-bg);border-color:var(--danger-border);color:var(--danger)}
#listenExample{margin:10px 0 0;overflow-wrap:anywhere;white-space:pre-line}

.workspace-list{display:flex;flex-direction:column;gap:9px}
.workspace-card{border:1px solid var(--border);border-radius:11px;background:var(--surface);overflow:hidden}
.workspace-card>summary{display:grid;grid-template-columns:38px minmax(0,1fr) auto 18px;align-items:center;gap:12px;padding:14px 16px;cursor:pointer;list-style:none}
.workspace-card>summary::-webkit-details-marker{display:none}
.workspace-icon{width:38px;height:38px;display:flex;align-items:center;justify-content:center;border-radius:10px;background:var(--surface-subtle);color:var(--text-secondary)}
.workspace-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:13.5px;font-weight:600}
.workspace-title-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:680px}
.workspace-subtitle{margin-top:3px;color:var(--text-muted);font-size:12px;overflow-wrap:anywhere}
.workspace-chevron{color:var(--text-muted);transition:transform .14s ease}
.workspace-card[open] .workspace-chevron{transform:rotate(90deg)}
.workspace-state{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border:1px solid var(--border);border-radius:999px;color:var(--text-muted);font-size:11.5px;white-space:nowrap}
.workspace-state::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--text-faint)}
.workspace-state.active{color:var(--text);border-color:var(--border-strong)}
.workspace-state.active::before{background:#22a06b}
.workspace-state.warning{color:var(--danger);border-color:var(--danger-border);background:var(--danger-bg)}
.workspace-state.warning::before{background:var(--danger)}
.workspace-details{padding:0 16px 15px 66px}
.workspace-facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 18px;padding:12px 0;border-top:1px solid var(--border-subtle)}
.workspace-fact{min-width:0}.workspace-fact-label{color:var(--text-muted);font-size:11.5px}.workspace-fact-value{margin-top:2px;color:var(--text);font-size:12.5px;overflow-wrap:anywhere}
.workspace-path-row{display:flex;align-items:center;gap:9px;min-width:0;padding-top:10px;border-top:1px solid var(--border-subtle)}
.workspace-path{flex:1;min-width:0;color:var(--text-secondary);font-size:11.5px;overflow-wrap:anywhere;user-select:text}
.workspace-toolbar{display:grid;grid-template-columns:minmax(0,1fr) minmax(200px,300px);align-items:center;gap:12px;margin-bottom:13px}
.workspace-toolbar .segmented{margin:0}
.workspace-count{font-size:12px;color:var(--text-muted);margin-left:8px}
.workspace-empty{padding:34px 18px;text-align:center;border:1px dashed var(--border-strong);border-radius:10px;color:var(--text-muted);background:var(--surface-subtle)}

dialog{
  width:min(540px,calc(100% - 32px));padding:22px 24px;
  border:1px solid var(--border);border-radius:14px;background:var(--surface);
  color:var(--text);box-shadow:0 16px 40px rgba(0,0,0,.18)
}
dialog::backdrop{background:rgba(0,0,0,.42);backdrop-filter:blur(2px)}
dialog .head{display:flex;align-items:center;gap:10px;margin-bottom:6px}
dialog .head h2{font-size:15px;font-weight:600}
dialog .grid .field{min-width:0}
dialog select{width:100%;min-width:0}
dialog .close-dialog{margin-left:auto;width:28px;height:28px;padding:0;font-size:16px;border-radius:7px}
dialog .footer{justify-content:flex-end}

@media(max-width:800px){
  .app{grid-template-columns:minmax(0,1fr)}
  .sidebar{position:static;height:auto;border-right:none;border-bottom:1px solid var(--border);padding:12px 14px;gap:10px}
  .brand-actions{flex-direction:row;align-items:center}
  .side-primary{width:auto}
  .nav-scroll{flex-direction:row;overflow-x:auto;gap:8px}
  .nav-group{flex-direction:row;align-items:center}
  .nav-label,.sidebar-foot{display:none}
  .nav-item{width:auto;white-space:nowrap}
  .topbar{padding:0 16px}
  .workspace{padding:16px 16px 32px}
  .workspace-facts{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media(max-width:650px){
  .grid,.server{grid-template-columns:minmax(0,1fr)}
  .footer{flex-wrap:wrap}
  .server button{justify-self:end}
  .workspace-toolbar{grid-template-columns:minmax(0,1fr)}
  .workspace-card>summary{grid-template-columns:34px minmax(0,1fr) 16px;gap:9px;padding:12px}
  .workspace-icon{width:34px;height:34px}
  .workspace-state{grid-column:2;justify-self:start}
  .workspace-chevron{grid-column:3;grid-row:1}
  .workspace-details{padding:0 12px 13px}
  .workspace-facts{grid-template-columns:minmax(0,1fr);gap:8px}
  .workspace-path-row{align-items:flex-start;flex-wrap:wrap}
}
</style></head>
<body><div class="app">
<aside class="sidebar">
  <div class="brand">
    <span class="brand-logo" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10l3 2.5L8 15"/><path d="M13 15h4"/></svg>
    </span>
    <span class="brand-name">DSH AgentHost</span>
    <span class="brand-sub">Node</span>
  </div>
  <div class="brand-actions">
    <div class="side-status">
      <span id="status" class="status">检查状态中</span>
      <span id="pid" class="muted mono"></span>
    </div>
  </div>
  <div class="nav-scroll">
    <div class="nav-group">
      <div class="nav-label">工作区</div>
      <button type="button" class="nav-item" data-nav="workspaces">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5h6l2 2h9v8.7a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8z"/><path d="M3.5 7.5V5.8A1.8 1.8 0 0 1 5.3 4h4.2l2 2h5.2"/></svg>
        <span>工作区管理</span>
        <span id="navWorkspaceBadge" class="nav-badge"></span>
      </button>
      <button type="button" class="nav-item" data-nav="control" aria-current="page">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8.5l6 3.5-6 3.5V8.5z"/></svg>
        <span>总览与运行</span>
      </button>
      <button type="button" class="nav-item" data-nav="providers">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>
        <span>本机执行器</span>
        <span id="navProviderBadge" class="nav-badge"></span>
      </button>
    </div>
    <div class="nav-group">
      <div class="nav-label">系统</div>
      <button type="button" class="nav-item" data-nav="connections">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M12 7.5v4.5m0 0l-4.5 4m4.5-4l4.5 4"/></svg>
        <span>连接配置</span>
      </button>
    </div>
  </div>
  <div class="sidebar-foot">
    <div id="sidebarPath" class="sidebar-path mono" title="State 文件夹">~/.dsh-agent-host</div>
    <div class="theme-bar" role="group" aria-label="界面主题">
      <button type="button" class="theme-btn" data-theme-choice="light">浅色</button>
      <button type="button" class="theme-btn" data-theme-choice="dark">深色</button>
      <button type="button" class="theme-btn" data-theme-choice="system">跟随系统</button>
    </div>
  </div>
</aside>
<main class="main">
  <header class="topbar">
    <div class="topbar-left">
      <span id="topbarTitle" class="topbar-title">总览与运行</span>
      <span id="topbarNode" class="topbar-node mono" hidden></span>
    </div>
    <div class="topbar-right">
      <button type="button" id="topbarRefresh" class="sm">刷新</button>
    </div>
  </header>
  <div class="workspace">
    <section data-panel="control">
      <div class="section-head">
        <div class="section-head-left">
          <div class="section-title-row"><h2>运行控制</h2></div>
          <p class="muted">管理页面仅在本机（127.0.0.1）开放，执行器的对外监听与接入地址可在「连接配置」中独立启用。</p>
        </div>
        <div class="actions">
          <button class="primary" data-action="start" disabled>启动</button>
          <button data-action="restart" disabled>重启</button>
          <button class="danger" data-action="stop" disabled>停止</button>
        </div>
      </div>
      <div id="executionError" role="status" class="feedback error" hidden></div>
      <div id="message" role="status" class="feedback"></div>
      <div class="info-bar">
        <div class="kv-strip">
          <div class="kv-item"><span class="kv-label">节点 ID</span><span id="overviewNodeId" class="kv-val mono">—</span></div>
          <div class="kv-item"><span class="kv-label">State 目录</span><span id="overviewStateDir" class="kv-val mono">—</span></div>
        </div>
        <button type="button" class="sm" data-goto="connections">编辑配置</button>
      </div>
      <div class="row-list" id="overviewConnections"></div>
    </section>

    <section data-panel="workspaces" aria-labelledby="workspaceTitle" hidden>
      <div class="section-head">
        <div class="section-head-left">
          <div class="section-title-row"><h2 id="workspaceTitle">工作区管理</h2><span id="workspaceCount" class="muted"></span></div>
          <p class="muted">显示 AgentHost 本机磁盘中的工作目录。运行状态来自本机执行账本，Git 状态反映当前目录里的改动。</p>
        </div>
        <div class="actions"><button id="refreshWorkspaces">刷新工作区</button></div>
      </div>
      <div class="workspace-toolbar">
        <div class="segmented" role="tablist" aria-label="工作区筛选">
          <button type="button" class="seg-btn" data-workspace-filter="all" aria-selected="true">全部</button>
          <button type="button" class="seg-btn" data-workspace-filter="active" aria-selected="false">运行中</button>
          <button type="button" class="seg-btn" data-workspace-filter="dirty" aria-selected="false">有改动</button>
          <button type="button" class="seg-btn" data-workspace-filter="review" aria-selected="false">需核验</button>
        </div>
        <input id="workspaceSearch" type="search" aria-label="搜索工作区" placeholder="搜索工单、仓库、目录或 Profile">
      </div>
      <div id="workspaceMessage" role="status" class="feedback"></div>
      <div id="workspaceCards" class="workspace-list"></div>
    </section>

    <section data-panel="providers" aria-labelledby="providerTitle" hidden>
      <div class="section-head">
        <div class="section-head-left">
          <div class="section-title-row">
            <h2 id="providerTitle">本机执行器</h2>
            <span id="providerCount" class="muted"></span>
          </div>
          <p class="muted">按已保存的 State 文件夹检测本机 CLI。点击条目展开查看版本、路径和适配器能力，使用前请在执行机上完成登录。</p>
        </div>
        <div class="actions">
          <button id="probeProviders">重新检测</button>
        </div>
      </div>
      <div id="providerMessage" role="status" class="feedback"></div>
      <div id="providers"></div>
      <details id="unavailableProviders" hidden><summary id="unavailableCount"></summary><div id="unavailableItems"></div></details>
    </section>

    <section data-panel="connections" hidden>
      <div class="section-head">
        <div class="section-head-left">
          <div class="section-title-row"><h2>连接配置</h2></div>
          <p class="muted">三种连接方式相互独立、可同时开启。每个 SuperAgent 控制器的同一 Profile 只使用一条连接。</p>
        </div>
        <div class="actions">
          <button id="save" class="primary" disabled>保存配置</button>
        </div>
      </div>
      <div class="segmented" role="tablist" aria-label="连接模式视图">
        <button type="button" class="seg-btn" data-conn-tab="all" aria-selected="true">全部配置</button>
        <button type="button" class="seg-btn" data-conn-tab="listen" aria-selected="false">服务端监听</button>
        <button type="button" class="seg-btn" data-conn-tab="servers" aria-selected="false">客户端直连</button>
        <button type="button" class="seg-btn" data-conn-tab="hub" aria-selected="false">Manager Hub</button>
      </div>
      <div class="info-bar" style="display:block">
        <div class="grid" style="margin-top:0">
          <label class="field">State 文件夹<input id="stateDir" placeholder="~/.dsh-agent-host"></label>
          <label class="field">节点 ID<input id="nodeId" placeholder="留空自动生成并保存"></label>
        </div>
      </div>
      <section class="mode" data-mode-tab="listen">
        <h3><label class="switch">作为服务端 · 接收 SuperAgent 连接<input type="checkbox" role="switch" id="listenEnabled" aria-controls="listenFields"></label></h3>
        <p class="muted">在 SuperAgent 中开启「主动直连 AgentHost」，填写本机的连接地址和相同的 Token。</p>
        <div id="listenFields" hidden>
          <div class="grid">
            <label class="field">监听地址<input id="listenHost" placeholder="127.0.0.1" spellcheck="false"></label>
            <label class="field">监听端口<input id="listenPort" type="number" min="1" max="65535" placeholder="19840"></label>
          </div>
          <label class="field" style="margin-top:12px">监听 Token<input id="listenToken" type="password" autocomplete="off"></label>
          <p class="muted" id="listenExample"></p>
        </div>
      </section>
      <section class="mode" data-mode-tab="servers">
        <h3><label class="switch">作为客户端 · 主动连接 SuperAgent<input type="checkbox" role="switch" id="serversEnabled" aria-controls="serverFields"></label></h3>
        <p class="muted">可同时连接多个已开启「允许 AgentHost 主动接入」的 SuperAgent。更换地址后请重新填写接入 Token。</p>
        <div id="serverFields" hidden>
          <div id="servers"></div><button id="addServer" class="sm">添加 SuperAgent</button>
        </div>
      </section>
      <section class="mode" data-mode-tab="hub">
        <h3><label class="switch">连接 Manager Hub<input type="checkbox" role="switch" id="hubEnabled" aria-controls="hubFields"></label></h3>
        <p class="muted">使用 Manager 为远程执行器生成的连接配置。更换 Hub 后请重新填写 Token。</p>
        <div id="hubFields" hidden><div class="grid">
          <label class="field">Hub 地址<input id="hubUrl" placeholder="wss://manager:3090/ws/execution-hub/node" spellcheck="false"></label>
          <label class="field">Hub Token<input id="hubToken" type="password" autocomplete="off"></label>
        </div>
          <label class="field" style="margin-top:12px">Hub 的智能体配置权限<select id="hubAgentConfigAccess">
            <option value="">关闭</option><option value="read">只读</option><option value="manage">允许读写</option>
          </select></label>
          <p class="muted">允许读写后，可在 Manager 中修改此节点的智能体执行默认值。保存后需重启 AgentHost。</p>
          <label class="switch" style="margin-top:12px">允许 Manager 发起模型测试<input type="checkbox" role="switch" id="hubModelTestEnabled"></label>
        </div>
      </section>
      <div class="footer"><span class="muted">保存后启动或重启 AgentHost，使配置生效。</span></div>
      <div id="saveMessage" role="status" class="feedback"></div>
    </section>

    <dialog id="agentConfigDialog" aria-labelledby="agentConfigTitle">
      <div class="head"><h2 id="agentConfigTitle">执行默认值</h2><button id="closeAgentConfig" class="close-dialog" aria-label="关闭" type="button">×</button></div>
      <p class="muted" id="agentConfigHint">修改在此节点新建的执行会话中生效。</p>
      <div id="agentConfigFields" class="grid"></div>
      <div id="agentConfigFeedback" role="status" class="feedback"></div>
      <div class="footer"><button id="reloadAgentConfig" type="button">重新读取</button><button id="saveAgentConfig" class="primary" type="button" disabled>保存默认值</button></div>
    </dialog>
    <template id="serverTemplate">
      <div class="server">
        <label class="field">SuperAgent 地址<input class="url" placeholder="ws://superagent:19830/ws/nodes" spellcheck="false"></label>
        <label class="field">接入 Token<input class="token" type="password" autocomplete="off" placeholder="如有则填写"></label>
        <button class="danger sm">移除</button>
      </div>
    </template>
  </div>
</main>
</div><script>${script}</script></body></html>`
