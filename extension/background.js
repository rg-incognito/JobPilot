// JobFill service worker: talks to the local server (python src/autofill_server.py) for the content script.
const SERVER = "http://127.0.0.1:8765";

// ── Naukri resume refresh every 3 hours ───────────────────────────────
const REFRESH_ALARM  = "naukri_resume_refresh";
const REFRESH_MINS   = 180;   // 3 hours
const NAUKRI_PROFILE = "https://www.naukri.com/mnjuser/profile";

// ── Scheduled Naukri hunt ─────────────────────────────────────────────
const HUNT_ALARM     = "naukri_hunt_schedule";
const HUNT_START_URL = "https://www.naukri.com/jobs";

// Create alarm on install / SW startup (re-creates if already exists).
chrome.runtime.onInstalled.addListener(async () => {
  chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINS });
  await _recreateHuntAlarm(true);
});
// Also create on service worker start (in case it was cleared)
chrome.alarms.get(REFRESH_ALARM, (a) => {
  if (!a) chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINS });
});
_recreateHuntAlarm();

// ── Company-site applications opened by the Naukri hunt ("Apply on company site") ─────────────────
// The hunt queues those jobs and, after all the Naukri applies, opens them one at a time. This worker tracks the
// tab each one opens in: it tells content.js to auto-submit there (ctx.autosubmit) and reports the outcome back.
const EXT_KEY = "nfExtTabs";          // { [tabId]: {jobUrl,title,t0,url,host,supported,reportAt,filled,needs,consent,submitting,applied,badSince} }
const EXT_PENDING = "nfExtPending";    // { openerTabId, jobUrl, title, t }
const EXT_OPEN_WAIT_MS = 20000;        // the click must open a tab within this
const EXT_REVIEW_MS    = 180000;       // form filled but not submitted after this: leave it open for the user
const EXT_TOTAL_MS     = 300000;       // give up on this job after this
const EXT_SUBMIT_MS    = 150000;       // after auto-submit was clicked, wait this long for the confirmation page
let _extPatterns = null;
function _supportedHost(url) {
  if (!_extPatterns) {
    const m = chrome.runtime.getManifest().content_scripts.find((c) => (c.js || []).includes("content.js"));
    _extPatterns = (m ? m.matches : []).map((p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"));
  }
  return _extPatterns.some((rx) => rx.test(url));
}
async function _extAll() { return (await chrome.storage.local.get(EXT_KEY))[EXT_KEY] || {}; }
async function _extSet(all) { await chrome.storage.local.set({ [EXT_KEY]: all }); }
async function _extPatch(tabId, patch) {
  const all = await _extAll();
  if (!all[tabId]) return null;
  Object.assign(all[tabId], patch);
  await _extSet(all);
  return all[tabId];
}
async function _extIsTracked(tabId) { return tabId != null && !!(await _extAll())[tabId]; }

// Open a company-site URL in its own tab (from the extension: no pop-up blocker) and track it.
async function _extAdopt(url, openerTabId, jobUrl, title) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error("bad url");
  await chrome.storage.local.remove(EXT_PENDING);
  const tab = await chrome.tabs.create({ url: u.href, active: true, openerTabId });
  const all = await _extAll();
  all[tab.id] = { opener: openerTabId, jobUrl, title, t0: Date.now(), url: u.href, host: u.hostname };
  await _extSet(all);
  return tab.id;
}
// The click navigated the hunt tab itself to the company site: send it back to the Naukri job and open the company
// page in its own tab instead (naukri.js then resumes waiting on it; extResume marks that this is not a reload).
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url) return;
  const { nfExtClick: p } = await chrome.storage.local.get("nfExtClick");
  if (!p || p.openerTabId !== tabId || Date.now() - p.t > 60000) return;
  let u; try { u = new URL(info.url); } catch (_) { return; }
  const onNaukri = /(^|\.)naukri\.com$/i.test(u.hostname);
  // Naukri registers the apply and sends the clicking tab to its confirmation page while the company site opens
  // in a new tab: bring the hunt tab back to the job page (the hunt resumes there) and keep the pending adoption.
  const isConfirm = onNaukri && /\/myapply\//i.test(u.pathname);
  if (!/^https?:$/.test(u.protocol) || (onNaukri && !isConfirm)) return;
  const { nfHunt } = await chrome.storage.local.get("nfHunt");
  if (!nfHunt || !nfHunt.active || nfHunt.phase !== "external") return;
  await chrome.storage.local.set({ nfHunt: { ...nfHunt, extResume: nfHunt.extIdx } });
  await chrome.tabs.update(tabId, { url: p.jobUrl });
  await chrome.storage.local.remove("nfExtClick");   // one recovery per click
  _hlog("INFO", `[ext] hunt tab ${tabId} was redirected to ${u.hostname}${u.pathname.slice(0, 30)} — sent back to the job page`);
  const { [EXT_PENDING]: pend } = await chrome.storage.local.get(EXT_PENDING);
  if (!isConfirm && pend) await _extAdopt(u.href, tabId, p.jobUrl, p.title);   // a same-tab redirect to the company site itself
});

