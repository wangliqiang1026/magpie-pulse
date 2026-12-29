"use strict";

const UI_VERSION = "__APP_VERSION__";
const $ = (id) => document.getElementById(id);
const state = {
  summary: {},
  settings: {},
  targets: [],
  alerts: [],
  providers: [],
  models: [],
  statuses: {},
  accounts: [],
  activeTab: "targets",
  provFilter: "",
  selectedModels: new Set(),
  history: [],
  histOffset: 0,
  histLimit: 100,
  seenAlertIds: new Set(),
  initialLoadDone: false,
  loadingTargets: new Set(),
  loadingModels: new Set(),
  batchLoading: false,
  batchTotal: 0,
  batchDone: 0,
};

async function api(path, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || 25000);
  try {
    const res = await fetch("api/" + path.replace(/^\//, ""), {
      cache: "no-store",
      headers: opts.body ? { "content-type": "application/json" } : undefined,
      method: opts.method || "GET",
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
    return j;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("请求超时");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtTime(ts) {
  if (!ts) return "-";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtAgo(ms) {
  if (!ms || ms <= 0) return "即将执行";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒后`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}
function fmtIv(sec) {
  if (!sec) return "默认";
  if (sec < 60) return `${sec} 秒`;
  if (sec % 60 === 0) return `${sec / 60} 分钟`;
  return `${(sec / 60).toFixed(1)} 分钟`;
}

function toast(title, msg = "", kind = "info", ms = 4500) {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `<h4>${esc(title)}</h4>${msg ? `<p>${esc(msg)}</p>` : ""}`;
  $("toastWrap").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

let audioCtx = null;
function playBeep() {
  try {
    if (!state.settings.alerts?.sound) return;
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const now = audioCtx.currentTime;
    for (let i = 0; i < 3; i++) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = "sine";
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.08, now + i * 0.22);
      g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.22 + 0.18);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.22);
      o.stop(now + i * 0.22 + 0.2);
    }
  } catch {}
}

function handleNewAlerts(list) {
  const fresh = list.filter((e) => !e.acked && !state.seenAlertIds.has(e.id));
  for (const e of list) state.seenAlertIds.add(e.id);
  if (!state.initialLoadDone) return;
  for (const e of fresh.reverse()) {
    toast(e.title || "模型测活提醒", (e.body || "").slice(0, 160), e.type === "recovery" ? "success" : "error", 12000);
  }
  if (fresh.some((e) => e.type !== "recovery")) playBeep();
  if (fresh.some((e) => e.type !== "recovery") && state.settings.alerts?.browserNotify && window.Notification?.permission === "granted") {
    const first = fresh.find((e) => e.type !== "recovery");
    try { new Notification(first.title, { body: first.body }); } catch {}
  }
  renderAlertBanner();
}

function renderAlertBanner() {
  const unacked = state.alerts.filter((a) => !a.acked);
  const cnt = $("cntAlerts");
  if (unacked.length) {
    cnt.textContent = unacked.length;
    cnt.classList.remove("hidden");
    const latest = unacked[0];
    $("alertBanner").classList.remove("hidden");
    $("alertBannerTitle").textContent = latest.title || "模型测活异常";
    $("alertBannerText").textContent = (latest.body || "").replace(/\n/g, " · ");
  } else {
    cnt.classList.add("hidden");
    $("alertBanner").classList.add("hidden");
  }
}

function forceReload() {
  const u = new URL(location.href);
  u.searchParams.set("_r", String(Date.now()));
  location.replace(u.href);
}

$("btnHardRefresh").addEventListener("click", forceReload);

async function refreshState() {
  try {
    const s = await api("state");
    const pageVer = ($("versionBadge")?.textContent || "").replace(/^v/, "").trim();
    if (s.version && pageVer && s.version !== pageVer && !window.__pulseReloading) {
      window.__pulseReloading = true;
      forceReload();
      return;
    }
    if ($("versionBadge")) {
      $("versionBadge").textContent = `v${s.version || pageVer || UI_VERSION}`;
      $("versionBadge").title = `前端版本 ${pageVer || UI_VERSION} · 后端版本 ${s.version || "未知"}`;
    }
    state.summary = s.summary || {};
    state.settings = s.settings || {};
    state.targets = s.targets || [];
    state.alerts = s.alerts || [];
    handleNewAlerts(state.alerts);
    $("liveDot").classList.add("on");
    $("liveText").textContent = "实时连接正常";
    $("gatewayInfo").textContent = `网关 ${state.summary.gatewayUrl || ""} · 已发现 ${state.summary.totalProvidersDiscovered || 0} 个供应商 / ${state.summary.totalModelsDiscovered || 0} 个模型`;
    try { parent.postMessage({ pulsePing: true, providers: state.summary.totalProvidersDiscovered, models: state.summary.totalModelsDiscovered, text: $("liveText").textContent }, "*"); } catch {}
    renderStats();
    renderTargets();
    if (state.activeTab === "alerts") renderAlerts();
    if (!Object.keys(state.providers).length && state.models.length === 0) refreshModels();
  } catch (e) {
    $("liveDot").classList.remove("on");
    $("liveText").textContent = "连接断开，重试中…";
  }
}

async function refreshModels() {
  try {
    const m = await api("models");
    state.providers = m.providers || [];
    state.models = m.models || [];
    state.accounts = m.accounts || [];
    state.statuses = m.statuses || {};
    fillSelects();
    renderProvList();
    renderModels();
    if (!$("quickAddModal").classList.contains("hidden")) fillQuickAddModels();
  } catch (e) {
    toast("获取模型列表失败", e.message, "error");
  }
}

function renderStats() {
  const s = state.summary;
  $("stTargets").textContent = `${s.enabledTargets || 0} / ${s.totalTargets || 0}`;
  $("stTargetsSub").textContent = "已开启 / 总目标数";
  $("stHealthy").textContent = s.healthy ?? 0;
  $("stHealthySub").textContent = `已测活 ${s.checkedModels || 0} 个模型`;
  $("stBad").textContent = `${(s.down || 0) + (s.alerting || 0)}`;
  $("stBadSub").textContent = `${s.down || 0} 异常 · ${s.alerting || 0} 告警`;
  $("stLatency").textContent = s.avgMs ? `${(s.avgMs / 1000).toFixed(2)}s` : "-";
  $("stRate").textContent = s.recentSuccessRate != null ? `${s.recentSuccessRate}%` : "-";
  $("stRunning").textContent = s.runningNow || 0;
  $("stRunningSub").textContent = (s.runningList || []).map((r) => r.label).join(", ");
}

function providerSelectOptions(selected) {
  const cur = selected ?? $("discoverProviderFilter").value ?? "";
  const opts = [`<option value="">全部供应商 (${state.providers.length})</option>`]
    .concat(state.providers.map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? "selected" : ""}>${esc(p.shortName || p.name)} (${p.modelCount})${p.on ? "" : " [停用]"}</option>`));
  return opts.join("");
}

function fillSelects() {
  const tpVal = $("targetFilterProvider").value;
  $("targetFilterProvider").innerHTML = `<option value="">全部供应商</option>` + state.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.shortName || p.name)}</option>`).join("");
  $("targetFilterProvider").value = tpVal;

  const dfVal = $("discoverProviderFilter").value;
  $("discoverProviderFilter").innerHTML = providerSelectOptions(dfVal);

  const hpVal = $("histProvider").value;
  $("histProvider").innerHTML = `<option value="">全部供应商</option>` + state.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.shortName || p.name)}</option>`).join("");
  $("histProvider").value = hpVal;

  const qaVal = $("qa_provider").value;
  $("qa_provider").innerHTML = state.providers.map((p) => `<option value="${esc(p.id)}" ${p.id === qaVal ? "selected" : ""}>${esc(p.shortName || p.name)} (${p.modelCount} 模型)${p.on ? "" : " [供应商未开启]"}</option>`).join("");
  fillQuickAddModels();
}

