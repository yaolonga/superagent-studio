/**
 * dsh-network-proxy — Host half.
 *
 * The desktop launcher installs an outbound proxy once, before plugins mount,
 * reading only HTTP(S)_PROXY-style environment variables. Clash (and most
 * Windows proxy tools) write the system proxy into the registry instead, so the
 * desktop app never sees it and keeps connecting directly.
 *
 * This plugin owns the process-wide outbound proxy after boot. It resolves one
 * of three modes — direct, follow-system (Windows registry), or a manually
 * configured HTTP/HTTPS proxy — and installs it through
 * `@deepseek-ai/dsh-http-proxy`, which replaces undici's global dispatcher. That
 * dispatcher is what Node's built-in `fetch` resolves, so the LLM SDK streaming
 * clients and `dsh-web-fetch-http` are covered without knowing this plugin
 * exists. Disposing the plugin restores the previous dispatcher and environment.
 *
 * Disciplines (the same ones the shipped Host plugins follow):
 *   1. apply() never throws. A proxy the harness cannot use must not stop boot.
 *   2. One Host operation is shared by the Settings UI and the model tool.
 *      Changing the proxy is authority-granting, so it is user-only (a guarded
 *      POST from the GUI window); the tool can only read status and run a test.
 *   3. Never lie about state: the UI shows the host's resolved answer, including
 *      every diagnostic the proxy library reports.
 */
import { installProxyFromEnvironment, proxyRouteFor } from "@deepseek-ai/dsh-http-proxy";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ID = "dsh-network-proxy";
const VERSION = "1.0.0";

const STATE_ROUTE = "/dsh-network-proxy/state";
const CONFIG_ROUTE = "/dsh-network-proxy/config";
const TEST_ROUTE = "/dsh-network-proxy/test";
const TOOL_NAME = "network_proxy";

const MAX_CONFIG_BODY_BYTES = 4096;
const MAX_TEST_BODY_BYTES = 2048;
const POLL_MS = 20000;
const REG_TIMEOUT_MS = 6000;
const TEST_TIMEOUT_MS = 12000;
const DEFAULT_TEST_URL = "https://www.google.com/generate_204";
const REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

const MODES = new Set(["direct", "system", "manual"]);

const packageRoot = fileURLToPath(new URL(".", import.meta.url));
const stateDirectory = (() => {
  const fromEnvironment = String(process.env.DSH_HOME ?? "").trim();
  return fromEnvironment === "" ? join(homedir(), ".dsh") : fromEnvironment;
})();
const statePath = join(stateDirectory, "dsh-network-proxy.json");

/* ------------------------------------------------------------------ *
 * module state (reset on every apply)
 * ------------------------------------------------------------------ */
let log = () => {};
let config = { mode: "system", manual: { url: "", noProxy: "" } };
let effective = null;
let diagnostics = [];
let currentDisposer = null;
let pollTimer = null;
let lastSignature = null;
let applyChain = Promise.resolve();

/* ------------------------------------------------------------------ *
 * logging
 * ------------------------------------------------------------------ */
function makeLogger(ctx) {
  let sink = null;
  try {
    const candidate = ctx?.logger;
    sink = typeof candidate === "function" ? candidate(PACKAGE_ID) : candidate ?? null;
  } catch {
    sink = null;
  }
  return (message) => {
    try {
      if (sink !== null && typeof sink.warn === "function") sink.warn(`[${PACKAGE_ID}] ${message}`);
      else if (sink !== null && typeof sink.info === "function") sink.info(`[${PACKAGE_ID}] ${message}`);
      else console.warn(`[${PACKAGE_ID}] ${message}`);
    } catch {
      /* logging must never break the boot */
    }
  };
}

/* ------------------------------------------------------------------ *
 * persisted configuration
 * ------------------------------------------------------------------ */
function defaultConfig() {
  return { mode: "system", manual: { url: "", noProxy: "" } };
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  if (raw === null || typeof raw !== "object") return base;
  const mode = typeof raw.mode === "string" && MODES.has(raw.mode) ? raw.mode : base.mode;
  const manualRaw = raw.manual && typeof raw.manual === "object" ? raw.manual : {};
  const url = typeof manualRaw.url === "string" ? manualRaw.url.trim() : "";
  const noProxy = typeof manualRaw.noProxy === "string" ? manualRaw.noProxy.trim() : "";
  return { mode, manual: { url, noProxy } };
}

