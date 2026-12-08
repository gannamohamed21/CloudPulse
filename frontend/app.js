const config = window.CLOUDPULSE_CONFIG || { mockMode: false };
const isDemo = config.mockMode === true && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const state = { dashboard: null, token: null, expiry: 0, view: "dashboard", siteId: null, details: null };
const sessionKey = "cloudpulse_session";
const authRoutes = new Set(["sign-in", "change-password", "forgot-password", "reset-password"]);
let activeLoad;
let requestQueue = Promise.resolve();
const snapshots = new Map();
const checkingSites = new Set();
const checkCooldowns = new Map();
const CHECK_COOLDOWN_MS = 60000;
const CHECK_COOLDOWN_ERROR = "This website was checked recently. Wait up to one minute and try again.";
let cooldownTimer;
let addingSite = false;

class CheckCooldownError extends Error {
  constructor(retryAfter) {
    super("This website was checked recently. You can check again shortly.");
    this.retryAfter = retryAfter;
  }
}

const mockDashboard = {
  summary: { total: 3, up: 2, down: 1, average_response_ms: 248, uptime_percent: 99.42 },
  sites: [
    { site_id:"1", name:"University Portal", url:"https://example.com", status:"UP", response_ms:182, uptime_percent:99.95, last_checked_at:"2026-12-06T17:30:00Z", enabled:true },
    { site_id:"2", name:"Cloud API", url:"https://example.org", status:"UP", response_ms:320, uptime_percent:99.80, last_checked_at:"2026-12-06T17:30:00Z", enabled:true },
    { site_id:"3", name:"Student Services", url:"https://example.net", status:"DOWN", response_ms:1240, uptime_percent:98.51, last_checked_at:"2026-12-06T17:30:00Z", enabled:true }
  ],
  history:[
    {name:"University Portal",checked_at:"2026-12-06T17:30:00Z",response_ms:182,up:true},
    {name:"University Portal",checked_at:"2026-12-06T17:25:00Z",response_ms:196,up:true},
    {name:"University Portal",checked_at:"2026-12-06T17:20:00Z",response_ms:170,up:true},
    {name:"Cloud API",checked_at:"2026-12-06T17:30:00Z",response_ms:320,up:true},
    {name:"Student Services",checked_at:"2026-12-06T17:30:00Z",response_ms:1240,up:false}
  ],
  incidents:[
    {name:"Student Services",started_at:"2026-12-06T16:42:00Z",recovered_at:null,duration_seconds:null,error:"HTTP 503",open:true},
    {name:"Cloud API",started_at:"2026-12-05T09:10:00Z",recovered_at:"2026-12-05T09:18:00Z",duration_seconds:480,error:"Connection timeout",open:false}
  ]
};

function showLoading(show) { document.getElementById("loading").classList.toggle("hidden", !show); }
function escapeHtml(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, character => entities[character]);
}
function timeAgo(value) { if(!value)return "Never"; const ms=Date.now()-new Date(value).getTime(); if(!Number.isFinite(ms))return "Unknown"; if(ms<60000)return "Just now"; const min=Math.floor(ms/60000); if(min<60)return `${min}m ago`; const hr=Math.floor(min/60); if(hr<24)return `${hr}h ago`; return `${Math.floor(hr/24)}d ago`; }
function statusClass(status) { return status === "UP" ? "up" : status === "DOWN" ? "down" : "unknown"; }
function siteStatus(site) { return site.enabled === false ? "PAUSED" : site.status || "UNKNOWN"; }
function statusLabel(status) {
  return status === "UP" ? "Operational" : status === "DOWN" ? "Down" : status === "PAUSED" ? "Paused" : "Awaiting check";
}
function formatUptime(value) { return value == null ? "—" : `${Number(value).toFixed(2)}%`; }
function dateTime(value) {
  const date = value == null ? null : new Date(value);
  return date && Number.isFinite(date.getTime()) ? date.toLocaleString() : "—";
}

function oldCheck(site) {
  const checked = Date.parse(site.last_checked_at);
  return !Number.isFinite(checked) || Date.now() - checked > 15 * 60 * 1000;
}

function siteBadge(site) {
  const status = siteStatus(site);
  const old = !isDemo && ["UP", "DOWN"].includes(status) && oldCheck(site);
  return `<span class="status ${old ? "unknown" : statusClass(status)}"><i></i>${old ? "Last known: " : ""}${statusLabel(status)}</span>`;
}

function api(path, options = {}, authenticated = true) {
  // The deployed API Lambda has one reserved concurrency slot.
  const request = requestQueue.then(() => performRequest(path, options, authenticated));
  requestQueue = request.catch(() => {});
  return request;
}

