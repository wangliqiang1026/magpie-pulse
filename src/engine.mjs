import crypto from "node:crypto";
import { GatewayClient } from "./probe.mjs";
import { AlertManager } from "./alerts.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class PulseEngine {
  constructor(store, getBaseUrl) {
    this.store = store;
    this.client = new GatewayClient(getBaseUrl);
    this.alerts = new AlertManager();
    this.statusMap = new Map(); // modelId -> { ok, lastMs, checkedAt, consecutiveFails, alerted, state, lastError, model }
    this.running = new Map();   // runKey -> { startedAt, label, targetId }
    this.manualQueue = [];      // queued manual jobs: { model, pin, targetId, resolve }
    this.targetRunning = new Set();
    this.timer = null;
    this.listeners = new Set();
    this.statsCache = null;
    this.statsCacheAt = 0;
    this.startedAt = Date.now();
    this.scheduleMin = Infinity;

    this.restoreFromHistory();

    // Periodic discovery refresh every 2 minutes
    this.discoveryTimer = setInterval(() => {
      this.refreshDiscovery().catch(() => {});
    }, 120_000);
    this.discoveryTimer.unref?.();
  }

  restoreFromHistory() {
    const hist = this.store.history || [];
    if (!hist.length) return;
    const byTarget = new Map();
    for (const r of hist) {
      if (r.targetId && !byTarget.has(r.targetId)) byTarget.set(r.targetId, r);
    }
    let targetsChanged = false;
    for (const t of this.store.state.targets) {
      if (!t.lastResult && byTarget.has(t.id)) {
        const r = byTarget.get(t.id);
        t.lastResult = { ok: Boolean(r.ok), at: r.at, ms: r.ms || 0, model: r.model || "", error: r.error || "", httpStatus: r.httpStatus || 0, sampleCount: 1 };
        if (!t.lastRunAt || r.at > t.lastRunAt) t.lastRunAt = r.at;
        targetsChanged = true;
      }
    }
    if (targetsChanged) this.store.persistState();

    const seen = new Set();
    for (const r of hist) {
      if (seen.has(r.model)) continue;
      seen.add(r.model);
      this.statusMap.set(r.model, {
        ok: Boolean(r.ok),
        lastMs: r.ms || 0,
        ttftMs: r.ttftMs || 0,
        checkedAt: r.at || 0,
        lastError: r.error || "",
        lastStatus: r.status || "",
        httpStatus: r.httpStatus || 0,
        reply: r.reply || "",
        prompt: r.prompt || "",
        consecutiveFails: r.ok ? 0 : 1,
        alerted: false,
        totalChecks: 1,
        totalOk: r.ok ? 1 : 0,
        model: r.model,
      });
    }
  }

  start() {
    if (this.timer) return;
    const tick = () => this.tick().catch((err) => console.error("[pulse] tick error:", err?.message || err));
    this.timer = setInterval(tick, 3000);
    this.timer.unref?.();
    setTimeout(() => {
      this.refreshDiscovery().catch(() => {});
      this.rescheduleAll();
    }, 1500);
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.discoveryTimer) { clearInterval(this.discoveryTimer); this.discoveryTimer = null; }
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type = "update", payload = {}) {
    for (const fn of this.listeners) {
      try { fn(type, payload); } catch {}
    }
  }

  async refreshDiscovery(force = false) {
    const s = this.store.state.settings;
    const data = await this.client.discover({ scope: s.scope });
    this.discovery = data;
    this.discoveryAt = Date.now();
    this.statsCacheAt = 0;
    // Assign stable pin per model for account-targeted probing
    this.modelById = new Map(data.models.map((m) => [m.id, m]));
    this.emit("models", { count: data.models.length });
    return data;
  }

  getDiscovery() {
    if (!this.discovery) return { providers: [], models: [], accounts: [], gatewayUrl: this.client.getBaseUrl() };
    return this.discovery;
  }

  nextIntervalMs(target) {
    const s = this.store.state.settings;
    const baseSec = this.store.effectiveInterval(target);
    const maxSec = Math.max(baseSec, s.backoffMaxSec || 1800);
    const totalSec = Math.min(maxSec, baseSec + (target.extraDelaySec || 0));
    const jitter = s.jitterPct / 100;
    const factor = 1 + (Math.random() * 2 - 1) * jitter;
    return Math.round(totalSec * factor * 1000);
  }

  applyBackoff(target, allOk) {
    const s = this.store.state.settings;
    const enabled = target.backoffEnabled === true || (target.backoffEnabled === null && s.backoffEnabled !== false);
    if (!enabled) return;
    const base = this.store.effectiveInterval(target);
    if (allOk) {
      if (target.extraDelaySec) target.extraDelaySec = 0;
    } else {
      const maxSec = Math.max(base, s.backoffMaxSec || 1800);
      const factor = Math.max(1.2, Number(s.backoffFactor) || 2);
      const currentTotal = base + (target.extraDelaySec || 0);
      const nextTotal = Math.min(maxSec, Math.round(currentTotal * factor));
      target.extraDelaySec = Math.max(0, nextTotal - base);
    }
    if (target.enabled && target.lastRunAt) {
      target.nextRunAt = Date.now() + this.nextIntervalMs(target);
    }
  }

  rescheduleAll() {
    const now = Date.now();
    for (const t of this.store.state.targets) {
      if (!t.enabled) { t.nextRunAt = 0; continue; }
      if (!t.nextRunAt || t.nextRunAt <= now) {
        t.nextRunAt = now + 2000 + Math.floor(Math.random() * 5000);
      }
    }
    this.store.persistState();
  }

  async tick() {
    const now = Date.now();
    const targets = this.store.state.targets;
    for (const t of targets) {
      if (!t.enabled) continue;
      if (this.targetRunning.has(t.id)) continue;
      if (!t.nextRunAt) {
        t.nextRunAt = now + 1000;
        continue;
      }
      if (t.nextRunAt <= now) {
        this.runTarget(t.id).catch((err) => console.error("[pulse] target run err:", err?.message));
      }
    }
  }

  async runTarget(targetId) {
    const t = this.store.state.targets.find((x) => x.id === targetId);
    if (!t || this.targetRunning.has(t.id)) return [];
    this.targetRunning.add(t.id);
    t.lastRunAt = Date.now();
    t.nextRunAt = t.lastRunAt + this.nextIntervalMs(t);
    this.store.persistState();
    this.emit("run-start", { targetId: t.id });

    try {
      let models = [];
      if (t.kind === "model") {
        if (!this.discovery) await this.refreshDiscovery().catch(() => {});
        const found = this.modelById?.get(t.model);
        if (found) {
          models = [{ ...found, pins: t.pin ? [t.pin] : found.pins }];
        } else {
          // fallback: probe even if not in discovered list (e.g. custom model id)
          models = [{ id: t.model, model: t.model.split("/").slice(1).join("/"), providerId: t.providerId, providerName: t.providerName, pins: t.pin ? [t.pin] : [], nativeEndpoints: [], reasoning: false }];
        }
      } else {
        if (!this.discovery) await this.refreshDiscovery().catch(() => {});
        const pool = (this.discovery?.models || []).filter((m) => m.providerId === t.providerId);
        if (!pool.length) {
          const rec = this.store.record({
            targetId: t.id,
            targetLabel: t.label,
            targetKind: t.kind,
            providerId: t.providerId,
            model: t.model || `${t.providerId}/*`,
            ok: false,
            status: "no_models",
            error: t.enabled ? "未发现该供应商可测的模型（可能未勾选启用、供应商关闭或账号离线）" : "目标已停用",
            ms: 0,
            at: Date.now(),
            scheduled: true,
          });
          t.lastResult = { ok: false, error: rec.error, at: rec.at, ms: 0 };
          this.store.persistState();
          this.emit("record", rec);
          return [rec];
        }
        // Round-robin + random rotation so all models under provider get covered over time
        const offset = (t.rotation || 0) % pool.length;
        const rotated = [...pool.slice(offset), ...pool.slice(0, offset)];
        models = rotated.slice(0, Math.max(1, t.sampleCount || 1));
        t.rotation = offset + (t.sampleCount || 1);
      }

      const settings = this.store.state.settings;
      const results = [];
      // Run models in parallel capped by concurrency
      const conc = Math.min(settings.concurrency, Math.max(1, models.length));
      let idx = 0;
      const workers = Array.from({ length: conc }, async () => {
        while (idx < models.length) {
          const m = models[idx++];
          const r = await this.probeWithRetry(m, t, false);
          results.push(r);
        }
      });
      await Promise.all(workers);

      const allOk = results.every((r) => r.ok);
      this.applyBackoff(t, allOk);
      const last = results[results.length - 1];
      t.lastResult = {
        ok: allOk,
        at: Date.now(),
        ms: Math.max(0, ...results.map((r) => r.ms || 0)),
        model: last?.model || "",
        error: allOk ? "" : results.filter((r) => !r.ok).map((r) => `${r.model.split("/").slice(1).join("/")}: ${r.error}`).join("；").slice(0, 200),
        sampleCount: results.length,
        extraDelaySec: t.extraDelaySec || 0,
      };
      this.store.persistState();
      this.emit("run-done", { targetId: t.id });
      return results;
    } finally {
      this.targetRunning.delete(t.id);
    }
  }

  async probeWithRetry(model, target, manual) {
    const s = this.store.state.settings;
    const runKey = `${target?.id || "manual"}:${model.id}:${crypto.randomBytes(3).toString("hex")}`;
    this.running.set(runKey, { startedAt: Date.now(), label: `${model.providerName || model.providerId} / ${model.model || model.id}`, modelId: model.id, manual: Boolean(manual) });
    this.emit("progress", { modelId: model.id, phase: "start" });

    const maxAttempts = 1 + (manual ? 0 : (s.maxRetries || 0));
    let attempt = 0;
    let lastResult = null;

    while (attempt < maxAttempts) {
      attempt++;
      const pin = target?.pin || model.pins?.[0] || "";
      lastResult = await this.client.probeModel({
        model,
        pin,
        maxTokens: s.maxTokens,
        timeoutMs: s.timeoutMs,
        prompts: s.prompts,
        clientProfile: (target?.clientProfile && target.clientProfile !== "auto") ? target.clientProfile : (s.clientProfile || "auto"),
        customHeaders: s.customHeaders || "",
        codexVersion: s.codexVersion,
        claudeVersion: s.claudeVersion,
      });

      if (lastResult.ok) break;
      // Do not retry on explicit model not-found / permission 403 or 404
      if (lastResult.httpStatus === 400 || lastResult.httpStatus === 403 || lastResult.httpStatus === 404 || lastResult.httpStatus === 410) break;
      if (attempt < maxAttempts) {
        await sleep(s.retryDelaySec * 1000);
      }
    }

    this.running.delete(runKey);
    const rec = this.recordProbeResult(model, target, lastResult, { manual, attempts: attempt });
    return { ...lastResult, model: model.id, recordId: rec?.id };
  }

  recordProbeResult(model, target, result, { manual = false, attempts = 1 } = {}) {
    const modelId = model.id;
    const prev = this.statusMap.get(modelId) || { consecutiveFails: 0, alerted: false, totalChecks: 0, totalOk: 0 };
    const s = this.store.state.settings;

    let consecutiveFails = result.ok ? 0 : (prev.consecutiveFails || 0) + 1;
    // For provider sample targets, aggregate health on the sampled model AND track target failure
    prev.totalChecks = (prev.totalChecks || 0) + 1;
    if (result.ok) prev.totalOk = (prev.totalOk || 0) + 1;

    prev.ok = result.ok;
    prev.lastMs = result.ms;
    prev.ttftMs = result.ttftMs;
    prev.checkedAt = Date.now();
    prev.lastError = result.error || "";
    prev.lastStatus = result.status;
    prev.httpStatus = result.httpStatus || 0;
    prev.reply = result.reply || "";
    prev.prompt = result.prompt || "";
    prev.model = modelId;
    prev.consecutiveFails = consecutiveFails;
    prev.attempts = attempts;

    const state = target?.statusKey || target?.id || modelId;

    // Track consecutive failures per target for provider sampling (so target failures trigger alerts too)
    let targetFails = consecutiveFails;
    let targetAlerted = prev.alerted;
    if (target && target.kind === "provider") {
      const tFails = (prev.targetFails || 0);
      targetFails = result.ok ? 0 : tFails + 1;
      prev.targetFails = targetFails;
      targetAlerted = prev.targetAlerted || false;
    }

    const threshold = s.failThreshold;
    if (!result.ok && (targetFails >= threshold || manual) && !targetAlerted && !manual) {
      targetAlerted = true;
      const muted = this.alerts.isMuted(state, s.alerts.muteMinutes);
      if (!muted) {
        const title = `模型测活异常：${target?.label || modelId}`;
        const body = `连续 ${targetFails} 次失败 · 最近延迟 ${Math.round((result.ms || 0) / 1000)}s\n原因：${result.error || "未知错误"}`;
        this.alerts.dispatch({ type: "failure", title, body, targetLabel: target?.label || modelId, targetId: target?.id || modelId, failures: targetFails, settings: s })
          .then(() => this.emit("alert"))
          .catch(() => {});
        this.alerts.touchMute(state, s.alerts.muteMinutes);
      }
    } else if (result.ok && targetAlerted) {
      targetAlerted = false;
      if (s.alerts.notifyRecovery) {
        const title = `模型测活恢复：${target?.label || modelId}`;
        const body = `已恢复正常，响应耗时 ${result.ms} ms，回复示例：${(result.reply || "").slice(0, 30)}`;
        this.alerts.dispatch({ type: "recovery", title, body, targetLabel: target?.label || modelId, targetId: target?.id || modelId, failures: 0, settings: s })
          .then(() => this.emit("alert"))
          .catch(() => {});
      }
    }

    prev.alerted = targetAlerted;
    prev.targetAlerted = targetAlerted;
    this.statusMap.set(modelId, prev);

    const rec = this.store.record({
      targetId: target?.id || null,
      targetLabel: target?.label || model.providerName || model.providerId,
      targetKind: target?.kind || "manual",
      providerId: model.providerId,
      model: modelId,
      ok: Boolean(result.ok),
      status: result.status,
      httpStatus: result.httpStatus || 0,
      error: result.error || "",
      ms: result.ms,
      ttftMs: result.ttftMs,
      prompt: result.prompt,
      reply: result.reply || "",
      reasoningSeen: Boolean(result.reasoningSeen),
      savedByEarlyClose: Boolean(result.savedByEarlyClose),
      clientProfile: result.clientProfile || "auto",
      protocol: result.protocol || "",
      reqTrace: result.reqTrace || null,
      gatewayInfo: result.gatewayInfo || null,
      attempts,
      manual: Boolean(manual),
      at: Date.now(),
    });

    if (target && target.kind === "model") {
      target.lastResult = {
        ok: Boolean(result.ok),
        at: rec.at,
        ms: result.ms || 0,
        model: modelId,
        error: result.error || "",
        httpStatus: result.httpStatus || 0,
        sampleCount: 1,
      };
      this.store.persistState();
    }

    this.statsCacheAt = 0;
    this.emit("record", rec);
    return rec;
  }

  async runManual({ modelId, pin, targetId }) {
    if (targetId && !modelId) {
      // Run whole target immediately (without disturbing its periodic timer)
      const t = this.store.state.targets.find((x) => x.id === targetId);
      if (!t) throw new Error("未找到监控目标");
      if (this.targetRunning.has(t.id)) throw new Error("该目标正在测活中，请稍候");
      this.targetRunning.add(t.id);
      try {
        const prevNext = t.nextRunAt;
        t.lastRunAt = Date.now();
        t.nextRunAt = prevNext && prevNext > Date.now() ? prevNext : t.lastRunAt + this.nextIntervalMs(t);
        if (!this.discovery) await this.refreshDiscovery().catch(() => {});
        let models = [];
        if (t.kind === "model") {
          const found = this.modelById?.get(t.model);
          models = found ? [{ ...found, pins: t.pin ? [t.pin] : found.pins }] : [{ id: t.model, model: t.model.split("/").slice(1).join("/"), providerId: t.providerId, providerName: t.providerName, pins: t.pin ? [t.pin] : [] }];
        } else {
          const pool = (this.discovery?.models || []).filter((m) => m.providerId === t.providerId);
          models = shuffle(pool).slice(0, Math.max(1, t.sampleCount || 1));
        }
        const results = [];
        for (const m of models) {
          results.push(await this.probeWithRetry(m, t, true));
        }
        const allOk = results.every((r) => r.ok);
        t.lastResult = {
          ok: allOk,
          at: Date.now(),
          ms: Math.max(0, ...results.map((r) => r.ms || 0)),
          model: results[0]?.model || "",
          error: allOk ? "" : results.filter((r) => !r.ok).map((r) => r.error).join("；").slice(0, 200),
          sampleCount: results.length,
        };
        this.store.persistState();
        this.emit("run-done", { targetId: t.id });
        return results;
      } finally {
        this.targetRunning.delete(t.id);
      }
    }

    if (!this.discovery) await this.refreshDiscovery().catch(() => {});
    const found = this.modelById?.get(modelId);
    const prov = modelId.split("/")[0];
    const model = found ? { ...found, pins: pin ? [pin] : found.pins } : {
      id: modelId, model: modelId.slice(prov.length + 1), providerId: prov, providerName: prov, pins: pin ? [pin] : [], nativeEndpoints: [], reasoning: false,
    };
    return [await this.probeWithRetry(model, null, true)];
  }

  async testAlert(channel = "all") {
    const title = "模型测活测试提醒";
    const body = "这是一条测试提醒：当模型连续测活失败或恢复时，你将收到类似通知。\n如果你看到了它，说明提醒功能工作正常。";
    return this.alerts.dispatch({
      type: "test",
      title,
      body,
      targetLabel: "测试",
      failures: 1,
      settings: { ...this.store.state.settings, alerts: { ...this.store.state.settings.alerts, desktopNotify: channel === "all" || channel === "desktop" ? this.store.state.settings.alerts.desktopNotify : false } },
    });
  }

  summary() {
    const statuses = [...this.statusMap.values()];
    const healthy = statuses.filter((s) => s.ok).length;
    const down = statuses.filter((s) => !s.ok && !s.alerted).length;
    const alerting = statuses.filter((s) => s.alerted || (s.consecutiveFails || 0) >= this.store.state.settings.failThreshold && !s.ok).length;
    const enabledTargets = this.store.state.targets.filter((t) => t.enabled).length;
    const latencies = statuses.filter((s) => s.ok && s.lastMs).map((s) => s.lastMs).sort((a, b) => a - b);
    const avgMs = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;
    const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0;
    const recent = this.store.history.slice(0, 50);
    const recentOk = recent.filter((r) => r.ok).length;
    const unacked = this.alerts.events.filter((e) => !e.acked).length;

    return {
      startedAt: this.startedAt,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      gatewayUrl: this.client.getBaseUrl(),
      totalModelsDiscovered: this.discovery?.models.length || 0,
      totalProvidersDiscovered: this.discovery?.providers.length || 0,
      enabledTargets,
      totalTargets: this.store.state.targets.length,
      checkedModels: statuses.length,
      healthy,
      down,
      alerting,
      runningNow: this.running.size,
      runningList: [...this.running.values()],
      avgMs,
      p95Ms: p95,
      recentSuccessRate: recent.length ? Math.round((recentOk / recent.length) * 1000) / 10 : null,
      historyCount: this.store.history.length,
      unackedAlerts: unacked,
      now: Date.now(),
    };
  }

  statusForModels() {
    const out = {};
    for (const [id, st] of this.statusMap.entries()) out[id] = st;
    return out;
  }
}