function fillQuickAddModels() {
  const prov = $("qa_provider").value;
  const cur = $("qa_model").value;
  const list = state.models.filter((m) => m.providerId === prov);
  $("qa_model").innerHTML = list.map((m) => `<option value="${esc(m.id)}" ${m.id === cur ? "selected" : ""}>${esc(m.model || m.id)}</option>`).join("") || `<option value="">（未发现可测模型）</option>`;
}

function targetStatusBadge(t) {
  const lr = t.lastResult;
  if (!lr) return `<span class="badge muted">未测活</span>`;
  if (lr.ok) return `<span class="badge ok">正常 · ${(lr.ms / 1000).toFixed(2)}s</span>`;
  return `<span class="badge bad" title="${esc(lr.error || "")}">失败</span>`;
}

function renderTargets() {
  $("cntTargets").textContent = state.targets.length;
  const fp = $("targetFilterProvider").value;
  const fs = $("targetFilterState").value;
  const list = state.targets.filter((t) => {
    if (fp && t.providerId !== fp) return false;
    if (fs === "enabled" && !t.enabled) return false;
    if (fs === "disabled" && t.enabled) return false;
    if (fs === "fail" && (!t.lastResult || t.lastResult.ok)) return false;
    return true;
  });

  const now = Date.now();
  $("targetsBody").innerHTML = list.length ? list.map((t) => {
    const defIv = state.settings.intervalSec || 300;
    const baseIv = t.intervalSec || defIv;
    const extra = t.extraDelaySec || 0;
    const ivText = (t.intervalSec ? `${fmtIv(t.intervalSec)} <span class="msub">自定义</span>` : `${fmtIv(defIv)} <span class="msub">默认</span>`)
      + (extra > 0 ? `<div class="msub" style="color:var(--warn,#d97706)">已延长 +${fmtIv(extra)} → ${fmtIv(baseIv + extra)}</div>` : "");
    const profileTag = t.clientProfile && t.clientProfile !== "auto"
      ? ` · 模拟 ${t.clientProfile === "codex" ? "Codex" : "Claude Code"}` : "";
    const lr = t.lastResult;
    const detail = !lr ? `<span class="muted">等待首次测活</span>` : lr.ok
      ? `<span class="mname">${esc(lr.model || "")}</span> <span class="msub">最大耗时 ${(lr.ms / 1000).toFixed(2)}s · ${fmtTime(lr.at)}</span>`
      : `<div class="err-text" title="${esc(lr.error || "")}">${esc(lr.error || "未知错误")}</div><div class="msub">${esc(lr.model || "")} · ${fmtTime(lr.at)}</div>`;
    return `<tr>
      <td><label class="switch"><input type="checkbox" data-toggle-target="${esc(t.id)}" ${t.enabled ? "checked" : ""}><span class="slider"></span></label></td>
      <td><div class="mname">${esc(t.label)}</div><div class="msub">${t.kind === "provider" ? `每次随机/轮换抽 ${t.sampleCount || 1} 个模型` : esc(t.model)}${t.pin ? ` · 账号 ${esc(t.pin)}` : ""}${profileTag}</div></td>
      <td>${t.kind === "provider" ? `<span class="badge info">供应商</span>` : `<span class="badge muted">单模型</span>`}</td>
      <td>${ivText}</td>
      <td>${targetStatusBadge(t)}<div style="margin-top:4px">${detail}</div></td>
      <td class="small muted">${t.enabled ? fmtAgo((t.nextRunAt || 0) - now) : "已暂停"}</td>
      <td>
        <div class="row gap6 wrap">
          <button class="btn small primary ${state.loadingTargets.has(t.id) ? "loading" : ""}" data-run-target="${esc(t.id)}" ${state.loadingTargets.has(t.id) ? "disabled" : ""}>${state.loadingTargets.has(t.id) ? btnSpinnerHtml("测活中…") : "测活"}</button>
          ${extra > 0 ? `<button class="btn small" data-clear-backoff="${esc(t.id)}" title="清除额外延长时间并尽快重测">清除延长</button>` : ""}
          <button class="btn small" data-edit-target="${esc(t.id)}">编辑</button>
          <button class="btn small danger-ghost" data-del-target="${esc(t.id)}">删除</button>
        </div>
      </td>
    </tr>`;
  }).join("") : `<tr><td colspan="7"><div class="empty">暂无监控目标。去「供应商与模型」勾选模型添加，或点击右上角「+ 添加监控」。</div></td></tr>`;
}