chrome.tabs.onCreated.addListener(async (tab) => {
  const { [EXT_PENDING]: p } = await chrome.storage.local.get(EXT_PENDING);
  if (!p) return;   // no company-site click in progress
  // Chrome does not always report the hunt tab as the opener (Naukri goes through a helper tab), so any tab that
  // appears within the wait window after the click is taken; only a late one is ignored.
  if (Date.now() - p.t > EXT_OPEN_WAIT_MS) {
    _hlog("WARN", `[ext] new tab ${tab.id} ignored (${Date.now() - p.t} ms after the click)`);
    return;
  }
  if (tab.openerTabId != null && tab.openerTabId !== p.openerTabId) {
    _hlog("INFO", `[ext] new tab ${tab.id} has opener ${tab.openerTabId}, not the hunt tab ${p.openerTabId} — adopting anyway`);
  }
  await chrome.storage.local.remove(EXT_PENDING);
  _hlog("INFO", `[ext] tab ${tab.id} adopted for "${(p.title || "").slice(0, 40)}"`);
  const all = await _extAll();
  all[tab.id] = { opener: p.openerTabId, jobUrl: p.jobUrl, title: p.title, t0: Date.now(), url: tab.pendingUrl || tab.url || "", host: "" };
  await _extSet(all);
});
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.url && info.status !== "complete") return;
  const all = await _extAll();
  const e = all[tabId];
  if (!e) return;
  const url = tab.url || info.url || "";
  if (url && url !== "about:blank") {
    e.url = url;
    try { e.host = new URL(url).hostname; } catch (_) { /* keep */ }
    e.supported = _supportedHost(url);
    // A company site outside the content-script list (its own careers page, JobDiva, Zoho, Darwinbox, ...): inject the
    // form filler into this hunt-opened tab only, on every page load (injected scripts do not survive navigation).
    // Such tabs are "generic": never auto-submitted (the form is a guess), left open for Rohit when filled.
    const generic = !e.supported && /^https?:/i.test(url) && !/(^|\.)naukri\.com$/i.test(e.host);
    e.generic = generic;
    e.badSince = 0;
    await _extSet(all);
    if (generic && info.status === "complete") {
      try {
        await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
        _hlog("INFO", `[ext] form filler injected into ${e.host}`);
      } catch (err) { _hlog("WARN", `[ext] could not inject into ${e.host}: ${String(err).slice(0, 80)}`); e.badSince = Date.now(); await _extSet(all); }
    }
  }
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const all = await _extAll();
  if (all[tabId] && !all[tabId].applied) { all[tabId].closed = true; await _extSet(all); }
});

