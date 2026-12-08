const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const frontend = join(__dirname, "..", "frontend");
const source = readFileSync(join(frontend, "app.js"), "utf8");
const authSource = readFileSync(join(frontend, "auth.js"), "utf8");
const themeSource = readFileSync(join(frontend, "theme.js"), "utf8");
const sdkSource = readFileSync(join(frontend, "amazon-cognito-identity.min.js"), "utf8");
const html = readFileSync(join(frontend, "index.html"), "utf8");

test("all production scripts are nonempty root assets and Cognito loads before auth", () => {
  const scripts = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map(([, path]) => path);
  assert.deepEqual(scripts, ["theme.js", "config.js", "amazon-cognito-identity.min.js", "auth.js", "app.js"]);
  for (const path of scripts) assert.ok(readFileSync(join(frontend, path)).length, path);
});

function element(classes = "") {
  const classNames = new Set(classes.split(" "));
  return {
    classList: {
      add: name => classNames.add(name),
      remove: name => classNames.delete(name),
      toggle: (name, enabled) => enabled ? classNames.add(name) : classNames.delete(name),
      contains: name => classNames.has(name),
    },
    events: {},
    addEventListener(name, handler) { this.events[name] = handler; },
    querySelector: () => ({ focus() {} }),
    setAttribute() {},
    removeAttribute() {},
    replaceChildren() {},
    reset() {},
    style: { setProperty() {} },
    getContext: () => new Proxy({}, { get: () => () => {} }),
    getBoundingClientRect: () => ({ width: 640 }),
  };
}

async function start({
  mockMode = false, origin = mockMode ? "http://localhost:8080" : "https://app.example.com",
  apiUrl = "https://api.example.com", hash = "", session = {}, fetch, sdk, useBrowserSdk = false,
  now = () => Date.now(), checkButtons = [],
} = {}) {
  const ids = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) ids.set(id, element("hidden"));
  const storage = new Map(Object.entries(session));
  const documentEvents = {};
  const windowEvents = {};
  const pollTimers = [];
  const cooldownTimers = [];
  const refreshTimers = [];
  const downloads = [];
  const blobs = new Map();
  class BrowserURL extends URL {
    static createObjectURL(blob) {
      const url = `blob:test-${blobs.size}`;
      blobs.set(url, blob);
      return url;
    }
    static revokeObjectURL(url) { blobs.delete(url); }
  }
  const location = { origin, hostname: new URL(origin).hostname,
    get hash() { return hash; },
    set hash(value) { hash = value.startsWith("#") ? value : `#${value}`; windowEvents.hashchange?.(); },
  };
  const makeRequest = fetch ?? (() => assert.fail("Unexpected API request"));
  const context = vm.createContext({
    window: {
      CLOUDPULSE_CONFIG: {
        mockMode, apiUrl,
        cognito: { userPoolId: "eu-north-1_TEST", region: "eu-north-1", clientId: "test-client" },
      },
      AmazonCognitoIdentity: sdk,
      crypto: webcrypto,
      fetch: makeRequest,
      addEventListener(name, handler) { windowEvents[name] = handler; },
    },
    document: {
      getElementById: id => {
        assert.ok(ids.has(id), `Missing HTML element #${id}`);
        return ids.get(id);
      },
      querySelector: () => element(),
      querySelectorAll: selector => selector === ".view"
        ? [...ids].filter(([id]) => id.endsWith("-view")).map(([, node]) => node)
        : selector === "[data-check]" ? checkButtons : [],
      addEventListener(name, handler) { documentEvents[name] = handler; },
      createElement: tag => tag === "a" ? {
        click() { downloads.push({ name: this.download, blob: blobs.get(this.href) }); },
      } : element(),
    },
    localStorage: { removeItem() {} },
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    location,
    fetch: makeRequest,
    URL: BrowserURL, Blob, AbortController, AbortSignal, TextEncoder, TextDecoder, btoa, atob, devicePixelRatio: 1,
    Date: class extends Date { static now() { return now(); } },
    navigator: { userAgent: "Test browser" },
    getComputedStyle: () => ({ getPropertyValue: () => "#123456" }),
    setTimeout: (callback, delay) => {
      if (delay === 5000) pollTimers.push(callback);
      if (delay === 1000) cooldownTimers.push(callback);
      return 1;
    }, clearTimeout() {},
    setInterval: (callback, delay) => { refreshTimers.push({ callback, delay }); },
  });
  context.self = context.window;
  if (useBrowserSdk) vm.runInContext(sdkSource, context);
  vm.runInContext(authSource, context);
  await vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  return { ids, storage, documentEvents, pollTimers, cooldownTimers, refreshTimers, location, downloads };
}