function renderProvList() {
  const q = $("modelSearch").value.trim().toLowerCase();
  const list = state.providers.filter((p) => !q || p.id.toLowerCase().includes(q) || (p.name || "").toLowerCase().includes(q));
  let html = `<div class="prov-item ${state.provFilter === "" ? "active" : ""}" data-prov="">
    <div><div class="prov-name">全部供应商</div><div class="msub">${state.providers.length} 个供应商</div></div>
  </div>`;
  html += list.map((p) => `<div class="prov-item ${state.provFilter === p.id ? "active" : ""}" data-prov="${esc(p.id)}">
    <div>
      <div class="prov-name">${esc(p.shortName || p.name)}</div>
      <div class="msub">${esc(p.id)} · ${p.accounts} 账号</div>
    </div>
    <div style="text-align:right">
      <span class="badge ${p.on ? "ok" : "muted"}">${p.modelCount}</span>
      <div style="margin-top:6px"><button class="btn small" data-prov-monitor="${esc(p.id)}" title="为该供应商添加抽样监控">+监控</button></div>
    </div>
  </div>`).join("");
  $("provList").innerHTML = html;
}

function renderModels() {
  const q = $("modelSearch").value.trim().toLowerCase();
  const onlyEnabled = $("onlyEnabledModels").checked;
  const provFilter = $("discoverProviderFilter").value || state.provFilter;
  const list = state.models.filter((m) => {
    if (provFilter && m.providerId !== provFilter) return false;
    if (onlyEnabled && m.enabled === false) return false;
    if (q && !m.id.toLowerCase().includes(q) && !(m.displayName || "").toLowerCase().includes(q) && !(state.providers.find((p) => p.id === m.providerId)?.name || "").toLowerCase().includes(q)) return false;
    return true;
  });

  const provObj = state.providers.find((p) => p.id === provFilter);
  $("modelAreaHead").innerHTML = `<div>
    <strong>${provObj ? esc(provObj.name) : "全部供应商模型"}</strong>
    <span class="muted small" style="margin-left:8px">显示 ${list.length} 个模型${provObj ? ` · baseAPI: ${esc(provObj.baseAPI || "auto")}` : ""}</span>
  </div>${provFilter ? `<div class="row gap6"><button class="btn small" data-prov-bulk="enable" data-prov-id="${esc(provFilter)}">启用该供应商全部目标</button><button class="btn small" data-prov-bulk="disable" data-prov-id="${esc(provFilter)}">暂停该供应商目标</button></div>` : ""}`;

  const monitored = new Set(state.targets.filter((t) => t.kind === "model").map((t) => t.model + "|" + (t.pin || "")));
  const shownIds = new Set(list.map((m) => m.id));

  $("modelsBody").innerHTML = list.length ? list.slice(0, 800).map((m) => {
    const st = state.statuses[m.id];
    let stBadge = `<span class="badge muted">未测</span>`;
    if (st) stBadge = st.ok ? `<span class="badge ok"><span class="dot ok"></span>正常</span>` : `<span class="badge bad"><span class="dot bad"></span>异常</span>`;
    const errTip = st && !st.ok ? `<div class="msub err-text">${esc((st.lastError || "").slice(0, 80))}</div>` : (st?.reply ? `<div class="msub">回复：${esc(st.reply)}</div>` : "");
    const isMon = [...monitored].some((k) => k.startsWith(m.id + "|"));
    return `<tr>
      <td><input type="checkbox" data-sel-model="${esc(m.id)}" ${state.selectedModels.has(m.id) ? "checked" : ""}></td>
      <td>
        <div class="mname">${esc(m.model || m.id)} ${m.reasoning ? '<span class="badge warn">推理</span>' : ""}</div>
        <div class="msub">${esc(m.providerName)} · ${esc(m.id)}${m.pins?.length ? ` · 可用账号 ${m.pins.length}` : " · 无在线账号"}</div>
      </td>
      <td>${stBadge}${errTip}${st?.checkedAt ? `<div class="msub">${fmtTime(st.checkedAt)}</div>` : ""}</td>
      <td class="small">${st?.lastMs ? `${(st.lastMs / 1000).toFixed(2)}s` : "-"}${st?.ttftMs ? `<div class="msub">首包 ${(st.ttftMs / 1000).toFixed(2)}s</div>` : ""}</td>
      <td>${isMon ? `<span class="badge info">监控中</span>` : `<span class="muted small">未监控</span>`}</td>
      <td>
        <div class="row gap6">
          <button class="btn small ${state.loadingModels.has(m.id) ? "loading" : ""}" data-check-model="${esc(m.id)}" ${state.loadingModels.has(m.id) ? "disabled" : ""}>${state.loadingModels.has(m.id) ? btnSpinnerHtml("测活中…") : "立即测活"}</button>
          <button class="btn small ${isMon ? "" : "primary"}" data-add-model="${esc(m.id)}">${isMon ? "再加一条" : "+监控"}</button>
        </div>
      </td>
    </tr>`;
  }).join("") : `<tr><td colspan="6"><div class="empty">没有匹配的模型。可尝试放宽搜索或取消「仅勾选启用」。</div></td></tr>`;

  const visChecked = [...shownIds].filter((id) => state.selectedModels.has(id)).length;
  $("checkAllModels").checked = shownIds.size > 0 && visChecked === shownIds.size;
  updateSelCount();
  if (state.activeTab === "targets") renderTargets();
  syncLoadingButtons();
}

function updateSelCount() {
  $("selCount").textContent = state.selectedModels.size;
  $("btnBatchCheck").disabled = state.batchLoading || state.selectedModels.size === 0;
  $("btnAddSelected").disabled = state.batchLoading || state.selectedModels.size === 0;
  if (state.batchLoading) syncLoadingButtons();
}

function statusLabel(r) {
  if (r.ok) return `<span class="badge ok">成功</span>`;
  const map = { timeout: "超时", network_error: "网络错误", empty_stream: "空响应", stream_error: "流错误", no_models: "无模型" };
  const label = map[r.status] || (r.httpStatus ? `HTTP ${r.httpStatus}` : "失败");
  return `<span class="badge bad">${esc(label)}</span>`;
}

async function loadHistory(reset = false) {
  if (reset) { state.history = []; state.histOffset = 0; }
  const qs = new URLSearchParams({ limit: String(state.histLimit), offset: String(state.histOffset) });
  if ($("histProvider").value) qs.set("provider", $("histProvider").value);
  if ($("histModel").value.trim()) qs.set("model", $("histModel").value.trim());
  if ($("histFailOnly").checked) qs.set("fail", "1");
  const j = await api("history?" + qs.toString());
  state.history = state.history.concat(j.items || []);
  state.histOffset = state.history.length;
  $("histTotal").textContent = `显示 ${state.history.length} / 共 ${j.total} 条记录`;
  $("btnMoreHistory").disabled = state.history.length >= j.total;
  renderHistory();
}