function readConfig() {
  try {
    const text = readFileSync(statePath, "utf8");
    return normalizeConfig(JSON.parse(text));
  } catch {
    return defaultConfig();
  }
}

function persistConfig(next) {
  try {
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(statePath, `${JSON.stringify({ ...next, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Windows system proxy (registry)
 * ------------------------------------------------------------------ */
function readSystemProxy() {
  return new Promise((resolve, reject) => {
    try {
      execFile(
        "reg",
        ["query", REG_KEY],
        { timeout: REG_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error && !stdout) {
            reject(error);
            return;
          }
          try {
            resolve(parseRegOutput(String(stdout || "")));
          } catch (parseError) {
            reject(parseError);
          }
        },
      );
    } catch (error) {
      reject(error);
    }
  });
}

function parseRegOutput(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+(REG_\w+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1];
    const type = match[2];
    const data = match[3].trim();
    values[name.toLowerCase()] = { type, data };
  }
  const enableRaw = values["proxyenable"];
  const enabled = enableRaw !== undefined && /0x0*1\b/i.test(enableRaw.data);
  const server = values["proxyserver"] ? values["proxyserver"].data : "";
  const override = values["proxyoverride"] ? values["proxyoverride"].data : "";
  const pac = values["autoconfigurl"] ? values["autoconfigurl"].data : "";
  return { enabled, server, override, pac };
}

/**
 * Turn a Windows ProxyServer value into per-scheme http(s) proxy URLs.
 * A bare `host:port` (Clash's mixed port) applies to both schemes; a
 * `http=...;https=...` list is split per protocol. SOCKS entries are ignored.
 */
function parseProxyServer(server) {
  const result = { http: null, https: null };
  const withScheme = (value) => {
    const trimmed = String(value || "").trim();
    if (!trimmed) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      return /^https?:\/\//i.test(trimmed) ? trimmed : null;
    }
    return `http://${trimmed}`;
  };
  if (server.includes("=")) {
    for (const part of server.split(";")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const proto = part.slice(0, eq).trim().toLowerCase();
      const url = withScheme(part.slice(eq + 1));
      if (url === null) continue;
      if (proto === "http") result.http = url;
      else if (proto === "https") result.https = url;
    }
  } else {
    const url = withScheme(server);
    result.http = url;
    result.https = url;
  }
  return result;
}

/**
 * Convert a Windows ProxyOverride list into an undici no_proxy list.
 * Exact hosts and domains are kept (a domain also matches its subdomains);
 * `<local>` and IP-range wildcards such as `192.168.*` cannot be expressed and
 * are dropped — loopback is always bypassed by the proxy library anyway.
 */
function convertOverride(override) {
  const kept = [];
  const dropped = [];
  for (const raw of String(override || "").split(";")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.toLowerCase() === "<local>") {
      dropped.push(entry);
      continue;
    }
    if (/^[\d.]+\*$/.test(entry)) {
      dropped.push(entry);
      continue;
    }
    const host = entry.replace(/^\*\./, "").replace(/^\./, "");
    if (!host) {
      dropped.push(entry);
      continue;
    }
    kept.push(host);
  }
  const seen = new Set();
  const list = [];
  for (const host of kept) {
    const key = host.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(host);
  }
  return { list: list.join(","), dropped };
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value));
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * effective policy resolution
 * ------------------------------------------------------------------ */
