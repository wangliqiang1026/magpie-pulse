(() => {
  const status = document.getElementById("status");
  const link = document.getElementById("directLink");

  function targetFromService(svc) {
    if (!svc) return null;
    try {
      return new URL(svc, location.href);
    } catch {
      return null;
    }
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
    url.searchParams.set("v", "0.3.2");
    link.href = url.href;
    status.textContent = "已就绪，正在跳转（v0.3.2）：" + url.origin;
    location.replace(url.href);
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