async function performRequest(path, options, authenticated) {
  options.signal?.throwIfAborted();
  if(isDemo) throw new Error("Mock mode is enabled");
  if (!config.apiUrl) throw new Error("The CloudPulse API URL is missing from the frontend configuration.");
  let endpoint;
  try {
    endpoint = new URL(config.apiUrl);
  } catch {
    throw new Error("The CloudPulse API URL is invalid.");
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Use an HTTPS API base URL without credentials, a query, or a fragment.");
  }
  const headers = { ...options.headers };
  if (options.body) headers["Content-Type"] = "application/json";
  const token = state.token;
  if (authenticated && (!token || state.expiry <= Date.now())) {
    clearSession();
    throw new Error("Your session has expired. Sign in again.");
  }
  if (authenticated) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    const timeout = AbortSignal.timeout(12000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    response = await fetch(`${endpoint.href.replace(/\/+$/, "")}${path}`, { ...options, headers, signal });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    if (error.name === "TimeoutError") throw new Error("The CloudPulse API took too long to respond.");
    const wrongOrigin = location.hostname === "127.0.0.1" || location.hostname === "[::1]";
    throw new Error(wrongOrigin
      ? "API connection blocked. Open CloudPulse at http://localhost:8080/ to match the deployed CORS origin."
      : "Could not connect to the CloudPulse API. Check your connection and the configured CORS origin, then refresh.");
  }
  if (authenticated && response.status === 401) {
    if (state.token === token) clearSession();
    throw new Error("Your session has expired. Sign in again.");
  }
  const body=await response.json().catch(()=>null);
  if (!response.ok) {
    if (response.status === 429 && options.method === "POST" &&
        /^\/api\/sites\/[^/]+\/check$/.test(path) && body?.error === CHECK_COOLDOWN_ERROR) {
      throw new CheckCooldownError(response.headers?.get("Retry-After"));
    }
    if (response.status === 403 && body?.message === "Missing Authentication Token") {
      throw new Error("This API route is unavailable. Check the deployed stack and API stage.");
    }
    if (response.status === 429 || response.status >= 500) {
      throw new Error(body?.error || "The CloudPulse API is temporarily busy. Try again shortly.");
    }
    throw new Error(body?.error || `Request failed (${response.status}).`);
  }
  if (!body || typeof body !== "object") throw new Error("The CloudPulse API returned an invalid response.");
  return body;
}

function updateHeader() {
  document.getElementById("add-site-btn").hidden = state.view !== "websites" || (!isDemo && !state.token);
  const account = document.getElementById("login-btn");
  account.title = state.token ? "Account" : "Sign in";
  account.setAttribute("aria-label", account.title);
  account.classList.toggle("active", state.view === "account" && Boolean(state.token));
  if (state.view === "account" && state.token) account.setAttribute("aria-current", "page");
  else account.removeAttribute("aria-current");
  document.getElementById("refresh-btn").hidden = state.view === "auth";
}

function renderSnapshot(view, snapshot, stale = false) {
  const content = document.getElementById(`${view}-view`);
  content.classList.remove("hidden");
  const label = document.getElementById("data-freshness");
  label.hidden = isDemo;
  label.textContent = `${stale ? "Showing saved results · " : ""}Last successful update: ${dateTime(snapshot.updatedAt)}.`;
  if (view === "status") renderPublic(snapshot.data, stale);
  else if (view === "details") renderDetails(snapshot.data);
  else renderDashboard(snapshot.data);
}

