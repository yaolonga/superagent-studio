import { spawn } from 'node:child_process'
import { posix } from 'node:path'
import type { McpTestResult, McpTransportKind } from '../../shared/types.js'
import { PATHS, proxyEnv, runWithInput } from '../infra/exec.js'
import { IS_WIN_HOST, rtExists, rtMkdir, rtReadText, rtWriteText } from '../infra/runtime.js'

export interface McpProbeSpec {
  transport: McpTransportKind
  serverName: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  timeoutMs: number
}

export const MCP_PROBE_SCRIPT = `'use strict';
const { spawn } = require('node:child_process');

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseSseMessages(rawText) {
  const messages = [];
  const blocks = rawText.replace(/\\r\\n/g, '\\n').split(/\\n\\n+/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split('\\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join('\\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else if (parsed && typeof parsed === 'object') messages.push(parsed);
    } catch {
      /* ignore non-JSON SSE event */
    }
  }
  return messages;
}

function parseRpcPayload(text, contentType) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return [];
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/event-stream') || /^(?:event:|data:|id:|retry:)/m.test(trimmed)) {
    return parseSseMessages(trimmed);
  }
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function formatTools(serverName, rawTools) {
  if (!Array.isArray(rawTools)) return [];
  return rawTools.map((tool) => {
    const name = String((tool && tool.name) || '');
    const out = {
      name,
      prefixedName: 'mcp__' + serverName + '__' + name,
    };
    if (tool && typeof tool.description === 'string' && tool.description) {
      out.description = tool.description;
    }
    if (tool && tool.inputSchema && typeof tool.inputSchema === 'object') {
      out.inputSchema = tool.inputSchema;
    }
    return out;
  });
}

async function probeStdio(spec, deadlineMs) {
  let buf = Buffer.alloc(0);
  let stderr = '';
  let nextId = 1;
  const pending = new Map();
  let childExited = false;
  let exitDetail = '';

  const child = spawn(spec.command, Array.isArray(spec.args) ? spec.args : [], {
    cwd: spec.cwd || undefined,
    env: { ...process.env, ...(spec.env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const failAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const handleMessage = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id === undefined || msg.id === null) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const m = msg.error.message || JSON.stringify(msg.error);
      entry.reject(new Error('MCP RPC error (' + msg.error.code + '): ' + m));
    } else {
      entry.resolve(msg.result || {});
    }
  };

  const drainBuffer = () => {
    while (buf.length > 0) {
      const head = buf.slice(0, 32).toString('utf8');
      if (/^content-length:\\s*\\d+/i.test(head)) {
        const headerEnd = buf.indexOf('\\r\\n\\r\\n');
        const altEnd = headerEnd === -1 ? buf.indexOf('\\n\\n') : headerEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (altEnd === -1) break;
        const headerStr = buf.slice(0, altEnd).toString('utf8');
        const m = /content-length:\\s*(\\d+)/i.exec(headerStr);
        if (!m) break;
        const len = Number(m[1]);
        const total = altEnd + sepLen + len;
        if (buf.length < total) break;
        const bodyStr = buf.slice(altEnd + sepLen, total).toString('utf8');
        buf = buf.slice(total);
        try {
          const parsed = JSON.parse(bodyStr);
          if (Array.isArray(parsed)) parsed.forEach(handleMessage);
          else handleMessage(parsed);
        } catch {
          /* ignore malformed framed JSON */
        }
        continue;
      }

      const nl = buf.indexOf(10);
      if (nl === -1) break;
      const line = buf.slice(0, nl).toString('utf8').replace(/\\r$/, '').trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      if (line.startsWith('{') || line.startsWith('[')) {
        try {
          const parsed = JSON.parse(line);
          if (Array.isArray(parsed)) parsed.forEach(handleMessage);
          else handleMessage(parsed);
          continue;
        } catch {
          /* fall through to log diagnostic stdout */
        }
      }
      stderr = (stderr + '[stdout] ' + line + '\\n').slice(-8000);
    }
  };

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    drainBuffer();
  });

  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8000);
  });

  child.on('error', (err) => {
    childExited = true;
    exitDetail = err && err.message ? err.message : String(err);
    failAll(new Error('无法启动 MCP 子进程：' + exitDetail));
  });

  child.on('exit', (code, signal) => {
    childExited = true;
    exitDetail = signal ? 'signal ' + signal : 'code ' + code;
    if (pending.size > 0) {
      failAll(new Error('MCP 子进程提前退出（' + exitDetail + '）'));
    }
  });

  const rpc = (method, params) => {
    if (childExited) {
      return Promise.reject(new Error('MCP 子进程已退出（' + exitDetail + '）'));
    }
    const id = nextId++;
    const remaining = Math.max(200, deadlineMs - Date.now());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('MCP 请求 ' + method + ' 超时（' + spec.timeoutMs + 'ms）'));
      }, remaining);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  };

  const notify = (method, params) => {
    try {
      if (!childExited && child.stdin.writable) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\\n');
      }
    } catch {
      /* ignore */
    }
  };

  try {
    const initRes = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dsh-superagent-manager', version: '0.2.0' },
    });
    notify('notifications/initialized', {});

    const allTools = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page++) {
      const listRes = await rpc('tools/list', cursor ? { cursor } : {});
      if (Array.isArray(listRes.tools)) allTools.push(...listRes.tools);
      if (!listRes.nextCursor) break;
      cursor = listRes.nextCursor;
    }

    return {
      ok: true,
      serverInfo: {
        name: initRes && initRes.serverInfo && initRes.serverInfo.name,
        version: initRes && initRes.serverInfo && initRes.serverInfo.version,
        protocolVersion: initRes && initRes.protocolVersion,
      },
      instructions: initRes && typeof initRes.instructions === 'string' ? initRes.instructions : undefined,
      tools: formatTools(spec.serverName, allTools),
      stderr: stderr.trim() || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      tools: [],
      stderr: stderr.trim() || undefined,
      error: err && err.message ? err.message : String(err),
    };
  } finally {
    failAll(new Error('probe closed'));
    try { child.stdin.end(); } catch {}
    try { if (!childExited) child.kill('SIGTERM'); } catch {}
    const killTimer = setTimeout(() => {
      try { if (!childExited) child.kill('SIGKILL'); } catch {}
    }, 250);
    if (killTimer.unref) killTimer.unref();
  }
}

async function probeHttp(spec, deadlineMs) {
  let sessionId = '';
  let protocolVersion = '';
  let nextId = 1;

  const postRpc = async (payload, expectId) => {
    const remaining = Math.max(200, deadlineMs - Date.now());
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('HTTP 请求超时（' + spec.timeoutMs + 'ms）')), remaining);
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(spec.headers || {}),
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;

      const res = await fetch(spec.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });

      const sid = res.headers.get('mcp-session-id');
      if (sid) sessionId = sid;
      const pv = res.headers.get('mcp-protocol-version');
      if (pv) protocolVersion = pv;

      const text = await res.text();
      if (!res.ok) {
        const snippet = text.trim().slice(0, 500);
        throw new Error('HTTP ' + res.status + ' ' + res.statusText + (snippet ? ': ' + snippet : ''));
      }
      if (expectId === undefined) return null;

      const msgs = parseRpcPayload(text, res.headers.get('content-type'));
      const matched = msgs.find((m) => m && m.id === expectId) || msgs[0];
      if (!matched) throw new Error('服务端未返回匹配的 JSON-RPC 响应（id=' + expectId + '）');
      if (matched.error) {
        const m = matched.error.message || JSON.stringify(matched.error);
        throw new Error('MCP RPC error (' + matched.error.code + '): ' + m);
      }
      return matched.result || {};
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const initId = nextId++;
    const initRes = await postRpc(
      {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'dsh-superagent-manager', version: '0.2.0' },
        },
      },
      initId,
    );
    if (initRes && typeof initRes.protocolVersion === 'string') {
      protocolVersion = initRes.protocolVersion;
    }

    await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, undefined);

    const allTools = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page++) {
      const listId = nextId++;
      const listRes = await postRpc(
        {
          jsonrpc: '2.0',
          id: listId,
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        },
        listId,
      );
      if (Array.isArray(listRes.tools)) allTools.push(...listRes.tools);
      if (!listRes.nextCursor) break;
      cursor = listRes.nextCursor;
    }

    return {
      ok: true,
      serverInfo: {
        name: initRes && initRes.serverInfo && initRes.serverInfo.name,
        version: initRes && initRes.serverInfo && initRes.serverInfo.version,
        protocolVersion: initRes && initRes.protocolVersion,
      },
      instructions: initRes && typeof initRes.instructions === 'string' ? initRes.instructions : undefined,
      tools: formatTools(spec.serverName, allTools),
    };
  } catch (err) {
    return {
      ok: false,
      tools: [],
      error: err && err.message ? err.message : String(err),
    };
  } finally {
    if (sessionId) {
      const byeCtrl = new AbortController();
      const byeTimer = setTimeout(() => byeCtrl.abort(), 1500);
      if (byeTimer.unref) byeTimer.unref();
      fetch(spec.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sessionId, ...(spec.headers || {}) },
        signal: byeCtrl.signal,
      }).catch(() => {}).finally(() => clearTimeout(byeTimer));
    }
  }
}

(async () => {
  const started = Date.now();
  let spec;
  try {
    spec = JSON.parse(await readStdin());
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: false,
      transport: 'stdio',
      serverName: '',
      durationMs: Date.now() - started,
      tools: [],
      error: '探测脚本参数解析失败：' + (err && err.message ? err.message : String(err)),
    }) + '\\n');
    return;
  }

  const deadlineMs = started + Math.min(Math.max(Number(spec.timeoutMs) || 20000, 3000), 60000);
  const res = spec.transport === 'streamable-http'
    ? await probeHttp(spec, deadlineMs)
    : await probeStdio(spec, deadlineMs);

  process.stdout.write(JSON.stringify({
    ...res,
    transport: spec.transport,
    serverName: spec.serverName,
    durationMs: Date.now() - started,
  }) + '\\n');
})();
`

