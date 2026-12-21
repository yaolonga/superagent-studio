import { posix } from 'node:path'
import type { LocalAgentRuntimeDeps } from '../../types.js'

export interface CodeBuddyAcpProbeResult {
  /** null means this CLI version could not confirm the account state. */
  authenticated: boolean | null
  models: string[]
}

/** Read model IDs only; CodeBuddy's config may also contain API keys and other private values. */
export function readCodeBuddyConfiguredModels(deps: LocalAgentRuntimeDeps, configHome: string): string[] {
  let value: unknown
  try {
    value = deps.readJson<unknown>(posix.join(configHome, 'models.json'))
  } catch {
    value = undefined
  }
  const config =
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const models: string[] = []
  try {
    const settings = deps.readJson<unknown>(posix.join(configHome, 'settings.json'))
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
      const current = (settings as Record<string, unknown>).model
      if (typeof current === 'string') models.push(current)
    }
  } catch {
    // Listing models is best-effort; never fail the entire agent probe on malformed config.
  }
  if (Array.isArray(config.availableModels)) {
    models.push(...config.availableModels.filter((item): item is string => typeof item === 'string'))
  }
  if (Array.isArray(config.models)) {
    for (const item of config.models) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const id = (item as Record<string, unknown>).id
      if (typeof id === 'string') models.push(id)
    }
  }
  return models
    .map((model) => model.trim())
    .filter(Boolean)
    .slice(0, 250)
}

// Keep the private ACP user-info response inside this process. It contains account tokens.
const ACP_PROBE_SCRIPT = String.raw`
const { spawn } = require('node:child_process');
const child = spawn(process.env.SUPERAGENT_MANAGER_CODEBUDDY_BIN, ['--acp', '--no-session-persistence'], {
  cwd: process.env.SUPERAGENT_MANAGER_CODEBUDDY_CWD,
  env: process.env,
  stdio: ['pipe', 'pipe', 'ignore'],
});
let buffer = '';
let authenticated = null;
let stage = 'initialize';
let finished = false;
let forceKillTimer;
const finish = (models = []) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  process.stdout.write(JSON.stringify({ authenticated, models }) + '\n');
  try {
    child.stdin.end();
    child.kill('SIGTERM');
    forceKillTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
    forceKillTimer.unref();
  } catch {}
};
const timer = setTimeout(() => finish(), 8000);
const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
child.stdout.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  while (true) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === 1 && stage === 'initialize') {
      if (message.error) { finish(); continue; }
      stage = 'userinfo';
      send(2, '_codebuddy.ai/getUserInfo', {});
    } else if (message.id === 2 && stage === 'userinfo') {
      if (!message.error) {
        const info = message.result?.userInfo;
        authenticated = Boolean(info && typeof info === 'object' && Object.keys(info).length);
      }
      stage = 'session';
      send(3, 'session/new', { cwd: process.env.SUPERAGENT_MANAGER_CODEBUDDY_CWD, mcpServers: [] });
    } else if (message.id === 3 && stage === 'session') {
      const available = message.result?.models?.availableModels;
      const models = Array.isArray(available)
        ? available.map(item => typeof item === 'string' ? item : item?.modelId ?? item?.id ?? item?.value)
            .filter(item => typeof item === 'string' && item.trim()).slice(0, 250)
        : [];
      finish(models);
    }
  }
});
child.once('error', () => finish());
child.once('close', () => {
  clearTimeout(forceKillTimer);
  finish();
});
process.once('SIGTERM', () => { try { child.kill('SIGTERM'); } finally { process.exitCode = 143; } });
process.once('SIGINT', () => { try { child.kill('SIGTERM'); } finally { process.exitCode = 130; } });
send(1, 'initialize', {
  protocolVersion: 1,
  clientInfo: { name: 'superagent-studio', version: '1' },
  capabilities: {},
});
`

const UNKNOWN_RESULT: CodeBuddyAcpProbeResult = { authenticated: null, models: [] }

/** Uses CodeBuddy's read-only ACP metadata to report account presence and model IDs. */
export async function probeCodeBuddyAcp(
  deps: LocalAgentRuntimeDeps,
  binary: string,
  configHome: string,
): Promise<CodeBuddyAcpProbeResult> {
  const node = posix.join(deps.paths.node, 'bin', 'node')
  try {
    const result = await deps.run(
      node,
      ['-e', ACP_PROBE_SCRIPT],
      10_000,
      {
        SUPERAGENT_MANAGER_CODEBUDDY_BIN: binary,
        SUPERAGENT_MANAGER_CODEBUDDY_CWD: deps.runtimeHome,
        CODEBUDDY_CONFIG_DIR: configHome,
      },
      deps.runtimeHome,
      256 * 1024,
    )
    if (!result.ok) return UNKNOWN_RESULT
    const value = JSON.parse(result.stdout.trim()) as { authenticated?: unknown; models?: unknown }
    const authenticated = typeof value.authenticated === 'boolean' ? value.authenticated : null
    const models = Array.isArray(value.models)
      ? value.models
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
          .slice(0, 250)
      : []
    return { authenticated, models }
  } catch {
    return UNKNOWN_RESULT
  }
}