async function loadData({ automatic = false } = {}) {
  if (automatic && activeLoad) return;
  activeLoad?.abort();
  const load = new AbortController();
  activeLoad = load;
  const view = state.view;
  const siteId = state.siteId;
  const isPublic = view === "status";
  const key = view === "details" ? `details:${siteId}` : isPublic || view === "account" ? view : "dashboard";
  const content = document.getElementById(`${view}-view`);
  const message = document.getElementById("view-message");
  const freshness = document.getElementById("data-freshness");
  updateHeader();
  document.querySelectorAll(".view").forEach(section => { if (section !== content) section.classList.add("hidden"); });
  const cached = snapshots.get(key);
  if (!cached) {
    content.classList.add("hidden");
    freshness.hidden = true;
  }
  message.classList.toggle("hidden", !cached || !cached.stale);
  if (cached?.stale) message.textContent = cached.error;
  showLoading(!cached && view !== "auth");
  try {
    if (view === "auth") {
      content.classList.remove("hidden");
      auth.show(location.hash.slice(1));
      return;
    }
    if (!isPublic && !isDemo && (!state.token || state.expiry <= Date.now())) {
      const expired = Boolean(state.token);
      clearSession();
      throw new Error(expired ? "Your session has expired. Sign in again."
        : view === "account" ? "Sign in to see your account information." : "Sign in to view the monitoring dashboard and manage websites.");
    }
    if (view === "account") {
      if (!state.token) throw new Error("Sign in to see your account information.");
      renderAccount();
      content.classList.remove("hidden");
      return;
    }
    if (cached) renderSnapshot(view, cached, cached.stale);
    const options = { signal: load.signal };
    let data;
    if (isPublic) {
      data = isDemo ? mockDashboard : await api("/public/status", options, false);
      if (!Array.isArray(data.sites)) throw new Error("The public status response is incomplete.");
    } else {
      const dashboard = isDemo ? mockDashboard : await api("/api/dashboard", options);
      if (activeLoad !== load) return;
      if (!dashboard.summary) throw new Error("The dashboard response is incomplete.");
      state.dashboard = dashboard;
      data = view === "details" ? await fetchDetails(dashboard, siteId, options) : dashboard;
    }
    if (activeLoad !== load) return;
    const snapshot = { data, updatedAt: Date.now(), stale: false };
    snapshots.set(key, snapshot);
    message.classList.add("hidden");
    renderSnapshot(view, snapshot);
    if (state.dashboard?.capabilities?.check_now && !isPublic) {
      for (const site of state.dashboard.sites || []) {
        if (Number(site.check_expires_at) > Date.now() / 1000) watchCheck(site.site_id, site.check_expires_at);
      }
    }
  } catch (error) {
    if (activeLoad !== load) return;
    const saved = snapshots.get(key);
    if (saved && (state.token || isPublic)) {
      saved.stale = true;
      saved.error = `Refresh failed. ${error.message}`;
      renderSnapshot(view, saved, true);
    } else {
      content.classList.add("hidden");
      freshness.hidden = true;
    }
    message.textContent = saved ? `Refresh failed. ${error.message}` : error.message;
    message.classList.remove("hidden");
  } finally {
    if (activeLoad === load) {
      activeLoad = null;
      updateHeader();
      showLoading(false);
    }
  }
}

let bannerTimeout;
function showAlert(message) {
  const banner=document.getElementById("alert-banner");
  banner.textContent=message; banner.classList.remove("hidden");
  clearTimeout(bannerTimeout);
  bannerTimeout = setTimeout(()=>banner.classList.add("hidden"),7000);
}

function renderDashboard(d) {
  const s=d.summary;
  document.getElementById("metric-total").textContent=s.total;
  document.getElementById("metric-up").textContent=s.up;
  document.getElementById("metric-down").textContent=s.down;
  document.getElementById("metric-response").textContent=s.average_response_ms == null ? "—" : `${s.average_response_ms} ms`;
  document.getElementById("metric-uptime").textContent=formatUptime(s.uptime_percent);
  document.querySelector(".uptime-ring").style.setProperty("--uptime",`${Math.max(0,Math.min(100,s.uptime_percent))}%`);
  renderWebsites(d.sites||[]);
  document.getElementById("check-availability").hidden = isDemo || Boolean(d.capabilities?.check_now);
  renderIncidents(d.incidents||[]);
  if (state.view === "dashboard") renderChart(d.history||[]);
}

function checkButtonState(site) {
  const now = Date.now();
  const cooldown = checkCooldowns.get(site.site_id);
  const checking = checkingSites.has(site.site_id) ||
    (!(cooldown?.until > now) && Number(site.check_expires_at) > now / 1000);
  const requestedAt = site.check_requested_at == null ? 0 : Number(site.check_requested_at) * 1000;
  const recentCheck = Date.parse(site.last_checked_at) || 0;
  const lastActivity = Math.max(Number.isFinite(requestedAt) ? requestedAt : 0, recentCheck);
  const recordedRelease = lastActivity <= now + 5000 ? lastActivity + CHECK_COOLDOWN_MS : 0;
  const until = Math.max(cooldown?.until || 0, recordedRelease);
  const seconds = Math.ceil((until - now) / 1000);
  const available = site.enabled !== false && state.dashboard?.capabilities?.check_now && !isDemo;
  const waiting = available && seconds > 0;
  const approximate = cooldown?.approximate && cooldown.until >= recordedRelease;
  return {
    disabled: !available || checking || waiting,
    label: checking ? "Checking..." : waiting ? `Check in ${approximate ? "~" : ""}${seconds}s` : "Check Now",
    waiting,
  };
}

function checkButton(site) {
  const { disabled, label } = checkButtonState(site);
  return `<button type="button" class="secondary-button check-button" data-check="${escapeHtml(site.site_id)}"
    ${disabled ? "disabled" : ""}>${label}</button>`;
}