function renderHistory() {
  $("historyBody").innerHTML = state.history.length ? state.history.map((r) => {
    const src = r.manual ? `<span class="badge muted">手动</span>` : `<span class="badge info">${r.targetKind === "provider" ? "供应商轮询" : "定时"}</span>`;
    const pr = r.error
      ? `<div class="err-text">${esc(r.error)}</div><div class="msub">提问：${esc(r.prompt || "-")}</div>`
      : `<div class="prompt-reply"><div class="pr-line"><span>问：</span>${esc(r.prompt || "-")}</div><div class="pr-line"><span>答：</span>${esc(r.reply || (r.reasoningSeen ? "（已收到推理/流结束）" : "-"))}</div></div>`;
    const profBadge = r.clientProfile === "codex" ? `<span class="badge info">Codex</span>` : r.clientProfile === "claude" ? `<span class="badge info">Claude</span>` : "";
    return `<tr>
      <td class="small mono">${fmtTime(r.at)}</td>
      <td><div>${esc(r.targetLabel || "-")}</div><div style="margin-top:3px">${src}</div></td>
      <td class="mono">${esc(r.model)}${profBadge ? `<div style="margin-top:3px">${profBadge}</div>` : ""}</td>
      <td>${statusLabel(r)}</td>
      <td class="small">${((r.ms || 0) / 1000).toFixed(2)}s${r.ttftMs ? `<div class="msub">TTFT ${(r.ttftMs / 1000).toFixed(2)}s</div>` : ""}</td>
      <td>${pr}</td>
      <td><button class="btn small" data-detail-id="${esc(r.id)}">详情</button></td>
    </tr>`;
  }).join("") : `<tr><td colspan="7"><div class="empty">暂无测活记录</div></td></tr>`;
}

function profileLabel(cp) {
  if (cp === "codex") return "模拟 Codex CLI";
  if (cp === "claude") return "模拟 Claude Code";
  return "自动（不指定客户端模拟）";
}

function protoLabel(p) {
  if (p === "responses") return "/v1/responses (Responses API)";
  if (p === "anthropic") return "/v1/messages (Anthropic Messages)";
  if (p === "chat") return "/v1/chat/completions (Chat Completions)";
  return p || "-";
}

function buildDetailHtml(r) {
  const gi = r.gatewayInfo || null;
  const rt = r.reqTrace || null;
  const cp = r.clientProfile || "auto";
  let gwVerdict = "";
  if (gi) {
    const recognized = cp === "codex" ? gi.agent === "codex" : cp === "claude" ? gi.agent === "claude" : null;
    if (recognized === true) {
      gwVerdict = `<div style="color:var(--ok,#16a34a);font-weight:600">✓ 网关已识别客户端为「${esc(gi.agentName || gi.agent)}」，上游端点 ${esc(gi.upstreamEndpoint || "-")}</div>`;
      if (cp === "codex" && gi.upstreamEndpoint && gi.upstreamEndpoint !== "/v1/responses") {
        gwVerdict += `<div class="msub" style="margin-top:4px;color:var(--warn,#d97706)">注意：虽然插件发的是 /v1/responses，但该供应商在 Magpie 中配置了非原生 Responses 协议，网关把请求桥接成了 ${esc(gi.upstreamEndpoint)} 发给上游（仍保留 Codex 请求头）。如果中转站严格校验上游必须是 /responses 路径，需在 Magpie 中把该供应商主协议改为 Responses。</div>`;
      }
    } else if (recognized === false) {
      gwVerdict = `<div style="color:var(--warn,#d97706)">网关识别客户端为「${esc(gi.agentName || gi.agent || "未知")}」（未识别为预期模拟客户端）</div>`;
    } else {
      gwVerdict = `<div class="muted">网关识别客户端：${esc(gi.agentName || gi.agent || "-")} · 上游端点 ${esc(gi.upstreamEndpoint || "-")}</div>`;
    }
  }
  const attemptsHtml = (rt?.attempts || []).map((a, i) => {
    const hdrs = Object.entries(a.headers || {}).filter(([k]) => k.toLowerCase() !== "authorization")
      .map(([k, v]) => `${k}: ${v}`).join("\n");
    return `<h3>第 ${i + 1} 次请求：${esc(a.note || "")} → HTTP ${esc(a.httpStatus ?? "-")}</h3>
      <div class="msub" style="margin-bottom:6px"><strong>${esc(a.method)}</strong> <code>${esc(a.url || a.path)}</code></div>
      <div class="msub">请求头（已隐藏 Authorization）：</div>
      <pre style="white-space:pre-wrap;word-break:break-all;background:var(--bg,#f8fafc);padding:10px;border-radius:8px;font-size:12px;max-height:240px;overflow:auto">${esc(hdrs)}</pre>
      <div class="msub">请求体：</div>
      <pre style="white-space:pre-wrap;word-break:break-all;background:var(--bg,#f8fafc);padding:10px;border-radius:8px;font-size:12px;max-height:260px;overflow:auto">${esc(JSON.stringify(a.body, null, 2))}</pre>`;
  }).join("");

  return `
    <div class="row gap8 wrap" style="margin-bottom:8px">${statusLabel(r)} <strong>${esc(r.model)}</strong> <span class="muted small">${fmtTime(r.at)}</span></div>
    <div class="msub">结果：${r.ok ? "正常" : "失败"} · 耗时 ${((r.ms || 0) / 1000).toFixed(2)}s${r.ttftMs ? ` · TTFT ${(r.ttftMs / 1000).toFixed(2)}s` : ""}${r.savedByEarlyClose ? " · 首字即断（省 Token）" : ""}${rt?.attempts?.length ? ` · 共发送 ${rt.attempts.length} 次 HTTP 请求（含内部降级）` : ""}</div>
    ${r.error ? `<div class="err-text" style="margin-top:6px">${esc(r.error)}</div>` : `<div style="margin-top:6px">回复片段：<strong>${esc(r.reply || "-")}</strong></div>`}
    <h3>客户端模拟与网关转发情况</h3>
    <div>插件模拟配置：<strong>${esc(profileLabel(cp))}</strong></div>
    <div class="msub">插件请求协议：${esc(protoLabel(r.protocol))} · 模拟模式 ${esc(cp)}</div>
    ${gwVerdict || `<div class="msub" style="margin-top:4px">（本条记录未获取到网关侧统计信息，旧记录不会包含此数据）</div>`}
    ${gi ? `<div class="msub" style="margin-top:6px">网关记录：上游状态 ${esc(gi.upstreamStatus)} · 输入 Token ${esc(gi.inputTokens ?? "-")} / 输出 Token ${esc(gi.outputTokens ?? "-")} · 上游 ${esc(gi.upstreamHost || "-")}${gi.requestId ? ` · 上游请求 ID ${esc(gi.requestId)}` : ""}</div>` : ""}
    ${rt ? attemptsHtml : `<h3>发送的请求</h3><div class="msub">旧记录未保存请求头/请求体明细，点「测活」或「立即测活」后可见完整内容。</div>`}
    <h3>提问与回复</h3>
    <div class="msub">提问：${esc(r.prompt || "-")}</div>
    <div class="msub">回复：${esc(r.reply || "-")}</div>
  `;
}

