import { spawn } from "node:child_process";

function buildWebhookBody(url, title, content) {
  if (/qyapi\.weixin\.qq\.com/i.test(url)) {
    return { msgtype: "text", text: { content: `${title}\n${content}` } };
  }
  if (/oapi\.dingtalk\.com/i.test(url)) {
    return { msgtype: "text", text: { content: `${title}\n${content}` } };
  }
  if (/open\.feishu\.cn|open\.larksuite\.com/i.test(url)) {
    return { msg_type: "text", content: { text: `${title}\n${content}` } };
  }
  if (/sctapi\.ftqq\.com|sc3\.ft07\.com/i.test(url)) {
    return { title, desp: content };
  }
  return { title, text: content, content, message: `${title}\n${content}`, timestamp: new Date().toISOString(), source: "magpie-pulse" };
}

export function showWindowsToast(title, message) {
  if (process.platform !== "win32") return false;
  const esc = (s) => String(s || "").replace(/'/g, "''").replace(/[\r\n]+/g, " ").slice(0, 220);
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$n = New-Object System.Windows.Forms.NotifyIcon",
    "$n.Icon = [System.Drawing.SystemIcons]::Warning",
    "$n.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Warning",
    `$n.BalloonTipTitle = '${esc(title)}'`,
    `$n.BalloonTipText = '${esc(message)}'`,
    "$n.Visible = $true",
    "$n.ShowBalloonTip(8000)",
    "Start-Sleep -Milliseconds 8500",
    "$n.Dispose()",
  ].join("; ");
  try {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export class AlertManager {
  constructor() {
    this.events = [];
    this.webhookErrors = [];
    this.mutedUntil = new Map(); // targetKey -> timestamp
  }

  pushEvent(event) {
    const ev = { id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, at: Date.now(), acked: false, ...event };
    this.events.unshift(ev);
    if (this.events.length > 100) this.events.length = 100;
    return ev;
  }

  ackAll() {
    for (const e of this.events) e.acked = true;
  }

  isMuted(key, muteMinutes) {
    if (!muteMinutes) return false;
    return Date.now() < (this.mutedUntil.get(key) || 0);
  }

  touchMute(key, muteMinutes) {
    if (muteMinutes) this.mutedUntil.set(key, Date.now() + muteMinutes * 60000);
  }

  async dispatch({ type, title, body, targetLabel, targetId, failures, settings }) {
    const cfg = settings.alerts || {};
    const ev = this.pushEvent({
      type, // "failure" | "recovery" | "test"
      title,
      body,
      targetLabel,
      targetId,
      failures: failures || 0,
      channels: [],
    });

    if (cfg.desktopNotify) {
      if (showWindowsToast(title, body)) ev.channels.push("系统通知");
    }

    // In-page sound + banner is delivered through SSE / polling of events
    ev.channels.push("页面弹窗");

    if (cfg.webhookUrl && /^https?:\/\//i.test(cfg.webhookUrl)) {
      try {
        const headers = { "content-type": "application/json" };
        if (cfg.webhookHeaders) {
          for (const line of cfg.webhookHeaders.split(/\r?\n/)) {
            const idx = line.indexOf(":");
            if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        let url = cfg.webhookUrl;
        const init = { method: cfg.webhookMethod || "POST", headers };
        if (init.method === "GET") {
          const u = new URL(url);
          u.searchParams.set("title", title);
          u.searchParams.set("text", body);
          url = u.href;
        } else {
          init.body = JSON.stringify(buildWebhookBody(url, title, body));
        }
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
        if (!res.ok) {
          ev.webhookError = `Webhook HTTP ${res.status}`;
        } else {
          ev.channels.push("Webhook");
        }
      } catch (err) {
        ev.webhookError = String(err?.message || err).slice(0, 200);
      }
    }

    return ev;
  }
}