// Decide where the tracked company-site application stands. Terminal: applied, unsupported, review, timeout, closed, notab.
async function _extStatus(openerTabId) {
  let all = await _extAll();
  let id = Object.keys(all).map(Number).filter((k) => all[k].opener === openerTabId).sort((a, b) => all[b].t0 - all[a].t0)[0];
  if (id == null) {
    const { [EXT_PENDING]: p } = await chrome.storage.local.get(EXT_PENDING);
    // the page asked to open a URL but no tab appeared (pop-up blocked): open it ourselves
    if (p && p.capUrl && Date.now() - p.t > 6000) {
      try { await _extAdopt(p.capUrl, p.openerTabId, p.jobUrl, p.title); } catch (_) { /* fall through */ }
      all = await _extAll();
      id = Object.keys(all).map(Number).filter((k) => all[k].opener === openerTabId).sort((a, b) => all[b].t0 - all[a].t0)[0];
    }
  }
  if (id == null) {
    const { [EXT_PENDING]: p } = await chrome.storage.local.get(EXT_PENDING);
    if (!p || Date.now() - p.t > EXT_OPEN_WAIT_MS) return { status: "notab" };
    return { status: "waiting", note: "waiting for the tab" };
  }
  const e = all[id], age = Date.now() - e.t0;
  const base = { tabId: id, host: e.host, url: e.url, filled: e.filled || 0, needs: e.needs || 0, consent: e.consent || 0, age };
  if (e.applied) return { ...base, status: "applied" };
  if (e.closed) return { ...base, status: "closed" };
  if (e.badSince && Date.now() - e.badSince > 7000) return { ...base, status: "unsupported" };
  if (e.noForm && !e.reportAt) return { ...base, status: "noform" };
  // a sign-in / sign-up wall (the filler may have typed an email into it): nothing to apply to, never create accounts
  if (age > 20000 && !e.submitting && /\/(login|log-in|signin|sign-in|sign_in|auth|register|signup|sign-up|createaccount)(\/|\?|$)/i.test((e.url || "").split("#")[0])) return { ...base, status: "noform", note: "login wall" };
  if (!e.supported && !e.generic && age > 30000) return { ...base, status: "unsupported" };
  if (e.submitting && Date.now() - e.submitting > EXT_SUBMIT_MS) return { ...base, status: "review", note: "submitted but no confirmation seen" };
  if (age > EXT_TOTAL_MS) return { ...base, status: "timeout" };
  if (e.reportAt && !e.submitting && Date.now() - e.reportAt > EXT_REVIEW_MS) return { ...base, status: "review" };
  return { ...base, status: "working" };
}

// ── Hunt watchdog: restart a hunt that hung/crashed (no log heartbeat for 10 min) ──────────────
const WATCHDOG_ALARM = "naukri_hunt_watchdog";
const WATCHDOG_STALE_MS = 10 * 60 * 1000;
const WATCHDOG_MAX_RESTARTS = 3;
chrome.alarms.get(WATCHDOG_ALARM, (a) => { if (!a) chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 5 }); });
chrome.runtime.onInstalled.addListener(() => chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 5 }));

async function _hearWatchdog() {
  const { nfHunt, nfHuntBeat, nfWatchdog } = await chrome.storage.local.get(["nfHunt", "nfHuntBeat", "nfWatchdog"]);
  if (!nfHunt?.active) return;
  const now = Date.now();
  const beat = nfHuntBeat || 0;
  if (now - beat < WATCHDOG_STALE_MS) return;
  let wd = nfWatchdog || { restarts: 0, last: 0 };
  if (beat > wd.last) wd = { restarts: 0, last: 0 };          // progress since last restart: reset the counter
  const note = (level, msg) => fetch(`${SERVER}/hunt_log`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "extension", level, msg }) }).catch(() => {});
  if (wd.restarts >= WATCHDOG_MAX_RESTARTS) {
    await chrome.storage.local.set({ nfHunt: { ...nfHunt, active: false }, nfWatchdog: { restarts: 0, last: 0 } });
    note("ERR", `[Watchdog] hunt stuck after ${WATCHDOG_MAX_RESTARTS} restarts — stopped it`);
    return;
  }
  wd = { restarts: wd.restarts + 1, last: now };
  await chrome.storage.local.set({ nfWatchdog: wd });
  note("WAIT", `[Watchdog] no progress for ${Math.round((now - beat) / 60000)} min — reloading Naukri tab (restart ${wd.restarts}/${WATCHDOG_MAX_RESTARTS})`);
  const tabs = await chrome.tabs.query({ url: "*://www.naukri.com/*" });
  if (tabs.length) await chrome.tabs.reload(tabs[0].id);
  else await chrome.tabs.create({ url: HUNT_START_URL, active: false });   // content script resumes the saved hunt on load
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === WATCHDOG_ALARM) { await _hearWatchdog(); return; }
  if (alarm.name === REFRESH_ALARM) { await _doNaukriRefresh("alarm"); return; }
  if (alarm.name === HUNT_ALARM)    { await _doScheduledHunt(); _publishSchedule(); return; }
});