function openDetailModal(r) {
  if (!r) return;
  $("detailTitle").textContent = `测活详情 · ${r.model || ""}`;
  $("detailBody").innerHTML = buildDetailHtml(r);
  $("detailModal").classList.remove("hidden");
}

$("historyBody").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-detail-id]");
  if (!btn) return;
  const rec = state.history.find((x) => x.id === btn.dataset.detailId);
  if (rec) openDetailModal(rec);
});

function renderAlerts() {
  $("alertsList").innerHTML = state.alerts.length ? state.alerts.map((a) => `
    <div class="alert-item ${a.acked ? "" : "unacked"}">
      <h4>${a.type === "recovery" ? "✅" : a.type === "test" ? "🔔" : "⚠️"} ${esc(a.title)} <span class="msub" style="display:inline;margin-left:8px">${fmtTime(a.at)}</span></h4>
      <pre>${esc(a.body || "")}</pre>
      <div class="msub">通知渠道：${esc((a.channels || []).join(" / ") || "仅记录")}${a.webhookError ? ` · <span class="err-text">Webhook 失败：${esc(a.webhookError)}</span>` : ""}</div>
    </div>`).join("") : `<div class="empty">暂无告警事件</div>`;
}

async function refreshAll() {
  await refreshState();
  await refreshModels();
  if (state.activeTab === "history") loadHistory(true).catch(() => {});
  state.initialLoadDone = true;
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  ["targets", "discover", "history", "alerts"].forEach((t) => $("panel-" + t).classList.toggle("hidden", t !== tab));
  if (tab === "history") loadHistory(true).catch((e) => toast("加载记录失败", e.message, "error"));
  if (tab === "alerts") renderAlerts();
  if (tab === "discover") { renderProvList(); renderModels(); }
}

function openSettings() {
  const s = state.settings;
  $("set_intervalSec").value = s.intervalSec || 300;
  $("set_jitterPct").value = s.jitterPct ?? 12;
  $("set_timeoutSec").value = Math.round((s.timeoutMs || 30000) / 1000);
  $("set_maxTokens").value = s.maxTokens || 64;
  $("set_concurrency").value = s.concurrency || 2;
  $("set_maxRetries").value = s.maxRetries ?? 1;
  $("set_failThreshold").value = s.failThreshold || 2;
  $("set_scope").value = s.scope || "enabled";
  $("set_clientProfile").value = s.clientProfile || "auto";
  $("set_codexVersion").value = s.codexVersion || "0.179.0";
  $("set_claudeVersion").value = s.claudeVersion || "2.1.121";
  $("set_customHeaders").value = s.customHeaders || "";
  $("set_backoffEnabled").checked = s.backoffEnabled !== false;
  $("set_backoffFactor").value = s.backoffFactor || 2;
  $("set_backoffMaxSec").value = s.backoffMaxSec || 1800;
  $("set_prompts").value = (s.prompts || []).join("\n");
  $("set_sound").checked = s.alerts?.sound !== false;
  $("set_desktopNotify").checked = s.alerts?.desktopNotify !== false;
  $("set_browserNotify").checked = Boolean(s.alerts?.browserNotify);
  $("set_notifyRecovery").checked = s.alerts?.notifyRecovery !== false;
  $("set_muteMinutes").value = s.alerts?.muteMinutes ?? 30;
  $("set_webhookMethod").value = s.alerts?.webhookMethod || "POST";
  $("set_webhookUrl").value = s.alerts?.webhookUrl || "";
  $("set_webhookHeaders").value = s.alerts?.webhookHeaders || "";
  $("settingsModal").classList.remove("hidden");
}

async function saveSettings() {
  const body = {
    intervalSec: Number($("set_intervalSec").value) || 300,
    jitterPct: Number($("set_jitterPct").value) || 0,
    timeoutMs: (Number($("set_timeoutSec").value) || 30) * 1000,
    maxTokens: Number($("set_maxTokens").value) || 64,
    concurrency: Number($("set_concurrency").value) || 2,
    maxRetries: Number($("set_maxRetries").value) || 0,
    failThreshold: Number($("set_failThreshold").value) || 2,
    scope: $("set_scope").value,
    clientProfile: $("set_clientProfile").value,
    customHeaders: $("set_customHeaders").value.trim(),
    backoffEnabled: $("set_backoffEnabled").checked,
    backoffFactor: Number($("set_backoffFactor").value) || 2,
    backoffMaxSec: Number($("set_backoffMaxSec").value) || 1800,
    prompts: $("set_prompts").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    alerts: {
      ...(state.settings.alerts || {}),
      sound: $("set_sound").checked,
      desktopNotify: $("set_desktopNotify").checked,
      browserNotify: $("set_browserNotify").checked,
      notifyRecovery: $("set_notifyRecovery").checked,
      muteMinutes: Number($("set_muteMinutes").value) || 0,
      webhookMethod: $("set_webhookMethod").value,
      webhookUrl: $("set_webhookUrl").value.trim(),
      webhookHeaders: $("set_webhookHeaders").value.trim(),
    },
  };
  try {
    await api("settings", { method: "PUT", body });
    if (body.alerts.browserNotify && window.Notification && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch {}
    }
    $("settingsModal").classList.add("hidden");
    toast("设置已保存", "", "success");
    await refreshState();
    if (body.scope) await refreshModels();
  } catch (e) { toast("保存失败", e.message, "error"); }
}

