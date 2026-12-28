import fs from "node:fs";
import crypto from "node:crypto";
import { nextPrompt, isReasoningModel } from "./prompts.mjs";

function extractDeltaText(payload, protocol) {
  if (!payload || typeof payload !== "object") return "";
  if (protocol === "responses") {
    if (payload.type === "response.output_text.delta" && typeof payload.delta === "string") return payload.delta;
    return "";
  }
  if (protocol === "anthropic") {
    if (payload.type === "content_block_delta" && payload.delta?.type === "text_delta") return payload.delta.text || "";
    return "";
  }
  // chat completions (also returned by magpie for native gemini / messages bridge in many cases)
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  const delta = choice?.delta || choice?.message || {};
  if (typeof delta.content === "string") return delta.content;
  if (Array.isArray(delta.content)) {
    return delta.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return "";
}

function extractReportedModel(payload, protocol) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.model === "string") return payload.model;
  if (payload.response && typeof payload.response.model === "string") return payload.response.model;
  if (payload.message && typeof payload.message.model === "string") return payload.message.model;
  return "";
}

function pickEndpoint(preferred, nativeEndpoints, modelId, baseAPI) {
  const ne = Array.isArray(nativeEndpoints) ? nativeEndpoints : [];
  if (preferred && preferred !== "auto") {
    if (preferred === "chat") return { protocol: "chat", path: "/v1/chat/completions" };
    if (preferred === "responses") return { protocol: "responses", path: "/v1/responses" };
    if (preferred === "anthropic") return { protocol: "anthropic", path: "/v1/messages" };
  }
  // Prefer provider's baseAPI when present and supported, else first native endpoint
  if (baseAPI === "responses" && (!ne.length || ne.includes("/v1/responses"))) {
    return { protocol: "responses", path: "/v1/responses" };
  }
  if (baseAPI === "anthropic" && (!ne.length || ne.includes("/v1/messages"))) {
    return { protocol: "anthropic", path: "/v1/messages" };
  }
  if (ne.includes("/v1/chat/completions")) return { protocol: "chat", path: "/v1/chat/completions" };
  if (ne.includes("/v1/responses")) return { protocol: "responses", path: "/v1/responses" };
  if (ne.includes("/v1/messages")) return { protocol: "anthropic", path: "/v1/messages" };
  return { protocol: "chat", path: "/v1/chat/completions" };
}

function buildBody(protocol, model, prompt, maxTokens, clientProfile = "auto") {
  if (protocol === "responses") {
    if (clientProfile === "codex") {
      return {
        model,
        instructions: "You are a coding assistant. Answer the user's question briefly and directly.",
        input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
        tools: [],
        tool_choice: "auto",
        parallel_tool_calls: false,
        reasoning: { effort: "low", summary: "auto" },
        store: false,
        stream: true,
        stream_options: { include_usage: true },
        include: [],
      };
    }
    return { model, input: prompt, max_output_tokens: maxTokens, stream: true, store: false };
  }
  if (protocol === "anthropic") {
    const body = { model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, stream: true };
    if (clientProfile === "claude") {
      body.system = [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }];
    }
    return body;
  }
  return {
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: maxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };
}

function pickProtocolForProfile(profile, nativeEndpoints, baseAPI) {
  if (profile === "codex") return { protocol: "responses", path: "/v1/responses" };
  if (profile === "claude") return { protocol: "anthropic", path: "/v1/messages" };
  return null;
}

function buildClientHeaders(clientProfile, modelId, { codexVersion = "0.179.0", claudeVersion = "2.1.121" } = {}) {
  const uuid = crypto.randomUUID();
  if (clientProfile === "codex") {
    const v = /^d+.d+.d+/.test(String(codexVersion)) ? codexVersion : "0.179.0";
    return {
      originator: "codex_cli_rs",
      "user-agent": `codex_cli_rs/${v} (Windows 10.0.19045; x86_64) WindowsTerminal`,
      version: v,
      "openai-beta": "responses=experimental",
      session_id: uuid,
      "x-client-request-id": uuid,
    };
  }
  if (clientProfile === "claude") {
    const v = /^d+.d+.d+/.test(String(claudeVersion)) ? claudeVersion : "2.1.121";
    return {
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219",
      "user-agent": `claude-cli/${v} (external, cli)`,
      "x-app": "cli",
      "x-stainless-lang": "js",
      "x-stainless-runtime": "node",
      "x-stainless-runtime-version": "v22.11.0",
    };
  }
  return { "user-agent": `magpie-pulse/0.2.0 (model ${modelId.split("/").slice(-1)[0]})` };
}