function tickCheckCooldowns() {
  clearTimeout(cooldownTimer);
  for (const [id, cooldown] of checkCooldowns) {
    if (cooldown.until <= Date.now()) checkCooldowns.delete(id);
  }
  const sites = new Map((state.dashboard?.sites || []).map(site => [site.site_id, checkButtonState(site)]));
  for (const button of document.querySelectorAll("[data-check]")) {
    const status = sites.get(button.dataset.check);
    if (!status) continue;
    button.disabled = status.disabled;
    button.textContent = status.label;
  }
  if ([...sites.values()].some(status => status.waiting)) {
    cooldownTimer = setTimeout(tickCheckCooldowns, 1000);
  }
}

function rememberCheckCooldown(id, retryAfter) {
  const now = Date.now();
  const retryTime = /^\d+$/.test(retryAfter || "") ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  const reliable = Number.isFinite(retryTime) && retryTime > now;
  checkCooldowns.set(id, { until: reliable ? retryTime : now + CHECK_COOLDOWN_MS, approximate: !reliable });
}

function renderWebsites(sites) {
  const rows=sites.map(site=>`
    <tr><td><div class="site-name"><span class="site-favicon">${escapeHtml((site.name||"")[0]||"?")}</span><div><a href="#website/${encodeSiteId(site.site_id)}"><strong>${escapeHtml(site.name)}</strong></a><span class="muted">${escapeHtml(site.url||"")}</span></div></div></td>
    <td>${siteBadge(site)}</td>
    <td>${site.response_ms==null?"—":`${Number(site.response_ms)} ms`}</td><td>${formatUptime(site.uptime_percent)}</td><td>${timeAgo(site.last_checked_at)}</td>
    <td class="site-actions">${checkButton(site)}<button class="delete-button" data-delete="${escapeHtml(site.site_id)}" title="Remove">×</button></td></tr>`).join("");
  document.getElementById("website-table").innerHTML=rows||`<tr><td colspan="6" class="muted">Add a website to start tracking its availability and response time.</td></tr>`;
  document.getElementById("manage-table").innerHTML=sites.map(site=>`
    <tr><td><a href="#website/${encodeSiteId(site.site_id)}"><strong>${escapeHtml(site.name)}</strong></a></td><td class="site-url">${escapeHtml(site.url||"")}</td><td>${siteBadge(site)}</td>
    <td><button class="toggle ${site.enabled?"on":""}" data-toggle="${escapeHtml(site.site_id)}" data-enabled="${!site.enabled}" role="switch" aria-checked="${Boolean(site.enabled)}" aria-label="Monitoring for ${escapeHtml(site.name)}"></button></td>
    <td class="site-actions">${checkButton(site)}<button class="delete-button" data-delete="${escapeHtml(site.site_id)}">Remove</button></td></tr>`).join("")||`<tr><td colspan="5" class="muted">No websites configured</td></tr>`;
  tickCheckCooldowns();
}

function encodeSiteId(siteId) {
  return escapeHtml(encodeURIComponent(siteId));
}

function incidentRows(incidents) {
  if (!incidents.length) return '<p class="muted incident-empty">No incidents recorded.</p>';
  return incidents.map(item => `<article class="incident-entry">
    <div><strong>${escapeHtml(item.name)}</strong> <span class="status ${item.open ? "down" : "up"}">${item.open ? "Ongoing" : "Recovered"}</span>
    ${item.error ? `<p class="incident-error">${escapeHtml(item.error)}</p>` : ""}</div>
    <dl><div><dt>Downtime began</dt><dd>${escapeHtml(dateTime(item.started_at))}</dd></div>
    <div><dt>Recovered</dt><dd>${item.open ? "—" : escapeHtml(dateTime(item.recovered_at))}</dd></div>
    <div><dt>Duration</dt><dd>${item.open ? "Ongoing" : formatDuration(item.duration_seconds)}</dd></div></dl>
    </article>`).join("");
}

function renderIncidents(incidents) {
  document.getElementById("incident-list").innerHTML = incidentRows(incidents.slice(0, 5));
  document.getElementById("full-incident-list").innerHTML = incidentRows(incidents);
}
function formatDuration(seconds){if(seconds==null)return "—";if(seconds<60)return `${seconds}s`;if(seconds<3600)return `${Math.floor(seconds/60)}m`;return `${Math.floor(seconds/3600)}h ${Math.floor((seconds%3600)/60)}m`;}