function openTargetEdit(id) {
  const t = state.targets.find((x) => x.id === id);
  if (!t) return;
  $("tm_id").value = t.id;
  $("targetModalTitle").textContent = `编辑监控：${t.label}`;
  $("tm_intervalSec").value = t.intervalSec || "";
  $("tm_sampleCount").value = t.sampleCount || 1;
  $("tm_pin").value = t.pin || "";
  $("tm_clientProfile").value = t.clientProfile || "auto";
  $("tm_backoffEnabled").value = t.backoffEnabled === true ? "on" : t.backoffEnabled === false ? "off" : "default";
  $("tm_extraDelaySec").value = t.extraDelaySec || 0;
  const baseIv = t.intervalSec || state.settings.intervalSec || 300;
  $("tm_backoffHint").textContent = `基础间隔 ${fmtIv(baseIv)}，当前实际间隔约 ${fmtIv(baseIv + (t.extraDelaySec || 0))}（未含随机抖动）`;
  $("tm_sampleWrap").classList.toggle("hidden", t.kind !== "provider");
  $("targetModal").classList.remove("hidden");
}

function btnSpinnerHtml(label) {
  return `<span class="btn-spinner"></span>${esc(label)}`;
}

function syncLoadingButtons() {
  document.querySelectorAll("[data-run-target]").forEach((b) => {
    const on = state.loadingTargets.has(b.dataset.runTarget);
    b.disabled = on;
    b.classList.toggle("loading", on);
    if (on) b.innerHTML = btnSpinnerHtml("测活中…");
    else b.textContent = "测活";
  });
  document.querySelectorAll("[data-check-model]").forEach((b) => {
    const on = state.loadingModels.has(b.dataset.checkModel);
    b.disabled = on;
    b.classList.toggle("loading", on);
    if (on) b.innerHTML = btnSpinnerHtml("测活中…");
    else b.textContent = "立即测活";
  });
  const bb = $("btnBatchCheck");
  if (bb) {
    if (state.batchLoading) {
      bb.disabled = true;
      bb.classList.add("loading");
      bb.innerHTML = btnSpinnerHtml(`测活中 (${state.batchDone}/${state.batchTotal})`);
    } else {
      bb.classList.remove("loading");
    }
  }
}

async function runTargetNow(id) {
  if (state.loadingTargets.has(id)) return;
  state.loadingTargets.add(id);
  syncLoadingButtons();
  try {
    const r = await api("check", { method: "POST", body: { targetId: id }, timeout: 120000 });
    const res = r.results?.[0];
    toast(res?.ok ? "测活正常" : "测活异常", res?.ok ? `${res.model} 耗时 ${(res.ms / 1000).toFixed(2)}s` : (res?.error || "").slice(0, 160), res?.ok ? "success" : "error");
    if (res) openDetailModal({ ...res, ok: res.ok, status: res.status, httpStatus: res.httpStatus, at: Date.now() });
  } catch (e) {
    toast("测活请求失败", e.message, "error");
  } finally {
    state.loadingTargets.delete(id);
    syncLoadingButtons();
    await refreshState();
    syncLoadingButtons();
    if (state.activeTab === "history") loadHistory(true);
  }
}

async function checkSingleModel(modelId) {
  if (state.loadingModels.has(modelId)) return;
  state.loadingModels.add(modelId);
  if (!state.batchLoading) toast("开始测活", modelId, "info", 2000);
  syncLoadingButtons();
  try {
    const r = await api("check", { method: "POST", body: { modelId }, timeout: 120000 });
    const res = r.results?.[0] || {};
    toast(res.ok ? `正常：${modelId}` : `异常：${modelId}`, res.ok ? `耗时 ${(res.ms / 1000).toFixed(2)}s · 回复「${res.reply || ""}」` : res.error, res.ok ? "success" : "error", 8000);
    if (res && res.ms !== undefined) openDetailModal({ ...res, at: Date.now() });
  } catch (e) { toast("测活失败", e.message, "error"); }
  finally {
    state.loadingModels.delete(modelId);
    syncLoadingButtons();
  }
  await refreshState();
  await refreshModels();
  syncLoadingButtons();
  if (state.activeTab === "history") loadHistory(true);
}

async function addTargets(payload) {
  try {
    const j = await api("targets", { method: "POST", body: payload });
    toast("已添加监控", `新增/已存在共 ${(j.added || []).length} 项，将自动执行首次测活`, "success");
    await refreshState();
    renderModels();
    clearTimeout(window.__addPollTimer);
    const startedAt = Date.now();
    const poll = async () => {
      await refreshState();
      if (Date.now() - startedAt < 45000) window.__addPollTimer = setTimeout(poll, 2500);
    };
    window.__addPollTimer = setTimeout(poll, 2000);
  } catch (e) { toast("添加失败", e.message, "error"); }
}

// Events wiring
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => $(b.dataset.close).classList.add("hidden")));

$("btnSettings").addEventListener("click", openSettings);
$("btnSaveSettings").addEventListener("click", saveSettings);
document.querySelectorAll(".quick-iv .chip").forEach((c) => c.addEventListener("click", () => { $("set_intervalSec").value = c.dataset.iv; }));

$("set_browserNotify").addEventListener("change", async (e) => {
  try {
    if (e.target.checked && window.Notification) {
      if (Notification.permission === "default") await Notification.requestPermission();
      if (Notification.permission !== "granted") { toast("通知权限未开启", "可在浏览器/系统设置中允许通知", "error"); e.target.checked = false; }
    }
  } catch { e.target.checked = false; }
});

function safeGetTheme() {
  try { return localStorage.getItem("pulse-theme"); } catch { return null; }
}
function safeSetTheme(v) {
  try { localStorage.setItem("pulse-theme", v); } catch {}
}
$("btnTheme").addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme");
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  safeSetTheme(next);
});
const savedTheme = new URLSearchParams(location.search).get("theme") || safeGetTheme();
if (savedTheme) document.documentElement.setAttribute("data-theme", savedTheme);
else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) document.documentElement.setAttribute("data-theme", "dark");