const summary = { total: 1, up: 1, down: 0, average_response_ms: 42, uptime_percent: 100 };
const jsonResponse = (body, status = 200) => ({
  status, ok: status >= 200 && status < 300, json: async () => body,
});

test("Check Now disables repeated clicks and refreshes the dashboard after completion", async () => {
  let posts = 0;
  let completed = false;
  const dashboard = () => ({
    summary,
    capabilities: {check_now: true},
    sites: [{site_id: "site-1", name: "Example", enabled: true, status: completed ? "UP" : "UNKNOWN",
      response_ms: completed ? 137 : null}],
  });
  const browser = await start({
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 40000 }) },
    fetch: async (url, options) => {
      if (url.endsWith("/api/dashboard")) return jsonResponse(dashboard());
      assert.match(url, /\/api\/sites\/site-1\/check$/);
      assert.equal(options.headers.Authorization, "Bearer signed-token");
      if (options.method === "POST") {
        posts++;
        return jsonResponse({ checking: true, expires_at: Math.floor(Date.now() / 1000) + 60 }, 202);
      }
      completed = true;
      return jsonResponse({ checking: false });
    },
  });
  const click = { target: { closest: selector => selector === "[data-check]" ? {dataset: {check: "site-1"}} : null } };
  browser.documentEvents.click(click);
  browser.documentEvents.click(click);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(posts, 1);
  assert.match(browser.ids.get("website-table").innerHTML, /disabled>Checking/);
  browser.pollTimers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(browser.ids.get("website-table").innerHTML, /137 ms/);
  assert.match(browser.ids.get("website-table").innerHTML, /Check Now/);
});

test("accepted Check Now waits through a pending poll and refreshes Recent Checks after success", async () => {
  let posts = 0;
  let polls = 0;
  let historyReads = 0;
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();
  const browser = await start({
    now: () => now,
    hash: "#websites",
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: now + 120000 }) },
    fetch: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer signed-token");
      if (url.endsWith("/api/dashboard")) return jsonResponse({
        summary, capabilities: { check_now: true }, sites: [{
          site_id: "site-1", name: "Portal", enabled: true, status: polls >= 2 ? "UP" : "UNKNOWN",
          last_checked_at: polls >= 2 ? checkedAt : null, response_ms: polls >= 2 ? 137 : null,
        }],
      });
      if (url.includes("/api/history/site-1")) {
        historyReads++;
        return jsonResponse({ history: polls >= 2 ? [{
          checked_at: checkedAt, up: true, status: 200, response_ms: 137,
        }] : [] });
      }
      assert.match(url, /\/api\/sites\/site-1\/check$/);
      if (options.method === "POST") {
        posts++;
        return jsonResponse({ checking: true, expires_at: now / 1000 + 60 }, 202);
      }
      polls++;
      return jsonResponse({ checking: polls === 1, error: null });
    },
  });
  const check = { dataset: { check: "site-1" } };
  browser.documentEvents.click({ target: { closest: selector => selector === "[data-check]" ? check : null } });
  await new Promise(resolve => setImmediate(resolve));
  browser.location.hash = "#website/site-1";
  await new Promise(resolve => setImmediate(resolve));
  const banner = browser.ids.get("alert-banner");
  assert.match(browser.ids.get("detail-checks").innerHTML, /No checks/);
  browser.pollTimers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(banner.textContent, undefined);
  assert.equal(historyReads, 1);

  browser.pollTimers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(posts, 1);
  assert.equal(polls, 2);
  assert.equal(historyReads, 2);
  assert.match(browser.ids.get("detail-checks").innerHTML, /137 ms/);
  assert.match(browser.ids.get("detail-summary").innerHTML, /137 ms/);
  assert.ok(banner.classList.contains("hidden"));
});