function parseCustomHeaders(raw) {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return { ...raw };
  const out = {};
  for (const line of String(raw).split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export class GatewayClient {
  constructor(getBaseUrl) {
    this.getBaseUrl = getBaseUrl || (() => {
      const addr = process.env.MAGPIE_ADDR || "127.0.0.1:3425";
      return addr.startsWith("http") ? addr : `http://${addr}`;
    });
    this.cache = { at: 0, models: [], accounts: [], providerMeta: new Map() };
  }

  configDir() {
    return process.env.MAGPIE_CONFIG_DIR || process.env.XDG_CONFIG_HOME
      ? (process.env.MAGPIE_CONFIG_DIR || `${process.env.XDG_CONFIG_HOME}/magpie`)
      : `${process.env.USERPROFILE || process.env.HOME || ""}/.config/magpie`;
  }

  loadProviderMeta() {
    if (this.cache.providerMeta.size && Date.now() - this.cache.metaAt < 60000) return this.cache.providerMeta;
    const map = new Map();
    try {
      const p = `${this.configDir()}/providers.json`;
      if (fs.existsSync(p)) {
        const raw = JSON.parse(fs.readFileSync(p, "utf8"));
        for (const item of raw.providers || []) {
          map.set(item.id, {
            id: item.id,
            name: item.name || item.id,
            baseAPI: item.baseAPI || "",
            off: Boolean(item.off),
          });
        }
      }
    } catch {}
    this.cache.providerMeta = map;
    this.cache.metaAt = Date.now();
    return map;
  }

  async discover({ scope = "enabled" } = {}) {
    const base = this.getBaseUrl();
    const [accRes, modRes] = await Promise.allSettled([
      fetch(`${base}/v1/magpie/accounts?models=full`, { signal: AbortSignal.timeout(15000) }).then((r) => r.json()),
      fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(15000) }).then((r) => r.json()),
    ]);

    const accountsRaw = accRes.status === "fulfilled" ? (accRes.value?.data || accRes.value || []) : [];
    const enabledList = modRes.status === "fulfilled" ? (modRes.value?.data || []) : [];
    const enabledIds = new Set(enabledList.map((m) => m.id));
    const modelMeta = new Map();
    for (const m of enabledList) modelMeta.set(m.id, m);

    const providerMeta = this.loadProviderMeta();
    const accounts = [];
    const modelMap = new Map();
    const provMap = new Map();

    for (const a of Array.isArray(accountsRaw) ? accountsRaw : []) {
      const providerId = a.provider;
      if (!providerId) continue;
      const on = a.on !== false;
      const meta = providerMeta.get(providerId);
      const providerOff = meta?.off === true;
      const models = Array.isArray(a.models) ? a.models : [];
      const usableModels = models.filter((m) => {
        const id = typeof m === "string" ? `${providerId}/${m}` : m.id;
        return scope === "all" ? true : (on && !providerOff && enabledIds.has(id));
      }).map((m) => {
        if (typeof m === "string") {
          const id = `${providerId}/${m}`;
          const em = modelMeta.get(id) || {};
          return { id, name: em.display_name || em.name || m, ne: em.native_endpoints || [], reasoning: Boolean(em.reasoning) };
        }
        return { id: m.id, name: m.display_name || m.name || m.id.split("/").slice(1).join("/"), ne: m.native_endpoints || [], reasoning: Boolean(m.reasoning) };
      });

      accounts.push({
        provider: providerId,
        providerName: meta?.name || providerId,
        id: a.id,
        pin: a.pin,
        kind: a.kind,
        label: a.label,
        on: on && !providerOff,
        modelCount: usableModels.length,
      });

      if (!usableModels.length) continue;

      const provEntry = provMap.get(providerId) || {
        id: providerId,
        name: meta?.name && meta.name !== providerId ? `${meta.name} (${providerId})` : providerId,
        shortName: meta?.name || providerId,
        baseAPI: meta?.baseAPI || "",
        on: on && !providerOff,
        accounts: 0,
        modelIds: new Set(),
      };
      provEntry.accounts += 1;
      if (on && !providerOff) provEntry.on = true;
      for (const m of usableModels) {
        provEntry.modelIds.add(m.id);
        const prev = modelMap.get(m.id);
        if (!prev) {
          modelMap.set(m.id, {
            id: m.id,
            model: m.id.slice(providerId.length + 1),
            providerId,
            providerName: provEntry.shortName,
            displayName: m.name,
            reasoning: m.reasoning,
            nativeEndpoints: m.ne,
            baseAPI: provEntry.baseAPI,
            pins: on && a.pin ? [a.pin] : [],
            enabled: enabledIds.has(m.id),
          });
        } else {
          if (on && a.pin && !prev.pins.includes(a.pin)) prev.pins.push(a.pin);
        }
      }
      provMap.set(providerId, provEntry);
    }

    const providers = [...provMap.values()].map((p) => ({
      id: p.id, name: p.name, shortName: p.shortName, baseAPI: p.baseAPI, on: p.on, accounts: p.accounts, modelCount: p.modelIds.size,
    })).sort((a, b) => Number(b.on) - Number(a.on) || b.modelCount - a.modelCount || a.id.localeCompare(b.id));

    return { providers, models: [...modelMap.values()], accounts, gatewayUrl: base };
  }

  async lookupGatewayUsage(modelId, startedAtMs) {
    const base = this.getBaseUrl();
    const startedSec = Math.floor(startedAtMs / 1000);
    const bare = modelId.split("/").slice(1).join("/");
    const query = async () => {
      try {
        const r = await fetch(`${base}/v1/magpie/usage/requests`, { signal: AbortSignal.timeout(3000) });
        if (!r.ok) return null;
        const j = await r.json();
        const rows = Array.isArray(j.rows) ? j.rows : [];
        const matches = rows.filter((row) => {
          const tSec = Math.floor(new Date(row.t).getTime() / 1000);
          if (!Number.isFinite(tSec) || Math.abs(tSec - startedSec) > 30) return false;
          const req = row.req || row.model || "";
          return req === modelId || row.model === bare || req.endsWith("/" + bare);
        });
        matches.sort((a, b) => new Date(a.t) - new Date(b.t));
        const m = matches[matches.length - 1];
        if (!m) return null;
        return {
          agent: m.agent || "",
          agentName: m.agentName || m.agent || "",
          upstreamEndpoint: m.ep || "",
          upstreamStatus: m.upstream_status ?? m.status ?? 0,
          gatewayStatus: m.status ?? 0,
          inputTokens: m.in ?? null,
          outputTokens: m.out ?? null,
          upstreamHost: m.host || "",
          requestId: m.rid || m.response_id || "",
          routeId: m.route_id || "",
        };
      } catch { return null; }
    };
    let found = await query();
    if (!found) {
      await new Promise((r) => setTimeout(r, 500));
      found = await query();
    }
    return found;
  }

  async probeModel({ model, pin, providerName, maxTokens = 64, timeoutMs = 30000, protocol: preferredProtocol = "auto", prompts = [], endpoint: preferredEndpoint = "", clientProfile = "auto", customHeaders = "", codexVersion = "0.179.0", claudeVersion = "2.1.121" }) {
    const modelId = model.id || model.model || model;
    const meta = typeof model === "object" ? model : {};
    const profileOverride = pickProtocolForProfile(clientProfile, meta.nativeEndpoints || meta.ne, meta.baseAPI);
    const endpointChoice = profileOverride || pickEndpoint(preferredEndpoint, meta.nativeEndpoints || meta.ne, modelId, meta.baseAPI);
    const isThink = isReasoningModel(modelId, meta);
    const effMaxTokens = Math.max(maxTokens, isThink ? 48 : 16);
    const prompt = nextPrompt(prompts);

    const base = this.getBaseUrl();
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer magpie",
      ...buildClientHeaders(clientProfile, modelId, { codexVersion, claudeVersion }),
      ...parseCustomHeaders(customHeaders),
    };
    if (pin) headers["x-magpie-account"] = encodeURIComponent(pin);

    const makeBody = (minimal) => {
      if (!minimal) return buildBody(endpointChoice.protocol, modelId, prompt, effMaxTokens, clientProfile);
      if (endpointChoice.protocol === "responses") return { model: modelId, input: prompt, max_output_tokens: Math.max(effMaxTokens, 64), stream: true, store: false };
      if (endpointChoice.protocol === "anthropic") return { model: modelId, messages: [{ role: "user", content: prompt }], max_tokens: Math.max(effMaxTokens, 32), stream: true };
      return { model: modelId, messages: [{ role: "user", content: prompt }], max_tokens: effMaxTokens, stream: true };
    };

    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error("timeout"));
    }, timeoutMs);
    const startedAt = Date.now();
    let abortedEarly = false;
    const gatewayUrl = base + endpointChoice.path;
    const reqTrace = { gatewayUrl, path: endpointChoice.path, attempts: [] };
    const finishExtra = { clientProfile, protocol: endpointChoice.protocol, reqTrace };

    try {
      const doFetch = async (hdrs, bodyObj, note) => {
        const r = await fetch(gatewayUrl, { method: "POST", headers: hdrs, body: JSON.stringify(bodyObj), signal: ctrl.signal });
        reqTrace.attempts.push({
          note,
          method: "POST",
          url: gatewayUrl,
          path: endpointChoice.path,
          headers: { ...hdrs },
          body: bodyObj,
          httpStatus: r.status,
        });
        return r;
      };

      let res = await doFetch(headers, makeBody(false), clientProfile === "auto" ? "初始请求" : `模拟 ${clientProfile} 初始请求`);

      if (!res.ok && clientProfile !== "auto" && (res.status === 400 || res.status === 422)) {
        const h2 = { ...headers };
        delete h2["session_id"];
        res = await doFetch(h2, makeBody(false), "400/422 降级：去掉 session_id 请求头重试");
        if (!res.ok && (res.status === 400 || res.status === 422)) {
          const h3 = { ...h2 };
          delete h3["openai-beta"];
          res = await doFetch(h3, makeBody(true), "仍为 400/422：去掉 openai-beta 并精简请求体重试");
        }
      }
      reqTrace.httpStatus = res.status;
      reqTrace.contentType = res.headers.get("content-type") || "";
      reqTrace.requestId = res.headers.get("x-request-id") || res.headers.get("x-trace-id") || "";

      const statusCode = res.status;
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        reqTrace.responseSnippet = errText.slice(0, 500);
        clearTimeout(timer);
        const gw = await this.lookupGatewayUsage(modelId, startedAt);
        let msg = errText;
        try { const j = JSON.parse(errText); msg = j?.error?.message || j?.message || errText; } catch {}
        return { ok: false, status: statusCode, error: String(msg).slice(0, 300), httpStatus: statusCode, ms: Date.now() - startedAt, prompt, ...finishExtra, gatewayInfo: gw };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamDone = false;
      let firstEventMs = null;
      let text = "";
      let reasoningSeen = false;
      let reportedModel = "";

      while (!streamDone) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunkText = decoder.decode(value, { stream: true });
        if (firstEventMs === null && chunkText.trim()) firstEventMs = Date.now() - startedAt;
        buffer += chunkText;

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (!data) continue;
          if (data === "[DONE]") { streamDone = true; break; }

          let json;
          try { json = JSON.parse(data); } catch { continue; }

          if (json.type === "error" || (json.error && !Array.isArray(json.choices))) {
            const em = json.error?.message || json.message || JSON.stringify(json.error);
            clearTimeout(timer);
            reqTrace.responseSnippet = String(em).slice(0, 500);
            ctrl.abort();
            return { ok: false, status: "stream_error", error: String(em).slice(0, 300), httpStatus: statusCode, ms: Date.now() - startedAt, prompt, ...finishExtra };
          }

          if (!reportedModel) reportedModel = extractReportedModel(json, endpointChoice.protocol);
          const choice = Array.isArray(json.choices) ? json.choices[0] : null;
          if (choice?.delta?.reasoning_content || choice?.delta?.reasoning) reasoningSeen = true;

          const piece = extractDeltaText(json, endpointChoice.protocol);
          if (piece) {
            text += piece;
            if (text.trim().length >= 1) { abortedEarly = true; break; }
          }

          if (json.type === "response.completed" || (json.usage && json.choices?.[0]?.finish_reason)) {
            streamDone = true;
            break;
          }
        }

        if (abortedEarly) {
          try { await reader.cancel(); } catch {}
          break;
        }
      }

      clearTimeout(timer);
      const ms = Date.now() - startedAt;
      const alive = text.trim().length > 0 || (streamDone && !timedOut && statusCode >= 200 && statusCode < 300);
      let modelMismatch = false;
      if (reportedModel) {
        const bare = modelId.split("/").slice(1).join("/").toLowerCase();
        const rep = reportedModel.toLowerCase();
        modelMismatch = rep !== bare && !rep.includes(bare) && !bare.includes(rep);
      }

      return {
        ok: alive,
        status: alive ? 200 : "empty_stream",
        error: alive ? "" : "流式响应结束但未收到有效文本内容",
        ms,
        ttftMs: firstEventMs ?? ms,
        prompt,
        reply: text.trim().slice(0, 80),
        reasoningSeen,
        savedByEarlyClose: abortedEarly,
        answeredModel: reportedModel || undefined,
        modelMismatch,
        httpStatus: statusCode,
        ...finishExtra,
        gatewayInfo: await this.lookupGatewayUsage(modelId, startedAt),
      };
    } catch (err) {
      clearTimeout(timer);
      const aborted = ctrl.signal.aborted;
      const isTimeout = timedOut || (aborted && !abortedEarly);
      return {
        ok: false,
        status: isTimeout ? "timeout" : "network_error",
        error: isTimeout ? `请求超时（${Math.round(timeoutMs / 1000)}s 未收到模型输出）` : String(err?.message || err).slice(0, 240),
        httpStatus: 0,
        ms: Date.now() - startedAt,
        prompt,
        ...finishExtra,
        gatewayInfo: await this.lookupGatewayUsage(modelId, startedAt),
      };
    }
  }
}
