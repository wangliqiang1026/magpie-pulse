(() => {
  const PAGE_VERSION = "0.3.3";
  const status = document.getElementById("status");
  const link = document.getElementById("directLink");
  let retryBtn = null;

  function targetFromService(svc) {
    if (!svc) return null;
    try {
      return new URL(svc, location.href);
    } catch {
      return null;
    }
  }

  function showRetry(msg, targetUrl) {
    status.textContent = msg;
    if (!retryBtn) {
      retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.textContent = "重新连接";
      retryBtn.onclick = () => {
        retryBtn.disabled = true;
        status.textContent = "正在重新探测后台测活引擎…";
        connectAndJump(targetUrl).finally(() => {
          if (retryBtn) retryBtn.disabled = false;
        });
      };
      status.after(retryBtn);
    }
  }

  async function probePing(baseUrl) {
    const pingUrl = new URL("api/ping", baseUrl);
    pingUrl.searchParams.set("_t", String(Date.now()));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    try {
      const res = await fetch(pingUrl.href, { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) return null;
      const j = await res.json().catch(() => null);
      if (j?.ok && j.app === "magpie-pulse") return j;
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForBackend(baseUrl, maxWaitMs = 10000) {
    const start = Date.now();
    let attempt = 0;
    while (Date.now() - start < maxWaitMs) {
      attempt++;
      const info = await probePing(baseUrl);
      if (info) return info;
      const elapsed = Math.max(1, Math.round((Date.now() - start) / 1000));
      status.textContent = attempt <= 1
        ? "正在连接后台测活引擎…"
        : `正在等待后台测活服务就绪（已等待 ${elapsed} 秒）…`;
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  }

  async function connectAndJump(url) {
    const info = await waitForBackend(url, 10000);
    if (!info) {
      showRetry(
        `未能连接到后台测活服务（${url.origin}）。请点击重试，或在 Magpie「插件」页重新开启「模型测活」。`,
        url
      );
      return;
    }
    url.searchParams.set("v", info.version || PAGE_VERSION);
    link.href = url.href;
    status.textContent = `已就绪，正在跳转（v${info.version || PAGE_VERSION}）…`;
    location.replace(url.href);
  }

  async function run() {
    let opts = {};
    try { opts = (await magpie.options.get()) || {}; } catch {}
    const theme = await magpie.ready;

    const params = new URLSearchParams(location.search);
    // Menu actions from provider context menu come via magpie.onAction, not location
    if (typeof magpie.onAction === "function") {
      magpie.onAction((action) => {
        if (action?.id === "monitor-provider" && action.provider?.id) {
          params.set("addProvider", action.provider.id);
          navigate(params);
        }
      });
    }

    let url = targetFromService(magpie.service);
    if (!url) {
      const port = Number(opts.port) || 34977;
      url = new URL(`http://127.0.0.1:${port}/`);
    }
    for (const [k, v] of params.entries()) {
      if (k !== "_r") url.searchParams.set(k, v);
    }
    url.searchParams.set("theme", theme?.dark ? "dark" : "light");
    url.searchParams.set("v", PAGE_VERSION);
    link.href = url.href;

    await connectAndJump(url);
  }

  function navigate(params) {
    const url = targetFromService(magpie.service) || new URL(location.href);
    for (const [k, v] of params.entries()) url.searchParams.set(k, v);
    location.replace(url.href);
  }

  run().catch((err) => {
    status.textContent = "连接失败：" + String(err?.message || err);
  });
})();
