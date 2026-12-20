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
  await _recreateHuntAlarm();
});
// Also create on service worker start (in case it was cleared)
chrome.alarms.get(REFRESH_ALARM, (a) => {
  if (!a) chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINS });
});
_recreateHuntAlarm();

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === REFRESH_ALARM) { await _doNaukriRefresh("alarm"); return; }
  if (alarm.name === HUNT_ALARM)    { await _doScheduledHunt();         return; }
});

async function _recreateHuntAlarm() {
  chrome.alarms.clear(HUNT_ALARM);
  const { huntSchedule } = await chrome.storage.local.get("huntSchedule");
  if (!huntSchedule?.enabled) return;
  const mins = (huntSchedule.intervalHrs || 4) * 60;
  chrome.alarms.create(HUNT_ALARM, { periodInMinutes: mins });
}

async function _doScheduledHunt() {
  const { huntSchedule } = await chrome.storage.local.get("huntSchedule");
  if (!huntSchedule?.enabled) {
    console.log("[HuntAlarm] Schedule not enabled — skipping");
    return;
  }

  const { nfHunt } = await chrome.storage.local.get("nfHunt");
  if (nfHunt?.active) {
    console.log("[HuntAlarm] Hunt already active — skipping");
    fetch(`${SERVER}/hunt_log`, { method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ source:"extension", level:"WAIT", msg:"[HuntAlarm] Already active — skipped" }) }).catch(()=>{});
    return;
  }

  console.log("[HuntAlarm] Starting scheduled hunt");
  try {
    // Log to server
    fetch(`${SERVER}/hunt_log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "extension", level: "OK", msg: "Scheduled hunt triggered by alarm" }),
    }).catch(() => {});

    // Open (or reuse) a background Naukri tab
    const existing = await chrome.tabs.query({ url: "*://www.naukri.com/*" });
    let tab;
    if (existing.length) {
      tab = existing[0];
    } else {
      tab = await chrome.tabs.create({ url: HUNT_START_URL, active: false });
      await new Promise((res, rej) => {
        const id = tab.id;
        const listener = (tid, info) => {
          if (tid === id && info.status === "complete") {
            chrome.tabs.onUpdated.removeListener(listener);
            res();
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
        setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); rej(new Error("timeout")); }, 25000);
      });
    }

    // Ask the naukri.js content script to start the hunt
    const res = await chrome.tabs.sendMessage(tab.id, { type: "naukri_hunt_trigger" })
      .catch(async () => {
        // Content script not yet ready — wait and retry once
        await new Promise(r => setTimeout(r, 1500));
        return chrome.tabs.sendMessage(tab.id, { type: "naukri_hunt_trigger" }).catch(() => null);
      });
    if (!res?.ok) console.warn("[HuntAlarm] sendMessage failed — content script may not be loaded");
  } catch (e) {
    console.error("[HuntAlarm] Error:", e.message || e);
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
      _recreateHuntAlarm();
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