function renderPublic(d, stale = false) {
  const sites=d.sites||[];
  const down=sites.filter(s=>s.status==="DOWN" && (isDemo || !oldCheck(s))).length;
  const outdated = !isDemo && sites.some(site => ["UP", "DOWN"].includes(site.status) && oldCheck(site));
  const pending = sites.some(site => site.status !== "UP" && site.status !== "DOWN");
  document.getElementById("public-summary").textContent = stale ? "Status updates unavailable" : down
    ? `${down} system${down===1?"":"s"} experiencing issues`
    : !sites.length ? "No websites are being monitored" : outdated ? "Some checks are overdue" : pending ? "Waiting for monitoring results" : "All systems operational";
  document.querySelector(".status-hero").classList.toggle("operational", !stale && sites.length > 0 && !pending && !down && !outdated);
  document.getElementById("public-sites").innerHTML=sites.map(s=>`<div class="public-site"><div><strong>${escapeHtml(s.name)}</strong><span>Last check: ${timeAgo(s.last_checked_at)}</span></div><div><strong>${siteBadge(s)}</strong></div><div><strong>${formatUptime(s.uptime_percent)}</strong><span>Uptime</span></div><div><strong>${s.response_ms==null?"—":Number(s.response_ms)+" ms"}</strong><span>Response time</span></div></div>`).join("");
  document.getElementById("public-incidents").innerHTML = incidentRows(d.incidents || []);
}

async function fetchDetails(dashboard, siteId, options) {
  const site = dashboard.sites?.find(entry => entry.site_id === siteId);
  if (!site) throw new Error("This website is no longer monitored.");
  const history = isDemo ? dashboard.history.filter(check => check.name === site.name)
    : (await api(`/api/history/${encodeURIComponent(siteId)}?limit=100`, options)).history;
  if (!Array.isArray(history)) throw new Error("The website history response is incomplete.");
  const incidents = (dashboard.incidents || []).filter(item => isDemo ? item.name === site.name : item.site_id === siteId);
  return { site, history, incidents };
}

function checkResult(check) {
  return check.up === true ? "Up" : check.up === false ? "Down" : "Unknown";
}

function renderDetails(data) {
  const { site, history, incidents } = data;
  state.details = data;
  document.getElementById("page-title").textContent = site.name;
  document.getElementById("detail-url").textContent = site.url || "";
  document.getElementById("detail-summary").innerHTML = `<dl>
    <div><dt>Status</dt><dd>${siteBadge(site)}</dd></div>
    <div><dt>Uptime (last 500 checks)</dt><dd>${formatUptime(site.uptime_percent)}</dd></div>
    <div><dt>Last response</dt><dd>${site.response_ms == null ? "—" : `${Number(site.response_ms)} ms`}</dd></div>
    <div><dt>Last check</dt><dd>${escapeHtml(dateTime(site.last_checked_at))}</dd></div>
  </dl>`;
  renderChart(history, "detail-chart", "detail-chart-empty");
  document.getElementById("timeline-empty").hidden = Boolean(history.length);
  document.getElementById("detail-timeline").innerHTML = history.slice(0, 30).reverse().map(check => {
    const result = checkResult(check);
    const label = escapeHtml(`${result} · ${dateTime(check.checked_at)}`);
    return `<li class="${result.toLowerCase()}" title="${label}" aria-label="${label}">${result === "Up" ? "✓" : result === "Down" ? "×" : "?"}</li>`;
  }).join("");
  document.getElementById("detail-checks").innerHTML = history.map(check => `<tr>
    <td>${escapeHtml(dateTime(check.checked_at))}</td><td>${checkResult(check)}</td>
    <td>${check.status == null ? "—" : Number(check.status)}</td>
    <td>${check.response_ms == null ? "—" : `${Number(check.response_ms)} ms`}</td></tr>`).join("")
    || '<tr><td colspan="4" class="muted">No checks have been recorded for this website.</td></tr>';
  document.getElementById("detail-incidents").innerHTML = incidentRows(incidents);
  document.getElementById("export-checks").disabled = !history.length || isDemo;
}