test("the intentional Check Now 429 uses its retry time, suppresses clicks, and leaves refresh working", async () => {
  let now = Date.now();
  let posts = 0;
  let dashboardReads = 0;
  const button = { dataset: { check: "site-1" } };
  const browser = await start({
    now: () => now, checkButtons: [button],
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: now + 120000 }) },
    fetch: async (url, options) => {
      if (url.endsWith("/api/dashboard")) {
        dashboardReads++;
        return jsonResponse({ summary, capabilities: {check_now: true}, sites: [
          {site_id: "site-1", name: "Example", enabled: true},
          {site_id: "site-2", name: "Second site", enabled: true},
        ] });
      }
      assert.equal(options.method, "POST");
      posts++;
      return {
        ...jsonResponse({error: "This website was checked recently. Wait up to one minute and try again."}, 429),
        headers: new Headers({"Retry-After": "12"}),
      };
    },
  });
  const click = { target: { closest: selector => selector === "[data-check]" ? button : null } };
  browser.documentEvents.click(click);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(browser.ids.get("alert-banner").textContent, /You can check again shortly/);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Check in 12s");
  browser.documentEvents.click(click);
  assert.equal(posts, 1);
  browser.refreshTimers[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dashboardReads, 2);
  assert.match(browser.ids.get("website-table").innerHTML, /data-check="site-2"\s+>Check Now/);
  now += 1000;
  browser.cooldownTimers.shift()();
  assert.equal(button.textContent, "Check in 11s");
  now += 11000;
  browser.cooldownTimers.shift()();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Check Now");
});

test("a cooldown response without timing uses an approximate minute", async () => {
  const button = { dataset: { check: "site-1" } };
  const browser = await start({
    checkButtons: [button],
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 120000 }) },
    fetch: async url => url.endsWith("/api/dashboard")
      ? jsonResponse({ summary, capabilities: {check_now: true}, sites: [{site_id: "site-1", enabled: true}] })
      : jsonResponse({error: "This website was checked recently. Wait up to one minute and try again."}, 429),
  });
  browser.documentEvents.click({ target: { closest: selector => selector === "[data-check]" ? button : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Check in ~60s");
});

test("a recognized cooldown replaces a previous check failure and ignores stale pending status", async () => {
  let posts = 0;
  let polls = 0;
  let stalePending = false;
  const now = Date.now();
  const button = { dataset: { check: "site-1" } };
  const browser = await start({
    now: () => now, checkButtons: [button],
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: now + 120000 }) },
    fetch: async (url, options) => {
      if (url.endsWith("/api/dashboard")) {
        return jsonResponse({ summary, capabilities: { check_now: true }, sites: [{
          site_id: "site-1", enabled: true, check_expires_at: stalePending ? now / 1000 + 90 : null,
        }] });
      }
      if (options.method === "POST") {
        posts++;
        if (posts === 1) return jsonResponse({ checking: true, expires_at: now / 1000 + 60 }, 202);
        return jsonResponse({ error: "This website was checked recently. Wait up to one minute and try again." }, 429);
      }
      polls++;
      return jsonResponse({ checking: false, error: "Could not finish the check. Try again shortly." });
    },
  });
  const click = { target: { closest: selector => selector === "[data-check]" ? button : null } };
  browser.documentEvents.click(click);
  await new Promise(resolve => setImmediate(resolve));
  browser.pollTimers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  const banner = browser.ids.get("alert-banner");
  assert.match(banner.textContent, /Could not finish the check/);

  browser.documentEvents.click(click);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(banner.textContent, "This website was checked recently. You can check again shortly.");
  assert.equal(posts, 2);
  stalePending = true;
  browser.refreshTimers[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(banner.textContent, "This website was checked recently. You can check again shortly.");
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /Check in ~60s/);
  assert.equal(browser.pollTimers.length, 0);
  assert.equal(polls, 1);
});