function ensureRuntimeProbeScript(): string {
  rtMkdir(PATHS.cache)
  const target = posix.join(PATHS.cache, 'mcp-probe.cjs')
  const current = rtExists(target) ? rtReadText(target) : ''
  if (current !== MCP_PROBE_SCRIPT) {
    rtWriteText(target, MCP_PROBE_SCRIPT)
  }
  return target
}

function stripWslNoise(raw: string): string {
  if (!IS_WIN_HOST) return raw.trim()
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^(?:w\0s\0l\0:|wsl:)/.test(line))
    .join('\n')
    .trim()
}

function parseProbeOutput(
  stdout: string,
  stderr: string,
  spec: McpProbeSpec,
  fallbackDurationMs: number,
): McpTestResult {
  const cleanOut = stdout.trim()
  const cleanErr = stripWslNoise(stderr)
  const lines = cleanOut.split(/\r?\n/).reverse()
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as McpTestResult
      if (typeof parsed.ok === 'boolean' && Array.isArray(parsed.tools)) {
        return {
          ...parsed,
          stderr: parsed.stderr || cleanErr || undefined,
        }
      }
    } catch {
      /* try earlier line */
    }
  }
  return {
    ok: false,
    transport: spec.transport,
    serverName: spec.serverName,
    durationMs: fallbackDurationMs,
    tools: [],
    stderr: cleanErr || undefined,
    error: cleanErr || cleanOut || 'MCP 工具探测未返回合法 JSON 结果',
  }
}