async function resolveEffective(current) {
  const notes = [];
  if (current.mode === "direct") {
    return {
      values: {},
      info: { mode: "direct", proxied: false, proxy: null, noProxy: "", source: "direct" },
      diagnostics: notes,
      signature: null,
    };
  }
  if (current.mode === "manual") {
    const url = current.manual.url;
    const noProxy = current.manual.noProxy;
    if (!isHttpUrl(url)) {
      notes.push(`Manual proxy URL "${url || "(empty)"}" is not a valid http:// or https:// URL; connecting directly.`);
      return {
        values: {},
        info: { mode: "manual", proxied: false, proxy: null, noProxy, source: "manual-invalid" },
        diagnostics: notes,
        signature: null,
      };
    }
    return {
      values: { http_proxy: url, https_proxy: url, no_proxy: noProxy },
      info: { mode: "manual", proxied: true, proxy: url, noProxy, source: "manual" },
      diagnostics: notes,
      signature: null,
    };
  }
  // system
  if (process.platform !== "win32") {
    notes.push("Follow-system proxy detection is only supported on Windows; connecting directly.");
    return {
      values: {},
      info: { mode: "system", proxied: false, proxy: null, noProxy: "", source: "system-unsupported" },
      diagnostics: notes,
      signature: null,
    };
  }
  let sys;
  try {
    sys = await readSystemProxy();
  } catch (error) {
    notes.push(`Could not read the Windows system proxy: ${String(error?.message || error)}; connecting directly.`);
    return {
      values: {},
      info: { mode: "system", proxied: false, proxy: null, noProxy: "", source: "system-error" },
      diagnostics: notes,
      signature: null,
    };
  }
  const signature = JSON.stringify([sys.enabled, sys.server, sys.override, sys.pac]);
  if (sys.pac) {
    notes.push(`The system proxy uses a PAC script (${sys.pac}), which is not supported; connecting directly. Configure a manual HTTP proxy instead.`);
    return {
      values: {},
      info: { mode: "system", proxied: false, proxy: null, noProxy: "", source: "system-pac", pac: sys.pac },
      diagnostics: notes,
      signature,
    };
  }
  if (!sys.enabled || !sys.server) {
    return {
      values: {},
      info: { mode: "system", proxied: false, proxy: null, noProxy: "", source: "system-off", server: sys.server },
      diagnostics: notes,
      signature,
    };
  }
  const parsed = parseProxyServer(sys.server);
  const { list, dropped } = convertOverride(sys.override);
  if (dropped.length > 0) {
    notes.push(
      `System bypass list has ${dropped.length} IP-range/local entries (e.g. ${dropped.slice(0, 3).join(", ")}) that cannot be matched; they were dropped. Loopback (localhost, 127.0.0.0/8) is always bypassed.`,
    );
  }
  const values = {};
  if (parsed.http) values.http_proxy = parsed.http;
  if (parsed.https) values.https_proxy = parsed.https;
  if (list) values.no_proxy = list;
  const proxy = parsed.https || parsed.http || null;
  if (proxy === null) {
    notes.push(`System proxy "${sys.server}" names no usable http/https proxy; connecting directly.`);
  }
  return {
    values,
    info: { mode: "system", proxied: proxy !== null, proxy, noProxy: list, source: "system", server: sys.server },
    diagnostics: notes,
    signature,
  };
}

/* ------------------------------------------------------------------ *
 * install / re-apply lifecycle
 * ------------------------------------------------------------------ */
function envFromValues(values) {
  return {
    get(name) {
      const key = String(name).toLowerCase();
      const value = values[key];
      if (value === undefined || value === null || String(value).trim() === "") return undefined;
      return { value: String(value) };
    },
  };
}

async function doReapply() {
  let resolved;
  try {
    resolved = await resolveEffective(config);
  } catch (error) {
    resolved = {
      values: {},
      info: { mode: config.mode, proxied: false, proxy: null, noProxy: "", source: "resolve-error" },
      diagnostics: [`Failed to resolve the proxy policy: ${String(error?.message || error)}`],
      signature: null,
    };
  }
  diagnostics = resolved.diagnostics.slice();
  effective = { ...resolved.info, installedAt: new Date().toISOString() };
  if (resolved.signature !== null) lastSignature = resolved.signature;

  if (currentDisposer !== null) {
    const previous = currentDisposer;
    currentDisposer = null;
    try {
      await previous();
    } catch (error) {
      log(`could not restore the previous proxy dispatcher: ${String(error?.message || error)}`);
    }
  }
  try {
    currentDisposer = await installProxyFromEnvironment(envFromValues(resolved.values), (message) => {
      diagnostics.push(message);
    });
  } catch (error) {
    currentDisposer = null;
    diagnostics.push(`Failed to install the proxy: ${String(error?.message || error)}`);
    log(`installProxyFromEnvironment failed: ${String(error?.message || error)}`);
  }
  syncTimer();
  return getState();
}