test("a recent recorded check starts a cooldown without making a Check Now request", async () => {
  let now = Date.now();
  const button = { dataset: { check: "site-1" } };
  const browser = await start({
    now: () => now, checkButtons: [button],
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: now + 120000 }) },
    fetch: async url => {
      assert.match(url, /\/api\/dashboard$/);
      return jsonResponse({ summary, capabilities: {check_now: true}, sites: [
        {site_id: "site-1", enabled: true, last_checked_at: new Date(now - 45000).toISOString()},
      ] });
    },
  });
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Check in 15s");
  now += 15000;
  browser.cooldownTimers.shift()();
  assert.equal(button.disabled, false);
});

test("an unrelated Check Now 429 still shows the API error without a cooldown", async () => {
  const button = { dataset: { check: "site-1" } };
  const browser = await start({
    checkButtons: [button],
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 120000 }) },
    fetch: async url => url.endsWith("/api/dashboard")
      ? jsonResponse({ summary, capabilities: {check_now: true}, sites: [{site_id: "site-1", enabled: true}] })
      : jsonResponse({message: "Too Many Requests"}, 429),
  });
  browser.documentEvents.click({ target: { closest: selector => selector === "[data-check]" ? button : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(browser.ids.get("alert-banner").textContent, /API is temporarily busy/);
  assert.equal(button.disabled, false);
  assert.equal(browser.cooldownTimers.length, 0);
});

test("a hosted copy of the demo configuration displays a configuration error", async () => {
  const { ids } = await start({ mockMode: true, origin: "https://app.example.com", apiUrl: "" });
  assert.match(ids.get("view-message").textContent, /API URL is missing/);
  assert.ok(ids.get("status-view").classList.contains("hidden"));
  assert.equal(ids.get("website-table").innerHTML, undefined);
});

test("an insecure API URL is rejected before the administrator token can be sent", async () => {
  let requests = 0;
  const { ids } = await start({
    apiUrl: "http://api.example.com/prod",
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 40000 }) },
    fetch: async () => { requests++; },
  });
  assert.equal(requests, 0);
  assert.match(ids.get("view-message").textContent, /HTTPS API base URL/);
});

test("the deployed API stage is preserved in frontend requests", async () => {
  const apiUrl = "https://example.execute-api.eu-north-1.amazonaws.com/prod/";
  const { ids } = await start({ apiUrl, fetch: async (url) => {
    assert.equal(url, `${apiUrl}public/status`);
    return jsonResponse({ sites: [] });
  } });
  assert.equal(ids.get("public-summary").textContent, "No websites are being monitored");
});

test("signed-out status calls the public endpoint without credentials", async () => {
  const { ids } = await start({ fetch: async (url, options) => {
    assert.equal(url, "https://api.example.com/public/status");
    assert.equal(options.headers.Authorization, undefined);
    return jsonResponse({ sites: [{ name: "Real Site", status: "UP", last_checked_at: new Date().toISOString() }] });
  } });
  assert.match(ids.get("public-sites").innerHTML, /Real Site/);
  assert.equal(ids.get("public-summary").textContent, "All systems operational");
  assert.ok(ids.get("dashboard-view").classList.contains("hidden"));
});