$("btnTestAlert").addEventListener("click", sendTestAlert);
$("btnTestAlert2").addEventListener("click", sendTestAlert);
$("btnTestAlert3").addEventListener("click", sendTestAlert);
async function sendTestAlert() {
  try {
    await api("alerts/test", { method: "POST" });
    await refreshState();
    toast("测试提醒已触发", "检查系统桌面弹窗、页面右上角提示与 Webhook（若已配置）。", "success", 7000);
  } catch (e) { toast("测试提醒失败", e.message, "error"); }
}
$("btnAckAlerts").addEventListener("click", ackAlerts);
$("btnAckAlerts2").addEventListener("click", ackAlerts);
async function ackAlerts() {
  await api("alerts/ack", { method: "POST" });
  await refreshState();
  if (state.activeTab === "alerts") renderAlerts();
}

$("targetFilterProvider").addEventListener("change", renderTargets);
$("targetFilterState").addEventListener("change", renderTargets);

$("btnQuickAdd").addEventListener("click", () => {
  fillSelects();
  $("qa_kind").dispatchEvent(new Event("change"));
  $("quickAddModal").classList.remove("hidden");
});
$("qa_kind").addEventListener("change", () => {
  const kind = $("qa_kind").value;
  $("qa_modelWrap").classList.toggle("hidden", kind !== "model");
  $("qa_sampleWrap").classList.toggle("hidden", kind !== "provider");
});
$("qa_provider").addEventListener("change", fillQuickAddModels);
$("btnDoQuickAdd").addEventListener("click", async () => {
  const kind = $("qa_kind").value;
  const prov = $("qa_provider").value;
  if (!prov) return toast("请选择供应商", "", "error");
  const provObj = state.providers.find((p) => p.id === prov);
  const iv = Number($("qa_intervalSec").value) || null;
  let body;
  if (kind === "provider") {
    body = { kind: "provider", providerId: prov, providerName: provObj?.shortName || prov, sampleCount: Number($("qa_sampleCount").value) || 1, intervalSec: iv };
  } else {
    const mid = $("qa_model").value;
    if (!mid) return toast("请选择模型", "", "error");
    body = { kind: "model", providerId: prov, providerName: provObj?.shortName || prov, model: mid, label: mid, intervalSec: iv };
  }
  await addTargets(body);
  $("quickAddModal").classList.add("hidden");
});

$("btnRunAllDue").addEventListener("click", async () => {
  const enabled = state.targets.filter((t) => t.enabled);
  if (!enabled.length) return toast("没有已开启的目标", "", "info");
  toast("已触发全部已开启目标", `共 ${enabled.length} 个目标正在后台执行`, "info");
  await Promise.all(enabled.map((t) => runTargetNow(t.id)));
});

$("targetsBody").addEventListener("click", async (e) => {
  const run = e.target.closest("[data-run-target]");
  const edit = e.target.closest("[data-edit-target]");
  const del = e.target.closest("[data-del-target]");
  const clearBo = e.target.closest("[data-clear-backoff]");
  if (run) runTargetNow(run.dataset.runTarget);
  if (edit) openTargetEdit(edit.dataset.editTarget);
  if (clearBo) {
    await api("targets/" + encodeURIComponent(clearBo.dataset.clearBackoff), { method: "PATCH", body: { extraDelaySec: 0 } });
    toast("已清除额外延长时间", "将尽快重新测活", "success");
    await refreshState();
  }
  if (del) {
    const t = state.targets.find((x) => x.id === del.dataset.delTarget);
    if (!confirm(`确认删除监控目标「${t?.label || ""}」？`)) return;
    await api("targets/" + encodeURIComponent(del.dataset.delTarget), { method: "DELETE" });
    await refreshState();
    renderModels();
  }
});
$("targetsBody").addEventListener("change", async (e) => {
  const tg = e.target.closest("[data-toggle-target]");
  if (!tg) return;
  await api("targets/" + encodeURIComponent(tg.dataset.toggleTarget), { method: "PATCH", body: { enabled: tg.checked } });
  await refreshState();
});

$("btnSaveTarget").addEventListener("click", async () => {
  const id = $("tm_id").value;
  try {
    await api("targets/" + encodeURIComponent(id), {
      method: "PATCH",
      body: {
        intervalSec: $("tm_intervalSec").value ? Number($("tm_intervalSec").value) : null,
        sampleCount: Number($("tm_sampleCount").value) || 1,
        pin: $("tm_pin").value.trim(),
        clientProfile: $("tm_clientProfile").value,
        backoffEnabled: $("tm_backoffEnabled").value === "on" ? true : $("tm_backoffEnabled").value === "off" ? false : null,
        extraDelaySec: Math.max(0, Number($("tm_extraDelaySec").value) || 0),
      },
    });
    $("targetModal").classList.add("hidden");
    toast("已保存目标配置", "", "success");
    await refreshState();
  } catch (e) { toast("保存失败", e.message, "error"); }
});

// Discover interactions
$("modelSearch").addEventListener("input", () => { renderProvList(); renderModels(); });
$("discoverProviderFilter").addEventListener("change", () => { state.provFilter = ""; renderProvList(); renderModels(); });
$("onlyEnabledModels").addEventListener("change", renderModels);

$("provList").addEventListener("click", async (e) => {
  const mon = e.target.closest("[data-prov-monitor]");
  if (mon) {
    const pid = mon.dataset.provMonitor;
    const p = state.providers.find((x) => x.id === pid);
    await addTargets({ kind: "provider", providerId: pid, providerName: p?.shortName || pid, sampleCount: 1 });
    return;
  }
  const item = e.target.closest("[data-prov]");
  if (item) {
    state.provFilter = item.dataset.prov;
    $("discoverProviderFilter").value = "";
    renderProvList();
    renderModels();
  }
});

$("modelsBody").addEventListener("click", (e) => {
  const chk = e.target.closest("[data-check-model]");
  const add = e.target.closest("[data-add-model]");
  if (chk) checkSingleModel(chk.dataset.checkModel);
  if (add) {
    const mid = add.dataset.addModel;
    const m = state.models.find((x) => x.id === mid);
    if (m) addTargets({ kind: "model", providerId: m.providerId, providerName: m.providerName, model: m.id, label: m.id });
  }
});
$("modelsBody").addEventListener("change", (e) => {
  const cb = e.target.closest("[data-sel-model]");
  if (!cb) return;
  if (cb.checked) state.selectedModels.add(cb.dataset.selModel);
  else state.selectedModels.delete(cb.dataset.selModel);
  updateSelCount();
});

