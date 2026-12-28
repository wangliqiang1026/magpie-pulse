(() => {
  const PAGE_VERSION = "0.3.4";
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

  function showRetry(msg) {
    status.textContent = msg;
    if (!retryBtn) {
      retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.textContent = "重新连接";
      retryBtn.onclick = () => location.reload();
      status.after(retryBtn);
    }
  }

  async function probeSameOriginPing(baseUrl, maxWaitMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      const pingUrl = new URL("api/ping", baseUrl);
      pingUrl.searchParams.set("_t", String(Date.now()));
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      try {
        const res = await fetch(pingUrl.href, { cache: "no-store", signal: ctrl.signal });
        if (res.ok) {
          const j = await res.json().catch(() => null);
          if (j?.ok && j.app === "magpie-pulse") return j;
        }
      } catch {
      } finally {
        clearTimeout(timer);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return null;
  }

  const fallbackTimer = setTimeout(() => {
    showRetry("连接耗时较长，请点击重试，或通过下方链接在新窗口打开。");
  }, 6000);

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

    // Desktop sandbox page enforces CSP `connect-src 'self'`, which blocks cross-origin fetch
    // to 127.0.0.1:<port> from wails.localhost. Only probe when same-origin (proxied web view);
    // otherwise navigate directly.
    if (url.origin === location.origin) {
      const info = await probeSameOriginPing(url);
      if (info?.version) {
        url.searchParams.set("v", info.version);
        link.href = url.href;
      }
    }

    clearTimeout(fallbackTimer);
    status.textContent = `已就绪，正在跳转（v${url.searchParams.get("v") || PAGE_VERSION}）…`;
    location.replace(url.href);
  }

  function navigate(params) {
    const url = targetFromService(magpie.service) || new URL(location.href);
    for (const [k, v] of params.entries()) url.searchParams.set(k, v);
    location.replace(url.href);
  }

  run().catch((err) => {
    clearTimeout(fallbackTimer);
    showRetry("连接失败：" + String(err?.message || err));
  });
})();