test("API outage shows an error and keeps all demo data hidden", async () => {
  const { ids } = await start({ fetch: async () => jsonResponse({ error: "Unavailable" }, 503) });
  assert.equal(ids.get("view-message").textContent, "Unavailable");
  assert.ok(ids.get("status-view").classList.contains("hidden"));
  assert.equal(ids.get("public-sites").innerHTML, undefined);
});

test("a failed periodic refresh labels the cached public results as stale", async () => {
  let failing = false;
  const { ids, refreshTimers } = await start({ fetch: async (_, options) => {
    assert.equal(options.method, undefined);
    if (failing) throw new TypeError("Failed to fetch");
    return jsonResponse({ sites: [{ name: "Portal", status: "UP", last_checked_at: new Date().toISOString() }] });
  } });
  assert.equal(refreshTimers[0].delay, 60000);
  assert.match(ids.get("data-freshness").textContent, /Last successful update/);
  failing = true;
  refreshTimers[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(ids.get("data-freshness").textContent, /Showing saved results/);
  assert.match(ids.get("view-message").textContent, /Refresh failed.*Could not connect/);
  assert.equal(ids.get("public-summary").textContent, "Status updates unavailable");
  assert.match(ids.get("public-sites").innerHTML, /Portal/);
});

test("a backend without the Check Now capability displays the reason and makes no check request", async () => {
  const paths = [];
  const browser = await start({
    hash: "#websites",
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 40000 }) },
    fetch: async url => {
      paths.push(url);
      return jsonResponse({summary, sites: [{site_id: "site-1", name: "Portal", status: "UP"}]});
    },
  });
  assert.equal(browser.ids.get("check-availability").hidden, false);
  assert.match(browser.ids.get("manage-table").innerHTML, /disabled>Check Now/);
  assert.match(browser.ids.get("manage-table").innerHTML, /Last known: Operational/);
  assert.deepEqual(paths, ["https://api.example.com/api/dashboard"]);
});

test("Website Details uses the site's API records for the timeline, incidents, and CSV", async () => {
  const now = new Date().toISOString();
  const history = [{checked_at: now, up: false, status: 503, response_ms: 129, error: "=unsafe"}];
  const browser = await start({
    hash: "#website/site-1",
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 40000 }) },
    fetch: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer signed-token");
      if (url.endsWith("/api/dashboard")) return jsonResponse({
        summary, sites: [{site_id: "site-1", name: "Portal", uptime_percent: 94, response_ms: 129, last_checked_at: now}],
        incidents: [{site_id: "site-1", name: "Portal", open: true, started_at: now},
          {site_id: "site-2", name: "Unrelated", open: false}],
      });
      assert.equal(url, "https://api.example.com/api/history/site-1?limit=100");
      return jsonResponse({ history });
    },
  });
  assert.equal(browser.ids.get("page-title").textContent, "Portal");
  assert.match(browser.ids.get("detail-summary").innerHTML, /94\.00%/);
  assert.match(browser.ids.get("detail-timeline").innerHTML, /class="down"/);
  assert.match(browser.ids.get("detail-checks").innerHTML, /503/);
  assert.match(browser.ids.get("detail-incidents").innerHTML, /Downtime began/);
  assert.doesNotMatch(browser.ids.get("detail-incidents").innerHTML, /Unrelated/);
  browser.ids.get("export-checks").events.click();
  assert.equal(browser.downloads.length, 1);
  assert.equal(browser.downloads[0].name, "cloudpulse-checks.csv");
  const csv = await browser.downloads[0].blob.text();
  assert.equal(csv, `checked_at,result,http_status,response_ms,error\r\n"${now}","Down","503","129","'=unsafe"`);
});

test("an unauthorized refresh clears cached private results and the expired session", async () => {
  let expired = false;
  const browser = await start({
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 40000 }) },
    fetch: async () => expired ? jsonResponse({}, 401) : jsonResponse({summary}),
  });
  expired = true;
  browser.refreshTimers[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(browser.storage.has("cloudpulse_session"), false);
  assert.ok(browser.ids.get("dashboard-view").classList.contains("hidden"));
  assert.match(browser.ids.get("view-message").textContent, /session has expired/i);
});