function reapply() {
  applyChain = applyChain.then(doReapply, doReapply);
  return applyChain;
}

function syncTimer() {
  const want = config.mode === "system" && process.platform === "win32";
  if (want && pollTimer === null) {
    pollTimer = setInterval(() => {
      void pollSystem();
    }, POLL_MS);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  } else if (!want && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollSystem() {
  if (config.mode !== "system" || process.platform !== "win32") return;
  let sys;
  try {
    sys = await readSystemProxy();
  } catch {
    return;
  }
  const signature = JSON.stringify([sys.enabled, sys.server, sys.override, sys.pac]);
  if (signature === lastSignature) return;
  lastSignature = signature;
  await reapply();
}

/* ------------------------------------------------------------------ *
 * shared operations (UI + tool)
 * ------------------------------------------------------------------ */
function getState() {
  return {
    plugin: PACKAGE_ID,
    version: VERSION,
    config: { mode: config.mode, manual: { url: config.manual.url, noProxy: config.manual.noProxy } },
    effective: effective || { mode: config.mode, proxied: false, proxy: null, noProxy: "", source: "pending" },
    diagnostics: diagnostics.slice(),
    platform: process.platform,
    systemSupported: process.platform === "win32",
    testTarget: DEFAULT_TEST_URL,
    updatedAt: new Date().toISOString(),
  };
}

async function setConfig(next) {
  config = normalizeConfig(next);
  persistConfig(config);
  return await reapply();
}

async function runTest(targetUrl) {
  const raw = String(targetUrl || DEFAULT_TEST_URL).trim() || DEFAULT_TEST_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "invalid test URL", url: raw };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "test URL must use http:// or https://", url: parsed.href };
  }
  const route = proxyRouteFor(parsed);
  const proxied = route.proxied === true;
  const proxy = proxied ? route.proxy : null;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
  try {
    const response = await fetch(parsed, {
      method: "GET",
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": `${PACKAGE_ID}/${VERSION}` },
    });
    const latencyMs = Date.now() - started;
    try {
      if (response.body && typeof response.body.cancel === "function") await response.body.cancel();
    } catch {
      /* draining is best-effort */
    }
    return {
      ok: response.status >= 200 && response.status < 400,
      status: response.status,
      latencyMs,
      proxied,
      proxy,
      url: parsed.href,
    };
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message || error),
      latencyMs: Date.now() - started,
      proxied,
      proxy,
      url: parsed.href,
    };
  } finally {
    clearTimeout(timer);
  }
}

function formatStateReport(state) {
  const eff = state.effective || {};
  const lines = [
    `Network proxy mode: ${state.config.mode}`,
    `Effective: ${eff.proxied ? `proxied via ${eff.proxy}` : "direct"} (source: ${eff.source})`,
  ];
  if (eff.noProxy) lines.push(`Bypass: ${eff.noProxy}`);
  if (state.config.mode === "manual") lines.push(`Manual URL: ${state.config.manual.url || "(empty)"}`);
  if (state.diagnostics.length > 0) {
    lines.push("Diagnostics:");
    for (const note of state.diagnostics) lines.push(`  - ${note}`);
  }
  return lines.join("\n");
}

function formatTestReport(result) {
  if (result.ok) {
    return `OK ${result.status} in ${result.latencyMs}ms — ${result.url} (${result.proxied ? `via proxy ${result.proxy}` : "direct"})`;
  }
  return `FAILED ${result.url} — ${result.error || `status ${result.status}`} (${result.proxied ? `via proxy ${result.proxy}` : "direct"}, ${result.latencyMs}ms)`;
}

/* ------------------------------------------------------------------ *
 * web routes
 * ------------------------------------------------------------------ */