export async function runMcpProbe(spec: McpProbeSpec): Promise<McpTestResult> {
  const started = Date.now()
  const scriptPath = ensureRuntimeProbeScript()
  const res = await runWithInput(
    'node',
    [scriptPath],
    JSON.stringify(spec),
    spec.timeoutMs + 8_000,
    proxyEnv(),
  )
  return parseProbeOutput(res.stdout, res.stderr, spec, Date.now() - started)
}

/** Direct local runner for unit tests (uses process.execPath without touching runtime root). */
export function runMcpProbeLocally(spec: McpProbeSpec): Promise<McpTestResult> {
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', MCP_PROBE_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      resolve({
        ok: false,
        transport: spec.transport,
        serverName: spec.serverName,
        durationMs: Date.now() - started,
        tools: [],
        stderr: stderr.trim() || undefined,
        error: `本地 MCP 探测超时（${spec.timeoutMs}ms）`,
      })
    }, spec.timeoutMs + 5_000)

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        ok: false,
        transport: spec.transport,
        serverName: spec.serverName,
        durationMs: Date.now() - started,
        tools: [],
        error: err.message,
      })
    })
    child.on('exit', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(parseProbeOutput(stdout, stderr, spec, Date.now() - started))
    })
    child.stdin.end(JSON.stringify(spec))
  })
}
