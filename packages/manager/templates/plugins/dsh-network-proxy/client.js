/**
 * dsh-network-proxy — client half.
 *
 * Adds one page to Settings → "Network proxy" where the user picks how the
 * desktop app reaches the internet: direct, follow the Windows system proxy, or
 * a manually entered HTTP/HTTPS proxy. It renders the host's resolved answer
 * (effective proxy + diagnostics) and can run a live reachability test.
 *
 * The same three disciplines the shipped client plugins follow:
 *   1. Never break the shell. A missing slot, a failed fetch, or an unknown
 *      React fails open: the page shows a note, nothing else is touched.
 *   2. Never lie about state. The page shows what the host answered, not the
 *      click's optimism; a failed save says so.
 *   3. Only theme tokens for colour (`--dsw-*`), so light and dark both work.
 */
window.__ModuleLoader__.load({
  id: "dsh-network-proxy",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require("react");

    var PACKAGE_ID = "dsh-network-proxy";
    var SETTINGS_SLOT = "settings.section";
    var SETTINGS_NAV_ICON_SLOT = "settings.section.icon";
    var SETTINGS_ENTRY_ID = "network-proxy-settings";
    var SETTINGS_ORDER = 63;
    var STATE_PATH = "/dsh-network-proxy/state";
    var CONFIG_PATH = "/dsh-network-proxy/config";
    var TEST_PATH = "/dsh-network-proxy/test";
    var STYLE_ID = PACKAGE_ID + "-styles";
    var inject = ["slots"];
    var hostLocale = null;

    var COPY = {
      en: {
        nav: "Network proxy",
        title: "Network proxy",
        intro: "Choose how the desktop app reaches the internet. The choice applies to model requests and web fetches in this process.",
        checking: "Reading proxy state…",
        hostDown: "The proxy host route is unavailable",
        modeLegend: "Connection mode",
        direct: "Direct",
        directDesc: "No proxy. Connect straight to the internet.",
        system: "Follow system",
        systemDesc: "Use the Windows system proxy (Clash, etc.). Re-read automatically.",
        manual: "Manual",
        manualDesc: "Use a specific HTTP/HTTPS proxy you enter below.",
        systemUnsupported: "Follow-system is only available on Windows; it behaves as direct here.",
        urlLabel: "Proxy URL",
        urlHint: "e.g. http://127.0.0.1:7897 (Clash mixed port)",
        urlPlaceholder: "http://127.0.0.1:7897",
        bypassLabel: "Bypass list (no_proxy)",
        bypassHint: "Comma-separated hosts/domains that skip the proxy. Loopback is always bypassed.",
        bypassPlaceholder: "localhost,127.0.0.1,.internal",
        save: "Save",
        saving: "Saving…",
        saved: "Saved",
        unsaved: "Unsaved changes",
        invalidUrl: "Enter a valid http:// or https:// proxy URL.",
        statusTitle: "Active proxy",
        effective: "Effective",
        proxied: "Proxied",
        directState: "Direct",
        via: "via",
        source: "Source",
        bypass: "Bypass",
        mode: "Mode",
        diagnostics: "Diagnostics",
        noDiagnostics: "No issues reported.",
        testTitle: "Reachability test",
        testIntro: "Fetch an external URL through the active proxy to confirm it works.",
        testUrlLabel: "Test URL",
        test: "Run test",
        testing: "Testing…",
        testOk: "Reachable",
        testFail: "Failed",
        testLatency: "latency",
        testDirect: "direct",
        testVia: "via proxy",
        saveFailed: "Save failed",
        testFailed: "Test failed",
        cookieNote: "Changes must be made from this window.",
      },
      zh: {
        nav: "网络代理",
        title: "网络代理",
        intro: "选择桌面端访问外网的方式。设置对本进程内的模型请求与网页抓取生效。",
        checking: "正在读取代理状态…",
        hostDown: "代理宿主路由不可用",
        modeLegend: "连接模式",
        direct: "直连",
        directDesc: "不使用代理，直接连接外网。",
        system: "跟随系统",
        systemDesc: "使用 Windows 系统代理（Clash 等），自动重新读取。",
        manual: "手动设置",
        manualDesc: "使用你在下方填写的 HTTP/HTTPS 代理。",
        systemUnsupported: "跟随系统仅在 Windows 上可用；此处按直连处理。",
        urlLabel: "代理地址",
        urlHint: "例如 http://127.0.0.1:7897（Clash 混合端口）",
        urlPlaceholder: "http://127.0.0.1:7897",
        bypassLabel: "绕过列表（no_proxy）",
        bypassHint: "逗号分隔的主机/域名，这些地址不走代理。回环地址始终绕过。",
        bypassPlaceholder: "localhost,127.0.0.1,.internal",
        save: "保存",
        saving: "保存中…",
        saved: "已保存",
        unsaved: "有未保存的更改",
        invalidUrl: "请填写有效的 http:// 或 https:// 代理地址。",
        statusTitle: "当前生效的代理",
        effective: "生效",
        proxied: "走代理",
        directState: "直连",
        via: "经由",
        source: "来源",
        bypass: "绕过",
        mode: "模式",
        diagnostics: "诊断信息",
        noDiagnostics: "没有报告问题。",
        testTitle: "连通性测试",
        testIntro: "通过当前生效的代理抓取一个外网地址，确认是否可用。",
        testUrlLabel: "测试地址",
        test: "运行测试",
        testing: "测试中…",
        testOk: "可达",
        testFail: "失败",
        testLatency: "耗时",
        testDirect: "直连",
        testVia: "经由代理",
        saveFailed: "保存失败",
        testFailed: "测试失败",
        cookieNote: "更改必须在此窗口中进行。",
      },
    };

    var CSS = [
      ".dnp-page{display:flex;flex-direction:column;gap:16px;max-width:720px}",
      ".dnp-card{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:12px;",
      "background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1)}",
      ".dnp-card__title{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}",
      ".dnp-note{margin:0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
      ".dnp-error{margin:0;font-size:13px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}",
      ".dnp-modes{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}",
      "@media (max-width:560px){.dnp-modes{grid-template-columns:1fr}}",
      ".dnp-mode{display:flex;flex-direction:column;gap:4px;align-items:flex-start;text-align:left;",
      "padding:12px;border-radius:10px;cursor:pointer;font:inherit;",
      "background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);",
      "color:var(--dsw-alias-label-secondary);transition:border-color .14s ease,background .14s ease}",
      ".dnp-mode:hover{border-color:var(--dsw-alias-border-l2)}",
      ".dnp-mode:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);outline-offset:1px}",
      ".dnp-mode[data-active='1']{border-color:var(--dsw-alias-brand-primary);",
      "background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,var(--dsw-alias-bg-layer-2));",
      "color:var(--dsw-alias-label-primary)}",
      ".dnp-mode__title{font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px}",
      ".dnp-mode__desc{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary)}",
      ".dnp-mode__dot{width:8px;height:8px;border-radius:999px;border:1.5px solid currentColor;flex:none}",
      ".dnp-mode[data-active='1'] .dnp-mode__dot{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}",
      ".dnp-field{display:flex;flex-direction:column;gap:6px}",
      ".dnp-field__label{display:flex;flex-direction:column;gap:2px;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}",
      ".dnp-field__hint{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}",
      ".dnp-input{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;font:inherit;font-size:13px;",
      "color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);",
      "border:1px solid var(--dsw-alias-border-l2)}",
      ".dnp-input:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary);",
      "box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 25%,transparent)}",
      ".dnp-input::placeholder{color:color-mix(in srgb,var(--dsw-alias-label-secondary) 70%,transparent)}",
      ".dnp-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
      ".dnp-btn{height:34px;padding:0 16px;border-radius:9px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;",
      "color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);",
      "border:1px solid var(--dsw-alias-border-l2);transition:opacity .14s ease,background .14s ease}",
      ".dnp-btn:hover{background:var(--dsw-alias-bg-overlay)}",
      ".dnp-btn:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);outline-offset:1px}",
      ".dnp-btn:disabled{opacity:.5;cursor:not-allowed}",
      ".dnp-btn--primary{color:rgb(255 255 255);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 78%,rgb(0 0 0));",
      "background:var(--dsw-alias-brand-primary)}",
      ".dnp-btn--primary:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 88%,rgb(0 0 0))}",
      ".dnp-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600}",
      ".dnp-badge[data-tone='ok']{color:var(--dsw-alias-state-success-primary);",
      "background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent)}",
      ".dnp-badge[data-tone='idle']{color:var(--dsw-alias-label-secondary);",
      "background:color-mix(in srgb,var(--dsw-alias-label-secondary) 14%,transparent)}",
      ".dnp-badge[data-tone='err']{color:var(--dsw-alias-state-error-primary);",
      "background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent)}",
      ".dnp-kv{display:grid;grid-template-columns:88px 1fr;gap:6px 12px;font-size:13px;align-items:baseline}",
      ".dnp-kv__k{color:var(--dsw-alias-label-secondary)}",
      ".dnp-kv__v{color:var(--dsw-alias-label-primary);word-break:break-all;font-variant-numeric:tabular-nums}",
      ".dnp-diag{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;",
      "font-size:12px;line-height:1.5;color:var(--dsw-alias-state-warn-primary)}",
      ".dnp-result{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:9px;font-size:13px;",
      "background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}",
      ".dnp-result[data-ok='1']{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,var(--dsw-alias-border-l1))}",
      ".dnp-result[data-ok='0']{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,var(--dsw-alias-border-l1))}",
      ".dnp-result__head{display:flex;align-items:center;gap:8px;font-weight:600}",
      ".dnp-result__meta{color:var(--dsw-alias-label-secondary);font-size:12px;word-break:break-all}",
      ".dnp-saved{font-size:12px;color:var(--dsw-alias-state-success-primary)}",
      ".dnp-unsaved{font-size:12px;color:var(--dsw-alias-state-warn-primary)}",
    ].join("");

    function installStyles() {
      try {
        if (typeof document === "undefined") return;
        if (document.getElementById(STYLE_ID) !== null) return;
        var element = document.createElement("style");
        element.id = STYLE_ID;
        element.textContent = CSS;
        document.head.appendChild(element);
      } catch (error) {
        /* a missing stylesheet only costs polish */
      }
    }

    function apiUrl(path) {
      var relative = String(path).replace(/^\/+/, "");
      try {
        if (typeof document === "undefined") return "/" + relative;
        return new URL(relative, document.baseURI).pathname;
      } catch (error) {
        return "/" + relative;
      }
    }

    function hostLanguage() {
      try {
        if (hostLocale && typeof hostLocale.getLocale === "function") {
          var snapshot = hostLocale.getLocale();
          if (snapshot && typeof snapshot.active === "string" && snapshot.active) return snapshot.active;
        }
      } catch (error) {
        /* optional service may be tearing down */
      }
      try {
        var nav = null;
        if (typeof window !== "undefined" && window && window.navigator) nav = window.navigator;
        else if (typeof navigator !== "undefined") nav = navigator;
        return String((nav && nav.language) || "");
      } catch (error) {
        return "en";
      }
    }

    function copy() {
      return hostLanguage().toLowerCase().indexOf("zh") === 0 ? COPY.zh : COPY.en;
    }

    function readLocaleService(ctx) {
      try {
        if (ctx && typeof ctx.get === "function") {
          var service = ctx.get("locale");
          if (service && typeof service.getLocale === "function") return service;
        }
      } catch (error) {
        /* absent in some shells */
      }
      return null;
    }

    function useHostState(intervalMs) {
      var pair = React.useState({ phase: "loading", state: null, error: null });
      var view = pair[0];
      var setView = pair[1];
      var load = React.useCallback(function () {
        try {
          fetch(apiUrl(STATE_PATH), { cache: "no-store", headers: { accept: "application/json" } })
            .then(function (response) {
              if (!response.ok) throw new Error("HTTP " + response.status);
              return response.json();
            })
            .then(function (body) {
              setView({ phase: "ready", state: body, error: null });
            })
            .catch(function (error) {
              setView({ phase: "error", state: null, error: String(error && error.message ? error.message : error) });
            });
        } catch (error) {
          setView({ phase: "error", state: null, error: String(error) });
        }
      }, []);
      React.useEffect(
        function () {
          load();
          if (typeof window === "undefined" || typeof window.setInterval !== "function") return undefined;
          var timer = window.setInterval(load, intervalMs || 3000);
          return function () {
            window.clearInterval(timer);
          };
        },
        [load, intervalMs],
      );
      return [view, load, setView];
    }

    function postJson(path, payload) {
      return fetch(apiUrl(path), {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(payload || {}),
      }).then(function (response) {
        return response.json().then(function (body) {
          return { ok: response.ok, status: response.status, body: body };
        });
      });
    }

    function cloneConfig(config) {
      var manual = config && config.manual ? config.manual : {};
      return {
        mode: config && config.mode ? config.mode : "system",
        manual: { url: manual.url || "", noProxy: manual.noProxy || "" },
      };
    }

    function isHttpUrl(value) {
      try {
        var parsed = new URL(String(value));
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch (error) {
        return false;
      }
    }

    function badge(tone, text) {
      return React.createElement("span", { className: "dnp-badge", "data-tone": tone }, text);
    }

    function kv(key, value) {
      return React.createElement(
        React.Fragment,
        { key: key },
        React.createElement("span", { className: "dnp-kv__k" }, key),
        React.createElement("span", { className: "dnp-kv__v" }, value),
      );
    }

    function ModeButton(props) {
      var active = props.active === true;
      return React.createElement(
        "button",
        {
          type: "button",
          role: "radio",
          "aria-checked": active ? "true" : "false",
          className: "dnp-mode",
          "data-active": active ? "1" : "0",
          onClick: props.onClick,
        },
        React.createElement(
          "span",
          { className: "dnp-mode__title" },
          React.createElement("span", { className: "dnp-mode__dot" }),
          props.title,
        ),
        React.createElement("span", { className: "dnp-mode__desc" }, props.desc),
      );
    }

    function SettingsPage() {
      var t = copy();
      var triple = useHostState(3000);
      var view = triple[0];
      var load = triple[1];
      var setView = triple[2];

      var draftPair = React.useState(null);
      var draft = draftPair[0];
      var setDraft = draftPair[1];
      var savePair = React.useState({ phase: "idle", error: null });
      var save = savePair[0];
      var setSave = savePair[1];
      var testPair = React.useState({ phase: "idle", result: null, error: null });
      var test = testPair[0];
      var setTest = testPair[1];
      var testUrlPair = React.useState("");
      var testUrl = testUrlPair[0];
      var setTestUrl = testUrlPair[1];

      var state = view.phase === "ready" ? view.state : null;
      var configKey = state && state.config ? JSON.stringify(state.config) : null;

      React.useEffect(
        function () {
          if (state && state.config) setDraft(cloneConfig(state.config));
          if (state && state.testTarget && testUrl === "") setTestUrl(state.testTarget);
        },
        [configKey],
      );

      if (view.phase === "loading") return React.createElement("p", { className: "dnp-note" }, t.checking);
      if (view.phase === "error") return React.createElement("p", { className: "dnp-error" }, t.hostDown + " — " + String(view.error || ""));
      if (draft === null || state === null) return React.createElement("p", { className: "dnp-note" }, t.checking);

      var dirty = JSON.stringify(draft) !== JSON.stringify(cloneConfig(state.config));
      var saving = save.phase === "saving";
      var testing = test.phase === "testing";
      var manualInvalid = draft.mode === "manual" && !isHttpUrl(draft.manual.url);

      var setMode = function (mode) {
        setDraft({ mode: mode, manual: { url: draft.manual.url, noProxy: draft.manual.noProxy } });
        setSave({ phase: "idle", error: null });
      };
      var setManual = function (key, value) {
        var manual = { url: draft.manual.url, noProxy: draft.manual.noProxy };
        manual[key] = value;
        setDraft({ mode: draft.mode, manual: manual });
        setSave({ phase: "idle", error: null });
      };
      var doSave = function () {
        if (manualInvalid) {
          setSave({ phase: "error", error: t.invalidUrl });
          return;
        }
        setSave({ phase: "saving", error: null });
        postJson(CONFIG_PATH, { mode: draft.mode, manual: draft.manual })
          .then(function (outcome) {
            if (!outcome.ok) {
              setSave({ phase: "error", error: (outcome.body && outcome.body.error) || "HTTP " + outcome.status });
              return;
            }
            setSave({ phase: "saved", error: null });
            if (outcome.body && outcome.body.config) setView({ phase: "ready", state: outcome.body, error: null });
            else load();
          })
          .catch(function (error) {
            setSave({ phase: "error", error: String(error && error.message ? error.message : error) });
          });
      };
      var doTest = function () {
        setTest({ phase: "testing", result: null, error: null });
        postJson(TEST_PATH, { url: testUrl })
          .then(function (outcome) {
            if (!outcome.ok && !(outcome.body && typeof outcome.body.ok === "boolean")) {
              setTest({ phase: "done", result: null, error: (outcome.body && outcome.body.error) || "HTTP " + outcome.status });
              return;
            }
            setTest({ phase: "done", result: outcome.body, error: null });
          })
          .catch(function (error) {
            setTest({ phase: "done", result: null, error: String(error && error.message ? error.message : error) });
          });
      };

      var eff = state.effective || {};
      var modes = [
        { id: "direct", title: t.direct, desc: t.directDesc },
        { id: "system", title: t.system, desc: t.systemDesc },
        { id: "manual", title: t.manual, desc: t.manualDesc },
      ];

      /* --- mode card --- */
      var modeCard = React.createElement(
        "section",
        { className: "dnp-card", key: "mode" },
        React.createElement("h3", { className: "dnp-card__title" }, t.modeLegend),
        React.createElement("p", { className: "dnp-note" }, t.intro),
        React.createElement(
          "div",
          { className: "dnp-modes", role: "radiogroup", "aria-label": t.modeLegend },
          modes.map(function (m) {
            return React.createElement(ModeButton, {
              key: m.id,
              title: m.title,
              desc: m.desc,
              active: draft.mode === m.id,
              onClick: function () {
                setMode(m.id);
              },
            });
          }),
        ),
        draft.mode === "system" && state.systemSupported === false
          ? React.createElement("p", { className: "dnp-note" }, t.systemUnsupported)
          : null,
        draft.mode === "manual"
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement(
                "div",
                { className: "dnp-field" },
                React.createElement(
                  "span",
                  { className: "dnp-field__label" },
                  React.createElement("span", null, t.urlLabel),
                  React.createElement("span", { className: "dnp-field__hint" }, t.urlHint),
                ),
                React.createElement("input", {
                  className: "dnp-input",
                  type: "text",
                  value: draft.manual.url,
                  placeholder: t.urlPlaceholder,
                  spellCheck: false,
                  autoComplete: "off",
                  onChange: function (event) {
                    setManual("url", event.target.value);
                  },
                }),
              ),
              React.createElement(
                "div",
                { className: "dnp-field" },
                React.createElement(
                  "span",
                  { className: "dnp-field__label" },
                  React.createElement("span", null, t.bypassLabel),
                  React.createElement("span", { className: "dnp-field__hint" }, t.bypassHint),
                ),
                React.createElement("input", {
                  className: "dnp-input",
                  type: "text",
                  value: draft.manual.noProxy,
                  placeholder: t.bypassPlaceholder,
                  spellCheck: false,
                  autoComplete: "off",
                  onChange: function (event) {
                    setManual("noProxy", event.target.value);
                  },
                }),
              ),
            )
          : null,
        React.createElement(
          "div",
          { className: "dnp-row" },
          React.createElement(
            "button",
            { type: "button", className: "dnp-btn dnp-btn--primary", disabled: saving || !dirty || manualInvalid, onClick: doSave },
            saving ? t.saving : t.save,
          ),
          save.phase === "saved" ? React.createElement("span", { className: "dnp-saved" }, t.saved) : null,
          dirty && save.phase !== "saved" ? React.createElement("span", { className: "dnp-unsaved" }, t.unsaved) : null,
          save.phase === "error" ? React.createElement("span", { className: "dnp-error" }, t.saveFailed + " — " + String(save.error || "")) : null,
        ),
      );

      /* --- status card --- */
      var statusCard = React.createElement(
        "section",
        { className: "dnp-card", key: "status" },
        React.createElement("h3", { className: "dnp-card__title" }, t.statusTitle),
        React.createElement(
          "div",
          { className: "dnp-row" },
          eff.proxied ? badge("ok", t.proxied) : badge("idle", t.directState),
          eff.proxied && eff.proxy ? React.createElement("span", { className: "dnp-note" }, t.via + " " + eff.proxy) : null,
        ),
        React.createElement(
          "div",
          { className: "dnp-kv" },
          kv(t.mode, String(eff.mode || state.config.mode)),
          kv(t.source, String(eff.source || "—")),
          eff.noProxy ? kv(t.bypass, String(eff.noProxy)) : null,
        ),
        React.createElement(
          "div",
          { className: "dnp-field" },
          React.createElement("span", { className: "dnp-field__label" }, React.createElement("span", null, t.diagnostics)),
          state.diagnostics && state.diagnostics.length > 0
            ? React.createElement(
                "ul",
                { className: "dnp-diag" },
                state.diagnostics.map(function (note, index) {
                  return React.createElement("li", { key: index }, String(note));
                }),
              )
            : React.createElement("p", { className: "dnp-note" }, t.noDiagnostics),
        ),
      );

      /* --- test card --- */
      var result = test.result;
      var testCard = React.createElement(
        "section",
        { className: "dnp-card", key: "test" },
        React.createElement("h3", { className: "dnp-card__title" }, t.testTitle),
        React.createElement("p", { className: "dnp-note" }, t.testIntro),
        React.createElement(
          "div",
          { className: "dnp-field" },
          React.createElement("span", { className: "dnp-field__label" }, React.createElement("span", null, t.testUrlLabel)),
          React.createElement("input", {
            className: "dnp-input",
            type: "text",
            value: testUrl,
            placeholder: t.urlPlaceholder,
            spellCheck: false,
            autoComplete: "off",
            onChange: function (event) {
              setTestUrl(event.target.value);
            },
          }),
        ),
        React.createElement(
          "div",
          { className: "dnp-row" },
          React.createElement(
            "button",
            { type: "button", className: "dnp-btn", disabled: testing, onClick: doTest },
            testing ? t.testing : t.test,
          ),
        ),
        test.phase === "done" && result
          ? React.createElement(
              "div",
              { className: "dnp-result", "data-ok": result.ok ? "1" : "0" },
              React.createElement(
                "div",
                { className: "dnp-result__head" },
                result.ok ? badge("ok", t.testOk) : badge("err", t.testFail),
                result.status ? React.createElement("span", null, "HTTP " + result.status) : null,
              ),
              React.createElement(
                "div",
                { className: "dnp-result__meta" },
                (result.url || testUrl) +
                  " · " +
                  (result.proxied ? t.testVia + (result.proxy ? " " + result.proxy : "") : t.testDirect) +
                  (typeof result.latencyMs === "number" ? " · " + t.testLatency + " " + result.latencyMs + "ms" : "") +
                  (result.error ? " · " + result.error : ""),
              ),
            )
          : null,
        test.phase === "done" && !result && test.error
          ? React.createElement("p", { className: "dnp-error" }, t.testFailed + " — " + String(test.error))
          : null,
      );

      return React.createElement("div", { className: "dnp-page" }, [modeCard, statusCard, testCard]);
    }

    /**
     * The settings nav glyph: a globe with a route arrow ("this page decides how
     * traffic leaves"). The shell owns the nav row; `settings.section.icon`
     * addresses this section's own glyph by the matching section id.
     */
    function SettingsNavIcon(props) {
      var size = props !== null && props !== undefined && typeof props.size === "number" ? props.size : 16;
      return React.createElement(
        "svg",
        {
          xmlns: "http://www.w3.org/2000/svg",
          viewBox: "0 0 16 16",
          width: size,
          height: size,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.3,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          focusable: "false",
        },
        React.createElement("circle", { cx: 8, cy: 8, r: 6.1 }),
        React.createElement("path", { d: "M2.2 8h11.6M8 1.9c1.9 2 2.9 4 2.9 6.1S9.9 12.1 8 14.1C6.1 12.1 5.1 10.1 5.1 8S6.1 3.9 8 1.9Z" }),
      );
    }

    function registerSettingsNavIcon(ctx) {
      try {
        ctx.slots.inject(SETTINGS_NAV_ICON_SLOT, function () {
          return ctx.slots.register(
            {
              name: SETTINGS_NAV_ICON_SLOT,
              id: SETTINGS_ENTRY_ID,
              order: SETTINGS_ORDER,
              label: function () {
                return copy().nav;
              },
            },
            SettingsNavIcon,
          );
        });
      } catch (error) {
        try {
          console.error("[" + PACKAGE_ID + "] settings nav icon registration failed:", error);
        } catch (ignored) {
          /* nothing to do */
        }
      }
    }

    function registerSettingsSection(ctx) {
      try {
        ctx.slots.inject(SETTINGS_SLOT, function () {
          return ctx.slots.register(
            {
              name: SETTINGS_SLOT,
              id: SETTINGS_ENTRY_ID,
              order: SETTINGS_ORDER,
              label: function () {
                return copy().nav;
              },
            },
            function NetworkProxySection() {
              return React.createElement(SettingsPage, null);
            },
          );
        });
      } catch (error) {
        try {
          console.error("[" + PACKAGE_ID + "] settings section registration failed:", error);
        } catch (ignored) {
          /* nothing to do */
        }
      }
    }

    function apply(ctx) {
      hostLocale = readLocaleService(ctx);
      installStyles();
      registerSettingsNavIcon(ctx);
      registerSettingsSection(ctx);
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.__internals = {
      CSS: CSS,
      apiUrl: apiUrl,
      copy: copy,
      STATE_PATH: STATE_PATH,
      CONFIG_PATH: CONFIG_PATH,
      TEST_PATH: TEST_PATH,
      SETTINGS_SLOT: SETTINGS_SLOT,
      SETTINGS_NAV_ICON_SLOT: SETTINGS_NAV_ICON_SLOT,
      SettingsNavIcon: SettingsNavIcon,
      SettingsPage: SettingsPage,
      cloneConfig: cloneConfig,
    };
    return module.exports;
  },
});