function registerRoutes(ctx) {
  if (typeof ctx?.inject !== "function") return;
  try {
    ctx.inject(["webServer"], (scoped) => {
      try {
        if (typeof scoped?.webServer?.register !== "function") return;

        const respond = (response, status, body) => {
          try {
            const payload = JSON.stringify(body);
            response.writeHead(status, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "content-length": Buffer.byteLength(payload),
            });
            response.end(payload);
          } catch {
            /* the socket may already be gone */
          }
        };

        const connectionService = () => {
          for (const scope of [scoped, ctx]) {
            try {
              if (typeof scope?.get === "function") {
                const found = scope.get("connection");
                if (found !== null && found !== undefined) return found;
              }
            } catch {
              /* a context without that service is a normal composition */
            }
          }
          return null;
        };

        const gateState = () => {
          const found = connectionService();
          const auth = found === null ? null : found.browserAuth;
          const enforced = auth !== null && auth !== undefined && typeof auth.isAuthenticated === "function";
          return { cookie: enforced ? "enforced" : "unobservable" };
        };

        const browserSession = (request) => {
          const connection = connectionService();
          const auth = connection === null || connection === undefined ? null : connection.browserAuth;
          if (auth === null || auth === undefined || typeof auth.isAuthenticated !== "function") return null;
          let secure = false;
          try {
            secure = scoped.get("webServer")?.protocol === "https:";
          } catch {
            secure = false;
          }
          try {
            return auth.isAuthenticated(request, secure) === true;
          } catch {
            return false;
          }
        };

        const guarded = (handler) => (request, response) => {
          if (request.method === "POST" && browserSession(request) === false) {
            respond(response, 401, {
              error: "this change has to come from the DSH window",
              hint: "The request carried no signed session cookie. Use the Settings → Network proxy page; a script or a model with shell access cannot change the proxy for itself.",
            });
            return;
          }
          handler(request, response);
        };

        const readBody = (request, response, limit, onParsed) => {
          const chunks = [];
          let size = 0;
          request.on("data", (chunk) => {
            size += chunk.length;
            if (size > limit) {
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          request.on("end", () => {
            let parsed;
            try {
              const text = Buffer.concat(chunks).toString("utf8");
              parsed = text.trim() === "" ? {} : JSON.parse(text);
            } catch {
              respond(response, 400, { error: "invalid JSON body" });
              return;
            }
            onParsed(parsed);
          });
          request.on("error", () => respond(response, 400, { error: "request failed" }));
        };

        const stateHandler = (request, response) => {
          if (request.method !== "GET") {
            respond(response, 405, { error: "method not allowed" });
            return;
          }
          respond(response, 200, { ...getState(), gate: gateState() });
        };

        const configHandler = (request, response) => {
          if (request.method !== "POST") {
            respond(response, 405, { error: "method not allowed" });
            return;
          }
          readBody(request, response, MAX_CONFIG_BODY_BYTES, (body) => {
            const mode = typeof body?.mode === "string" ? body.mode : "";
            if (!MODES.has(mode)) {
              respond(response, 400, { error: 'expected { mode: "direct" | "system" | "manual" }' });
              return;
            }
            const manual = body?.manual && typeof body.manual === "object" ? body.manual : {};
            const url = typeof manual.url === "string" ? manual.url.trim() : "";
            const noProxy = typeof manual.noProxy === "string" ? manual.noProxy.trim() : "";
            if (mode === "manual" && !isHttpUrl(url)) {
              respond(response, 400, { error: "manual mode needs a valid http:// or https:// proxy URL" });
              return;
            }
            void setConfig({ mode, manual: { url, noProxy } })
              .then((state) => respond(response, 200, { ...state, gate: gateState() }))
              .catch((error) => respond(response, 500, { error: String(error?.message || error) }));
          });
        };

        const testHandler = (request, response) => {
          if (request.method !== "POST") {
            respond(response, 405, { error: "method not allowed" });
            return;
          }
          readBody(request, response, MAX_TEST_BODY_BYTES, (body) => {
            const url = typeof body?.url === "string" ? body.url : "";
            void runTest(url)
              .then((result) => respond(response, 200, result))
              .catch((error) => respond(response, 500, { ok: false, error: String(error?.message || error) }));
          });
        };

        scoped.webServer.register({ kind: "exact", path: STATE_ROUTE, handler: stateHandler });
        scoped.webServer.register({ kind: "exact", path: CONFIG_ROUTE, handler: guarded(configHandler) });
        scoped.webServer.register({ kind: "exact", path: TEST_ROUTE, handler: guarded(testHandler) });
      } catch (error) {
        log(`could not register the network proxy routes: ${String(error?.message || error)}`);
      }
    });
  } catch (error) {
    log(`could not inject the web server: ${String(error?.message || error)}`);
  }
}

/* ------------------------------------------------------------------ *
 * model tool (read status + run test only)
 * ------------------------------------------------------------------ */
function registerTool(ctx) {
  if (typeof ctx?.inject !== "function") return;
  try {
    ctx.inject(["tools"], (scoped) => {
      try {
        if (typeof scoped?.tools?.register !== "function") return;
        const dispose = scoped.tools.register({
          name: TOOL_NAME,
          description:
            "Read or test the desktop app's outbound network proxy (dsh-network-proxy). action=status reports the active mode (direct/system/manual), the effective proxy, and diagnostics. action=test fetches an external URL through the current proxy to confirm internet reachability. Changing the proxy is user-only via Settings → Network proxy; this tool cannot change it.",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["status", "test"],
                description: "status (default) reports the proxy state; test fetches a URL through it.",
              },
              url: {
                type: "string",
                description: `Optional http(s) URL for the test action. Defaults to ${DEFAULT_TEST_URL}.`,
              },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: "object",
              properties: { report: { type: "string" }, data: { type: "object" } },
              required: ["report"],
              additionalProperties: false,
            },
            render(_args, value) {
              const report = typeof value?.report === "string" ? value.report : JSON.stringify(value, null, 2);
              return [{ type: "text", text: report }];
            },
          },
          async execute(args) {
            const action = args && args.action === "test" ? "test" : "status";
            if (action === "test") {
              const result = await runTest(args && args.url);
              return { report: formatTestReport(result), data: result };
            }
            const state = getState();
            return { report: formatStateReport(state), data: state };
          },
        });
        try {
          if (typeof dispose === "function" && typeof scoped.on === "function") scoped.on("dispose", dispose);
        } catch {
          /* disposal is best-effort */
        }
      } catch (error) {
        log(`could not register the ${TOOL_NAME} tool: ${String(error?.message || error)}`);
      }
    });
  } catch (error) {
    log(`could not inject the tools service: ${String(error?.message || error)}`);
  }
}

