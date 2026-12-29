import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const clampInt = (v, min, max, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

export const DEFAULT_SETTINGS = {
  intervalSec: 300,          // 默认 5 分钟
  intervalMin: 60,           // 允许的最小间隔秒数（防误设高频打爆）
  concurrency: 2,            // 同时并发测活数
  timeoutMs: 30000,          // 单次测活超时
  maxTokens: 64,             // 输出 token 上限
  maxRetries: 1,             // 失败后自动重试次数
  retryDelaySec: 8,          // 重试间隔
  jitterPct: 12,             // 定时抖动百分比，避免整点齐发
  failThreshold: 2,          // 连续失败几次触发告警
  scope: "enabled",          // 发现模型范围: enabled（用户已启用模型） | all（网关账号下全部模型）
  clientProfile: "auto",     // auto | codex | claude
  codexVersion: "0.179.0",   // 模拟 Codex CLI 的版本号（部分中转站拒绝老版本）
  claudeVersion: "2.1.121",  // 模拟 Claude Code 的版本号：客户端指纹模拟
  customHeaders: "",         // 额外自定义请求头（每行 Key: Value）
  backoffEnabled: true,      // 失败时自动延长下次测活间隔
  backoffFactor: 2,          // 每次失败间隔倍数
  backoffMaxSec: 1800,       // 延长后的最大间隔（秒）
  prompts: [],               // 自定义提示词模板（支持 {a} {b} {c} 数字占位）
  alerts: {
    sound: true,
    desktopNotify: true,
    systemToast: false,
    webhookUrl: "",
    webhookMethod: "POST",
    webhookHeaders: "",
    muteMinutes: 30,
    notifyRecovery: true,
  },
};

export const makeTarget = (partial) => {
  const kind = partial.kind === "model" ? "model" : "provider";
  const id = partial.id || ("t_" + crypto.randomBytes(6).toString("hex"));
  return {
    id,
    kind,
    providerId: String(partial.providerId || ""),
    providerName: String(partial.providerName || partial.providerId || ""),
    model: kind === "model" ? String(partial.model || "") : "",
    label: partial.label || (kind === "model" ? `${partial.providerId}/${partial.model}` : String(partial.providerName || partial.providerId)),
    enabled: partial.enabled !== false,
    intervalSec: partial.intervalSec ? clampInt(partial.intervalSec, 30, 86400, 0) : null,
    clientProfile: partial.clientProfile || "auto", // auto | codex | claude（auto 时跟随全局设置）
    extraDelaySec: clampInt(partial.extraDelaySec, 0, 86400, 0), // 当前自适应额外延长的秒数
    backoffEnabled: partial.backoffEnabled === true ? true : partial.backoffEnabled === false ? false : null,
    sampleCount: kind === "provider" ? clampInt(partial.sampleCount, 1, 20, 1) : 1,
    pin: partial.pin || "", // optional account pin for model targets
    pinnedOnly: Boolean(partial.pinnedOnly),
    createdAt: partial.createdAt || Date.now(),
    lastRunAt: partial.lastRunAt || 0,
    nextRunAt: partial.nextRunAt || 0,
    lastResult: partial.lastResult && typeof partial.lastResult === "object" ? partial.lastResult : null,
  };
};

export class Store {
  constructor(dir, maxHistory = 1000) {
    this.dir = dir;
    this.file = path.join(dir, "state.json");
    this.historyFile = path.join(dir, "history.json");
    this.maxHistory = maxHistory;
    this.state = {
      settings: { ...DEFAULT_SETTINGS },
      targets: [],
    };
    this.history = [];
    this._writeQueue = Promise.resolve();
    this.load();
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
        this.state.settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(raw.settings || {}), alerts: { ...DEFAULT_SETTINGS.alerts, ...(raw.settings?.alerts || {}) } });
        this.state.targets = Array.isArray(raw.targets) ? raw.targets.map((t) => makeTarget(t)).filter((t) => t.providerId) : [];
      }
    } catch (err) {
      this.loadError = String(err?.message || err);
    }
    try {
      if (fs.existsSync(this.historyFile)) {
        const raw = JSON.parse(fs.readFileSync(this.historyFile, "utf8"));
        if (Array.isArray(raw)) this.history = raw.slice(0, this.maxHistory);
      }
    } catch {}
  }

  _atomicWrite(file, data) {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, file);
  }

  persistState() {
    this._writeQueue = this._writeQueue.then(() => {
      try { this._atomicWrite(this.file, this.state); } catch (err) { console.error("[pulse] persist state failed:", err?.message); }
    });
    return this._writeQueue;
  }

  persistHistory() {
    this._writeQueue = this._writeQueue.then(() => {
      try { this._atomicWrite(this.historyFile, this.history.slice(0, this.maxHistory)); } catch (err) { console.error("[pulse] persist history failed:", err?.message); }
    });
    return this._writeQueue;
  }

  saveAll() {
    return this.persistState().then(() => this.persistHistory());
  }

  updateSettings(patch) {
    const merged = { ...this.state.settings, ...patch, alerts: { ...this.state.settings.alerts, ...(patch?.alerts || {}) } };
    if (merged.intervalMin !== undefined) merged.intervalMin = clampInt(merged.intervalMin, 15, 3600, 60);
    this.state.settings = sanitizeSettings(merged);
    // Clamp target intervals against new minimum
    const minIv = this.state.settings.intervalMin;
    for (const t of this.state.targets) {
      if (t.intervalSec && t.intervalSec < minIv) t.intervalSec = minIv;
      if (t.nextRunAt && t.lastRunAt) {
        const eff = this.effectiveInterval(t);
        const minNext = t.lastRunAt + eff * 1000 * 0.5;
        if (t.nextRunAt < minNext) t.nextRunAt = minNext;
      }
    }
    this.persistState();
    return this.state.settings;
  }

  effectiveInterval(target) {
    return target.intervalSec || this.state.settings.intervalSec;
  }

  addTarget(partial) {
    const target = makeTarget(partial);
    // Deduplicate identical kind+provider+model+pin
    const dup = this.state.targets.find((t) =>
      t.kind === target.kind &&
      t.providerId === target.providerId &&
      (t.model || "") === (target.model || "") &&
      (t.pin || "") === (target.pin || "")
    );
    if (dup) {
      if (target.kind === "provider") {
        // Merge into existing provider target: update sampleCount if specified larger
        if (partial.sampleCount && partial.sampleCount > dup.sampleCount) dup.sampleCount = partial.sampleCount;
      }
      dup.enabled = true;
      this.persistState();
      return { target: dup, existed: true };
    }
    this.state.targets.push(target);
    this.persistState();
    return { target, existed: false };
  }

  updateTarget(id, patch) {
    const t = this.state.targets.find((x) => x.id === id);
    if (!t) return null;
    const next = { ...t, ...patch };
    if (patch.intervalSec !== undefined) {
      next.intervalSec = patch.intervalSec ? clampInt(patch.intervalSec, this.state.settings.intervalMin, 86400, null) : null;
    }
    if (patch.sampleCount !== undefined) next.sampleCount = clampInt(patch.sampleCount, 1, 20, 1);
    if (patch.extraDelaySec !== undefined) next.extraDelaySec = clampInt(patch.extraDelaySec, 0, 86400, 0);
    if (patch.backoffEnabled !== undefined) next.backoffEnabled = patch.backoffEnabled === true ? true : patch.backoffEnabled === false ? false : null;
    if (patch.clientProfile !== undefined) next.clientProfile = ["auto", "codex", "claude"].includes(patch.clientProfile) ? patch.clientProfile : "auto";
    if (patch.extraDelaySec === 0 && t.nextRunAt > Date.now()) {
      // User cleared backoff: pull next run forward to base interval window
      next.nextRunAt = Math.min(next.nextRunAt, Date.now() + 3000);
    }
    if (patch.enabled === false || patch.intervalSec) {
      // reschedule when enabled or interval changed
      next.nextRunAt = next.enabled ? Math.min(next.nextRunAt || Date.now(), Date.now() + 2000) : 0;
      if (patch.enabled === true) next.nextRunAt = Date.now() + 1500;
    }
    const merged = makeTarget(next);
    merged.id = id;
    if (patch.extraDelaySec === 0) merged.extraDelaySec = 0;
    merged.lastRunAt = next.lastRunAt ?? t.lastRunAt;
    merged.nextRunAt = next.nextRunAt;
    Object.assign(t, merged);
    this.persistState();
    return t;
  }

  removeTarget(id) {
    const before = this.state.targets.length;
    this.state.targets = this.state.targets.filter((t) => t.id !== id);
    if (this.state.targets.length !== before) this.persistState();
    return this.state.targets.length !== before;
  }

  record(entry) {
    const rec = { id: crypto.randomBytes(8).toString("hex"), ...entry };
    this.history.unshift(rec);
    if (this.history.length > this.maxHistory) this.history.length = this.maxHistory;
    this.persistHistory();
    return rec;
  }

  clearHistory() {
    this.history = [];
    this.persistHistory();
  }
}

