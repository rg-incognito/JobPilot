const $ = (id) => document.getElementById(id);

chrome.runtime.sendMessage({ type: "health" }, (r) => {
  const ok = r && r.ok;
  $("dot").className = "dot " + (ok ? "ok" : "bad");
  $("server").textContent = ok ? "Local server running" : "Server off: run python src/autofill_server.py";
  if (ok) loadProfiles();
});

// Always show the Share All Interests button — it navigates to the EAR page if needed
$("shareall").style.display = "";

async function loadProfiles() {
  try {
    const r = await fetch("http://127.0.0.1:8765/profiles");
    if (!r.ok) return;
    const { profiles, active } = await r.json();
    const sel = $("profile-select");
    sel.innerHTML = "";
    profiles.forEach(p => {
      const opt = document.createElement("option");
      opt.value = p;
      opt.textContent = p;
      opt.selected = p === active;
      sel.appendChild(opt);
    });
    if (!profiles.length) {
      const opt = document.createElement("option");
      opt.textContent = "(no profiles)";
      sel.appendChild(opt);
    }
  } catch {}
}

$("profile-select").addEventListener("change", async (e) => {
  try {
    const r = await fetch("http://127.0.0.1:8765/switch_profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: e.target.value }),
    });
    if (r.ok) {
      const s = $("prof-saved");
      s.classList.add("show");
      setTimeout(() => s.classList.remove("show"), 1500);
      // Sync years_exp from the new profile
      try {
        const ctx = await (await fetch("http://127.0.0.1:8765/active_profile_data")).json();
        if (ctx?.years_experience != null) {
          const yrs = parseFloat(ctx.years_experience);
          if (!isNaN(yrs)) {
            chrome.storage.local.set({ years_exp: yrs });
            $("yrsexp").value = yrs;
          }
        }
      } catch {}
    }
  } catch {}
});

chrome.storage.local.get({ auto: true }, ({ auto }) => ($("auto").checked = auto));
$("auto").addEventListener("change", (e) => chrome.storage.local.set({ auto: e.target.checked }));

chrome.storage.local.get({ years_exp: 3.5 }, ({ years_exp }) => ($("yrsexp").value = years_exp));
$("yrsexp").addEventListener("change", (e) => {
  const v = parseFloat(e.target.value);
  if (isNaN(v) || v < 0) return;
  chrome.storage.local.set({ years_exp: v }, () => {
    const s = $("yrs-saved");
    s.classList.add("show");
    setTimeout(() => s.classList.remove("show"), 1500);
  });
});

async function inTab(command) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isNaukri = tab.url && tab.url.includes("naukri.com");
  if (isNaukri) {
    // Clear the guard first so a re-injection after extension reload gets a fresh context
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => { window.__naukrifill = false; },
    }).catch(() => {});
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["naukri.js"] });
    } catch (e) { /* guard */ }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (cmd) => window.postMessage({ naukrifill: cmd }, "*"),
      args: [command === "refill" ? "refill" : command],
    }).catch(() => {});
  } else {
    // inject on pages not covered by the manifest (company-hosted forms); the script guards against double-load
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] });
    } catch (e) { /* frames we cannot access */ }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: (cmd) => window.postMessage({ jobfill: cmd }, "*"),
      args: [command],
    }).catch(() => {});
  }
  window.close();
}
$("fill").addEventListener("click", () => inTab("refill"));
$("clear").addEventListener("click", () => inTab("clear"));
$("test_claude").addEventListener("click", async () => {
  const btn = $("test_claude");
  const res = $("claude_result");
  btn.textContent = "⏳ Testing…";
  btn.disabled = true;
  res.style.display = "none";
  try {
    const r = await fetch("http://127.0.0.1:8765/test_claude");
    const d = await r.json();
    res.style.display = "block";
    if (d.ok) {
      res.style.background = "#f0fdf4"; res.style.color = "#15803d";
      res.textContent = `✓ Claude OK — ${d.elapsed}s — "${d.answer}"`;
    } else {
      res.style.background = "#fef2f2"; res.style.color = "#b91c1c";
      res.textContent = `✗ Failed: ${d.error || "no answer"}`;
    }
  } catch (e) {
    res.style.display = "block";
    res.style.background = "#fef2f2"; res.style.color = "#b91c1c";
    res.textContent = "✗ Server not running";
  }
  btn.textContent = "🤖 Test Claude connection";
  btn.disabled = false;
});

$("refresh_resume").addEventListener("click", async () => {
  const btn = $("refresh_resume");
  btn.textContent = "⏳ Uploading…";
  btn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: "naukri_refresh" });
    btn.textContent = "✓ Done";
    setTimeout(() => { btn.textContent = "🔄 Refresh Naukri Resume"; btn.disabled = false; }, 2000);
  } catch {
    btn.textContent = "⚠ Failed";
    setTimeout(() => { btn.textContent = "🔄 Refresh Naukri Resume"; btn.disabled = false; }, 2000);
  }
});
$("qarev").addEventListener("click", () => {
  chrome.tabs.create({ url: "http://127.0.0.1:8765/review" });
  window.close();
});
$("logs").addEventListener("click", () => {
  chrome.tabs.create({ url: "http://127.0.0.1:8765/logs" });
  window.close();
});
$("shareall").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url?.includes("recommended-earjobs")) {
    // Already on the EAR page — trigger directly
    inTab("share_all");
  } else {
    // Navigate to the EAR page; naukri.js will auto-start when it loads
    await chrome.storage.local.set({ nf_ear_autostart: true });
    await chrome.tabs.update(tab.id, { url: "https://www.naukri.com/mnjuser/recommended-earjobs" });
    window.close();
  }
});

// Hunt button: show/hide based on current hunt state
chrome.storage.local.get("nfHunt", ({ nfHunt }) => {
  const hunting = nfHunt?.active;
  $("hunt").style.display    = hunting ? "none"  : "";
  $("stophunt").style.display = hunting ? ""     : "none";
  if (hunting) {
    const idx = (nfHunt.idx || 0) + 1;
    const tot = (nfHunt.queue || []).length;
    $("stophunt").textContent = `Stop Hunt (${idx}/${tot || '?'})`;
  }
});
$("hunt").addEventListener("click", () => inTab("hunt"));
$("stophunt").addEventListener("click", () => inTab("stop_hunt"));

// ── Scheduled hunt UI ─────────────────────────────────────────────────
chrome.storage.local.get("huntSchedule", ({ huntSchedule }) => {
  const hs = huntSchedule || { enabled: false, intervalMins: 240 };
  $("hunt-sched").checked = !!hs.enabled;
  const sel = $("hunt-sched-hrs");
  sel.value = String(hs.intervalMins || (hs.intervalHrs ? hs.intervalHrs * 60 : 240));
  if (!sel.value) sel.value = "240"; // fallback if stored value not in options
});

function _saveHuntSchedule() {
  const enabled = $("hunt-sched").checked;
  const intervalMins = parseInt($("hunt-sched-hrs").value, 10) || 240;
  chrome.storage.local.set({ huntSchedule: { enabled, intervalMins } }, () => {
    chrome.runtime.sendMessage({ type: "hunt_schedule_update" }).catch(() => {});
    const s = $("hunt-sched-saved");
    s.classList.add("show");
    setTimeout(() => s.classList.remove("show"), 1500);
  });
}
$("hunt-sched").addEventListener("change", _saveHuntSchedule);
$("hunt-sched-hrs").addEventListener("change", _saveHuntSchedule);