test("demo mode labels sample data and makes no network requests", async () => {
  const { ids } = await start({ mockMode: true });
  assert.equal(ids.get("data-mode").textContent, "Demo data");
  assert.equal(ids.get("chart-mode").textContent, "Demo");
  assert.match(ids.get("website-table").innerHTML, /University Portal/);
});

test("signed-out dashboard shows the authentication state", async () => {
  const { ids } = await start({ hash: "#dashboard" });
  assert.match(ids.get("view-message").textContent, /Sign in/);
  assert.equal(ids.get("add-site-btn").hidden, true);
});

test("signed-in dashboard renders real API data and safely escapes attribute values", async () => {
  const { ids } = await start({
    session: { cloudpulse_session: JSON.stringify({ token: "signed-token", expiry: Date.now() + 40000 }) },
    fetch: async (url, options) => {
      assert.equal(url, "https://api.example.com/api/dashboard");
      assert.match(options.headers.Authorization, /signed-token$/);
      return jsonResponse({ summary, sites: [{ site_id: '" extra="', name: "Real Site", status: "UP" }] });
    },
  });
  assert.equal(ids.get("metric-total").textContent, 1);
  assert.match(ids.get("website-table").innerHTML, /data-delete="&quot; extra=&quot;"/);
  assert.equal(ids.get("login-btn").title, "Account");
});

function cognitoStub(actions) {
  return {
    AuthenticationDetails: class { constructor(details) { Object.assign(this, details); } },
    CognitoUserPool: class {
      constructor(settings) {
        assert.equal(settings.UserPoolId, "eu-north-1_TEST");
        assert.equal(settings.ClientId, "test-client");
        assert.equal(typeof settings.Storage.setItem, "function");
      }
    },
    CognitoUser: class { constructor() { Object.assign(this, actions); } },
  };
}

const fakeSession = {
  getIdToken: () => ({ getJwtToken: () => "id-token", getExpiration: () => Math.floor(Date.now() / 1000) + 3600 }),
};

function submitAuth(browser, fields) {
  for (const [id, value] of Object.entries(fields)) browser.ids.get(id).value = value;
  return browser.ids.get("auth-form").events.submit({ preventDefault() {} });
}

test("the bundled Cognito SDK starts SRP without transmitting the password", async () => {
  let requests = 0;
  const browser = await start({
    hash: "#sign-in",
    useBrowserSdk: true,
    fetch: async (url, options) => {
      requests++;
      assert.equal(url, "https://cognito-idp.eu-north-1.amazonaws.com/");
      assert.equal(options.headers["X-Amz-Target"], "AWSCognitoIdentityProviderService.InitiateAuth");
      const body = JSON.parse(options.body);
      assert.equal(body.AuthFlow, "USER_SRP_AUTH");
      assert.equal(body.AuthParameters.USERNAME, "admin@example.com");
      assert.match(body.AuthParameters.SRP_A, /^[0-9a-f]+$/i);
      assert.ok(!options.body.includes("test-password"));
      return jsonResponse({ __type: "NotAuthorizedException", message: "Sign-in failed" }, 400);
    },
  });
  await submitAuth(browser, { "auth-email": "admin@example.com", "auth-password": "test-password" });
  assert.equal(requests, 1);
  assert.match(browser.ids.get("auth-error").textContent, /Check your sign-in details/);
});

test("Cognito configuration errors show safe guidance instead of the raw provider message", async () => {
  const browser = await start({
    hash: "#sign-in",
    sdk: cognitoStub({
      authenticateUser(_, callbacks) {
        callbacks.onFailure({ code: "ResourceNotFoundException", message: "Provider-specific diagnostics" });
      },
    }),
  });
  await submitAuth(browser, { "auth-email": "admin@example.com", "auth-password": "test-password" });
  assert.match(browser.ids.get("auth-error").textContent, /user pool or app client could not be found/);
  assert.doesNotMatch(browser.ids.get("auth-error").textContent, /Provider-specific diagnostics/);
});