// Tell the server (Live Logs page) when the next scheduled hunt is due, so it can show a countdown.
async function _publishSchedule() {
  try {
    const { huntSchedule, nfHunt } = await chrome.storage.local.get(["huntSchedule", "nfHunt"]);
    const alarm = await chrome.alarms.get(HUNT_ALARM);
    await fetch(`${SERVER}/hunt_schedule`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !!huntSchedule?.enabled,
        intervalMins: huntSchedule?.intervalMins || (huntSchedule?.intervalHrs ? huntSchedule.intervalHrs * 60 : null),
        nextRun: alarm ? alarm.scheduledTime : null, running: !!nfHunt?.active }) });
  } catch {}
}
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && (ch.nfHunt || ch.huntSchedule)) _publishSchedule();
});
_publishSchedule();

// force=true (user changed the schedule) resets the countdown. Without it (service-worker wake-ups,
// which happen every few minutes) an existing alarm with the same period is KEPT — recreating it on
// every wake restarted the countdown and the alarm never fired.
async function _recreateHuntAlarm(force) {
  const { huntSchedule } = await chrome.storage.local.get("huntSchedule");
  if (!huntSchedule?.enabled) { chrome.alarms.clear(HUNT_ALARM); return; }
  const mins = huntSchedule.intervalMins || (huntSchedule.intervalHrs || 4) * 60;   // 2 = test mode
  const cur = await chrome.alarms.get(HUNT_ALARM);
  if (!force && cur && Math.abs((cur.periodInMinutes || 0) - mins) < 0.01) { setTimeout(_publishSchedule, 300); return; }
  await chrome.alarms.clear(HUNT_ALARM);
  chrome.alarms.create(HUNT_ALARM, { periodInMinutes: mins });
  setTimeout(_publishSchedule, 300);
}

