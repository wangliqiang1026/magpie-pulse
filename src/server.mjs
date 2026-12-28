import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.mjs";

const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
const MIME = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "style.css": "text/css; charset=utf-8",
  "icon.svg": "image/svg+xml",
};

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-max-age": "86400",
};

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...CORS_HEADERS,
  });
  res.end(body);
}

async function readJson(req, maxBytes = 2 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw new Error("请求体过大");
    chunks.push(c);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function startServer({ store, engine, port, onReady }) {
  const sseClients = new Set();
  let engineAttached = true;

  const offChange = engine.onChange((type, payload) => {
    for (const res of sseClients) {
      try {
        if (type === "record") {
          res.write(`event: record\ndata: ${JSON.stringify(payload)}\n\n`);
        } else if (type === "alert") {
          res.write(`event: alert\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
        } else if (type === "run-start" || type === "run-done" || type === "progress" || type === "models" || type === "batch-done") {
          res.write(`event: pulse\ndata: ${JSON.stringify({ type, payload, at: Date.now() })}\n\n`);
        }
      } catch {}
    }
  });

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(": ping\n\n"); } catch {}
    }
  }, 20000);
  heartbeat.unref?.();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = req.method || "GET";

      if (method === "OPTIONS") {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      // Health ping (used by multi-host dedup and page availability check)
      if (pathname === "/api/ping") {
        return sendJson(res, 200, { ok: true, app: "magpie-pulse", version: VERSION, attached: engineAttached, pid: process.pid, port });
      }

      if (pathname === "/api/shutdown" && method === "POST") {
        sendJson(res, 200, { ok: true, message: "server shutting down for upgrade" });
        setTimeout(() => {
          try { engine.stop?.(); } catch {}
          for (const res of sseClients) { try { res.end(); } catch {} }
          sseClients.clear();
          try { server.closeAllConnections?.(); } catch {}
          server.close(() => {});
        }, 120);
        return;
      }

      // SSE stream
      if (pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-store",
          "connection": "keep-alive",
          "x-content-type-options": "nosniff",
          ...CORS_HEADERS,
        });
        res.write(`event: pulse\ndata: ${JSON.stringify({ type: "hello", at: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (pathname.startsWith("/api/")) {
        const p = pathname;

        if (p === "/api/state" && method === "GET") {
          return sendJson(res, 200, {
            version: VERSION,
            summary: engine.summary(),
            settings: store.state.settings,
            targets: store.state.targets,
            alerts: engine.alerts.events.slice(0, 30),
            loadError: store.loadError || "",
          });
        }

        if (p === "/api/models" && method === "GET") {
          const d = engine.getDiscovery();
          return sendJson(res, 200, {
            ...d,
            statuses: engine.statusForModels(),
            fetchedAt: engine.discoveryAt || 0,
          });
        }

        if (p === "/api/models/refresh" && method === "POST") {
          const d = await engine.refreshDiscovery(true);
          engine.rescheduleAll();
          return sendJson(res, 200, { ok: true, count: d.models.length, providerCount: d.providers.length });
        }

        if (p === "/api/settings" && method === "PUT") {
          const body = await readJson(req);
          const settings = store.updateSettings(body || {});
          engine.rescheduleAll();
          engine.emit("settings");
          return sendJson(res, 200, { ok: true, settings });
        }

        if (p === "/api/targets" && method === "POST") {
          const body = await readJson(req);
          const added = [];
          if (Array.isArray(body.targets)) {
            for (const item of body.targets) added.push(store.addTarget(item));
          } else {
            added.push(store.addTarget(body || {}));
          }
          engine.rescheduleAll();
          store.persistState();
          engine.emit("targets");
          return sendJson(res, 200, { ok: true, added: added.map((a) => ({ target: a.target, existed: a.existed })) });
        }

        const targetMatch = p.match(/^\/api\/targets\/([^/]+)$/);
        if (targetMatch && (method === "PATCH" || method === "PUT")) {
          const body = await readJson(req);
          const t = store.updateTarget(decodeURIComponent(targetMatch[1]), body || {});
          if (!t) return sendJson(res, 404, { error: "监控目标不存在" });
          engine.emit("targets");
          return sendJson(res, 200, { ok: true, target: t });
        }
        if (targetMatch && method === "DELETE") {
          const ok = store.removeTarget(decodeURIComponent(targetMatch[1]));
          engine.emit("targets");
          return sendJson(res, ok ? 200 : 404, { ok });
        }

        if (p === "/api/targets/bulk" && method === "POST") {
          const body = await readJson(req);
          let count = 0;
          for (const t of store.state.targets) {
            if (body.providerId && t.providerId !== body.providerId) continue;
            if (body.action === "enable") { t.enabled = true; t.nextRunAt = Date.now() + Math.floor(Math.random() * 5000); count++; }
            if (body.action === "disable") { t.enabled = false; t.nextRunAt = 0; count++; }
            if (body.action === "delete") { store.removeTarget(t.id); count++; }
          }
          store.persistState();
          engine.emit("targets");
          return sendJson(res, 200, { ok: true, count });
        }

        if (p === "/api/check" && method === "POST") {
          const body = await readJson(req);
          if (!body.modelId && !body.targetId) return sendJson(res, 400, { error: "缺少 modelId 或 targetId" });
          // Fire async for batch model lists, sync for single / small
          const results = await engine.runManual({ modelId: body.modelId, pin: body.pin, targetId: body.targetId });
          return sendJson(res, 200, { ok: results.every((r) => r.ok), results });
        }

        if (p === "/api/check-batch" && method === "POST") {
          const body = await readJson(req);
          const ids = Array.isArray(body.modelIds) ? body.modelIds.slice(0, 100) : [];
          // Run in background respecting concurrency
          (async () => {
            const conc = Math.max(1, Math.min(6, store.state.settings.concurrency));
            let idx = 0;
            const workers = Array.from({ length: conc }, async () => {
              while (idx < ids.length) {
                const id = ids[idx++];
                try { await engine.runManual({ modelId: id }); } catch {}
              }
            });
            await Promise.all(workers);
            engine.emit("batch-done");
          })();
          return sendJson(res, 202, { ok: true, queued: ids.length });
        }

        if (p === "/api/history" && method === "GET") {
          const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 200));
          const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
          const filterModel = url.searchParams.get("model");
          const filterProvider = url.searchParams.get("provider");
          const onlyFail = url.searchParams.get("fail") === "1";
          let list = store.history;
          if (filterModel) list = list.filter((r) => r.model === filterModel);
          if (filterProvider) list = list.filter((r) => r.providerId === filterProvider);
          if (onlyFail) list = list.filter((r) => !r.ok);
          return sendJson(res, 200, { total: list.length, items: list.slice(offset, offset + limit) });
        }

        if (p === "/api/history" && method === "DELETE") {
          store.clearHistory();
          engine.emit("history-cleared");
          return sendJson(res, 200, { ok: true });
        }

        if (p === "/api/alerts/ack" && method === "POST") {
          engine.alerts.ackAll();
          return sendJson(res, 200, { ok: true });
        }

        if (p === "/api/alerts/test" && method === "POST") {
          const ev = await engine.testAlert();
          return sendJson(res, 200, { ok: true, event: ev });
        }

        return sendJson(res, 404, { error: "未知 API" });
      }

      // Static UI files (strip path if mounted under a subpath)
      let file = pathname.replace(/^.*\/_magpie\/service\//, "/");
      if (file === "/" || file.endsWith("/")) file = file + "index.html";
      const name = file.split("/").pop();
      if (!Object.prototype.hasOwnProperty.call(MIME, name)) {
        return sendJson(res, 404, { error: "not found" });
      }
      const fp = path.join(UI_DIR, name);
      if (!fs.existsSync(fp)) return sendJson(res, 404, { error: "ui file missing" });
      let body = fs.readFileSync(fp);
      if (name === "index.html" || name === "app.js") {
        body = Buffer.from(body.toString("utf8").replaceAll("__APP_VERSION__", VERSION), "utf8");
      }
      res.writeHead(200, {
        "content-type": MIME[name],
        "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
        "pragma": "no-cache",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...CORS_HEADERS,
      });
      res.end(body);
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
  });

  server.keepAliveTimeout = 60000;

  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      clearInterval(heartbeat);
      offChange();
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      settled = true;
      server.removeListener("error", onError);
      server.on("error", (err) => console.error("[pulse] server error:", err?.message));
      if (onReady) onReady();
      resolve({
        port,
        server,
        close: () => new Promise((r) => {
          clearInterval(heartbeat);
          offChange();
          for (const res of sseClients) { try { res.end(); } catch {} }
          sseClients.clear();
          server.close(() => r());
        }),
      });
    });
  });
}