function cleanVersion(v, fallback) {
  const s = String(v ?? "").trim();
  return /^\d+\.\d+\.\d+([+-][\w.]+)?$/.test(s) ? s : fallback;
}

function sanitizeSettings(s) {
  return {
    ...s,
    intervalSec: clampInt(s.intervalSec, 15, 86400, 300),
    intervalMin: clampInt(s.intervalMin, 15, 3600, 60),
    concurrency: clampInt(s.concurrency, 1, 16, 2),
    timeoutMs: clampInt(s.timeoutMs, 3000, 180000, 30000),
    maxTokens: clampInt(s.maxTokens, 8, 2048, 64),
    maxRetries: clampInt(s.maxRetries, 0, 5, 1),
    retryDelaySec: clampInt(s.retryDelaySec, 1, 300, 8),
    jitterPct: clampInt(s.jitterPct, 0, 45, 12),
    failThreshold: clampInt(s.failThreshold, 1, 20, 2),
    scope: s.scope === "all" ? "all" : "enabled",
    codexVersion: cleanVersion(s.codexVersion, "0.179.0"),
    claudeVersion: cleanVersion(s.claudeVersion, "2.1.121"),
    clientProfile: ["auto", "codex", "claude"].includes(s.clientProfile) ? s.clientProfile : "auto",
    customHeaders: String(s.customHeaders || ""),
    backoffEnabled: s.backoffEnabled !== false,
    backoffFactor: Math.max(1.2, Math.min(10, Number(s.backoffFactor) || 2)),
    backoffMaxSec: clampInt(s.backoffMaxSec, 60, 86400, 1800),
    prompts: Array.isArray(s.prompts) ? s.prompts.filter((x) => typeof x === "string" && x.trim()).slice(0, 100) : [],
    alerts: {
      sound: s.alerts?.sound !== false,
      desktopNotify: s.alerts?.desktopNotify !== false,
      systemToast: Boolean(s.alerts?.systemToast),
      webhookUrl: String(s.alerts?.webhookUrl || "").trim(),
      webhookMethod: String(s.alerts?.webhookMethod || "POST").toUpperCase() === "GET" ? "GET" : "POST",
      webhookHeaders: String(s.alerts?.webhookHeaders || "").trim(),
      muteMinutes: clampInt(s.alerts?.muteMinutes, 0, 1440, 30),
      notifyRecovery: s.alerts?.notifyRecovery !== false,
    },
  };
}