function _hlog(level, msg) {
  console.log("[HuntAlarm]", msg);
  fetch(`${SERVER}/hunt_log`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "extension", level, msg: "[HuntAlarm] " + msg }) }).catch(() => {});
}
function _tabLoaded(tabId, timeoutMs = 25000) {
  return new Promise((res) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(t); res(); };
    const listener = (tid, info) => { if (tid === tabId && info.status === "complete") done(); };
    const t = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tb) => { if (tb.status === "complete") done(); }).catch(done);
  });
}
async function _huntStarted(timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const { nfHunt } = await chrome.storage.local.get("nfHunt");
    if (nfHunt?.active) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function _doScheduledHunt() {
  const { huntSchedule } = await chrome.storage.local.get("huntSchedule");
  if (!huntSchedule?.enabled) {
    console.log("[HuntAlarm] Schedule not enabled — skipping");
    return;
  }

  const { nfHunt, nfHuntBeat } = await chrome.storage.local.get(["nfHunt", "nfHuntBeat"]);
  if (nfHunt?.active) {
    const idleMin = Math.round((Date.now() - (nfHuntBeat || 0)) / 60000);
    if (Date.now() - (nfHuntBeat || 0) < WATCHDOG_STALE_MS) {
      _hlog("WAIT", `Hunt already running (last activity ${idleMin} min ago) — skipped this tick`);
      return;
    }
    // "active" but silent for 10+ min: a stale flag from a crashed/old hunt. Clear it and start a fresh one.
    _hlog("WAIT", `Found a stale active hunt (no activity for ${idleMin} min) — resetting and starting fresh`);
    await chrome.storage.local.set({ nfHunt: { ...nfHunt, active: false } });
  }

  _hlog("OK", "Scheduled hunt triggered by alarm");
  try {
    const existing = await chrome.tabs.query({ url: "*://www.naukri.com/*" });
    let tab = existing[0];
    if (!tab) {
      tab = await chrome.tabs.create({ url: HUNT_START_URL, active: false });
      await _tabLoaded(tab.id);
      await new Promise((r) => setTimeout(r, 2000));
    }
    // Try to trigger; if the page's content script is missing/orphaned (e.g. after an extension reload), reload the tab and retry.
    for (let attempt = 1; attempt <= 3; attempt++) {
      let res = null;
      try { res = await chrome.tabs.sendMessage(tab.id, { type: "naukri_hunt_trigger" }); } catch { res = null; }
      if (res?.ok && await _huntStarted()) { _hlog("OK", "Hunt started"); return; }
      _hlog("WAIT", `Trigger attempt ${attempt}/3 did not start the hunt (content script not responding) — reloading the Naukri tab`);
      await chrome.tabs.reload(tab.id);
      await _tabLoaded(tab.id);
      await new Promise((r) => setTimeout(r, 2500));
    }
    _hlog("ERR", "Could not start the hunt after 3 attempts — is Naukri logged in / the page reachable?");
  } catch (e) {
    _hlog("ERR", "Error: " + (e.message || e));
  }
}

async function _doNaukriRefresh(trigger) {
  const logPfx = `[NaukriRefresh/${trigger}]`;
  try {
    // 1. Fetch resume b64 from local server
    const r = await fetch(`${SERVER}/resume_b64`);
    if (!r.ok) { console.warn(logPfx, "Server /resume_b64 returned", r.status); return; }
    const { b64, name } = await r.json();

    // 2. Find or open the Naukri profile tab (background, not active)
    const existing = await chrome.tabs.query({ url: "*://www.naukri.com/mnjuser/profile*" });
    let tab;
    if (existing.length) {
      tab = existing[0];
    } else {
      tab = await chrome.tabs.create({ url: NAUKRI_PROFILE, active: false });
      // Wait for the tab to fully load
      await new Promise((res, rej) => {
        const id = tab.id;
        const listener = (tid, info) => {
          if (tid === id && info.status === "complete") {
            chrome.tabs.onUpdated.removeListener(listener);
            res();
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
        setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); rej(new Error("timeout")); }, 20000);
      });
    }

    // 3. Ask naukri.js content script to inject resume into #attachCV
    const res = await chrome.tabs.sendMessage(tab.id, { type: "naukri_resume_refresh", b64, name })
      .catch(async (e) => {
        // Content script not yet ready (tab just opened) — wait a bit and retry once
        await new Promise(r => setTimeout(r, 1500));
        return chrome.tabs.sendMessage(tab.id, { type: "naukri_resume_refresh", b64, name }).catch(() => null);
      });

    if (res?.ok) {
      console.log(logPfx, "✓ Resume uploaded:", name);
      // Log to server
      fetch(`${SERVER}/hunt_log`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "extension", level: "OK", msg: `Naukri resume refreshed (${name})` }),
      }).catch(() => {});
    } else {
      console.warn(logPfx, "Upload failed:", res?.error);
    }
  } catch (e) {
    console.error(logPfx, "Error:", e.message || e);
  }
}

// Auto-inject naukri.js on every Naukri tab load.
// naukri.js has a window.__naukrifill guard so it never runs twice.
// This makes the hunt work across navigations without needing "On all sites"
// site-access permission in chrome://extensions.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== "complete") return;
  if (!tab.url || !tab.url.includes("naukri.com")) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["naukri.js"] });
  } catch (_) { /* tab may not be accessible (e.g. chrome:// pages) */ }
});