test("custom sign-in supplies the Cognito ID token to the existing API and sign-out clears it", async () => {
  const browser = await start({
    hash: "#sign-in",
    sdk: cognitoStub({
      authenticateUser(details, callbacks) {
        assert.equal(details.Username, "admin@example.com");
        assert.equal(details.Password, "test-password");
        callbacks.onSuccess(fakeSession);
      },
    }),
    fetch: async (url, options) => {
      if (url.endsWith("/public/status")) return jsonResponse({ sites: [] });
      assert.equal(url, "https://api.example.com/api/dashboard");
      assert.equal(options.headers.Authorization, "Bearer id-token");
      return jsonResponse({ summary });
    },
  });
  await submitAuth(browser, { "auth-email": "admin@example.com", "auth-password": "test-password" });
  assert.equal(browser.location.hash, "#dashboard");
  assert.equal(browser.ids.get("auth-password").value, "");
  assert.equal(JSON.parse(browser.storage.get("cloudpulse_session")).token, "id-token");
  browser.ids.get("login-btn").events.click();
  assert.equal(browser.location.hash, "#account");
  browser.ids.get("sign-out-btn").events.click();
  assert.equal(browser.location.hash, "#status");
  assert.equal(browser.storage.has("cloudpulse_session"), false);
});

const accountSubject = "93bdc049-c8df-4dea-a089-2251a579e6ad";
const accountSession = (claims = {}) => ({
  cloudpulse_session: JSON.stringify({
    token: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({
      sub: accountSubject, "cognito:username": accountSubject, email: "ada@example.com", name: "Ada Lovelace", ...claims,
    })).toString("base64url")}.signature`,
    expiry: Date.now() + 40000,
  }),
});

test("the account page uses Cognito claims and the Add Website action is limited to Websites", async () => {
  const browser = await start({
    session: accountSession(),
    fetch: async () => jsonResponse({ summary }),
  });
  assert.equal(browser.ids.get("add-site-btn").hidden, true);
  browser.ids.get("login-btn").events.click();
  assert.equal(browser.location.hash, "#account");
  assert.equal(browser.ids.get("profile-avatar").textContent, "AL");
  assert.equal(browser.ids.get("profile-name").textContent, "Ada Lovelace");
  assert.equal(browser.ids.get("profile-email").textContent, "ada@example.com");
  assert.equal(browser.ids.get("profile-username").textContent, accountSubject);
  assert.equal(browser.ids.get("profile-username-note").hidden, false);
  browser.location.hash = "#websites";
  assert.equal(browser.ids.get("add-site-btn").hidden, false);
});

test("account password change reauthenticates the same Cognito user", async () => {
  let changed = 0;
  const browser = await start({
    hash: "#account",
    session: accountSession({name: ""}),
    sdk: cognitoStub({
      authenticateUser(details, callbacks) {
        assert.equal(details.Username, "ada@example.com");
        assert.equal(details.Password, "prior-password");
        callbacks.onSuccess({ getIdToken: () => ({ decodePayload: () => ({sub: accountSubject}) }) });
      },
      changePassword(current, password, callback) {
        assert.equal(current, "prior-password");
        assert.equal(password, "New-password123!");
        changed++;
        callback(null);
      },
    }),
  });
  assert.equal(browser.ids.get("profile-title").textContent, "ada@example.com");
  assert.equal(browser.ids.get("profile-name").textContent, "Not set");
  browser.ids.get("account-current-password").value = "prior-password";
  browser.ids.get("account-new-password").value = "New-password123!";
  browser.ids.get("account-confirm-password").value = "New-password123!";
  await browser.ids.get("account-password-form").events.submit({ preventDefault() {} });
  assert.equal(changed, 1);
  assert.equal(browser.ids.get("account-password-status").textContent, "Password changed.");
  assert.equal(browser.storage.size, 1);
});

test("account password change rejects a reauthenticated user with a different subject", async () => {
  const browser = await start({
    hash: "#account",
    session: accountSession(),
    sdk: cognitoStub({
      authenticateUser(_, callbacks) {
        callbacks.onSuccess({ getIdToken: () => ({ decodePayload: () => ({sub: "another-account"}) }) });
      },
      changePassword() { assert.fail("Password change must be bound to the signed-in account"); },
    }),
  });
  browser.ids.get("account-current-password").value = "prior-password";
  browser.ids.get("account-new-password").value = "New-password123!";
  browser.ids.get("account-confirm-password").value = "New-password123!";
  await browser.ids.get("account-password-form").events.submit({ preventDefault() {} });
  assert.match(browser.ids.get("account-password-error").textContent, /could not be verified/);
});

test("first sign-in completes Cognito's password challenge on the same user", async () => {
  const browser = await start({
    hash: "#sign-in",
    sdk: cognitoStub({
      authenticateUser(_, callbacks) {
        this.hasChallenge = true;
        callbacks.newPasswordRequired({}, []);
      },
      completeNewPasswordChallenge(password, attributes, callbacks) {
        assert.equal(this.hasChallenge, true);
        assert.equal(password, "New-password123!");
        assert.equal(Object.keys(attributes).length, 0);
        callbacks.onSuccess(fakeSession);
      },
    }),
    fetch: async () => jsonResponse({ summary }),
  });
  await submitAuth(browser, { "auth-email": "admin@example.com", "auth-password": "temporary" });
  assert.equal(browser.location.hash, "#change-password");
  assert.equal(browser.storage.has("cloudpulse_session"), false);
  await submitAuth(browser, { "new-password": "New-password123!", "confirm-password": "wrong" });
  assert.match(browser.ids.get("auth-error").textContent, /don’t match/);
  await submitAuth(browser, { "new-password": "New-password123!", "confirm-password": "New-password123!" });
  assert.equal(browser.location.hash, "#dashboard");
});

test("password recovery accepts a verification code and returns to sign-in", async () => {
  const browser = await start({
    hash: "#forgot-password",
    sdk: cognitoStub({
      forgotPassword(callbacks) { callbacks.inputVerificationCode(); },
      confirmPassword(code, password, callbacks) {
        assert.equal(code, "123456");
        assert.equal(password, "New-password123!");
        callbacks.onSuccess();
      },
    }),
  });
  await submitAuth(browser, { "reset-email": "admin@example.com" });
  assert.equal(browser.location.hash, "#reset-password");
  await submitAuth(browser, {
    "reset-code": "123456", "new-password": "New-password123!", "confirm-password": "New-password123!",
  });
  assert.equal(browser.location.hash, "#sign-in");
  assert.match(browser.ids.get("auth-description").textContent, /Your password was reset/);
});

test("theme respects initial system preference and persists an explicit override", () => {
  const values = new Map();
  function open(prefersDark) {
    const toggle = element();
    const documentElement = { dataset: {} };
    const preference = { matches: prefersDark, addEventListener() {} };
    vm.runInNewContext(themeSource, {
      window: { matchMedia: () => preference, dispatchEvent() {} },
      document: { documentElement, getElementById: () => toggle, addEventListener: (_, ready) => ready() },
      localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
      Event: class {},
    });
    return { toggle, documentElement };
  }
  const first = open(true);
  assert.equal(first.documentElement.dataset.theme, "dark");
  first.toggle.events.click();
  assert.equal(first.documentElement.dataset.theme, "light");
  assert.equal(values.get("cloudpulse_theme"), "light");
  assert.equal(open(true).documentElement.dataset.theme, "light");
});