function checksCsv(history) {
  const cell = value => {
    const text = String(value ?? "");
    const safe = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? `'${text}` : text;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return ["checked_at,result,http_status,response_ms,error", ...history.map(item =>
    [item.checked_at, checkResult(item), item.status, item.response_ms, item.error].map(cell).join(","))].join("\r\n");
}

document.getElementById("export-checks").addEventListener("click", () => {
  if (isDemo || !state.token || state.expiry <= Date.now() || !state.details?.history.length) return;
  const url = URL.createObjectURL(new Blob([checksCsv(state.details.history)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "cloudpulse-checks.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

function renderChart(history, canvasId = "response-chart", emptyId = "chart-empty") {
  history = history.filter(sample => sample.response_ms != null && Number.isFinite(Number(sample.response_ms)));
  const canvas=document.getElementById(canvasId), ctx=canvas.getContext("2d");
  const empty = document.getElementById(emptyId);
  canvas.hidden = !history.length;
  empty.hidden = Boolean(history.length);
  if (!history.length) return;
  const rect=canvas.getBoundingClientRect(); canvas.width=Math.floor(rect.width*devicePixelRatio); canvas.height=210*devicePixelRatio; ctx.scale(devicePixelRatio,devicePixelRatio);
  const w=rect.width,h=210,p={l:42,r:10,t:10,b:28}, plotW=w-p.l-p.r,plotH=h-p.t-p.b;
  const palette = getComputedStyle(canvas);
  const accent = palette.getPropertyValue("--chart-line").trim();
  ctx.clearRect(0,0,w,h);ctx.font="11px system-ui";ctx.fillStyle=palette.getPropertyValue("--muted").trim();ctx.strokeStyle=palette.getPropertyValue("--line").trim();
  const samples = history.slice(0, 12).reverse();
  const values = samples.map(sample => Number(sample.response_ms));
  const max = Math.max(500, Math.ceil(Math.max(...values) / 100) * 100);
  for(let i=0;i<5;i++){const y=p.t+(plotH*i/4);ctx.beginPath();ctx.moveTo(p.l,y);ctx.lineTo(w-p.r,y);ctx.stroke();ctx.fillText(`${Math.round(max*(1-i/4))}ms`,2,y+4)}
  const points = values.map((value, index) => ({
    x: p.l + index / Math.max(values.length - 1, 1) * plotW,
    y: p.t + plotH - value / max * plotH,
  }));
  const drawLine = () => {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (const { x, y } of points.slice(1)) ctx.lineTo(x, y);
  };
  drawLine();
  ctx.lineTo(points.at(-1).x, p.t + plotH);
  ctx.lineTo(points[0].x, p.t + plotH);
  ctx.closePath();
  ctx.fillStyle = palette.getPropertyValue("--chart-fill").trim();
  ctx.fill();
  drawLine();
  ctx.strokeStyle=accent;ctx.lineWidth=2.5;ctx.lineJoin="round";ctx.stroke();
  ctx.fillStyle = accent;
  for (const { x, y } of points) {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  const timestamp = value => new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  ctx.fillStyle = palette.getPropertyValue("--muted").trim();
  ctx.fillText(timestamp(samples[0].checked_at), p.l, h - 6);
  if (samples.length > 1) {
    ctx.textAlign = "right";
    ctx.fillText(timestamp(samples.at(-1).checked_at), w - p.r, h - 6);
  }
}

function selectView() {
  const titles = {dashboard:"Overview",websites:"Websites",incidents:"Incidents",status:"Status page",auth:"Sign in",account:"Account",details:"Website details"};
  const requested = location.hash.slice(1);
  const previousView = state.view;
  state.siteId = null;
  if (requested.startsWith("website/")) {
    try { state.siteId = decodeURIComponent(requested.slice("website/".length)) || null; } catch { /* Ignore malformed links. */ }
  }
  state.view = authRoutes.has(requested) && !isDemo && !state.token ? "auth"
    : state.siteId ? "details"
    : ["dashboard", "websites", "incidents", "status", "account"].includes(requested) ? requested
    : isDemo || state.token ? "dashboard" : "status";
  if (previousView === "auth" && state.view !== "auth") auth.clear();
  if (previousView === "account" && state.view !== "account") resetAccountForm();
  document.querySelectorAll(".nav-item").forEach(button => {
    const active = button.dataset.view === (state.view === "details" ? "websites" : state.view);
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  document.getElementById("page-title").textContent = titles[state.view];
  loadData();
}
document.querySelectorAll(".nav-item").forEach(button => button.addEventListener("click", () => {
  if (location.hash !== `#${button.dataset.view}`) location.hash = button.dataset.view;
}));
document.getElementById("refresh-btn").addEventListener("click",loadData);
const modal=document.getElementById("site-modal");
document.getElementById("add-site-btn").addEventListener("click",()=>{
  document.getElementById("site-error").textContent = "";
  if(isDemo)showAlert("Mock mode: configure AWS and sign in before adding real websites.");
  modal.showModal();
});
document.getElementById("close-modal").addEventListener("click",()=>modal.close());document.getElementById("cancel-modal").addEventListener("click",()=>modal.close());
document.getElementById("site-form").addEventListener("submit",async event=>{
  event.preventDefault();
  document.getElementById("site-error").textContent = "";
  if(isDemo) { showAlert("Mock mode is active. No website was changed."); modal.close(); return; }
  if (addingSite) return;
  addingSite = true;
  if (event.submitter) event.submitter.disabled = true;
  try {
    const {site, check} = await api("/api/sites", {method:"POST", body:JSON.stringify({
      name:document.getElementById("site-name").value, url:document.getElementById("site-url").value
    })});
    modal.close();
    event.target.reset();
    if (check?.checking) watchCheck(site.site_id, check.expires_at);
    if (check?.error) showAlert(check.error);
    await loadData();
  }
  catch(error){
    showAlert(error.message);
    document.getElementById("site-error").textContent = error.message;
    if (!state.token) { modal.close(); await loadData(); }
  } finally {
    addingSite = false;
    if (event.submitter) event.submitter.disabled = false;
  }
});

function checkPath(id) {
  return `/api/sites/${encodeURIComponent(id)}/check`;
}

async function watchCheck(id, expiresAt, start = false) {
  if (!id || checkingSites.has(id) || isDemo) return;
  // An older dashboard response can still show a pending check after a cooldown reply.
  if (checkCooldowns.get(id)?.until > Date.now()) return;
  if (!state.dashboard?.capabilities?.check_now) return;
  const site = state.dashboard.sites?.find(entry => entry.site_id === id);
  if (start && (!site || checkButtonState(site).disabled)) return;
  checkingSites.add(id);
  if (state.dashboard) renderWebsites(state.dashboard.sites || []);
  let refresh = !start;
  try {
    if (start) {
      const queued = await api(checkPath(id), { method: "POST" });
      expiresAt = queued.expires_at;
      refresh = true;
    }
    const deadline = Number(expiresAt) * 1000 + 5000;
    do {
      await new Promise(resolve => setTimeout(resolve, 5000));
      if (!state.token) return;
      const check = await api(checkPath(id));
      if (!check.checking) {
        if (check.error) showAlert(check.error);
        return;
      }
    } while (Date.now() < deadline);
    showAlert("The check is taking longer than expected. Refresh to see the latest status.");
  } catch (error) {
    if (error instanceof CheckCooldownError) {
      rememberCheckCooldown(id, error.retryAfter);
      showAlert(error.message);
      return;
    }
    showAlert(error.message);
  } finally {
    checkingSites.delete(id);
    if (refresh || !state.token) await loadData();
    else if (state.dashboard) renderWebsites(state.dashboard.sites || []);
  }
}

async function deleteSite(id){if(!id)return;if(!confirm("Remove this website from monitoring? Historical records are retained."))return;if(isDemo){showAlert("Mock mode: no live resource was changed.");return;}try{await api(`/api/sites/${encodeURIComponent(id)}`,{method:"DELETE"});await loadData()}catch(e){showAlert(e.message);if(!state.token)await loadData()}}
async function toggleSite(id,enabled){if(isDemo){showAlert("Mock mode: no live resource was changed.");return;}try{await api(`/api/sites/${encodeURIComponent(id)}`,{method:"PATCH",body:JSON.stringify({enabled})});await loadData()}catch(e){showAlert(e.message);if(!state.token)await loadData()}}
document.addEventListener("click", e => {
  const check = e.target.closest("[data-check]");
  if (check) { watchCheck(check.dataset.check, null, true); return; }
  const del = e.target.closest("[data-delete]");
  if (del) deleteSite(del.dataset.delete);
  const toggle = e.target.closest("[data-toggle]");
  if (toggle) toggleSite(toggle.dataset.toggle, toggle.dataset.enabled === "true");
});

function clearSession() {
  state.token = null;
  state.expiry = 0;
  state.dashboard = null;
  state.details = null;
  checkCooldowns.clear();
  clearTimeout(cooldownTimer);
  for (const key of snapshots.keys()) if (key !== "status") snapshots.delete(key);
  sessionStorage.removeItem(sessionKey);
  resetAccountForm();
  renderAccount();
}

function navigate(view) {
  const hash = `#${view}`;
  if (location.hash === hash) selectView();
  else location.hash = hash;
}

const auth = window.createCloudPulseAuth(config.cognito, {
  navigate,
  onAuthenticated(token, expiry) {
    if (!token || !Number.isFinite(expiry) || expiry <= Date.now()) {
      throw new Error("CloudPulse received an invalid sign-in session.");
    }
    sessionStorage.setItem(sessionKey, JSON.stringify({ token, expiry }));
    state.token = token;
    state.expiry = expiry;
    navigate("dashboard");
  },
});

function accountAction() {
  if (isDemo) {
    showAlert("Local demo mode does not require authentication.");
    return;
  }
  navigate(state.token ? "account" : "sign-in");
}

function accountProfile(token) {
  if (!token) return {};
  try {
    // These claims are displayed in the UI; API Gateway authorizes API requests separately.
    const encoded = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    const claim = key => typeof claims[key] === "string" ? claims[key].trim() : "";
    const subject = claim("sub");
    return {
      subject,
      username: claim("cognito:username") || subject,
      email: claim("email"),
      displayName: claim("name") || [claim("given_name"), claim("family_name")].filter(Boolean).join(" ") || claim("preferred_username"),
    };
  } catch {
    return {};
  }
}

function renderAccount() {
  const { displayName, email, username, subject } = accountProfile(state.token);
  const label = displayName || email || "Your profile";
  const initials = (displayName || email?.split("@")[0] || "").match(/[\p{L}\p{N}]+/gu) || [];
  document.getElementById("profile-avatar").textContent = initials.length
    ? initials.slice(0, 2).map(part => Array.from(part)[0]).join("").toLocaleUpperCase() : "—";
  document.getElementById("profile-title").textContent = label;
  document.getElementById("profile-email-summary").textContent = displayName && email ? email : "";
  document.getElementById("profile-name").textContent = displayName || "Not set";
  document.getElementById("profile-username").textContent = username || "Unavailable";
  const generated = username && (username === subject || /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(username));
  document.getElementById("profile-username-note").hidden = !generated;
  document.getElementById("profile-email").textContent = email || "Not set";
  const canChangePassword = Boolean(subject && (email || username));
  document.getElementById("password-settings").hidden = !canChangePassword;
  if (!canChangePassword) document.getElementById("account-password-status").textContent = "Sign in again to verify your account before changing the password.";
}

function resetAccountForm() {
  document.getElementById("account-password-form").reset();
  document.getElementById("password-settings").open = false;
  document.getElementById("account-password-error").textContent = "";
  document.getElementById("account-password-status").textContent = "";
}

document.getElementById("account-password-form").addEventListener("submit", async event => {
  event.preventDefault();
  const submit = document.getElementById("account-password-submit");
  if (submit.disabled) return;
  const token = state.token;
  const isCurrentSession = () => token && state.token === token && state.expiry > Date.now();
  const profile = accountProfile(token);
  const errorMessage = document.getElementById("account-password-error");
  const status = document.getElementById("account-password-status");
  const current = document.getElementById("account-current-password").value;
  const password = document.getElementById("account-new-password").value;
  const confirmation = document.getElementById("account-confirm-password").value;
  errorMessage.textContent = status.textContent = "";
  if (!isCurrentSession() || !profile.subject || !(profile.username || profile.email)) {
    errorMessage.textContent = "Sign in again before changing your password.";
    return;
  }
  if (password !== confirmation) {
    errorMessage.textContent = "The new passwords don’t match.";
    return;
  }
  submit.disabled = true;
  submit.textContent = "Saving…";
  document.getElementById("account-password-form").reset();
  try {
    await auth.changePassword(profile, current, password, isCurrentSession);
    if (isCurrentSession() && state.view === "account") {
      document.getElementById("password-settings").open = false;
      status.textContent = "Password changed.";
    }
  } catch (error) {
    if (isCurrentSession() && state.view === "account") errorMessage.textContent = error.message;
  } finally {
    submit.disabled = false;
    submit.textContent = "Save password";
  }
});

async function initialize() {
  const demoLabel = document.getElementById("data-mode");
  demoLabel.textContent = isDemo ? "Demo data" : "";
  demoLabel.hidden = !isDemo;
  document.getElementById("chart-mode").textContent = isDemo ? "Demo" : "Latest checks";
  if (!isDemo) {
    try {
      localStorage.removeItem("cloudpulse_id_token");
      const session = JSON.parse(sessionStorage.getItem(sessionKey) || "null");
      if (session?.token && session.expiry > Date.now()) {
        state.token = session.token;
        state.expiry = session.expiry;
      } else clearSession();
      sessionStorage.removeItem("cloudpulse_oauth");
    } catch (error) {
      clearSession();
      showAlert(error.message);
    }
  }
  selectView();
}
document.getElementById("login-btn").addEventListener("click",accountAction);
document.getElementById("sign-out-btn").addEventListener("click", () => {
  clearSession();
  navigate("status");
});
document.querySelector(".skip-link").addEventListener("click", event => {
  event.preventDefault();
  document.getElementById("main-content").focus();
});
window.addEventListener("hashchange", selectView);
function redrawChart() {
  if (state.dashboard && state.view === "dashboard" && !document.getElementById("dashboard-view").classList.contains("hidden")) {
    renderChart(state.dashboard.history || []);
  }
  if (state.details && state.view === "details" && !document.getElementById("details-view").classList.contains("hidden")) {
    renderChart(state.details.history, "detail-chart", "detail-chart-empty");
  }
}
window.addEventListener("resize", redrawChart);
window.addEventListener("cloudpulse-theme", redrawChart);
initialize();
setInterval(() => {
  if (!document.hidden && state.view === "account" && state.token && state.expiry <= Date.now()) {
    loadData({ automatic: true });
    return;
  }
  if (!document.hidden && !isDemo && !["auth", "account"].includes(state.view) && (state.view === "status" || state.token)) {
    loadData({ automatic: true });
  }
}, 60000);
