import path from "node:path";
import fs from "node:fs";
import { Store } from "./src/store.mjs";
import { PulseEngine } from "./src/engine.mjs";
import { startServer } from "./src/server.mjs";
import { VERSION } from "./src/version.mjs";

const DEFAULT_PORT = 34977;
const WATCHDOG_INTERVAL_MS = 1500;

let instancePromise = null;

async function pingService(port, timeoutMs = 1200) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

async function ensureBackend(input, options) {
  const configDir = input?.directory || input?.worktree || process.cwd();
  const dataDir = path.join(configDir, "magpie-pulse");
  fs.mkdirSync(dataDir, { recursive: true });

  const store = new Store(dataDir);
  const engine = new PulseEngine(store);

  // Port comes from magpie options (magpie.page.service.option = "port").
  // Magpie assigns a free port and writes it into plugins.json options so its service proxy knows where to connect.
  let port = Number(options?.port || store.state.settings?.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = DEFAULT_PORT;

  const backend = { reused: false, port, service: null, store, engine: null };
  let watchdogTimer = null;
  let takeoverInFlight = false;
  let stopped = false;

  const stopWatchdog = () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    stopWatchdog();
    try { backend.engine?.stop?.(); } catch {}
    backend.engine = null;
    const svc = backend.service;
    backend.service = null;
    if (svc) {
      try { svc.close?.(); } catch {}
    }
  };

  process.once("SIGTERM", cleanup);
  process.once("SIGINT", cleanup);
  if (!process.stdin.readableEnded) {
    process.stdin.once("end", cleanup);
  }

  const startLocalService = async (reason = "启动") => {
    if (stopped || backend.service) return true;
    const service = await startServer({ store, engine, port });
    if (stopped) {
      await service.close?.().catch(() => {});
      return false;
    }
    backend.reused = false;
    backend.port = service.port;
    backend.service = service;
    backend.engine = engine;
    stopWatchdog();
    engine.start();
    console.log(`[magpie-pulse] v${VERSION} 测活服务已${reason}: http://127.0.0.1:${service.port}/ (数据目录: ${dataDir})`);
    return true;
  };

  // Standby watchdog: when a retiring host temporarily holds the port during Magpie
  // plugin reload/install, take over automatically as soon as that host exits.
  // Uses unref() so short-lived CLI hosts (e.g. `magpie plugin --json`) exit normally.
  const startStandbyWatchdog = () => {
    if (stopped || watchdogTimer || backend.service) return;
    watchdogTimer = setInterval(async () => {
      if (stopped || backend.service || takeoverInFlight) return;
      takeoverInFlight = true;
      try {
        const info = await pingService(port, 1000);
        if (info?.ok && info.app === "magpie-pulse") {
          if (info.version && info.version !== VERSION) {
            await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
              method: "POST",
              signal: AbortSignal.timeout(1200),
            }).catch(() => {});
            await new Promise((r) => setTimeout(r, 400));
          } else {
            return;
          }
        }
        await startLocalService("接管并启动");
      } catch (err) {
        if (err?.code !== "EADDRINUSE") {
          console.error("[magpie-pulse] 后台接管测活服务失败:", err?.message || err);
        }
      } finally {
        takeoverInFlight = false;
      }
    }, WATCHDOG_INTERVAL_MS);
    watchdogTimer.unref?.();
  };

  let sameVersionHits = 0;
  // Brief initial retry window (<= ~4s) so we stay well within Magpie's host load budget.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await startLocalService("启动");
      return backend;
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err;
      const info = await pingService(port, 1200);
      if (info?.ok && info.app === "magpie-pulse") {
        if (info.version === VERSION) {
          sameVersionHits++;
          // Give a retiring host a short moment (~1.5s) to release the port;
          // if still occupied, return promptly and monitor in standby mode.
          if (sameVersionHits >= 3) {
            backend.reused = true;
            startStandbyWatchdog();
            console.log(`[magpie-pulse] v${VERSION} 检测到同版本服务运行中 (port ${port})，已进入热备监听，原宿主退出后将自动接管。`);
            return backend;
          }
        } else {
          // Running backend is a different build: stop its scheduler/server and take over the port.
          await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
            method: "POST",
            signal: AbortSignal.timeout(1500),
          }).catch(() => {});
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  // Fallback: keep standby watchdog active in case port becomes free shortly after load.
  backend.reused = true;
  startStandbyWatchdog();
  console.error(`[magpie-pulse] 端口 ${port} 暂时被占用，已进入后台热备等待接管（可在插件选项中修改 port）。`);
  return backend;
}

function cleanToolResult(data) {
  return { output: JSON.stringify(data, null, 2) };
}

export default async function PulsePlugin(input, options) {
  if (!instancePromise) {
    instancePromise = ensureBackend(input, options).catch((err) => {
      instancePromise = null;
      console.error("[magpie-pulse] 初始化失败:", err?.message || err);
      throw err;
    });
  }
  const backend = await instancePromise;

  const clientRequest = async (method, apiPath, body) => {
    const res = await fetch(`http://127.0.0.1:${backend?.port || DEFAULT_PORT}${apiPath}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(method === "POST" && apiPath === "/api/check" ? 120000 : 20000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
    return j;
  };

  return {
    tool: {
      pulse_overview: {
        description: "查看模型测活插件的运行概况、监控目标状态与最近异常告警",
        args: { type: "object", properties: {} },
        async execute() {
          const s = await clientRequest("GET", "/api/state");
          return cleanToolResult({
            summary: s.summary,
            targets: s.targets.map((t) => ({
              id: t.id, kind: t.kind, label: t.label, enabled: t.enabled,
              intervalSec: t.intervalSec || s.settings.intervalSec,
              nextRunAt: t.nextRunAt, lastResult: t.lastResult || null,
            })),
            recentAlerts: (s.alerts || []).slice(0, 5),
          });
        },
      },
      pulse_run_check: {
        description: "立即对指定模型执行一次模型可用性测活。model 格式为 供应商/模型名，例如 openai/gpt-4o-mini",
        args: {
          type: "object",
          required: ["model"],
          properties: {
            model: { type: "string", description: "模型 id，格式为 <供应商>/<模型>" },
            pin: { type: "string", description: "可选，指定账号 pin（默认使用该供应商可用账号）" },
          },
        },
        async execute({ model, pin } = {}) {
          if (!model) return cleanToolResult({ ok: false, error: "model 不能为空" });
          const r = await clientRequest("POST", "/api/check", { modelId: model, pin });
          return cleanToolResult(r);
        },
      },
    },
  };
}

export const _internal = { ensureBackend, Store, PulseEngine, startServer, VERSION };
