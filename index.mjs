import path from "node:path";
import fs from "node:fs";
import { Store } from "./src/store.mjs";
import { PulseEngine } from "./src/engine.mjs";
import { startServer } from "./src/server.mjs";
import { VERSION } from "./src/version.mjs";

const DEFAULT_PORT = 34977;

let instancePromise = null;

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

  let service = null;
  // Retry binding briefly in case a retiring host is releasing the socket
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      service = await startServer({ store, engine, port });
      break;
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err;
      // Check if an existing healthy magpie-pulse instance already owns this port
      if (attempt === 0 || attempt % 5 === 0) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1500) });
          const j = await r.json();
          if (j?.ok && j.app === "magpie-pulse") {
            if (j.version === VERSION) {
              return { reused: true, port, store, engine: null };
            }
            // Running backend is an older build: stop its scheduler/server and take over the port.
            await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: "POST", signal: AbortSignal.timeout(1500) }).catch(() => {});
            await new Promise((r) => setTimeout(r, 600));
            break;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  if (!service) {
    console.error(`[magpie-pulse] 端口 ${port} 被占用，无法启动测活服务。可在插件选项中修改 port。`);
    return null;
  }

  engine.start();
  console.log(`[magpie-pulse] v${VERSION} 测活服务已启动: http://127.0.0.1:${service.port}/ (数据目录: ${dataDir})`);
  return { reused: false, port: service.port, service, store, engine };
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