$("modelAreaHead").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-prov-bulk]");
  if (!b) return;
  await api("targets/bulk", { method: "POST", body: { providerId: b.dataset.provId, action: b.dataset.provBulk } });
  await refreshState();
});

$("checkAllModels").addEventListener("change", (e) => {
  const q = $("modelSearch").value.trim().toLowerCase();
  const provFilter = $("discoverProviderFilter").value || state.provFilter;
  for (const m of state.models) {
    if (provFilter && m.providerId !== provFilter) continue;
    if ($("onlyEnabledModels").checked && m.enabled === false) continue;
    if (q && !m.id.toLowerCase().includes(q) && !(m.displayName || "").toLowerCase().includes(q)) continue;
    if (e.target.checked) state.selectedModels.add(m.id);
    else state.selectedModels.delete(m.id);
  }
  renderModels();
});

$("btnAddSelected").addEventListener("click", async () => {
  const targets = [...state.selectedModels].map((id) => {
    const m = state.models.find((x) => x.id === id);
    return m ? { kind: "model", providerId: m.providerId, providerName: m.providerName, model: m.id, label: m.id } : null;
  }).filter(Boolean);
  if (!targets.length) return;
  await addTargets({ targets });
  state.selectedModels.clear();
  renderModels();
});

let batchWatchTimer = null;
function clearBatchLoading() {
  state.batchLoading = false;
  state.batchTotal = 0;
  state.batchDone = 0;
  state.loadingModels.clear();
  clearInterval(batchWatchTimer);
  batchWatchTimer = null;
  updateSelCount();
  syncLoadingButtons();
}

$("btnBatchCheck").addEventListener("click", async () => {
  if (state.batchLoading) return;
  const ids = [...state.selectedModels].slice(0, 100);
  if (!ids.length) return;
  state.batchLoading = true;
  state.batchTotal = ids.length;
  state.batchDone = 0;
  for (const id of ids) state.loadingModels.add(id);
  const seen = new Set();
  updateSelCount();
  syncLoadingButtons();
  try {
    await api("check-batch", { method: "POST", body: { modelIds: ids } });
    toast("批量测活已开始", `${ids.length} 个模型按并发后台执行，按钮实时显示进度`, "success");
    const startedAt = Date.now();
    batchWatchTimer = setInterval(() => {
      const doneNow = ids.filter((id) => (state.statuses?.[id]?.checkedAt || 0) >= startedAt - 2000);
      for (const id of doneNow) {
        if (!seen.has(id)) { seen.add(id); state.batchDone++; state.loadingModels.delete(id); }
      }
      syncLoadingButtons();
      if (state.batchDone >= ids.length || Date.now() - startedAt > 600000) {
        clearBatchLoading();
        refreshModels().then(() => {
          if (state.activeTab === "history") loadHistory(true);
        });
      }
    }, 1000);
  } catch (e) {
    clearBatchLoading();
    toast("批量测活失败", e.message, "error");
  }
});

$("btnRefreshModels").addEventListener("click", async () => {
  const btn = $("btnRefreshModels");
  btn.disabled = true; btn.textContent = "刷新中…";
  try {
    await api("models/refresh", { method: "POST" });
    await refreshModels();
    toast("模型列表已刷新", "", "success");
  } catch (e) { toast("刷新失败", e.message, "error"); }
  finally { btn.disabled = false; btn.textContent = "刷新模型列表"; }
});

// History events
$("btnRefreshHistory").addEventListener("click", () => loadHistory(true).catch((e) => toast("加载失败", e.message, "error")));
$("btnMoreHistory").addEventListener("click", () => loadHistory(false).catch(() => {}));
$("btnClearHistory").addEventListener("click", async () => {
  if (!confirm("确认清空全部测活历史记录？")) return;
  await api("history", { method: "DELETE" });
  loadHistory(true);
});
$("histProvider").addEventListener("change", () => loadHistory(true).catch(() => {}));
$("histModel").addEventListener("input", () => { clearTimeout(window.__hmT); window.__hmT = setTimeout(() => loadHistory(true).catch(() => {}), 350); });
$("histFailOnly").addEventListener("change", () => loadHistory(true).catch(() => {}));

// SSE for live updates, with polling fallback
let sseOk = false;
function connectSSE() {
  try {
    const es = new EventSource("api/events");
    es.addEventListener("pulse", (ev) => {
      sseOk = true;
      try {
        const d = JSON.parse(ev.data);
        if (d.type === "hello") $("liveDot").classList.add("on");
        if (d.type === "run-done" || d.type === "targets" || d.type === "run-start") {
          refreshState();
          if (d.type === "run-done" && state.activeTab === "history") loadHistory(true).catch(() => {});
        }
      } catch {}
    });
    es.addEventListener("record", () => {
      refreshState();
      api("models").then((m) => { state.statuses = m.statuses || {}; if (state.activeTab === "discover") renderModels(); }).catch(() => {});
      if (state.activeTab === "history") loadHistory(true).catch(() => {});
    });
    es.addEventListener("alert", () => refreshState());
    es.onopen = () => { sseOk = true; };
    es.onerror = () => { sseOk = false; es.close(); setTimeout(connectSSE, 8000); };
  } catch {}
}
connectSSE();
setInterval(refreshState, 8000);
setInterval(() => { if (state.activeTab === "targets") renderTargets(); }, 3000);

// Handle ?addProvider=<id> from Magpie context menu action
const params = new URLSearchParams(location.search);
if (params.get("addProvider")) {
  const pid = params.get("addProvider");
  const tryAdd = async () => {
    if (state.providers.length) {
      const p = state.providers.find((x) => x.id === pid);
      await addTargets({ kind: "provider", providerId: pid, providerName: p?.shortName || pid, sampleCount: 1 });
      params.delete("addProvider");
      const qs = params.toString();
      try { history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "")); } catch {}
      switchTab("targets");
    } else setTimeout(tryAdd, 1500);
  };
  setTimeout(tryAdd, 1200);
}

refreshAll();

addEventListener("error", (e) => { $("gatewayInfo").textContent = "页面错误: " + (e.message || "未知错误"); });
addEventListener("unhandledrejection", (e) => { $("gatewayInfo").textContent = "请求异常: " + (e.reason?.message || e.reason); });