async function post(path, body) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 10000);
  try {
    const r = await fetch(SERVER + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`${path} -> HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(to); }
}

// Proxy for content scripts: page-context fetches to 127.0.0.1 can be blocked by Chrome (mixed content /
// Local Network Access), the service worker is not subject to that.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg && msg.type === "srv") {
    (async () => {
      const ac = new AbortController();
      const to = setTimeout(() => ac.abort(), 15000);
      try {
        const r = await fetch(SERVER + String(msg.path || ""), {
          method: msg.method || "GET",
          headers: msg.body !== undefined ? { "Content-Type": "application/json" } : undefined,
          body: msg.body !== undefined ? JSON.stringify(msg.body) : undefined,
          signal: ac.signal,
        });
        let data = null;
        try { data = await r.json(); } catch {}
        reply({ ok: r.ok, status: r.status, data });
      } catch (e) {
        reply({ ok: false, status: 0, error: String(e) });
      } finally { clearTimeout(to); }
    })();
    return true;
  }
  return false;
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    if (msg.type === "context") {
      const urls = [sender.tab && sender.tab.url, sender.url, msg.frameUrl].filter(Boolean);
      try {
        const ctx = await post("/context", { urls, page_text: msg.pageText || "" });
        // a company-site tab opened by the Naukri hunt: JobFill may submit it itself (content.js still waits for
        // 0 open questions, no required consent unticked, resume attached and no CAPTCHA)
        if (sender.tab && await _extIsTracked(sender.tab.id)) {
          ctx.ext = true;
          const te = (await _extAll())[sender.tab.id];
          ctx.autosubmit = !(te && te.generic);   // generic (unlisted) sites are filled but submitted by Rohit
        }
        // cache profile + rules so the extension still fills basics if the server is down
        chrome.storage.local.set({ cache: { profile: ctx.profile, rules: ctx.rules } });
        reply({ ok: true, ctx, topUrl: sender.tab && sender.tab.url });
      } catch (e) {
        const { cache } = await chrome.storage.local.get("cache");
        if (cache) reply({ ok: true, offline: true, ctx: { ...cache, app_rules: [], job: null }, topUrl: sender.tab && sender.tab.url });
        else reply({ ok: false, error: String(e) });
      }
    } else if (msg.type === "report") {
      try {
        const r = await post("/report", { ...msg.payload, url_top: sender.tab && sender.tab.url, frame_url: sender.url });
        if (sender.tab && await _extIsTracked(sender.tab.id)) {
          const rp = msg.payload.report || {};
          const all = await _extAll(), e = all[sender.tab.id];
          if (e) {
            e.filled = Math.max(e.filled || 0, (rp.filled || []).length);
            e.needs = (rp.needs || []).length;
            e.consent = (rp.consent || []).filter((c) => c.required).length
              + (rp.acked || []).filter((a) => /true|accurate|correct|truthful|certif|declare|attest|to the best of my knowledge/i.test(a.label || "")).length;
            if ((rp.filled || []).length) e.reportAt = e.reportAt || Date.now();
            await _extSet(all);
          }
        }
        if (sender.tab) {
          const n = (msg.payload.report.needs || []).length + (msg.payload.report.consent || []).length;
          chrome.action.setBadgeText({ tabId: sender.tab.id, text: n ? String(n) : "✓" });
          chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: n ? "#d97706" : "#16a34a" });
        }
        reply({ ok: true, saved: r.saved });
      } catch (e) {
        reply({ ok: false, error: String(e) });
      }
    } else if (msg.type === "learn") {
      try {
        const r = await post("/learn", { ...msg.payload, url_top: sender.tab && sender.tab.url });
        reply({ ok: true, ...r });
      } catch (e) {
        reply({ ok: false, error: String(e) });
      }
    } else if (msg.type === "ext_noform") {
      if (sender.tab) await _extPatch(sender.tab.id, { noForm: true });
      reply({ ok: true });
    } else if (msg.type === "ext_submit") {
      if (sender.tab) await _extPatch(sender.tab.id, { submitting: Date.now() });
      reply({ ok: true });
    } else if (msg.type === "ext_open") {
      // naukri.js found the company-site link: open it from here (a script click on the page is a pop-up Chrome blocks)
      try { reply({ ok: true, tabId: await _extAdopt(msg.url, sender.tab && sender.tab.id, msg.jobUrl, msg.title) }); }
      catch (e) { reply({ ok: false, error: String(e) }); }
    } else if (msg.type === "ext_cap") {
      // the page called window.open(url): remember it in case the pop-up gets blocked (see _extStatus)
      const { [EXT_PENDING]: p } = await chrome.storage.local.get(EXT_PENDING);
      if (p && sender.tab && p.openerTabId === sender.tab.id && typeof msg.url === "string") {
        await chrome.storage.local.set({ [EXT_PENDING]: { ...p, capUrl: msg.url } });
      }
      reply({ ok: true });
    } else if (msg.type === "ext_expect") {
      // naukri.js is about to click "Apply on company site": remember to adopt the tab it opens
      const rec = { openerTabId: sender.tab && sender.tab.id, jobUrl: msg.jobUrl, title: msg.title, t: Date.now() };
      await chrome.storage.local.set({ [EXT_PENDING]: rec, nfExtClick: rec });   // nfExtClick survives adoption: the redirect recovery needs it
      const all = await _extAll();   // forget old entries: finished ones, and any left by an earlier job of this hunt tab
      for (const k of Object.keys(all)) if (Date.now() - all[k].t0 > 3600000 || all[k].opener === (sender.tab && sender.tab.id)) delete all[k];
      await _extSet(all);
      reply({ ok: true });
    } else if (msg.type === "ext_status") {
      const r = await _extStatus(sender.tab && sender.tab.id);
      reply({ ok: true, ...r });
    } else if (msg.type === "ext_finish") {
      // naukri.js saw a terminal status: log it, close tabs that are done (applied / unsupported), keep review tabs open
      try {
        const st = msg.state || {};
        await post("/ext_result", { status: msg.status, host: st.host, url: st.url, title: msg.title, naukri_url: msg.jobUrl, note: msg.note || st.note || "" });
        if (st.tabId != null && ["unsupported", "applied", "noform"].includes(msg.status)) chrome.tabs.remove(st.tabId).catch(() => {});
        if (st.tabId != null) { const all = await _extAll(); delete all[st.tabId]; await _extSet(all); }
      } catch (e) { /* logging is best effort */ }
      reply({ ok: true });
    } else if (msg.type === "applied" && sender.tab && await _extIsTracked(sender.tab.id)) {
      await _extPatch(sender.tab.id, { applied: true });
      reply({ ok: true, applied: true });
      if (msg.close_tab) setTimeout(() => chrome.tabs.remove(sender.tab.id).catch(() => {}), 6000);
    } else if (msg.type === "applied") {
      try {
        const r = await post("/applied", { ...msg.payload, url_top: sender.tab && sender.tab.url });
        reply({ ok: true, ...r });
        // a tab JobFill submitted on its own is closed a few seconds after the confirmation page
        if (msg.close_tab && r.applied && sender.tab) setTimeout(() => chrome.tabs.remove(sender.tab.id).catch(() => {}), 6000);
      } catch (e) {
        reply({ ok: false, error: String(e) });
      }
    } else if (msg.type === "naukri_refresh") {
      reply({ ok: true }); // reply before the async work so popup doesn't timeout
      _doNaukriRefresh("manual");
    } else if (msg.type === "hunt_schedule_update") {
      reply({ ok: true });
      _recreateHuntAlarm(true);
    } else if (msg.type === "hunt_now") {
      reply({ ok: true });
      _doScheduledHunt();
    } else if (msg.type === "health") {
      try {
        const r = await fetch(SERVER + "/health");
        reply({ ok: r.ok });
      } catch (e) {
        reply({ ok: false });
      }
    }
  })();
  return true; // async reply
});