/* ------------------------------------------------------------------ *
 * lifecycle effect
 * ------------------------------------------------------------------ */
function startLifecycle(ctx) {
  const cleanup = async () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (currentDisposer !== null) {
      const previous = currentDisposer;
      currentDisposer = null;
      try {
        await previous();
      } catch {
        /* restoring is best-effort */
      }
    }
  };
  if (typeof ctx?.effect === "function") {
    try {
      ctx.effect(async () => {
        await reapply();
        return cleanup;
      }, PACKAGE_ID);
      return;
    } catch (error) {
      log(`could not start the proxy lifecycle effect: ${String(error?.message || error)}`);
    }
  }
  // Fallback for a context without managed effects: install now, restore on dispose.
  void reapply();
  try {
    if (typeof ctx?.on === "function") ctx.on("dispose", () => void cleanup());
  } catch {
    /* best-effort */
  }
}

/* ------------------------------------------------------------------ *
 * entry point — never throws
 * ------------------------------------------------------------------ */
export function apply(ctx) {
  try {
    log = makeLogger(ctx);
    config = readConfig();
    effective = null;
    diagnostics = [];
    currentDisposer = null;
    pollTimer = null;
    lastSignature = null;
    applyChain = Promise.resolve();
    startLifecycle(ctx);
    registerRoutes(ctx);
    registerTool(ctx);
  } catch (error) {
    try {
      log(`apply failed: ${String(error?.message || error)}`);
    } catch {
      /* apply() must not throw, whatever happens */
    }
  }
}

export default { name: PACKAGE_ID, apply };
