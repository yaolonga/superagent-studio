import { pageScript } from './script.ts'
import { previewOverview } from './preview.ts'
import { defaultMaxConcurrentAttempts } from '../config.ts'

const managementOptions = '<option value="none">禁止访问</option><option value="read" selected>只读预览</option><option value="agents">智能体管理</option><option value="full">完整管理</option>'
const managementHint = '<p class="muted">智能体管理可修改节点共享配置、安装升级 CLI 和测试模型。CLI 登录与模型 Provider 需安全连接。完整管理还可卸载 CLI、清理归属明确的已结束干净工作区。</p>'

export const page = renderPage(false)

export function renderPage(preview: boolean) {
  return `<!doctype html>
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
  --ok:#15803d;--ok-dot:#22a06b;--ok-bg:#f0fdf4;--ok-border:#bbf7d0;--warn:#b45309;--warn-dot:#d97706;
  --danger:#b42318;--danger-bg:#fef2f2;--danger-border:#fecaca;
  --shadow-xs:0 1px 2px rgba(0,0,0,.04);
  color-scheme:light;
  font:13.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
  color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --bg:#0e0e11;--sidebar-bg:#141418;--surface:#16161a;--surface-subtle:#1d1d22;--surface-hover:#24242b;
  --nav-active:#26262e;--segment-bg:#1e1e24;--segment-active:#2b2b33;
  --text:#f4f4f5;--text-secondary:#a1a1aa;--text-muted:#71717a;--text-faint:#52525b;
  --border:#27272f;--border-subtle:#202028;--border-strong:#3f3f48;
  --accent:#fafafa;--accent-hover:#e4e4e7;--accent-fg:#111827;
  --ok:#4ade80;--ok-dot:#22c55e;--ok-bg:rgba(74,222,128,.12);--ok-border:rgba(74,222,128,.3);--warn:#fbbf24;--warn-dot:#f59e0b;
  --danger:#f87171;--danger-bg:rgba(248,113,113,.12);--danger-border:rgba(248,113,113,.3);
  --shadow-xs:0 1px 2px rgba(0,0,0,.35)
}
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg);color:var(--text)}
h1,h2,h3,p{margin:0}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}

/* Workbench shell */
.app{display:grid;grid-template-columns:232px minmax(0,1fr);height:100%;min-height:0;overflow:hidden}
.sidebar{
  background:var(--sidebar-bg);border-right:1px solid var(--border-subtle);
  padding:14px 12px 12px;display:flex;flex-direction:column;gap:14px;
  height:100%;min-height:0;overflow:hidden;user-select:none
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
.main{display:flex;flex-direction:column;min-width:0;min-height:0;height:100%;overflow:hidden;background:var(--bg)}
.topbar{
  height:52px;flex:none;padding:0 28px;border-bottom:1px solid var(--border-subtle);
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  background:var(--bg);z-index:10
}
.topbar-left{display:flex;align-items:center;gap:10px;min-width:0}
.topbar-title{font-size:15px;font-weight:600;color:var(--text)}
.topbar-node{
  padding:2px 8px;border-radius:6px;background:var(--surface-subtle);border:1px solid var(--border-subtle);
  font-size:12px;color:var(--text-muted);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap
}
.topbar-right{display:flex;align-items:center;gap:8px}
.workspace{padding:22px 28px 44px;flex:1;min-width:0;min-height:0;overflow-y:auto;overscroll-behavior:contain}

/* Studio-style headings, bars, buttons */
.section-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:16px}
.section-head-left{display:flex;flex-direction:column;gap:4px;min-width:0}
.section-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.section-title-row h2{font-size:15.5px;font-weight:600;letter-spacing:-.01em}
.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.action-divider{width:1px;height:18px;background:var(--border);margin:0 2px}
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
  font-size:12px;font-weight:500;color:var(--text-muted);white-space:nowrap
}
.status[hidden]{display:none}
.status::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--text-faint);flex:none}
.status.on{border-color:var(--border-strong);color:var(--text)}
.status.on::before{background:var(--accent)}
.status.live{border-color:var(--border-strong);color:var(--ok)}
.status.live::before{background:var(--ok-dot)}
.status.warn{border-color:var(--border-strong);color:var(--warn)}
.status.warn::before{background:var(--warn-dot)}
.status.err{border-color:var(--danger-border);background:var(--danger-bg);color:var(--danger)}
.status.err::before{background:var(--danger)}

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
.server{grid-template-columns:minmax(120px,.9fr) minmax(0,1.7fr) minmax(0,1fr) auto;align-items:end;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--border-subtle)}
.server:last-child{border-bottom:none;padding-bottom:0}
.server .server-access{grid-column:1 / -1;flex-direction:row;align-items:center;gap:12px}
.server-access .cselect{width:164px}
.server.is-disabled .field{opacity:.62}
.server-status{grid-column:1 / -1;display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:-2px;font-size:12px}
.server-status[hidden]{display:none}
.server-enable{display:inline-flex;align-items:center;gap:6px;color:var(--text-secondary);font-size:12px;cursor:pointer;user-select:none}
.server-enable input[type=checkbox]{width:30px;height:17px}
.server-enable input[type=checkbox]::before{width:13px;height:13px}
.server-enable input[type=checkbox]:checked::before{transform:translateX(13px)}
.server-status-detail{overflow-wrap:anywhere;font-size:12px}
.server-live-actions{margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.server-live-actions[hidden]{display:none}
.server-live-actions button{height:24px;padding:0 9px;font-size:12px;border-radius:6px}
.mode-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.mode-head-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.mode-head-actions{display:flex;align-items:center;gap:10px;flex:none}
.mode-ctrl[hidden]{display:none}
.mode-status-detail{margin:6px 0 0;font-size:12px;overflow-wrap:anywhere}
.mode-status-detail[hidden]{display:none}
.field{display:flex;flex-direction:column;gap:6px;font-size:12.5px;color:var(--text-secondary);font-weight:500}
input,select,textarea{
  width:100%;font:inherit;font-size:13px;min-width:0;
  color:var(--text);background:var(--surface);border:1px solid var(--border);
  border-radius:8px;padding:0 11px;box-shadow:var(--shadow-xs);
  transition:border-color .15s ease,box-shadow .15s ease,background .15s ease
}
input,select{height:36px}
input:hover:not(:disabled),select:hover:not(:disabled),textarea:hover:not(:disabled){border-color:var(--border-strong)}
textarea{padding:8px 11px;resize:vertical;min-height:74px;line-height:1.45}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px rgba(128,128,128,.16)}
/* Custom select & searchable combobox */
.cselect,.ccombo{position:relative;width:100%;min-width:0;display:flex;align-items:center}
.cselect-native{
  position:absolute;inset:0;width:1px;height:1px;opacity:0;pointer-events:none;
  margin:0;padding:0;border:0;overflow:hidden
}
.cselect-trigger{
  width:100%;height:36px;padding:0 10px 0 11px;border-radius:8px;border:1px solid var(--border);
  background:var(--surface);color:var(--text);font:inherit;font-size:13px;font-weight:400;
  display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;
  box-shadow:var(--shadow-xs);cursor:pointer;
  transition:border-color .15s ease,box-shadow .15s ease,background .15s ease
}
.cselect-trigger:hover:not(:disabled){background:var(--surface);border-color:var(--border-strong)}
.cselect.is-open .cselect-trigger,.cselect-trigger:focus-visible{
  outline:none;border-color:var(--accent);box-shadow:0 0 0 2px rgba(128,128,128,.16)
}
.cselect-trigger:disabled{opacity:.5;cursor:not-allowed;background:var(--surface-subtle)}
.cselect-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cselect-label.is-muted{color:var(--text-secondary)}
.cselect-chevron{flex:none;color:var(--text-muted);transition:transform .16s ease}
.cselect.is-open .cselect-chevron,.ccombo.is-open .cselect-chevron{transform:rotate(180deg);color:var(--text)}
.ccombo>input{padding-right:34px}
.ccombo-toggle{
  position:absolute;right:5px;top:50%;transform:translateY(-50%);
  width:26px;height:26px;padding:0;border:none;border-radius:6px;
  background:transparent;color:var(--text-muted);box-shadow:none
}
.ccombo-toggle:hover:not(:disabled){background:var(--surface-hover);border-color:transparent;color:var(--text)}
.cselect-menu{
  position:fixed;z-index:9999;padding:4px;border-radius:10px;
  border:1px solid var(--border);background:var(--surface);
  box-shadow:0 12px 32px rgba(0,0,0,.14),0 2px 6px rgba(0,0,0,.06);
  overflow-y:auto;overscroll-behavior:contain;
  display:flex;flex-direction:column;gap:2px
}
.cselect-menu[hidden]{display:none}
:root[data-theme="dark"] .cselect-menu{
  background:#1b1b21;border-color:var(--border-strong);
  box-shadow:0 14px 36px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.3)
}
.cselect-item{
  width:100%;height:auto;min-height:32px;padding:6px 10px;border:none;border-radius:7px;
  background:transparent;color:var(--text);font:inherit;font-size:13px;font-weight:400;
  display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;
  cursor:pointer;transition:background .1s ease
}
.cselect-item:hover:not(:disabled),.cselect-item.is-active:not(:disabled){background:var(--surface-hover)}
.cselect-item[aria-selected="true"]{background:var(--surface-subtle);font-weight:500}
.cselect-item:disabled{opacity:.42;cursor:not-allowed}
.cselect-item-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cselect-check{flex:none;color:var(--accent)}
.cselect-empty{padding:10px 12px;font-size:12px;color:var(--text-muted);text-align:center}
#stateDir,#nodeId,#listenHost,#listenPort,#hubUrl,.url,#listenExample,#gitAllowedRefPrefix,#gitAllowedOrigins{
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px
}

/* Row cards (Studio executor rows) */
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
#unavailableItems{margin-top:8px}

/* Mode blocks & summary grid */
.overview-grid{
  display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;
  margin-bottom:16px
}
.overview-card{
  display:flex;flex-direction:column;justify-content:space-between;gap:10px;
  padding:13px 15px;border:1px solid var(--border);border-radius:10px;background:var(--surface);
  transition:border-color .12s ease
}
.overview-card:hover{border-color:var(--border-strong)}
.overview-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.overview-card-title{font-size:13px;font-weight:600;color:var(--text)}
.overview-card-detail{
  font-size:12px;color:var(--text-muted);line-height:1.45;
  overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere
}
.overview-card-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border-subtle)}
.overview-card-actions button{height:26px;padding:0 10px;font-size:12px;border-radius:6px}
.node-meta-card{
  padding:14px 16px;border:1px solid var(--border);border-radius:10px;background:var(--surface-subtle);
  margin-bottom:12px
}
.config-toolbar{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  margin:4px 0 12px
}
.config-toolbar .segmented{margin-bottom:0}
.row-list{display:flex;flex-direction:column;gap:8px}
.row-card{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:12px 16px;border:1px solid var(--border);border-radius:10px;background:var(--surface)
}
.row-card-main{display:flex;flex-direction:column;gap:3px;min-width:0}
.row-card-title{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:500}
section.mode{
  border:1px solid var(--border);border-radius:10px;padding:15px 18px;
  margin-top:10px;background:var(--surface);transition:border-color .12s ease
}
section.mode:hover{border-color:var(--border-strong)}
section.mode h3{font-size:13.5px;font-weight:600}
section.mode p.muted{margin:4px 0 0}
section.mode>div:not(.mode-head):not([hidden]){margin-top:14px;padding-top:14px;border-top:1px solid var(--border-subtle)}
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
.feedback.ok:not(:empty){background:var(--ok-bg);border-color:var(--ok-border);color:var(--ok)}
.toast{
  position:fixed;right:24px;bottom:24px;z-index:9998;max-width:min(420px,calc(100vw - 32px));
  padding:10px 14px;border-radius:10px;border:1px solid var(--border-strong);
  background:var(--surface);color:var(--text);font-size:13px;line-height:1.45;
  box-shadow:0 12px 32px rgba(0,0,0,.16),0 2px 6px rgba(0,0,0,.08);
  display:flex;align-items:center;gap:9px
}
.toast[hidden]{display:none}
.toast.error{background:var(--danger-bg);border-color:var(--danger-border);color:var(--danger)}
.toast.ok{background:var(--ok-bg);border-color:var(--ok-border);color:var(--ok)}
.toast-spin{
  width:14px;height:14px;border-radius:50%;flex:none;
  border:2px solid var(--border-strong);border-top-color:var(--accent);
  animation:ah-spin .75s linear infinite
}
@keyframes ah-spin{to{transform:rotate(360deg)}}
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
  width:min(540px,calc(100% - 32px));max-height:min(88vh,calc(100% - 32px));
  padding:0;overflow:hidden;
  border:1px solid var(--border);border-radius:14px;background:var(--surface);
  color:var(--text);box-shadow:0 16px 40px rgba(0,0,0,.18)
}
dialog[open]{display:flex;flex-direction:column}
dialog.dialog-wide{width:min(760px,calc(100% - 32px))}
dialog.dialog-term{width:min(940px,calc(100% - 32px))}
dialog::backdrop{background:rgba(0,0,0,.42);backdrop-filter:blur(2px)}
dialog .head{
  flex:none;display:flex;align-items:center;gap:10px;
  padding:18px 24px 14px;margin-bottom:0;
  border-bottom:1px solid var(--border-subtle);background:var(--surface)
}
dialog .head h2{font-size:15px;font-weight:600}
dialog .dialog-body{
  flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;
  padding:16px 24px 20px
}
dialog .grid .field{min-width:0}
dialog select{width:100%;min-width:0}
dialog .close-dialog{margin-left:auto;width:28px;height:28px;padding:0;font-size:16px;border-radius:7px}
dialog .footer{
  flex:none;justify-content:flex-end;
  margin-top:0;padding:14px 24px 18px;
  border-top:1px solid var(--border-subtle);background:var(--surface)
}
.provider-summary-actions{display:inline-flex;align-items:center;gap:6px;flex:none}
.provider-title-group{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.provider-version{font-size:12.5px;font-weight:400;color:var(--text-muted);font-variant-numeric:tabular-nums}
.update-pill{
  display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;
  border-radius:999px;border:1px solid var(--border);background:var(--surface);
  color:var(--text-secondary);font-size:12px;font-weight:500;cursor:pointer;
  box-shadow:var(--shadow-xs);white-space:nowrap;
  transition:background .12s ease,border-color .12s ease,color .12s ease
}
.update-pill:hover:not(:disabled){background:var(--surface-hover);border-color:var(--border-strong);color:var(--text)}
.update-pill svg{width:13px;height:13px;flex:none;opacity:.8}
.provider-tag{
  display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;
  background:var(--surface-subtle);border:1px solid var(--border);
  font-size:11.5px;color:var(--text-secondary);white-space:nowrap
}
.auth-term-head-icon{width:24px;height:24px;border-radius:6px;flex:none}
.auth-term-heading{display:flex;flex-direction:column;gap:2px;min-width:0}
.auth-term-host{
  margin-top:10px;height:min(54vh,480px);min-height:280px;overflow:hidden;
  padding:10px;border-radius:10px;border:1px solid var(--border-strong);background:#10131a
}
.auth-term-host .xterm{height:100%}
.auth-term-host .xterm-viewport{overflow-y:auto}
.auth-term-footnote{margin-top:10px;font-size:12px;color:var(--text-muted);line-height:1.6}
.auth-term-links{
  margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--surface-subtle);
  border:1px solid var(--border-subtle);display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px
}
.auth-term-links[hidden]{display:none}
.auth-link{color:#2563eb;text-decoration:underline;overflow-wrap:anywhere}
:root[data-theme="dark"] .auth-link{color:#60a5fa}
.preview-details{margin-top:12px}
.field-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.model-chip-box{
  margin-top:8px;padding:10px 12px;border-radius:9px;
  border:1px solid var(--border-subtle);background:var(--surface-subtle)
}
.model-chip-box[hidden]{display:none}
.model-chip-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap}
.model-chip-list{display:flex;flex-wrap:wrap;gap:6px;max-height:132px;overflow-y:auto}
.model-chip{
  height:25px;padding:0 9px;border-radius:999px;border:1px solid var(--border);
  background:var(--surface);color:var(--text-secondary);font-size:11.5px;font-weight:400;
  cursor:pointer;transition:background .12s ease,border-color .12s ease,color .12s ease
}
.model-chip:hover{border-color:var(--border-strong);color:var(--text)}
.model-chip.is-selected{background:var(--accent);border-color:var(--accent);color:var(--accent-fg);font-weight:500}
.preview-details>summary{cursor:pointer;font-size:12.5px;color:var(--text-secondary);user-select:none}
.preview-block{margin-top:8px}
.preview-code{
  margin:4px 0 0;padding:10px 12px;border-radius:8px;background:var(--surface-subtle);
  border:1px solid var(--border-subtle);font-size:12px;max-height:180px;overflow:auto;
  white-space:pre-wrap;word-break:break-all
}

@media(max-width:980px){
  .overview-grid{grid-template-columns:minmax(0,1fr)}
}
@media(max-width:800px){
  .app{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  .sidebar{height:auto;overflow:visible;border-right:none;border-bottom:1px solid var(--border);padding:12px 14px;gap:10px}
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
    <span class="brand-name">AgentHost</span>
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
      <div class="nav-label">节点</div>
      <button type="button" class="nav-item" data-nav="control" aria-current="page">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8.5l6 3.5-6 3.5V8.5z"/></svg>
        <span>${preview ? '节点概览' : '运行与连接'}</span>
      </button>
      <button type="button" class="nav-item" data-nav="workspaces">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5h6l2 2h9v8.7a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8z"/><path d="M3.5 7.5V5.8A1.8 1.8 0 0 1 5.3 4h4.2l2 2h5.2"/></svg>
        <span>工作区管理</span>
        <span id="navWorkspaceBadge" class="nav-badge"></span>
      </button>
      <button type="button" class="nav-item" data-nav="providers">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>
        <span>${preview ? '节点智能体' : '本机执行器'}</span>
        <span id="navProviderBadge" class="nav-badge"></span>
      </button>
    </div>
  </div>
  <div class="sidebar-foot">
    ${preview ? '<div id="remoteAccess" class="sidebar-path">远程节点</div>' : '<div id="sidebarPath" class="sidebar-path mono" title="State 文件夹">~/.superagent-studio/agent-host</div>'}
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
      <span id="topbarTitle" class="topbar-title">运行与连接</span>
      <span id="topbarNode" class="topbar-node mono" hidden></span>
    </div>
    <div class="topbar-right">
      <span id="selfVersion" class="topbar-node mono" hidden></span>
      ${preview ? '' : '<button type="button" id="selfUpdateBtn" class="update-pill" hidden></button>'}
      <button type="button" id="topbarRefresh" class="sm">刷新</button>
    </div>
  </header>
  <div class="workspace">
    ${preview ? previewOverview : `
    <section data-panel="control">
      <div class="section-head">
        <div class="section-head-left">
          <div class="section-title-row"><h2>运行与连接</h2></div>
          <p class="muted">管理执行器启停、节点标识、SuperAgent 连接通道与 Git 仓库策略；管理页地址可在 <code class="mono">ui.host</code> 或 <code class="mono">--ui-host</code> 中调整。</p>
        </div>
        <div class="actions">
          <button data-action="start" disabled>启动</button>
          <button data-action="restart" disabled>重启</button>
          <button data-action="stop-execution" disabled>停止执行器</button>
          <button class="danger" data-action="stop" disabled>退出进程</button>
          <span class="action-divider" aria-hidden="true"></span>
          <button id="save" class="primary" disabled>保存配置</button>
        </div>
      </div>
      <div id="executionError" role="status" class="feedback error" hidden></div>
      <div id="message" role="status" class="feedback"></div>
      <div id="saveMessage" role="status" class="feedback"></div>

      <div class="overview-grid" id="overviewConnections"></div>

      <div class="node-meta-card">
        <div class="grid" style="margin-top:0">
          <label class="field">State 文件夹<input id="stateDir" placeholder="~/.superagent-studio/agent-host"></label>
          <label class="field">节点 ID<input id="nodeId" placeholder="留空自动生成并保存"></label>
          <label class="field">共享并发上限<input id="maxConcurrentAttempts" type="number" min="1" step="1" placeholder="默认 ${defaultMaxConcurrentAttempts}"></label>
          <p class="muted">所有直连和 Hub 项目共用这些名额。修改上限后，请重启执行器。</p>
        </div>
      </div>

      <div class="config-toolbar">
        <div class="segmented" role="tablist" aria-label="连接与策略视图">
          <button type="button" class="seg-btn" data-conn-tab="all" aria-selected="true">全部配置</button>
          <button type="button" class="seg-btn" data-conn-tab="listen" aria-selected="false">服务端监听</button>
          <button type="button" class="seg-btn" data-conn-tab="servers" aria-selected="false">客户端直连</button>
          <button type="button" class="seg-btn" data-conn-tab="hub" aria-selected="false">Studio Hub</button>
          <button type="button" class="seg-btn" data-conn-tab="git" aria-selected="false">Git 策略</button>
        </div>
        <span class="muted">三种连接方式可独立热生效；修改节点 ID、State 目录或 Git 策略需重启执行器</span>
      </div>

      <section class="mode" data-mode-tab="listen">
        <div class="mode-head">
          <div class="mode-head-main">
            <h3>作为服务端 · 接收 SuperAgent 连接</h3>
            <span id="listenStatus" class="status" hidden></span>
          </div>
          <div class="mode-head-actions">
            <button type="button" class="sm mode-ctrl" data-channel-btn="listen" hidden></button>
            <label class="switch" aria-label="作为服务端 · 接收 SuperAgent 连接"><input type="checkbox" role="switch" id="listenEnabled" aria-controls="listenFields"></label>
          </div>
        </div>
        <p class="muted">在 SuperAgent 中开启「主动直连 AgentHost」，填写本机的连接地址和相同的 Token。</p>
        <div id="listenFields" hidden>
          <div class="grid">
            <label class="field">监听地址<input id="listenHost" placeholder="127.0.0.1" spellcheck="false"></label>
            <label class="field">监听端口<input id="listenPort" type="number" min="1" max="65535" placeholder="19840"></label>
          </div>
          <div class="grid">
            <label class="field">监听 Token<input id="listenToken" type="password" autocomplete="off"></label>
            <label class="field">远程管理权限<select id="listenManagementAccess">${managementOptions}</select></label>
          </div>
          ${managementHint}
          <p class="muted" id="listenExample"></p>
        </div>
      </section>
      <section class="mode" data-mode-tab="servers">
        <div class="mode-head">
          <div class="mode-head-main">
            <h3>作为客户端 · 主动连接 SuperAgent</h3>
            <span id="serversStatus" class="status" hidden></span>
          </div>
          <div class="mode-head-actions">
            <button type="button" class="sm mode-ctrl" data-channel-btn="servers" hidden></button>
            <label class="switch" aria-label="作为客户端 · 主动连接 SuperAgent"><input type="checkbox" role="switch" id="serversEnabled" aria-controls="serverFields"></label>
          </div>
        </div>
        <p class="muted">可同时连接多个已开启「允许 AgentHost 主动接入」的 SuperAgent，每条连接可独立启用、断开或重连。更换地址后请重新填写接入 Token。</p>
        <div id="serverFields" hidden>
          ${managementHint}
          <div id="servers"></div><button id="addServer" class="sm">添加 SuperAgent</button>
        </div>
      </section>
      <section class="mode" data-mode-tab="hub">
        <div class="mode-head">
          <div class="mode-head-main">
            <h3>连接 Studio Hub</h3>
            <span id="hubStatus" class="status" hidden></span>
          </div>
          <div class="mode-head-actions">
            <button type="button" class="sm mode-ctrl" data-channel-btn="hub" hidden></button>
            <label class="switch" aria-label="连接 Studio Hub"><input type="checkbox" role="switch" id="hubEnabled" aria-controls="hubFields"></label>
          </div>
        </div>
        <p class="muted">使用 SuperAgent Studio 为远程执行器生成的连接配置。更换 Hub 后请重新填写 Token。</p>
        <p class="mode-status-detail muted" id="hubStatusDetail" hidden></p>
        <div id="hubFields" hidden><div class="grid">
          <label class="field">Hub 地址<input id="hubUrl" placeholder="wss://manager:3090/ws/execution-hub/node" spellcheck="false"></label>
          <label class="field">Hub Token<input id="hubToken" type="password" autocomplete="off"></label>
        </div>
          <div class="grid">
            <label class="field">Studio 管理页权限<select id="hubManagementAccess">${managementOptions}</select></label>
            <label class="field">经 Hub 接入的项目管理页权限<select id="projectManagementAccess">${managementOptions}</select></label>
          </div>
          ${managementHint}
          <label class="field" style="margin-top:12px">Hub 智能体配置接口<select id="hubAgentConfigAccess">
            <option value="">关闭</option><option value="read">只读</option><option value="manage">允许读写</option>
          </select></label>
          <p class="muted">关闭接口时，管理页仍按上方权限运行。设为「只读」时，管理页也不能修改执行默认值。关闭模型测试后，管理页也无法发起测试。</p>
          <label class="switch" style="margin-top:12px">允许 SuperAgent Studio 发起模型测试<input type="checkbox" role="switch" id="hubModelTestEnabled"></label>
        </div>
      </section>
      <section class="mode" data-mode-tab="git">
        <div class="mode-head">
          <div class="mode-head-main">
            <h3>Git 凭据与仓库策略</h3>
            <span id="gitPolicyBadge" class="status"></span>
          </div>
        </div>
        <p class="muted" id="gitStatusSummary">控制远端工作区执行 clone / fetch / push / LFS 时的凭据隔离策略。修改 Git 策略后需重启执行器生效。</p>
        <div>
          <div class="grid" style="margin-top:0">
            <label class="field">Git 凭据模式<select id="gitPolicyMode">
              <option value="host-native">本机原生凭据（host-native · 默认）</option>
              <option value="managed-scoped">控制面按任务代签（managed-scoped · 多 Profile 推荐）</option>
              <option value="unavailable">禁止仓库操作（unavailable）</option>
            </select></label>
            <label class="field">Git LFS 策略<select id="gitPolicyLfs">
              <option value="optional">可选（optional · 默认）</option>
              <option value="required">必须安装（required）</option>
              <option value="disabled">禁用自动拉取（disabled）</option>
            </select></label>
          </div>
          <p class="muted" id="gitPolicyModeHint" style="margin-top:8px"></p>
          <label class="field" style="margin-top:12px">允许推送的分支前缀<input id="gitAllowedRefPrefix" placeholder="refs/heads/ticket/" spellcheck="false"></label>
          <label class="field" style="margin-top:12px">允许的仓库 Origin 白名单（可选，每行一个仓库 URL，留空表示不限制）<textarea id="gitAllowedOrigins" rows="3" placeholder="https://github.com/owner/repo&#10;https://gitea.example.com/owner/repo" spellcheck="false"></textarea></label>
        </div>
      </section>
    </section>

    `}
    <section data-panel="workspaces" aria-labelledby="workspaceTitle" hidden>
      <div class="section-head">
        <div class="section-head-left">
          <div class="section-title-row"><h2 id="workspaceTitle">工作区管理</h2><span id="workspaceCount" class="muted"></span></div>
          <p class="muted">${preview ? '仅展示归属已核实的工作区。展开可查看任务与 Git 状态。' : '显示 AgentHost 本机磁盘中的工作目录。运行状态来自本机执行账本，Git 状态反映当前目录里的改动。'}</p>
        </div>
        <div class="actions">
          ${preview ? '' : '<button id="pruneWorkspaces" type="button" class="danger">清理已结束工作区</button>'}
          <button id="refreshWorkspaces" type="button">刷新工作区</button>
        </div>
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
            <h2 id="providerTitle">${preview ? '节点智能体' : '本机执行器'}</h2>
            <span id="providerCount" class="muted"></span>
          </div>
          <p class="muted" id="providerHint">${preview ? '查看节点最近一次检测到的智能体、版本和登录状态。' : '检测、安装、登录认证及配置本机智能体 CLI（支持执行默认值、自定义模型 Provider 与模型测试）。'}</p>
        </div>
        <div class="actions">
          <button id="probeProviders">${preview ? '刷新列表' : '重新检测'}</button>
        </div>
      </div>
      <div id="providerMessage" role="status" class="feedback"></div>
      <div id="providers"></div>
      <details id="unavailableProviders" hidden><summary id="unavailableCount"></summary><div id="unavailableItems"></div></details>
    </section>

    <dialog id="agentConfigDialog" aria-labelledby="agentConfigTitle">
      <div class="head"><h2 id="agentConfigTitle">执行默认值</h2><button id="closeAgentConfig" class="close-dialog" aria-label="关闭" type="button">×</button></div>
      <div class="dialog-body">
        <p class="muted" id="agentConfigHint">修改在此节点新建的执行会话中生效。</p>
        <div id="agentConfigFields" class="grid"></div>
        <div id="agentConfigFeedback" role="status" class="feedback"></div>
      </div>
      <div class="footer"><button id="reloadAgentConfig" type="button">重新读取</button><button id="saveAgentConfig" class="primary" type="button" disabled>保存默认值</button></div>
    </dialog>
    <dialog id="providerModelDialog" class="dialog-wide" aria-labelledby="pmTitle">
      <div class="head"><h2 id="pmTitle">模型 Provider 配置</h2><button id="closePmDialog" class="close-dialog" aria-label="关闭" type="button">×</button></div>
      <div class="dialog-body">
        <p class="muted" id="pmNote"></p>
        <p class="muted mono" id="pmConfigHome" style="margin-top:4px"></p>
        <div id="pmFeedback" role="status" class="feedback" style="margin-top:10px"></div>
        <label class="field" style="margin-top:10px">模型与认证来源
          <select id="pmMode">
            <option value="cli">CLI 原生登录（使用执行机默认配置目录）</option>
            <option value="provider">自定义模型 Provider（写入 AgentHost 隔离配置目录）</option>
          </select>
        </label>
        <div id="pmCustomFields" hidden>
          <div class="grid">
            <label class="field">服务商名称<input id="pmProviderName" placeholder="例如：DeepSeek / OpenRouter / 公司网关" maxlength="80"></label>
            <label class="field">API 协议<select id="pmApi"></select></label>
          </div>
          <label class="field" style="margin-top:12px">Base URL<input id="pmBaseUrl" class="mono" placeholder="https://api.example.com/v1" spellcheck="false"></label>
          <label class="field" style="margin-top:12px">API Key / Token<input id="pmApiKey" type="password" autocomplete="off" placeholder="输入第三方 API Key"></label>
          <div class="field" style="margin-top:12px">
            <div class="field-head">
              <label for="pmModel">默认模型</label>
              <button id="pmFetchModels" type="button" class="sm">自动获取可用模型</button>
            </div>
            <input id="pmModel" class="mono" placeholder="点击右侧自动获取或直接输入模型 ID" autocomplete="off" spellcheck="false">
          </div>
          <div id="pmFetchedBox" class="model-chip-box" hidden>
            <div class="model-chip-bar">
              <span id="pmFetchedSummary" class="muted"></span>
              <div class="actions">
                <button id="pmSelectAllModels" type="button" class="sm">全部加入可选列表</button>
                <button id="pmClearSelectedModels" type="button" class="sm">清空可选</button>
              </div>
            </div>
            <div id="pmFetchedChips" class="model-chip-list"></div>
          </div>
          <label class="field" style="margin-top:12px">可选模型列表（可选，每行一个或逗号分隔；默认模型会自动包含）<textarea id="pmModels" class="mono" rows="3" placeholder="model-a&#10;model-b" spellcheck="false"></textarea></label>
        </div>
        <details id="pmPreviewDetails" class="preview-details" hidden>
          <summary>查看生成的配置文件预览（密钥已脱敏）</summary>
          <div id="pmPreviewFiles"></div>
        </details>
      </div>
      <div class="footer"><button id="pmSave" class="primary" type="button" disabled>保存配置</button></div>
    </dialog>
    <dialog id="authTerminalDialog" class="dialog-term" aria-labelledby="authTermTitle">
      <div class="head">
        <img id="authTermIcon" class="auth-term-head-icon" width="24" height="24" alt="">
        <div class="auth-term-heading">
          <h2 id="authTermTitle">CLI 登录</h2>
          <span class="muted">登录凭据由执行机上的 CLI 写入其配置目录</span>
        </div>
        <span id="authTermStatus" class="status" style="margin-left:8px">准备中</span>
        <button id="closeAuthDialog" class="close-dialog" aria-label="关闭" type="button">×</button>
      </div>
      <div class="dialog-body">
        <output id="authTermFeedback" class="muted" style="display:block;margin-top:4px"></output>
        <div id="authTermHost" class="auth-term-host" aria-label="CLI 登录终端"></div>
        <div id="authTermLinks" class="auth-term-links" hidden></div>
        <p class="auth-term-footnote">终端内容只在当前连接中转发，不会写入日志或配置。完成登录后可关闭此窗口；关闭或断开连接会终止登录 CLI。</p>
      </div>
      <div class="footer"><button id="authTermDone" type="button" class="primary">关闭并重新检测</button></div>
    </dialog>
    <dialog id="modelTestDialog" aria-labelledby="mtTitle">
      <div class="head"><h2 id="mtTitle">模型测试</h2><button id="closeMtDialog" class="close-dialog" aria-label="关闭" type="button">×</button></div>
      <div class="dialog-body">
        <p class="muted">在执行机的临时目录调用 CLI 进行一次只读测试，不挂载工单工具，不修改执行默认值。</p>
        <div id="mtFeedback" role="status" class="feedback" style="margin-top:10px"></div>
        <div class="grid">
          <label class="field">测试样例
            <select id="mtSample">
              <option value="reply">基础回复（期望 MODEL_OK）</option>
              <option value="reasoning">简单推理（期望 42）</option>
            </select>
          </label>
          <label class="field">临时指定模型（可选）<input id="mtModel" class="mono" placeholder="留空使用默认模型，点击下拉选择" autocomplete="off" spellcheck="false"></label>
        </div>
        <pre id="mtResult" class="preview-code mono" hidden style="margin-top:12px"></pre>
      </div>
      <div class="footer"><button id="mtRun" class="primary" type="button">开始测试</button></div>
    </dialog>
    <div id="actionToast" class="toast" role="status" aria-live="polite" hidden></div>
    ${preview ? '' : `
    <template id="serverTemplate">
      <div class="server">
        <label class="field">名称<input class="name" placeholder="例如：测试环境（可选）" maxlength="80"></label>
        <label class="field">SuperAgent 地址<input class="url" placeholder="ws://superagent:19830/ws/nodes" spellcheck="false"></label>
        <label class="field">接入 Token<input class="token" type="password" autocomplete="off" placeholder="如有则填写"></label>
        <button type="button" class="danger sm server-remove">移除</button>
        <label class="field server-access">远程管理权限<select class="management-access">${managementOptions}</select></label>
        <div class="server-status" hidden>
          <label class="server-enable"><input type="checkbox" role="switch" class="server-enabled" checked><span>启用</span></label>
          <span class="status server-status-badge"></span>
          <span class="server-status-detail muted"></span>
          <span class="server-live-actions" hidden>
            <button type="button" class="sm server-connect" hidden>连接</button>
            <button type="button" class="sm server-reconnect" hidden>重连</button>
            <button type="button" class="sm danger server-disconnect" hidden>断开</button>
          </span>
        </div>
      </div>
    </template>
    `}
  </div>
</main>
</div><script>${pageScript(preview)}</script></body></html>`
}
