// naukri.js — NaukriFill content script
// Handles Naukri.com's Easy Apply flows:
//   Mode A1: Chatbot / AI-apply  (sequential Q&A, chips + text inputs)
//   Mode A2: Quick-Apply popup   (traditional form, multiple fields at once)
// Mode B (Apply on company website) → new tab → content.js handles the ATS form there.

(() => {
  if (window.__naukrifill) return;
  window.__naukrifill = true;

  // All calls to the local server go through the background service worker (page-context fetches to
  // http://127.0.0.1 from https://naukri.com can be blocked by Chrome). Same shape as fetch(): {ok, status, json()}.
  const SRV = 'http://127.0.0.1:8765';
  function srvFetch(url, opts = {}) {
    const path = String(url).replace(SRV, '');
    let body;
    if (opts.body !== undefined) { try { body = JSON.parse(opts.body); } catch { body = opts.body; } }
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: 'srv', path, method: opts.method || 'GET', body }, (res) => {
          if (chrome.runtime.lastError || !res || res.status === 0) {
            return reject(new Error(chrome.runtime.lastError?.message || res?.error || 'server unreachable'));
          }
          resolve({ ok: res.ok, status: res.status, json: async () => res.data });
        });
      } catch (e) { reject(e); }
    });
  }

  // ── State ────────────────────────────────────────────────────────────────
  const S = {
    ctx: null, running: false, panelRoot: null, panelShadow: null,
    filled: 0, needs: 0, lastQ: '', answeredQs: new Set(),
    chatObs: null, modalEl: null, pageTimer: null, submitted: false,
    huntIdx: 0, huntTotal: 0,
    yearsExp: 3.5,  // overridden from chrome.storage on load
    pendingClaude: null, // {id, qKey, qText, type} while waiting for Claude to answer
  };

  // Safe wrappers — chrome.storage throws "Extension context invalidated" after an extension reload
  const store = {
    get:    (...a) => { try { return chrome.storage.local.get(...a);    } catch { return Promise.resolve({}); } },
    set:    (o)   => { try { return chrome.storage.local.set(o);        } catch { return Promise.resolve();   } },
    remove: (k)   => { try { return chrome.storage.local.remove(k);     } catch { return Promise.resolve();   } },
  };

  // Load user-configurable settings from storage
  store.get({ years_exp: 3.5 }).then(({ years_exp }) => { if (years_exp != null) S.yearsExp = years_exp; });

  const sleep  = ms => new Promise(r => setTimeout(r, ms));
  const norm   = s  => (s || '').replace(/[\s*✱]+/g, ' ').trim();
  const low    = s  => norm(s).toLowerCase();

  // ── Load profile from background → local server ───────────────────────
  async function loadCtx() {
    if (S.ctx) return S.ctx;
    try {
      const r = await chrome.runtime.sendMessage({
        type: 'context', frameUrl: location.href,
        pageText: (document.title + ' ' + (document.body?.innerText?.slice(0, 1500) || '')).trim(),
      });
      if (r?.ok) S.ctx = r.ctx;
    } catch (e) { console.warn('[NaukriFill] context error:', e.message); }
    return S.ctx;
  }

  function prof(key) { return S.ctx?.profile?.[key] ?? null; }

  // ── Question matcher ──────────────────────────────────────────────────
  // Returns { key, value, pickRxs? } or null
  function matchQ(text) {
    const t   = low(text);
    const p   = S.ctx?.profile || {};
    const ctc = p.current_ctc_lpa || String(p.current_ctc_inr_lpa?.fixed || 12);
    const exp = p.expected_ctc_lpa || '24';
    const nd  = p.notice_period_days || 60;
    const yr  = p.years_experience || S.yearsExp;

    // ── CTC — current (must precede generic salary check) ──
    if (/current.{0,30}(ctc|salary|package)\b|fixed.{0,10}(ctc|salary)|present.{0,20}(ctc|salary)|last\s+drawn/i.test(t)
        && !/expected|desired|hike|increment|how\s+much/i.test(t))
      return { key: 'current_ctc', value: ctc, pickRxs: [new RegExp('^\\s*' + ctc + '\\s*$'), /\b12\b/] };

    // ── CTC — expected ──
    if (/expected.{0,30}(ctc|salary|package)\b|desired.{0,20}(ctc|salary)\b|expectations?\s+(on|for).{0,15}(ctc|salary)|how\s+much.{0,20}expect/i.test(t))
      return { key: 'expected_ctc', value: exp, pickRxs: [new RegExp('^\\s*' + exp + '\\s*$'), /\b24\b/] };

    // ── Annual package / hike ──
    if (/annual\s+(package|salary|ctc)/i.test(t))
      return { key: 'annual_pkg', value: exp };
    if (/expected\s+hike|hike.{0,20}percent/i.test(t))
      return { key: 'hike', value: '50', pickRxs: [/50%|40.{0,3}60|30.{0,3}50/] };

    // ── Notice period ──
    if (/notice\s+period|how\s+soon|when\s+(can|could|would)\s+you\s+(join|start)|available\s+to\s+(join|start)|joining\s+(time|date)|earliest\s+(start|joining)/i.test(t)
        && !/start\s+date\s+(year|month)|graduat|education|degree/i.test(t)) {
      const picks = [/60\s*(days?)?$/i, /2\s*months?$/i, /1[\s-]*2\s*months?/i, /more\s+than\s+1\s*month/i];
      if (Math.round(nd / 30) === 1) picks.push(/30\s*days?|1\s*month/i);
      return { key: 'notice', value: String(nd), pickRxs: picks };
    }

    // ── Tech-specific experience: question mentions a stack AND asks for years ──
    const TECH_RX = /(java(?!script)|spring\b|spring\s*boot|python|javascript|js\b|node\.?js|sql|postgres|react\b|angular|typescript|aws|azure|kubernetes|docker|go\b(?!lang)|golang|\bapi\b|rest(ful)?\b|graphql|kafka|redis|mongodb|nosql|cloud\b|microservice|\.net\b|c\+\+|c#\b|php\b|ruby\b|scala\b|flutter|kotlin\b|swift\b)/i;
    // Build dynamic pickRxs that match a range containing yr (e.g., yr=3 → "2-4 years")
    const expPickRxs = (y) => {
      // yr can be fractional (3.3): pick the band that contains it ("3-4 years", "2 to 5 yrs", "3+", "more than 3")
      const f = Math.floor(y), c = Math.ceil(y) === y ? y + 1 : Math.ceil(y);
      const lo = Array.from({ length: f + 1 }, (_, i) => i).join('|');
      const hi = Array.from({ length: Math.max(1, 16 - c) }, (_, i) => c + i).join('|');
      return [
      new RegExp('\\b(?:' + lo + ')\\s*(?:-|–|—|to)\\s*(?:' + hi + ')\\b', 'i'),
      new RegExp('(?:more\\s+than|above|over|>)\\s*' + f + '\\b|\\b' + f + '\\s*\\+', 'i'),
      new RegExp('^\\s*' + y + '\\s*(years?|yrs?)?\\s*$', 'i'),
      new RegExp((y - 1) + '[\\s\\-–−to]+' + y + '\\b', 'i'),       // 2-3, 2 to 3
      new RegExp(y + '[\\s\\-–−to]+' + (y + 2) + '\\b', 'i'),        // 3-5
      new RegExp((y - 1) + '[\\s\\-–−to]+' + (y + 1) + '\\b', 'i'),  // 2-4
      new RegExp((y - 2) + '[\\s\\-–−to]+' + y + '\\b', 'i'),        // 1-3
      new RegExp(y + '\\+', 'i'),                                     // 3+
      /2\+/i,
      ];
    };
    // Optional per-profile allowlist (profile.tech_exp_rx): only claim `yr` years for stacks the profile really has;
    // anything else goes to Claude (which sees the real profile) or manual input instead of a blanket number.
    let techOk = TECH_RX.test(t);
    if (p.tech_exp_rx) { try { techOk = new RegExp(p.tech_exp_rx, 'i').test(t); } catch {} }
    if (techOk && /how\s+many\s+years?|years?.{0,30}exp|exp.{0,30}years?|\bin\s+years?\b|years?\s+of\s+exp|\bno\.?\s+of\s+years?\b/i.test(t))
      return { key: 'tech_exp', value: String(yr), yr, pickRxs: expPickRxs(yr) };

    // ── Total experience (not tech-specific) ──
    if (/total.{0,20}(work\s+|professional\s+)?experience|years?.{0,10}of.{0,10}experience|how\s+many\s+years|experience\s+in\s+years/i.test(t)
        && !/\bin\s+(?!years?\b)[a-z][a-z_.+#\-0-9]{1,25}/i.test(t))
      return { key: 'experience', value: String(yr), yr, pickRxs: expPickRxs(yr) };

    // ── Telephonic / phone interview timing ──
    if (/telephonic|comfortable.{0,30}(time|slot|call)|preferred.{0,20}(time|slot).{0,15}(call|interview|connect)|phone.{0,20}(call|interview)/i.test(t))
      return { key: 'phone_timing', value: 'I am available between 10 AM and 6 PM IST on weekdays.' };

    // ── Preferred location (asked separately from current location) ──
    if (/preferred.{0,20}(location|city|place)|looking.{0,25}(location|city|work\s+in)|location\s+prefer/i.test(t)
        && !/mode|remote|office|wfh|wfo/i.test(t)) {
      const city = p.city || 'Pune';
      return { key: 'pref_location', value: city, pickRxs: [new RegExp(city, 'i'), /anywhere/i, /open/i] };
    }

    // ── Current location / city ──
    if (/(current|present).{0,20}(city|location)|where.{0,20}(based|located|living)|residing\s+in/i.test(t)) {
      const city = p.city || 'Pune';
      return { key: 'city', value: city, pickRxs: [new RegExp(city, 'i'), /maharashtra/i, /india/i] };
    }

    // ── Preferred work mode (open-ended choice) ──
    if (/preferred.{0,20}(work\s+)?(mode|type)|remote\s+or\s+on.?site/i.test(t))
      return { key: 'work_mode', value: 'Hybrid', pickRxs: [/hybrid/i, /both/i, /office/i, /on.?site/i] };

    // ── Are you open/willing to work from office? (yes/no) ──
    if (/open.{0,30}work\s+(from\s+)?office|work\s+from\s+(home|office)|wfh|wfo\b/i.test(t))
      return { key: 'wfo', value: 'Yes', pickRxs: [/^yes/i, /office/i, /hybrid/i, /both/i] };

    // ── Willing to relocate ──
    if (/willing.{0,20}relocat|ready.{0,20}relocat|open.{0,20}relocat/i.test(t))
      return { key: 'relocate', value: 'Yes', pickRxs: [/^yes/i] };

    // ── Currently employed ──
    if (/(currently|presently).{0,20}(employed|working)|are\s+you\s+(currently\s+)?working/i.test(t))
      return { key: 'employed', value: 'Yes', pickRxs: [/^yes/i, /employed/i, /working/i] };

    // ── Current company ──
    if (/current\s+(company|employer|organization)|where.{0,20}(currently\s+work|working\s+now)/i.test(t))
      return { key: 'company', value: p.current_employer || 'Sincro, a DealerOn company' };

    // ── Current title / designation ──
    if (/current\s+(designation|role|position|title)|present\s+(designation|role|position)/i.test(t))
      return { key: 'title', value: p.current_title || 'Software Engineer' };

    // ── Graduation year ──
    if (/graduat.{0,20}(year|date)|year\s+of\s+(graduation|passing|completion)/i.test(t)) {
      const gradYear = String(p.education?.end_year || 2023);
      return { key: 'grad_year', value: gradYear, pickRxs: [new RegExp(gradYear)] };
    }

    // ── Education / degree level ──
    if (/highest.{0,20}(education|qualification|degree)|degree\s+level/i.test(t)) {
      const deg = p.education?.degree_level || "Bachelor's";
      const isMasters = /master/i.test(deg);
      return { key: 'degree', value: deg, pickRxs: isMasters
        ? [/master/i, /m\.?c\.?a\b/i, /m\.?tech\b/i, /postgrad/i]
        : [/bachelor/i, /b\.?tech/i, /b\.?e\b/i, /undergrad/i] };
    }

    // ── Gender (Indian forms) ──
    if (/^gender\b|your\s+gender|gender\s*:/i.test(t)) {
      const gen = p.gender || 'Male';
      const pickRxs = /female|woman/i.test(gen)
        ? [/^female\b/i, /\bfemale\b/i, /\bwoman\b/i]
        : [/^male\b/i, /\bmale\b(?!.*fe)/i];
      return { key: 'gender', value: gen, pickRxs };
    }

    // ── Serving notice currently ──
    if (/currently.{0,20}serving.{0,20}notice|serving.{0,20}notice.{0,20}period/i.test(t))
      return { key: 'serving_notice', value: 'No', pickRxs: [/^no/i, /not\s+serving/i] };

    // ── Immediate joiner ──
    if (/immediate.{0,20}join|join.{0,20}immediately|start.{0,20}immediately/i.test(t))
      return { key: 'immediate', value: 'No', pickRxs: [/^no/i] };

    // ── Work permit / authorization (India context) ──
    if (/(work|employment).{0,20}(permit|authorization|visa|eligib)/i.test(t))
      return { key: 'work_perm', value: 'Indian Citizen', pickRxs: [/indian\s*citizen/i, /^yes/i] };

    // ── Last working date ──
    if (/last\s+working\s+(day|date)|mention\s+your\s+last\s+working/i.test(t)) {
      const daysFromNow = nd || 60;
      const d = new Date(); d.setDate(d.getDate() + daysFromNow);
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return { key: 'last_working_day', value: `${dd}-${mm}-${yyyy}` };
    }

    // ── Product-based organisation ──
    if (/product.{0,20}(based|company|organisation|organization|firm|org)/i.test(t))
      return { key: 'product_based', value: 'Yes', pickRxs: [/^yes/i, /product/i] };

    // ── Provident Fund ──
    if (/\bpf\b.*career|\bpf\b.*entire|provident\s+fund|pf\s+for\s+(your|entire|whole)/i.test(t))
      return { key: 'pf', value: 'Yes', pickRxs: [/^yes/i] };

    // ── Interview availability ──
    if (/available.{0,30}interview|interview.{0,30}available|f2f|face.{0,10}face/i.test(t))
      return { key: 'interview', value: 'Yes', pickRxs: [/^yes/i] };

    // ── Skill-specific experience for ANY technology (fallback for unknown techs) ──
    if (/how\s+many\s+years?.{0,25}(experience|exp).{0,30}in\s+\w|experience.{0,15}in\s+\w.{0,30}\?/i.test(t))
      return { key: 'skill_exp', value: String(yr), yr, pickRxs: expPickRxs(yr) };

    // ── Data experience / Excel (data-profile answers only) ──
    if (/experience.{0,40}(data\b|excel)|data.{0,20}experience|advance.{0,10}excel|\bexcel\b.{0,20}(skill|exp|proficien)/i.test(t)
        && /data|analyst|varicent/i.test(p.current_title || '')) {
      const ans = `Yes, I have ${yr} years of experience working with data in Varicent (ICM/SPM) at ${p.current_employer || 'my current company'}, `
        + `including data modelling, formula writing, and report building. I am proficient in Advanced Excel — pivot tables, VLOOKUP/XLOOKUP, and data validation.`;
      return { key: 'data_exp', value: ans };
    }

    // ── Cover note ──
    if (/cover.{0,10}(note|letter)|why.{0,20}(apply|interested|this\s+role)|tell\s+us.{0,20}(yourself|about\s+you)/i.test(t)) {
      const isData = /data|analyst|varicent/i.test(p.current_title || '');
      const note = isData
        ? `I am a ${p.current_title} with ${yr} years of experience in Varicent/ICM, data modelling, SQL, and Advanced Excel. `
          + `I am excited about this opportunity and believe my analytical skills align well with the role.`
        : `I am a Software Engineer with ${yr} years of experience in Java, Spring Boot, Python, and AI/LLM development. `
          + `I am excited about this opportunity and believe my backend engineering skills and experience building production systems align well with the role.`;
      return { key: 'cover', value: note };
    }

    // ── Reason for change / leaving ──
    if (/reason.{0,20}(change|leaving|switch|looking)|why.{0,20}(looking|leaving|change|switch)/i.test(t)) {
      return { key: 'reason', value: p.reason_looking_now_script
        || 'I want to work on AI-powered products and grow in a more product-driven international engineering environment.' };
    }

    return null;
  }

  // ── Full mouse-event simulation (Naukri React handlers need mousedown + mouseup + click) ──
  function simulateClick(el) {
    if (!el) return;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const ev = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
    el.dispatchEvent(new MouseEvent('mouseover',  { ...ev, bubbles: true }));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...ev, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousedown',  ev));
    el.dispatchEvent(new MouseEvent('mouseup',    ev));
    el.dispatchEvent(new MouseEvent('click',      ev));
  }

  // ── React-compatible input setter ──────────────────────────────────────
  function setVal(el, val) {
    if (el.contentEditable === 'true') {
      el.focus();
      // Clear existing content first, then insert — execCommand is most React-compatible
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      let ok = false;
      try { ok = document.execCommand('insertText', false, val); } catch {}
      if (!ok || !el.textContent.trim()) {
        // execCommand blocked (non-user-initiated context) — set directly + fire events
        el.textContent = val;
        el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: val, bubbles: true, cancelable: true }));
        el.dispatchEvent(new InputEvent('input',       { inputType: 'insertText', data: val, bubbles: true, composed: true }));
      }
      return;
    }
    const proto  = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, val); else el.value = val;
    el.dispatchEvent(new Event('input',  { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  // ── Fill <select> ───────────────────────────────────────────────────────
  function fillSel(sel, match) {
    const opts = [...sel.options];
    for (const rx of (match.pickRxs || [])) {
      const i = opts.findIndex(o => rx.test(norm(o.text)));
      if (i > 0) { sel.value = opts[i].value; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; }
    }
    const vl = low(match.value);
    const i = opts.findIndex(o => low(o.text).startsWith(vl) || low(o.text).includes(vl));
    if (i > 0) { sel.value = opts[i].value; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; }
    return false;
  }

  // ── Outline marker ───────────────────────────────────────────────────────
  function mark(el, s) {
    const c = { filled: '#16a34a', needs: '#d97706', kept: '#16a34a', skip: '#94a3b8' }[s];
    if (c) {
      el.style.setProperty('outline',        `2px solid ${c}`, 'important');
      el.style.setProperty('outline-offset', '2px',            'important');
    }
  }

  // ── Panel (Shadow DOM) ──────────────────────────────────────────────────
  function initPanel() {
    if (S.panelRoot) return;
    S.panelRoot = document.createElement('div');
    S.panelRoot.id = '__naukrifill_host';
    S.panelRoot.style.cssText =
      'all:initial;position:fixed;right:14px;bottom:80px;z-index:2147483647;pointer-events:auto;user-select:none';
    S.panelShadow = S.panelRoot.attachShadow({ mode: 'closed' });
    S.panelShadow.innerHTML = `
<style>
  .w{font:12px/1.4 system-ui,sans-serif;background:#1e293b;color:#e2e8f0;border:1px solid #334155;
     border-radius:10px;box-shadow:0 6px 28px rgba(0,0,0,.55);width:310px;overflow:hidden}
  .h{padding:8px 12px;background:#0f172a;cursor:grab;display:flex;justify-content:space-between;align-items:center}
  .h:active{cursor:grabbing}
  .ht{font-size:12px;font-weight:700;color:#f1f5f9}
  .hs{font-size:9px;color:#475569;margin-top:1px}
  .bd{padding:8px 12px 4px}
  .stats{display:flex;gap:16px;margin-bottom:4px}
  .n{font-size:18px;font-weight:700;line-height:1}
  .l{font-size:9px;color:#64748b;margin-top:1px}
  .gn{color:#22c55e}.am{color:#f59e0b}
  .msg{font-size:11px;color:#94a3b8;padding:4px 0 2px;word-break:break-word;min-height:14px}
  .con{border-top:1px solid #334155;max-height:120px;overflow-y:auto;padding:4px 10px 6px;scroll-behavior:smooth}
  .lg{font:10px/1.5 'Consolas','Courier New',monospace;white-space:pre-wrap;word-break:break-all;padding:0}
  .OK{color:#22c55e}.Q{color:#38bdf8}.ERR{color:#f87171}.WAIT{color:#fb923c}.INFO{color:#64748b}
  .btn{font:11px system-ui;border:0;border-radius:5px;padding:3px 8px;cursor:pointer;background:#1d4ed8;color:#fff;pointer-events:auto}
  .sec{background:#1e3a5f}
  .min .bd,.min .con{display:none}
</style>
<div class="w" id="pnl">
  <div class="h" id="dh">
    <div><div class="ht">NaukriFill</div><div class="hs">drag to move</div></div>
    <div style="display:flex;gap:5px">
      <button class="btn" id="rfill" title="Refill">↺</button>
      <button class="btn sec" id="qarev" title="Review Q&amp;A cache">📋</button>
      <button class="btn sec" id="logsBtn" title="Live logs">📜</button>
      <button class="btn sec" id="tog">–</button>
    </div>
  </div>
  <div class="bd">
    <div class="stats">
      <div><div class="n gn" id="cf">0</div><div class="l">filled</div></div>
      <div><div class="n am" id="cn">0</div><div class="l">need you</div></div>
    </div>
    <div class="msg" id="sm">Ready</div>
  </div>
  <div class="con" id="con"></div>
</div>`;

    S._sm  = S.panelShadow.getElementById('sm');
    S._cf  = S.panelShadow.getElementById('cf');
    S._cn  = S.panelShadow.getElementById('cn');
    S._con = S.panelShadow.getElementById('con');
    S._pnl = S.panelShadow.getElementById('pnl');

    S.panelShadow.getElementById('rfill').onclick = () => detectAndFill(true);
    S.panelShadow.getElementById('qarev').onclick   = () => window.open('http://127.0.0.1:8765/review', '_blank');
    S.panelShadow.getElementById('logsBtn').onclick = () => window.open('http://127.0.0.1:8765/logs', '_blank');
    S.panelShadow.getElementById('tog').onclick   = () => {
      S._pnl.classList.toggle('min');
      S.panelShadow.getElementById('tog').textContent = S._pnl.classList.contains('min') ? '+' : '–';
    };

    // Draggable header
    const dh = S.panelShadow.getElementById('dh');
    let drag = false, ox = 0, oy = 0;
    dh.addEventListener('mousedown', e => {
      drag = true;
      const r = S.panelRoot.getBoundingClientRect();
      ox = e.clientX - r.left; oy = e.clientY - r.top;
      e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!drag) return;
      S.panelRoot.style.left   = Math.max(0, Math.min(e.clientX - ox, innerWidth  - 320)) + 'px';
      S.panelRoot.style.top    = Math.max(0, Math.min(e.clientY - oy, innerHeight - 60))  + 'px';
      S.panelRoot.style.right  = 'auto';
      S.panelRoot.style.bottom = 'auto';
    });
    document.addEventListener('mouseup', () => {
      if (drag) {
        try { localStorage.setItem('nf_panel_pos', JSON.stringify({ left: S.panelRoot.style.left, top: S.panelRoot.style.top })); } catch {}
      }
      drag = false;
    });

    (document.body || document.documentElement).appendChild(S.panelRoot);
    // Restore last dragged position
    try {
      const saved = JSON.parse(localStorage.getItem('nf_panel_pos') || 'null');
      if (saved?.left && saved?.top) {
        S.panelRoot.style.left   = saved.left;
        S.panelRoot.style.top    = saved.top;
        S.panelRoot.style.right  = 'auto';
        S.panelRoot.style.bottom = 'auto';
      }
    } catch {}
  }

  function renderPanel(msg) {
    if (!S._sm) return;
    S._sm.textContent = msg || '';
    if (S._cf) S._cf.textContent = S.filled;
    if (S._cn) S._cn.textContent = S.needs;
  }

  function appendPanelLog(level, msg) {
    if (!S._con) return;
    const ts = new Date().toLocaleTimeString('en', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const d  = document.createElement('div');
    d.className = `lg ${level}`;
    d.textContent = `${ts} ${msg}`;
    d.title = msg;
    S._con.appendChild(d);
    while (S._con.children.length > 50) S._con.firstChild.remove();
    S._con.scrollTop = S._con.scrollHeight;
  }

  const status = msg => { if (S._sm) renderPanel(msg); };

  // ── QUICK-APPLY FORM handler ────────────────────────────────────────────
  function getLabel(el) {
    if (el.placeholder) return norm(el.placeholder);
    const al = el.getAttribute('aria-label');
    if (al) return norm(al);
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) return norm(lbl.textContent);
      } catch {}
    }
    let p = el.parentElement;
    for (let i = 0; p && i < 5; i++, p = p.parentElement) {
      const lbl = p.querySelector('label');
      if (lbl && !lbl.contains(el)) return norm(lbl.textContent);
      for (const ch of p.children) {
        if (ch !== el && !ch.contains(el) && ch.children.length === 0) {
          const t = norm(ch.textContent);
          if (t.length > 2 && t.length < 100) return t;
        }
      }
    }
    return norm(el.name || el.id || '');
  }

  async function fillQuickForm(modal) {
    const els = modal.querySelectorAll(
      'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([disabled]),' +
      'select:not([disabled]),' +
      'textarea:not([disabled])'
    );
    let filled = 0, needs = 0;
    for (const el of els) {
      if (!el.offsetParent) continue;
      const label = getLabel(el);
      if (!label) continue;
      if (el.tagName !== 'SELECT' && el.value && !el.dataset.nfF) { mark(el, 'kept'); continue; }
      const m = matchQ(label);
      if (!m) { mark(el, 'needs'); needs++; continue; }
      let ok = false;
      if (el.tagName === 'SELECT') {
        ok = fillSel(el, m);
      } else {
        const isNum = el.type === 'number' || el.inputMode === 'numeric' || el.inputMode === 'decimal';
        const v = isNum ? m.value.replace(/[^\d.]/g, '') : m.value;
        if (v) { setVal(el, v); el.dataset.nfF = '1'; ok = true; }
      }
      mark(el, ok ? 'filled' : 'needs');
      if (ok) filled++; else needs++;
    }
    S.filled = filled; S.needs = needs;
    return { filled, needs };
  }

  // ── CHATBOT handler ─────────────────────────────────────────────────────
  // The chatbot signals it is waiting by showing a visible, enabled input or option chips.

  function findChatInput(modal) {
    // Naukri uses a contenteditable div, not an <input> — check it first
    const ce = modal.querySelector('[contenteditable="true"]');
    if (ce) {
      const wrap = ce.closest('[class*="SendMessage"],[class*="sendMessage"],[class*="InputBox"],[class*="inputBox"]');
      if (!wrap || !wrap.classList.contains('d-none')) return ce;
    }
    return modal.querySelector(
      'input.chatbot_Input,input[class*="chatInput"],input[class*="chat-input"],' +
      'input[class*="chatbot-input"],input[class*="chatbot_input"],' +
      'input[placeholder*="type" i],input[placeholder*="message" i],input[placeholder*="enter" i],' +
      'textarea[class*="chat"],textarea[class*="chatbot"],' +
      'input[type=number]:not([disabled]):not([readonly]),' +
      'input[type=text]:not([disabled]):not([readonly])'
    );
  }

  function findSendBtn(modal) {
    // Naukri's send button is a div.sendMsg inside a div.send wrapper.
    // MUST use exact class .sendMsg — [class*="sendMsg"] also matches sendMsgbtn_container (the outer
    // wrapper div) which comes first in the DOM, so clicking it does nothing.
    const sendDiv = modal.querySelector('.sendMsg');
    if (sendDiv && isVis(sendDiv) && !sendDiv.closest('.disabled,.send.disabled')) return sendDiv;
    // Also check .send:not(.disabled) wrapper's child
    const sendWrap = modal.querySelector('.send:not(.disabled)');
    const msgInWrap = sendWrap?.querySelector('.sendMsg');
    if (msgInWrap && isVis(msgInWrap)) return msgInWrap;

    const all = [...modal.querySelectorAll('button,[role=button]')].filter(b => b.offsetParent);
    for (const b of all) {
      const s = ((b.className || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.title || '') + ' ' + b.textContent).toLowerCase();
      if (/\bsend\b|\bsubmit\b|\bnext\b|\bproceed\b|\bcontinue\b|\bgo\b|\bsave\b/.test(s)) return b;
    }
    const area = modal.querySelector('[class*="input"],[class*="bottom"],[class*="footer"],[class*="send"]');
    if (area) {
      const btns = [...area.querySelectorAll('button,[role=button]')].filter(b => b.offsetParent);
      if (btns.length) return btns[btns.length - 1];
    }
    const icon = [...modal.querySelectorAll('button')].filter(b => b.offsetParent && b.querySelector('svg'));
    if (icon.length) return icon[icon.length - 1];
    return null;
  }

  function findChips(modal) {
    // Naukri-specific selectors first — most reliable
    // label.ssrc__label = radio-style Yes/No, city, experience range (needs Save after click)
    // label.mcc__label  = multi-checkbox location (needs Save after click)
    // div.chatbot_Chip  = action chips like "I'll do it later" (direct submit, no Save)
    const naukriChips = [...modal.querySelectorAll(
      'label.ssrc__label, label.mcc__label, div.chatbot_Chip, [class*="chipItem"]'
    )].filter(el => {
      if (!isVis(el)) return false;
      const t = (el.textContent || '').trim();
      return t.length > 0 && t.length < 100;
    });
    if (naukriChips.length) return naukriChips;

    const byClass = [...modal.querySelectorAll(
      '[class*="chip"],[class*="Chip"],[class*="option-btn"],[class*="optionBtn"],' +
      '[class*="quick-reply"],[class*="quickReply"],[class*="quick_reply"],' +
      '[class*="choice-btn"],[class*="choiceBtn"],[class*="chatbot-option"],' +
      '[class*="ssrc-quick"],[class*="reply-btn"],[class*="replyBtn"]'
    )].filter(el => {
      if (!el.offsetParent) return false;
      const t = norm(el.textContent).trim();
      return t.length > 0 && t.length < 60;
    });
    if (byClass.length) return byClass;

    // Fallback: cursor:pointer leaf elements with short text
    const ACTION_WORD_RX = /^(save|submit|cancel|back|apply(\s+now)?|close|done|finish|confirm|update|send|edit|clear)$/i;
    return [...modal.querySelectorAll('span,a,li,div,p,label')]
      .filter(el => {
        if (!isVis(el)) return false;
        const t = (el.textContent || '').trim();
        if (!t || t.length > 60) return false;
        if (ACTION_WORD_RX.test(t)) return false;
        if (el.children.length > 1) return false;
        return window.getComputedStyle(el).cursor === 'pointer';
      });
  }

  // After clicking a chip, check if a Save button became enabled (ssrc/mcc radio-style).
  // chatbot_Chip divs self-submit; ssrc/mcc labels require a Save click.
  async function clickChipAndSave(modal, chip) {
    // Find associated radio/checkbox — may be a child OR a sibling via `for` attribute
    const hiddenInp = chip.querySelector('input[type="radio"],input[type="checkbox"]')
                   || document.getElementById(chip.getAttribute('for') || '__none__');
    if (hiddenInp) {
      // Use native property setter so React's internal tracking sees the change
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked').set;
        setter.call(hiddenInp, true);
      } catch { hiddenInp.checked = true; }
      hiddenInp.dispatchEvent(new Event('input',  { bubbles: true }));
      hiddenInp.dispatchEvent(new Event('change', { bubbles: true }));
    }
    // LABEL elements: .click() triggers native browser activation behaviour
    //  → browser also activates the associated input (which simulateClick does NOT do)
    // DIV / SPAN chips (div.chatbot_Chip): use full mouse-event sequence instead
    if (chip.tagName === 'LABEL') {
      chip.click();
    } else {
      simulateClick(chip);
    }
    await sleep(600);
    const save = findSendBtn(modal);
    if (save) {
      await sleep(100);
      simulateClick(save);
      await sleep(300);
    }
  }

  // CSS selector for all chip/option container elements — used to exclude their text
  const CHIP_SEL = 'label.ssrc__label,label.mcc__label,div.chatbot_Chip,[class*="chipItem"],button,[role=button]';

  function getLastBotMessage(modal) {
    // isVis handles position:fixed containers correctly (offsetParent is null for fixed elements)
    const sels = [
      // Naukri-specific chatbot message classes (most reliable)
      '[class*="chatbot_message"],[class*="chatbot_Message"],[class*="chatbotMessage"]',
      '[class*="receivedMessage"],[class*="received_message"],[class*="receiveMessage"]',
      '[class*="botMessage"],[class*="bot_message"],[class*="BotMessage"]',
      // Generic patterns
      '[class*="receive"],[class*="Receive"]',
      '[class*="bot-msg"],[class*="botMsg"],[class*="bot_msg"]',
      '[class*="ai-msg"],[class*="system-msg"],[class*="ssrc-receive"]',
      '[class*="incoming"],[class*="left-msg"]',
    ];
    for (const sel of sels) {
      const els = [...modal.querySelectorAll(sel)].filter(isVis);
      if (!els.length) continue;
      const last = els[els.length - 1];
      // Exclude leaves that live inside chip/button elements (mcc__label, ssrc__label, etc.)
      // so that when a bot-message element contains both question text AND chip options,
      // we return the question text rather than the last chip label.
      const leaves = [...last.querySelectorAll('*')].filter(el =>
        !el.children.length &&
        el.textContent.trim() &&
        !el.closest(CHIP_SEL)
      );
      const txt = leaves.length ? norm(leaves[leaves.length - 1].textContent) : norm(last.textContent);
      if (txt.length > 5) return txt;
    }
    // Fallback: scan ALL leaf text nodes in the modal, bottom-up, skipping chip/button text
    const chipTexts = new Set([...modal.querySelectorAll(CHIP_SEL)].map(el => el.textContent.trim()));
    const all = [...modal.querySelectorAll('span,p,div,label,h1,h2,h3,h4,h5')].filter(el =>
      isVis(el) && !el.children.length && el.textContent.trim().length > 8
    );
    for (let i = all.length - 1; i >= 0; i--) {
      const t = norm(all[i].textContent);
      if (t.length > 8 && t.length < 400 && !chipTexts.has(all[i].textContent.trim()) &&
          !all[i].closest(CHIP_SEL))
        return t;
    }
    return '';
  }

  // Pick the chip whose label is a numeric range that yr falls inside.
  // Handles: "2-4 years", "3 to 5", ">10 years", "<2 years", "3+ years".
  function pickBestRangeChip(chips, yr) {
    for (const chip of chips) {
      const t = (chip.textContent || '').trim();
      const range = t.match(/(\d+(?:\.\d+)?)\s*[\-–−to]+\s*(\d+(?:\.\d+)?)/);
      if (range) {
        const lo = parseFloat(range[1]), hi = parseFloat(range[2]);
        if (yr >= lo && yr <= hi) return chip;
        continue;
      }
      const lt = t.match(/^[<≤]\s*(\d+(?:\.\d+)?)/);
      if (lt && yr < parseFloat(lt[1])) return chip;
      const gt = t.match(/[>≥]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\+\s*$/);
      if (gt) { const v = parseFloat(gt[1] || gt[2]); if (yr >= v) return chip; }
    }
    return null;
  }

  // Helper: is el in the DOM and not display:none / visibility:hidden?
  function inDom(el) {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  }

  async function fillChatbotStep(modal) {
    if (S.submitted) return;   // already done — don't click buttons on the success screen
    if (S.running) return;
    S.running = true;
    try {
    await sleep(500);

    // Scroll modal to bottom so elements below the fold become detectable
    const msgContainer = modal.querySelector('[class*="MessageContainer"],[class*="messageContainer"]') || modal;
    msgContainer.scrollTop = msgContainer.scrollHeight;

    // ── Completion check (runs first, before anything else) ─────────────
    if (!S.submitted && /thank\s+you\s+for\s+your\s+(responses?|time)|your\s+(application|responses?)\s+(has\s+been\s+)?(submitted|received|sent)|successfully\s+applied/i
        .test(modal.textContent || '')) {
      S.submitted = true;
      huntLog('OK', 'Chatbot done — "Thank you for your responses" detected',
        { job_idx: S.huntIdx, job_total: S.huntTotal });
      status('Application submitted ✓');
      return;
    }

    // File input (shown after clicking "Upload resume" chip)
    const fileInp = modal.querySelector('input[type="file"]');
    if (fileInp && isVis(fileInp) && !fileInp.dataset.jfUploaded && S.ctx?.resume?.b64) {
      try {
        const bytes = Uint8Array.from(atob(S.ctx.resume.b64), c => c.charCodeAt(0));
        const file  = new File([bytes], S.ctx.resume.name || 'resume.pdf', { type: 'application/pdf' });
        const dt    = new DataTransfer();
        dt.items.add(file);
        fileInp.files = dt.files;
        fileInp.dispatchEvent(new Event('change', { bubbles: true }));
        fileInp.dataset.jfUploaded = '1';
        huntLog('OK', 'Resume uploaded to chatbot file input', { job_idx: S.huntIdx, job_total: S.huntTotal });
        status('Resume uploaded ✓');
        await sleep(1000);
      } catch (e) {
        huntLog('ERR', `Resume upload: ${e.message}`, { job_idx: S.huntIdx, job_total: S.huntTotal });
      }
      S.running = false; return;
    }

    const inp      = findChatInput(modal);
    const chips    = findChips(modal);
    const hasInp   = !!(inp && isVis(inp) && (inp.contentEditable === 'true' || (!inp.disabled && !inp.readOnly)));
    const hasChips = chips.length > 0;

    if (!hasInp && !hasChips) {
      // Save full modal HTML to disk via server so we can inspect the real DOM structure
      const fullHtml = `<div class="MODAL_DEBUG">${modal.innerHTML}</div>`;
      srvFetch('http://127.0.0.1:8765/save_debug', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level: 'WAIT', msg: 'No input/chips — HTML saved to data/logs/',
          html: fullHtml, job_idx: S.huntIdx, job_total: S.huntTotal,
        }),
      }).catch(() => {});
      huntLog('WAIT', `No input/chips — saving HTML to data/logs/`,
        { job_idx: S.huntIdx, job_total: S.huntTotal });

      // Welcome / "Let's start" screen — search ALL non-hidden elements (not just viewport)
      // Naukri's proceed button can be any tag, may be below the fold
      const CTA_RX = /^(let'?s\s+)?(start|begin|continue|next|proceed|go|okay|sure|understand|great)(\s+now)?$|^ok$|^got\s+it$/i;
      const welcomeBtn = [...modal.querySelectorAll('*')]
        .find(el => {
          if (!inDom(el)) return false;
          const t = (el.textContent || '').trim();
          return CTA_RX.test(t);
        });
      if (welcomeBtn) {
        welcomeBtn.scrollIntoView({ block: 'nearest' });
        await sleep(200);
        welcomeBtn.click();
        huntLog('INFO', `Clicked welcome: "${welcomeBtn.textContent.trim()}"`,
          { job_idx: S.huntIdx, job_total: S.huntTotal });
        return;
      }

      // Workaround: click the bottom-most visible element in the modal body —
      // Naukri's welcome screen often advances on any click in the content area
      const isWelcome = /thank\s+you\s+for\s+showing\s+interest|kindly\s+answer\s+all/i.test(modal.textContent || '');
      if (isWelcome) {
        // Try Enter first
        modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
        await sleep(300);
        // Then click the scrollable content area of the drawer
        const body = modal.querySelector('[class*="body"],[class*="content"],[class*="chat"],[class*="scroll"]') || modal;
        const rect = body.getBoundingClientRect();
        body.dispatchEvent(new MouseEvent('click', {
          bubbles: true, cancelable: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + Math.min(rect.height - 20, rect.height * 0.8),
        }));
        huntLog('INFO', 'Welcome screen: clicked body area', { job_idx: S.huntIdx, job_total: S.huntTotal });
        return;
      }

      // No more Q&A — if 0 needs, look for the final submit button
      if (!S.submitted && S.needs === 0 && S.filled > 0) {
        const finalBtn = [...modal.querySelectorAll('button,[role=button]')]
          .filter(b => isVis(b))
          .find(b => /submit\s*(application)?|^apply(\s+now)?$|confirm\s*application|^save\s*&?\s*submit|^save\s*application/i.test(b.textContent.trim()));
        if (finalBtn) {
          S.submitted = true;
          await sleep(800);
          status('Submitting application…');
          huntLog('OK', 'Clicking final submit button', { job_idx: S.huntIdx, job_total: S.huntTotal });
          finalBtn.click();
          await sleep(1500);
          status('Application submitted ✓');
        }
      }
      return;
    }   // bot thinking / transitioning
    const inpVal = inp?.contentEditable === 'true' ? (inp?.textContent || '').trim() : (inp?.value || '').trim();
    if (hasInp && inpVal) { return; } // already typed — don't overwrite
    try {
      const qText = getLastBotMessage(modal);
      const qKey  = qText.slice(0, 80);
      if (!qText) {
        huntLog('WAIT', 'No bot question text found — waiting for chatbot to render',
          { job_idx: S.huntIdx, job_total: S.huntTotal });
        S.running = false; return;
      }
      if (S.answeredQs.has(qKey)) {
        huntLog('WAIT', `Already answered: "${qKey.slice(0, 50)}" — waiting for next Q`,
          { job_idx: S.huntIdx, job_total: S.huntTotal });
        S.running = false; return;
      }

      let m = matchQ(qText);
      let naFallback = false;

      // If Claude is currently answering this question, poll for the reply
      if (S.pendingClaude?.qKey === qKey) {
        // Timeout: if Claude hasn't answered in 50s, give up and fall through to manual
        if (Date.now() - (S.pendingClaude.ts || 0) > 50000) {
          // Only AFTER the timeout, and only for single-choice chips: take the first option instead of stalling.
          // (Never before the timeout: Claude, who sees the profile, gets the full window to answer first.)
          const pend = S.pendingClaude;
          S.pendingClaude = null;
          const firstChip = pend.type === 'chips' ? chips.find(c => isVis(c)) : null;
          if (firstChip) {
            huntLog('WAIT', `Claude timeout — ${qText.slice(0, 45)} → picking first option "${norm(firstChip.textContent).slice(0, 40)}"`,
              { job_idx: S.huntIdx, job_total: S.huntTotal });
            await sleep(200);
            await clickChipAndSave(modal, firstChip);
            S.answeredQs.add(qKey); S.filled++;
            S.running = false; return;
          }
          if (pend.type === 'text' && hasInp) {
            // Text question, nothing from cache or Claude: answer "NA" rather than stalling the application.
            m = { key: 'claude_na', value: 'NA' };
            naFallback = true;
            huntLog('WAIT', `Claude timeout — ${qText.slice(0, 45)} → text fallback "NA"`, { job_idx: S.huntIdx, job_total: S.huntTotal });
          } else {
            huntLog('ERR', `Claude timeout — ${qText.slice(0, 55)} needs manual answer`, { job_idx: S.huntIdx, job_total: S.huntTotal });
            status(`⏰ Claude timed out — answer manually`);
            S.answeredQs.add(qKey); S.needs++;
            S.running = false; return;
          }
        }
        if (!naFallback) try {
          const r = await srvFetch(`http://127.0.0.1:8765/chatbot_answer?id=${encodeURIComponent(S.pendingClaude.id)}`);
          if (r.ok) {
            const data = await r.json();
            let { answer } = data;
            if (data.flagged && S.pendingClaude.type === 'text') {
              // Claude could not answer a free-text question: fall back to "NA" (typed through the normal text path)
              answer = 'NA'; data.flagged = false;
              huntLog('WAIT', `Q: ${qText.slice(0, 55)} → Claude has no answer — text fallback "NA"`, { job_idx: S.huntIdx, job_total: S.huntTotal });
            }
            if (answer !== null && answer !== undefined) {
              // Skip flagged answers — Claude said it can't answer; mark as needs_input
              if (data.flagged) {
                huntLog('WAIT', `Q: ${qText.slice(0, 55)} → Claude flagged (no answer) — needs manual input`,
                  { job_idx: S.huntIdx, job_total: S.huntTotal });
                S.pendingClaude = null;
                S.answeredQs.add(qKey); S.needs++;
                S.running = false; return;
              }
              const { type } = S.pendingClaude;
              S.pendingClaude = null;
              if (type === 'chips') {
                const lo = norm(answer).toLowerCase();  // normalize first — Claude may add trailing whitespace/newline
                const matched = chips.find(c => low(c.textContent) === lo)
                             || chips.find(c => low(c.textContent).includes(lo))
                             || chips.find(c => lo.includes(low(c.textContent)))
                             // fuzzy: answer starts with chip text (e.g. "yes, i agree" → "yes" chip)
                             || chips.find(c => lo.startsWith(low(c.textContent)));
                if (matched) {
                  await sleep(200);
                  await clickChipAndSave(modal, matched);
                  S.answeredQs.add(qKey); S.filled++;
                  huntLog('Q', `Q: ${qText.slice(0, 55)} → Claude → chip "${norm(matched.textContent)}"`,
                    { job_idx: S.huntIdx, job_total: S.huntTotal });
                  S.running = false; return;
                }
                // Claude's reply matched no chip: do NOT fall through (that re-asked Claude forever)
                huntLog('WAIT', `Q: ${qText.slice(0, 55)} → Claude "${String(answer).slice(0, 40)}" matches no option — needs manual input`,
                  { job_idx: S.huntIdx, job_total: S.huntTotal });
                S.answeredQs.add(qKey); S.needs++;
                S.running = false; return;
              } else if (type === 'multi_chips') {
                // Claude returns answers joined by ' | ' — click ALL matching checkboxes then Save once
                const picks = norm(answer).split(String(answer).includes('|') ? /\s*\|\s*/g : /\s*,\s*/g).map(s => s.toLowerCase().trim()).filter(Boolean);
                const toClick = [];
                for (const lo of picks) {
                  const c = chips.find(c => low(c.textContent) === lo)
                         || chips.find(c => low(c.textContent).includes(lo))
                         || chips.find(c => lo.includes(low(c.textContent)));
                  if (c && !toClick.includes(c)) toClick.push(c);
                }
                if (toClick.length) {
                  await sleep(200);
                  for (const chip of toClick) {
                    const inp = chip.querySelector('input[type="checkbox"]')
                             || document.getElementById(chip.getAttribute('for') || '__none__');
                    if (inp) {
                      try {
                        // Set checked via native setter + fire events — do NOT call chip.click()
                        // after this, because label.click() toggles the checkbox back to unchecked!
                        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set.call(inp, true);
                        inp.dispatchEvent(new Event('change', { bubbles: true }));
                        inp.dispatchEvent(new Event('input',  { bubbles: true }));
                      } catch { chip.click(); }  // fallback: direct click if native setter throws
                    } else {
                      chip.click();
                    }
                    await sleep(300);
                  }
                  await sleep(400);
                  let save = findSendBtn(modal);
                  if (!save) {
                    // Save button still disabled — force-enable and try anyway
                    const saveWrap = modal.querySelector('.send');
                    if (saveWrap) saveWrap.classList.remove('disabled');
                    save = modal.querySelector('.sendMsg');
                  }
                  if (save && isVis(save)) { save.click(); await sleep(400); }
                  S.answeredQs.add(qKey); S.filled++;
                  huntLog('Q', `Q: ${qText.slice(0, 55)} → Claude → [${toClick.map(c => norm(c.textContent)).join(' | ')}]`,
                    { job_idx: S.huntIdx, job_total: S.huntTotal });
                  S.running = false; return;
                }
                // No matching chip found — log and mark as needing manual answer
                huntLog('WAIT', `Q: ${qText.slice(0, 55)} → multi_chips no match for "${answer.slice(0, 50)}"`,
                  { job_idx: S.huntIdx, job_total: S.huntTotal });
                S.answeredQs.add(qKey); S.needs++;
                S.running = false; return;
              } else {
                m = { key: 'claude', value: answer };
                huntLog('Q', `Q: ${qText.slice(0, 55)} → Claude → text "${answer}"`,
                  { job_idx: S.huntIdx, job_total: S.huntTotal });
                // fall through to text fill below
              }
            } else {
              // Answer not ready yet — re-schedule poll in 3s and exit
              status(`⏳ Claude: ${qText.slice(0, 50)}…`);
              clearTimeout(S.claudePollTimer);
              S.claudePollTimer = setTimeout(() => { if (S.pendingClaude) fillChatbotStep(modal); }, 3000);
              S.running = false; return;
            }
          }
        } catch {
          // server restarting / network blip: keep polling until the 50s deadline instead of stalling
          clearTimeout(S.claudePollTimer);
          S.claudePollTimer = setTimeout(() => { if (S.pendingClaude) fillChatbotStep(modal); }, 3000);
          S.running = false; return;
        }
      }

      // MCQ / chips — always delegate to Claude; matchQ guesses are unreliable for multi-option questions
      if (hasChips) {
        // mcc__label = multi-checkbox (pick several); ssrc__label / chatbot_Chip = single-select
        const isMulti = chips.some(c => c.classList.contains('mcc__label'));
        const chipType = isMulti ? 'multi_chips' : 'chips';
        // Ask Claude for every chip question
        if (!S.pendingClaude) {
          const optLabels = chips.map(c => norm(c.textContent));
          huntLog('WAIT', `Q: ${qText.slice(0, 55)} → Claude (${optLabels.length} opts: ${optLabels.slice(0, 4).join(' | ')})`,
            { job_idx: S.huntIdx, job_total: S.huntTotal });
          try {
            const r = await srvFetch('http://127.0.0.1:8765/chatbot_question', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ question: qText, options: optLabels, type: chipType, job_id: S.ctx?.job?.job_id || '' }),
            });
            if (r.ok) { const { id } = await r.json(); if (id) S.pendingClaude = { id, qKey, qText, type: chipType, ts: Date.now() }; }
          } catch {}
        }
        if (S.pendingClaude) {
          status(`⏳ Claude: ${qText.slice(0, 50)}…`);
          // Naukri DOM may not mutate while waiting — re-poll every 4s
          clearTimeout(S.claudePollTimer);
          S.claudePollTimer = setTimeout(() => { if (S.pendingClaude) fillChatbotStep(modal); }, 4000);
        } else {
          status(`? ${qText.slice(0, 60)} — ${chips.length} options, pick manually`);
          S.answeredQs.add(qKey); S.needs++;
        }
        S.running = false; return;
      }

      // Fill text / number input
      if (hasInp) {
        if (!m) {
          if (!S.pendingClaude) {
            huntLog('WAIT', `Q: ${qText.slice(0, 55)} → asking Claude (text)`, { job_idx: S.huntIdx, job_total: S.huntTotal });
            try {
              const r = await srvFetch('http://127.0.0.1:8765/chatbot_question', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ question: qText, options: [], type: 'text', job_id: S.ctx?.job?.job_id || '' }),
              });
              if (r.ok) { const { id } = await r.json(); if (id) S.pendingClaude = { id, qKey, qText, type: 'text', ts: Date.now() }; }
            } catch {}
          }
          if (S.pendingClaude) {
            status(`⏳ Claude: ${qText.slice(0, 50)}…`);
            // Naukri DOM may not mutate while waiting — re-poll every 4s
            clearTimeout(S.claudePollTimer);
            S.claudePollTimer = setTimeout(() => { if (S.pendingClaude) fillChatbotStep(modal); }, 4000);
          } else {
            status(`? No match: ${qText.slice(0, 60)}`);
            huntLog('WAIT', `Q: ${qText.slice(0, 55)} → NO MATCH (needs manual)`, { job_idx: S.huntIdx, job_total: S.huntTotal });
            S.needs++;
          }
          S.running = false; return;
        }
        const isNum = inp.type === 'number' || inp.inputMode === 'numeric' || inp.inputMode === 'decimal';
        const val   = isNum ? m.value.replace(/[^\d.]/g, '') : m.value;
        if (!val) { S.needs++; S.running = false; return; }

        inp.focus();
        await sleep(80);
        setVal(inp, val);

        // Poll up to 1.5 s for React to naturally enable the Send button
        let btn = null;
        for (let i = 0; i < 15; i++) {
          await sleep(100);
          btn = findSendBtn(modal);
          if (btn) break;
        }
        // React didn't enable it — force-remove .disabled and proceed anyway
        if (!btn) {
          const sendWrap = modal.querySelector('.send');
          if (sendWrap) sendWrap.classList.remove('disabled');
          btn = modal.querySelector('.sendMsg');
        }

        let sent = false;
        if (btn) {
          simulateClick(btn);
          await sleep(500);
          // Verify: if CE still has text the click did nothing → try Enter
          const ceAfter = (inp.contentEditable === 'true' ? inp.textContent : inp.value || '').trim();
          if (!ceAfter) {
            sent = true;
            huntLog('Q', `Q: ${qText.slice(0,55)} → text "${val}" → Send clicked`, { job_idx: S.huntIdx, job_total: S.huntTotal });
          } else {
            huntLog('WAIT', `Q: ${qText.slice(0,55)} → Send clicked but input not cleared — trying Enter`, { job_idx: S.huntIdx, job_total: S.huntTotal });
          }
        }
        if (!sent) {
          // Enter keydown → keypress → keyup on the contenteditable element
          ['keydown','keypress','keyup'].forEach(type => {
            inp.dispatchEvent(new KeyboardEvent(type, {
              key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
              bubbles: true, cancelable: true, composed: true,
            }));
          });
          await sleep(500);
          const ceAfterEnter = (inp.contentEditable === 'true' ? inp.textContent : inp.value || '').trim();
          huntLog('Q', `Q: ${qText.slice(0,55)} → Enter fallback → input "${ceAfterEnter || 'cleared'}"`, { job_idx: S.huntIdx, job_total: S.huntTotal });
          sent = !ceAfterEnter;
        }
        // Last resort: find and simulateClick the sendMsg button directly (class-based, bypasses disabled check)
        if (!sent) {
          const rawSend = modal.querySelector('.sendMsg') || modal.querySelector('[class*="sendMsg"]');
          if (rawSend) { simulateClick(rawSend); await sleep(400); }
        }

        S.answeredQs.add(qKey);
        S.filled++;
        status(`✓ ${m.key}: ${val}`);
        huntLog('Q', `Q: ${qText.slice(0, 55)} → "${val}"`, { job_idx: S.huntIdx, job_total: S.huntTotal });
      }
    } catch (e) { console.warn('[NaukriFill chatbot]', e); }
    } finally { S.running = false; }
  }

  function startChatObs(modal) {
    if (S.chatObs) S.chatObs.disconnect();
    let timer = null;
    S.chatObs = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => fillChatbotStep(modal), 900);
    });
    S.chatObs.observe(modal, { childList: true, subtree: true, characterData: true });
    setTimeout(() => fillChatbotStep(modal), 1000);
  }

  // ── Modal detection ──────────────────────────────────────────────────────
  function isChatbot(el) {
    const src = (el.className || '').toLowerCase() + (el.innerHTML || '').slice(0, 400).toLowerCase();
    return /chatbot|chat[_-]?window|chat[_-]?body|ssrc[_-]?.*(receive|send)|bot[_-]?message|receive[_-]?message/.test(src);
  }

  // position:fixed elements have offsetParent===null even when visible — use rect check instead
  function isVis(el) {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
  }

  const MODAL_SELS = [
    '[class*="chatbot_Drawer"]',                                   // Naukri's real chatbot drawer
    '.chatbot_modal', '[class*="chatbot_modal"]', '[class*="chatbotModal"]',
    '[class*="apply-modal"]', '[class*="applyModal"]', '[class*="apply_modal"]',
    '[class*="easyApply"]',   '[class*="easy-apply"]',
    '[class*="quick-apply"]', '[class*="quickApply"]',
    '[class*="apply-popup"]', '[class*="applyPopup"]',
    '[class*="naukri-modal"]','[class*="naukriModal"]',
    '.apply-message', '.bot-container',
    '[role="dialog"]',
  ];

  function findModal() {
    for (const sel of MODAL_SELS) {
      try {
        const el = document.querySelector(sel);
        if (isVis(el)) return el;
      } catch {}
    }
    // Fallback 1: any visible container mentioning CTC or notice
    for (const d of document.querySelectorAll('[class*="modal"],[class*="overlay"],[class*="popup"],[class*="drawer"],[class*="sheet"]')) {
      if (!isVis(d)) continue;
      if (/current\s*ctc|expected\s*ctc|notice\s*period|quick\s*apply|easy\s*apply/i.test(d.textContent)) return d;
    }
    // Fallback 2: visible form inputs NOT in header/searchbar — walk up to their floating container
    const inputs = [...document.querySelectorAll(
      'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]),select'
    )].filter(inp => {
      if (!isVis(inp)) return false;
      if (inp.closest('header,nav,[class*="search-bar"],[class*="searchBar"],[class*="header"]')) return false;
      return true;
    });
    for (const inp of inputs) {
      let el = inp.parentElement;
      while (el && el !== document.body) {
        const st = window.getComputedStyle(el);
        if ((st.position === 'fixed' || st.position === 'absolute') &&
            parseInt(st.zIndex || '0') > 10) return el;
        el = el.parentElement;
      }
    }
    return null;
  }

  // ── Main entry ──────────────────────────────────────────────────────────
  async function detectAndFill(force = false) {
    const modal = findModal();
    if (!modal) {
      if (force) huntLog('WAIT', 'detectAndFill: no modal found yet', { job_idx: S.huntIdx, job_total: S.huntTotal });
      return;
    }
    if (!force && modal === S.modalEl) return;
    S.modalEl = modal;
    S.filled = 0; S.needs = 0;

    const cls = (modal.className || '').slice(0, 60);
    const isChat = isChatbot(modal);
    huntLog('INFO', `Modal found: "${cls}" isChatbot=${isChat}`, { job_idx: S.huntIdx, job_total: S.huntTotal });

    await loadCtx();
    initPanel();
    renderPanel('Detecting…');

    if (isChat) {
      status('Chatbot flow — filling…');
      startChatObs(modal);
    } else {
      status('Form detected — filling…');
      const r = await fillQuickForm(modal);
      huntLog('INFO', `Quick-form done: filled=${r.filled} needs=${r.needs}`, { job_idx: S.huntIdx, job_total: S.huntTotal });
      if (r.needs === 0 && r.filled > 0 && !S.submitted) {
        // Quick form fully filled — find and click Submit
        await sleep(600);
        const submitBtn = [...modal.querySelectorAll('button,[role=button]')]
          .filter(b => isVis(b))
          .find(b => /submit\s*(application)?|^apply(\s+now)?$|confirm\s*application|^save\s*&?\s*submit|^save\s*application/i.test(b.textContent.trim()));
        if (submitBtn) {
          S.submitted = true;
          submitBtn.click();
          huntLog('OK', 'Quick-form submit clicked', { job_idx: S.huntIdx, job_total: S.huntTotal });
          status('Application submitted ✓');
        } else {
          huntLog('WAIT', 'Quick-form filled but no submit button found', { job_idx: S.huntIdx, job_total: S.huntTotal });
          status(`Done: ${r.filled} filled, ${r.needs} need attention`);
        }
      } else {
        status(`Done: ${r.filled} filled, ${r.needs} need attention`);
      }
    }
  }

  // ── Page-level MutationObserver (waits for modal to appear) ─────────────
  const pageObs = new MutationObserver(() => {
    clearTimeout(S.pageTimer);
    S.pageTimer = setTimeout(() => {
      const m = findModal();
      if (m && m !== S.modalEl) detectAndFill();
    }, 500);
  });
  pageObs.observe(document.body || document.documentElement, { childList: true, subtree: true });

  // ── Hunt mode ────────────────────────────────────────────────────────────
  // Auto-searches Naukri and applies to jobs one by one.
  // Persisted in chrome.storage.local['nfHunt'] across page navigations.

  // Search URLs tried in order until HUNT_MAX_JOBS jobs are collected.
  // Recommended jobs page is first — Naukri's AI already matched these to the profile.
  const HUNT_SEARCH_URLS = [
    'https://www.naukri.com/mnjuser/recommendedjobs',
    'https://www.naukri.com/jobs?keyword=software+engineer&experience=0,4&salary=5,20&jobAge=15',
    'https://www.naukri.com/jobs?keyword=java+developer&experience=0,4&salary=5,20&jobAge=15',
  ];
  // Hard-disqualifier filters per profile type. SWE (Rohit): skip data roles.
  // Data (Dakshata): data analyst/engineer are targets — only skip QA/DevOps/etc.
  const HUNT_SKIP_RX_SWE  = /\bqa\b|quality assurance|\bqe\b|\btest(er|ing)\b|\bsdet\b|automation (engineer|tester)|devops|site reliability|data engineer|data analyst|frontend[- ]only|\bstaff\s+engineer\b|\bprincipal\b|\bdirector\b|\bvp\b|\bhead of\b/i;
  const HUNT_SKIP_RX_DATA = /\bqa\b|quality assurance|\bqe\b|\btest(er|ing)\b|\bsdet\b|automation (engineer|tester)|devops|site reliability|frontend[- ]only|\bstaff\s+engineer\b|\bprincipal\b|\bdirector\b|\bvp\b|\bhead of\b/i;
  // Data profile (Dakshata) is allow-listed on the job-URL slug (title + company + city): ICM/Varicent/compensation roles
  // or Python/SQL-style data roles only. Also drops walk-ins, process/research associate roles and male-only postings.
  const HUNT_ALLOW_RX_DATA = /varicent|\bicm\b|\bspm\b|incentive|sales[- ](performance|compensation)|compensation|\breward|data[- ](analyst|engineer|developer|analytics|scientist|associate)|analytics|business[- ]intelligence|\bbi[- ](developer|analyst|engineer)|\betl\b|\bsql\b|python|databricks|reporting[- ]analyst/i;
  const HUNT_SKIP_EXTRA_DATA = /walk[- ]?in|process[- ]associate|research[- ]associate|\bmale[- ]candidates?\b|\bmen[- ]only\b/i;
  const HUNT_SEARCH_URLS_DATA = [
    'https://www.naukri.com/varicent-compensation-analyst-sales-compensation-icm-jobs?k=varicent%2C%20compensation%20analyst%2C%20sales%20compensation%2C%20icm',
    'https://www.naukri.com/jobs?keyword=varicent&experience=0,5&jobAge=7',
    'https://www.naukri.com/jobs?keyword=varicent+developer&experience=0,5&jobAge=15',
    'https://www.naukri.com/jobs?keyword=varicent+consultant&experience=0,5&jobAge=15',
    'https://www.naukri.com/jobs?keyword=varicent+analyst&experience=0,5&jobAge=15',
    'https://www.naukri.com/jobs?keyword=ICM+varicent&experience=0,5&jobAge=15',
    'https://www.naukri.com/jobs?keyword=data+analyst&experience=0,5&salary=5,15&jobAge=15',
  ];
  function getHuntConfig(profileName) {
    const isData = /dakshata/i.test(profileName || '');
    return { skipRx: isData ? HUNT_SKIP_RX_DATA : HUNT_SKIP_RX_SWE,
             allowRx: isData ? HUNT_ALLOW_RX_DATA : null,
             skipExtraRx: isData ? HUNT_SKIP_EXTRA_DATA : null,
             searchUrls: isData ? HUNT_SEARCH_URLS_DATA : HUNT_SEARCH_URLS };
  }
  const HUNT_MAX_JOBS = 15;
  const HUNT_STEP_MS  = 3500;

  // Fire-and-forget log to terminal + in-page panel console
  function huntLog(level, msg, extra = {}) {
    try { store.set({ nfHuntBeat: Date.now() }); } catch {}   // heartbeat for the background watchdog
    srvFetch('http://127.0.0.1:8765/hunt_log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level, msg, ...extra }),
    }).catch(() => {});
    appendPanelLog(level, msg);
  }

  // Extract rough job title from Naukri job URL slug
  function titleFromUrl(url) {
    const m = url.match(/\/job-listings-(.+?)(?:-\d+-to-\d+-years?|-\d{9,})/i);
    return m ? m[1].replace(/-/g, ' ').trim() : '';
  }

  async function getHunt() {
    const { nfHunt } = await store.get('nfHunt');
    return nfHunt || null;
  }
  async function putHunt(patch) {
    const cur = await getHunt() || {};
    await store.set({ nfHunt: { ...cur, ...patch } });
  }

  async function maybeResumeHunt() {
    const h = await getHunt();
    if (!h?.active) return;
    const url = location.href;
    if (/\/myapply\/|saveApply|applyconfirm|\/mnjuser\/homepage/i.test(url) && h.phase === 'apply') {
      initPanel(); renderPanel('Hunt: applied ✓ — moving on…');
      await huntAdvance(h, [...(h.applied || []), h.currentJob || url]);
      return;
    }
    if (url.includes('/job-listings-')) {
      await huntDoJob(h);
      return;
    }
    if (h.phase === 'search') await huntCollect(h);
  }

  async function huntCollect(h) {
    await sleep(2000);
    const applied      = h.applied || [];
    const existing     = h.queue  || [];
    const searchUrlIdx = h.searchUrlIdx ?? 0;
    const { skipRx, allowRx, skipExtraRx, searchUrls } = getHuntConfig(h.profileName);
    const searchName   = searchUrls[searchUrlIdx]?.match(/naukri\.com\/([^?]+)/)?.[1] || `search-${searchUrlIdx + 1}`;

    // Collect all job links on this page
    const rawLinks = [...new Set(
      [...document.querySelectorAll('a[href*="/job-listings-"]')]
        .map(a => a.href.split('?')[0])
    )].filter(u => u && !applied.includes(u) && !existing.includes(u));

    // Filter only during collection: skip disqualified roles by URL-extracted title
    const kept = [], skipLog = [];
    for (const url of rawLinks) {
      const t = titleFromUrl(url);
      if (skipRx.test(t)) { skipLog.push(`role(${t.slice(0, 30)})`); continue; }
      if (skipExtraRx && skipExtraRx.test(t)) { skipLog.push(`unfit(${t.slice(0, 30)})`); continue; }
      if (allowRx && !allowRx.test(t)) { skipLog.push(`offtopic(${t.slice(0, 30)})`); continue; }
      kept.push(url);
    }

    huntLog('INFO', `${searchName}: found ${rawLinks.length} links — kept ${kept.length}, skipped ${skipLog.length}`);
    if (skipLog.length) huntLog('SKIP', skipLog.slice(0, 8).join(' | '));

    const collected = [...existing, ...kept];

    // If still short and there are more search URLs, go to the next one
    if (collected.length < HUNT_MAX_JOBS && searchUrlIdx + 1 < searchUrls.length) {
      huntLog('INFO', `${collected.length}/${HUNT_MAX_JOBS} so far — moving to next search URL`);
      await putHunt({ queue: collected, searchUrlIdx: searchUrlIdx + 1, phase: 'search' });
      await sleep(600);
      location.href = searchUrls[searchUrlIdx + 1];
      return;
    }

    const finalQueue = collected.slice(0, HUNT_MAX_JOBS);
    if (!finalQueue.length) {
      huntLog('ERR', 'No jobs found across all search URLs');
      initPanel(); renderPanel('Hunt: no jobs found. Try opening Naukri and searching manually.');
      await putHunt({ active: false });
      return;
    }

    await putHunt({ queue: finalQueue, idx: 0, phase: 'apply', applied, searchUrlIdx: 0 });
    huntLog('OK', `${finalQueue.length} jobs queued — starting applications`);
    initPanel(); renderPanel(`Hunt: ${finalQueue.length} jobs queued — starting…`);
    await sleep(800);
    location.href = finalQueue[0];
  }

  // ── Phase 2: company-site applications. The hunt tab opens each queued job's "Apply on company site" button;
  // background.js adopts the new tab, content.js fills + auto-submits there, and we poll the outcome here.
  // naukri_main.js (page world) reports every window.open(url): the background keeps it in case the pop-up is blocked
  window.addEventListener('nf-open', (e) => { try { chrome.runtime.sendMessage({ type: 'ext_cap', url: String(e.detail || '') }); } catch {} });
  const EXT_POLL_MS = 3000, EXT_MAX_MS = 330000;
  const bgMsg = (m) => new Promise(res => { try { chrome.runtime.sendMessage(m, r => res(chrome.runtime.lastError ? null : r)); } catch { res(null); } });

  async function extNext(h, results) {
    const ext = h.external || [];
    const next = (h.extIdx || 0) + 1;
    if (next >= ext.length) {
      const c = {}; results.forEach(r => { c[r] = (c[r] || 0) + 1; });
      huntLog('OK', `Hunt complete! Naukri ${(h.applied || []).length}/${(h.queue || []).length} applied · company sites: ` +
        (Object.entries(c).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'));
      await putHunt({ active: false, phase: 'done', extResults: results });
      initPanel(); renderPanel('Hunt complete!');
      return;
    }
    await putHunt({ extIdx: next, extStarted: -1, extResults: results });
    huntLog('INFO', `Next company site → ${next + 1}/${ext.length}: ${ext[next].title || ''}`);
    initPanel(); renderPanel(`Company sites: ${next + 1}/${ext.length}…`);
    await sleep(1500);
    location.href = ext[next].url;
  }

  async function huntDoExternal(h) {
    const ext = h.external || [];
    const idx = h.extIdx || 0;
    const item = ext[idx];
    const results = h.extResults || [];
    if (!item) { await extNext({ ...h, extIdx: ext.length }, results); return; }
    const tag = `Company site ${idx + 1}/${ext.length}`;
    initPanel(); renderPanel(`${tag}: ${(item.title || '').slice(0, 36)}`);
    const resuming = h.extStarted === idx && h.extResume === idx;   // the click redirected this tab; background sent it back
    if (h.extStarted === idx && !resuming) {      // this page was reloaded after we already clicked: don't open a second tab
      huntLog('WARN', `${tag}: page reloaded mid-apply — skipping`);
      results.push('lost');
      await bgMsg({ type: 'ext_finish', status: 'lost', jobUrl: item.url, title: item.title, state: {}, note: 'hunt page reloaded' }).catch(() => {});
      await extNext(h, results); return;
    }
    if (resuming) huntLog('INFO', `${tag}: the button redirected this tab — company site reopened in its own tab`);
    if (!resuming) {
    await sleep(2500);
    let btn = null;
    for (let i = 0; i < 6 && !btn; i++) {
      btn = document.querySelector('#company-site-button')
        || [...document.querySelectorAll('a,button')].find(b => /\bapply on\b/i.test(b.textContent));
      if (!btn) await sleep(1000);
    }
    if (!btn) {
      huntLog('WARN', `${tag}: no "Apply on company site" button any more — skipping`, { job_url: item.url });
      results.push('notab');
      await extNext(h, results); return;
    }
    await putHunt({ extStarted: idx });
    // What did we match? (logged so a wrong match is visible)
    const a = btn.tagName === 'A' ? btn : btn.closest('a');
    let href = a ? (a.getAttribute('href') || '') : (btn.getAttribute('data-href') || btn.getAttribute('data-url') || '');
    try { href = href ? new URL(href, location.href).href : ''; } catch { href = ''; }
    huntLog('INFO', `${tag}: button <${btn.tagName.toLowerCase()}${btn.id ? '#' + btn.id : ''}> "${(btn.textContent || '').trim().slice(0, 40)}" href=${href ? href.slice(0, 90) : '(none)'}`);
    huntLog('INFO', `${tag}: opening company site — ${item.title || item.url}`, { job_url: item.url });
    let opened = false;
    // Preferred: open the link from the extension. A script click on the page counts as a pop-up and Chrome blocks it.
    if (/^https?:/i.test(href) && !href.startsWith(location.href.split('#')[0] + '#')) {
      const r = await bgMsg({ type: 'ext_open', url: href, jobUrl: item.url, title: item.title });
      opened = !!(r && r.ok);
      if (!opened) huntLog('WARN', `${tag}: could not open the link directly (${r && r.error || 'no reply'}) — clicking the button instead`);
    }
    if (!opened) {
      await bgMsg({ type: 'ext_expect', jobUrl: item.url, title: item.title });
      // One click makes Naukri register the apply, open the company site in a NEW tab (window.open) and send THIS
      // tab to its confirmation page, which ends this script. background.js adopts the new tab, brings this tab
      // back to the job page and the hunt resumes below (extResume). Nothing to do here but click and wait.
      btn.click();
    }
    }   // end if (!resuming)

    const t0 = Date.now();
    let st = { status: 'waiting' }, lastLog = 0;
    while (Date.now() - t0 < EXT_MAX_MS) {
      await sleep(EXT_POLL_MS);
      const cur = await getHunt();
      if (!cur?.active) { huntLog('INFO', 'Hunt stopped while waiting on a company site'); return; }
      st = await bgMsg({ type: 'ext_status' }) || { status: 'waiting' };
      if (!['waiting', 'working'].includes(st.status)) break;
      if (Date.now() - lastLog > 30000) {     // doubles as the watchdog heartbeat
        lastLog = Date.now();
        huntLog('INFO', `${tag}: ${st.host || 'opening'} — filled ${st.filled || 0}, open questions ${st.needs || 0}, consent ${st.consent || 0}`);
      }
    }
    if (['waiting', 'working'].includes(st.status)) st = { ...st, status: 'timeout' };
    const host = st.host || '';
    const msgs = {
      applied:     `${tag}: APPLIED ✓ on ${host}`,
      review:      `${tag}: filled on ${host} but not submitted (${st.needs || 0} open question(s), ${st.consent || 0} consent) — tab left open for you`,
      unsupported: `${tag}: ${host || 'site'} is not a supported form — logged the link`,
      noform:      `${tag}: no application form or Apply button found on ${host || 'the site'} (closed posting or login wall?) — logged the link`,
      timeout:     `${tag}: timed out on ${host || 'site'} — tab left open`,
      closed:      `${tag}: tab was closed before it finished`,
      notab:       `${tag}: clicking the button did not open a company site`,
    };
    huntLog(st.status === 'applied' ? 'OK' : 'WARN', msgs[st.status] || `${tag}: ${st.status}`, { job_url: item.url });
    if (st.status === 'notab') huntLog('WARN', `${tag}: no tab opened. See the "Page shows" line above (a login/continue popup?). If the page showed nothing, Chrome may have blocked a pop-up: allow pop-ups for www.naukri.com at chrome://settings/content/popups.`);
    results.push(st.status);
    await bgMsg({ type: 'ext_finish', status: st.status, jobUrl: item.url, title: item.title, state: st });
    await extNext(h, results);
  }

  async function huntDoJob(h) {
    if (h.phase === 'external') { await huntDoExternal(h); return; }
    await sleep(2500);
    const idx    = h.idx || 0;
    const queue  = h.queue || [];
    const applied = h.applied || [];

    // Show page title if available, else extract from URL
    const titleEl = document.querySelector('[class*="jd-header"] h1,[class*="jobTitle"],[class*="job-title"],h1');
    const title = titleEl?.textContent?.trim() || titleFromUrl(location.href) || document.title;
    S.huntIdx   = idx + 1;
    S.huntTotal = queue.length;

    huntLog('INFO', `Job ${idx + 1}/${queue.length}: ${title}`,
      { job_idx: idx + 1, job_total: queue.length, job_title: title, job_url: location.href });
    initPanel(); renderPanel(`Hunt ${idx + 1}/${queue.length}: ${title.slice(0, 42)}`);

    // External apply — open company site, advance immediately
    // Matches "Apply on company site/website", "Apply on employer", "Apply on Accenture.com", etc.
    const extBtn = document.querySelector('#company-site-button')
      || [...document.querySelectorAll('a,button')]
           .find(b => /\bapply on\b/i.test(b.textContent));
    if (extBtn) {
      // Company-site job: don't open it now. Queue it; after every Naukri apply is done the hunt opens these one by one.
      const cur = await getHunt() || {};
      const ext = cur.external || [];
      if (!ext.some(x => x.url === location.href)) ext.push({ url: location.href, title });
      await putHunt({ external: ext });
      huntLog('INFO', `Company-site job — queued for after the Naukri applies (${ext.length} queued) [button: <${extBtn.tagName.toLowerCase()}${extBtn.id ? '#' + extBtn.id : ''}> "${(extBtn.textContent || '').trim().slice(0, 40)}"]`, { job_idx: idx + 1, job_total: queue.length });
      renderPanel(`Hunt ${idx + 1}/${queue.length}: company site — queued`);
      await sleep(800);
      await huntAdvance(h, applied);
      return;
    }

    await putHunt({ currentJob: location.href });
    await loadCtx();

    // Try specific selectors (button or anchor), then fall back to text match
    let applyBtn = document.querySelector(
      'button#apply-button, button[class*="apply-button"], button[class*="applyButton"],' +
      'a#apply-button, a[class*="apply-button"], a[class*="applyButton"]'
    );
    if (!applyBtn) {
      applyBtn = [...document.querySelectorAll('button,a')]
        .filter(el => isVis(el))
        .find(el => /^(easy\s+)?apply(\s+now)?$/i.test(el.textContent.trim())
                 && !/company|employer|external/i.test(el.textContent));
    }
    if (!applyBtn) {
      huntLog('WAIT', 'No Apply button found — skipping', { job_idx: idx + 1, job_total: queue.length });
      renderPanel(`Hunt ${idx + 1}/${queue.length}: no Apply btn`);
      await sleep(800);
      await huntAdvance(h, applied);
      return;
    }

    huntLog('INFO', 'Clicking Apply', { job_idx: idx + 1, job_total: queue.length });
    renderPanel(`Hunt ${idx + 1}/${queue.length}: clicking Apply…`);
    applyBtn.click();

    await sleep(2000);
    await detectAndFill(true);
    huntLog('INFO', 'Fill triggered — waiting for submit', { job_idx: idx + 1, job_total: queue.length });

    // Wait up to 60s — advance only on S.submitted or /myapply/ URL
    let waited = 0;
    while (waited < 60000) {
      await sleep(1000); waited += 1000;
      if (S.submitted) {
        huntLog('OK', `Applied ✓ (${waited / 1000}s)`, { job_idx: idx + 1, job_total: queue.length });
        renderPanel(`Hunt ${idx + 1}/${queue.length}: applied ✓`);
        await sleep(HUNT_STEP_MS);
        await huntAdvance(await getHunt(), [...applied, location.href]);
        return;
      }
      if (/\/myapply\/|saveApply|applyconfirm/i.test(location.href)) {
        huntLog('OK', 'Applied ✓ via URL', { job_idx: idx + 1, job_total: queue.length });
        await huntAdvance(await getHunt(), [...applied, location.href]);
        return;
      }
      if (waited % 10000 === 0 && waited >= 10000 && !findModal()) {
        huntLog('WAIT', `Modal gone without submit at ${waited / 1000}s — advancing`, { job_idx: idx + 1, job_total: queue.length });
        await huntAdvance(await getHunt(), applied);
        return;
      }
      if (waited % 10000 === 0 && waited < 60000) {
        huntLog('WAIT', `Still waiting… ${waited / 1000}s elapsed`, { job_idx: idx + 1, job_total: queue.length });
        // Re-poke the filler in case MutationObserver missed a new question after a chip click
        if (!S.running) detectAndFill(true);
      }
    }
    huntLog('ERR', 'Timeout 60s — form did not submit', { job_idx: idx + 1, job_total: queue.length });
    renderPanel(`Hunt ${idx + 1}/${queue.length}: timeout — moving on`);
    await sleep(800);
    await huntAdvance(await getHunt(), applied);
  }

  async function huntAdvance(h, applied) {
    const nextIdx = (h.idx || 0) + 1;
    const queue   = h.queue || [];
    if (nextIdx >= queue.length) {
      const ext = (await getHunt() || {}).external || [];
      if (ext.length) {
        huntLog('OK', `Naukri applies done (${applied.length}/${queue.length}). Starting ${ext.length} company-site application(s)…`);
        await putHunt({ applied, phase: 'external', extIdx: 0, extStarted: -1, extResults: [] });
        initPanel(); renderPanel(`Company sites: 1/${ext.length}…`);
        await sleep(1000);
        location.href = ext[0].url;
        return;
      }
      huntLog('OK', `Hunt complete! Applied to ${applied.length}/${queue.length} jobs`);
      await putHunt({ active: false, applied, phase: 'done' });
      initPanel(); renderPanel(`Hunt complete! Applied to ${applied.length} jobs.`);
      return;
    }
    const nextTitle = titleFromUrl(queue[nextIdx]);
    huntLog('INFO', `Next → job ${nextIdx + 1}/${queue.length}: ${nextTitle}`);
    await putHunt({ idx: nextIdx, applied, phase: 'apply', submitted: false });
    S.submitted = false;
    await sleep(1000);
    location.href = queue[nextIdx];
  }

  async function startHunt() {
    let profileName = 'rohit';
    try {
      const r = await srvFetch('http://127.0.0.1:8765/active_profile');
      if (r.ok) profileName = (await r.json()).active || 'rohit';
    } catch {}
    await store.set({
      nfHunt: { active: true, queue: [], idx: 0, applied: [], phase: 'search', searchUrlIdx: 0, profileName }
    });
    const { searchUrls } = getHuntConfig(profileName);
    huntLog('OK', `Hunt started (${profileName}) — ${searchUrls.length} search URLs, up to ${HUNT_MAX_JOBS} jobs`);
    initPanel(); renderPanel('Hunt: navigating to job search…');
    await sleep(500);
    location.href = searchUrls[0];
  }

  async function stopHunt() {
    huntLog('INFO', 'Hunt stopped by user');
    await putHunt({ active: false });
    initPanel(); renderPanel('Hunt stopped.');
  }

  // ── EAR (Early Access Roles) bulk "Share interest" via navigation chain ──
  // Server checks Sec-Fetch-Mode:navigate — fetch() can't fake it, so we
  // EAR (Early Access Roles) bulk share: ping-pong between listing page and saveApply.
  // Every button click happens FROM the listing page → correct Referer + per-job logstr from React.

  // Phase 1 (listing page): collect IDs, store state, click first button
  async function earShareAll() {
    const tuples = [...document.querySelectorAll('.tlc__tuple[data-job-id]')]
      .filter(t => t.querySelector('button.unshared'));
    if (!tuples.length) { alert('No unshared early-access jobs found on this page.'); return; }
    const ids = tuples.map(t => t.dataset.jobId);
    await store.set({ nf_ear_ids: ids, nf_ear_idx: 0 });
    tuples[0].querySelector('button.unshared').click();
  }

  // Phase 2 (saveApply page): job was just shared; return to listing so next click has correct Referer
  async function earHandleSaveApply() {
    const { nf_ear_ids: ids, nf_ear_idx: idx } =
      await store.get(['nf_ear_ids', 'nf_ear_idx']);
    if (!ids?.length) return;

    const done  = (idx || 0) + 1;
    const total = ids.length;

    const toast = document.createElement('div');
    toast.style.cssText = 'position:fixed;top:16px;right:16px;background:#1a1a1a;color:#fff;padding:12px 18px;border-radius:8px;z-index:2147483647;font:14px/1.4 sans-serif;min-width:220px';
    document.body?.appendChild(toast);

    if (done >= total) {
      await store.remove(['nf_ear_ids', 'nf_ear_idx']);
      toast.textContent = `JobFill ✓ All ${total} interests shared! Returning…`;
      await sleep(1500);
      location.href = 'https://www.naukri.com/mnjuser/recommended-earjobs';
      return;
    }

    await store.set({ nf_ear_idx: done });
    toast.textContent = `JobFill: ${done}/${total} done, loading list…`;
    await sleep(300);
    location.href = 'https://www.naukri.com/mnjuser/recommended-earjobs';
  }

  // Phase 3 (listing page): click the next button in the active share-all session
  async function earResumeOnListingPage() {
    const { nf_ear_ids: ids, nf_ear_idx: idx } =
      await store.get(['nf_ear_ids', 'nf_ear_idx']);
    if (!ids?.length || !idx) return;

    const targetId = ids[idx];
    // Wait up to 6 s for React to render the job cards
    for (let i = 0; i < 20; i++) {
      const btn = document.querySelector(`.tlc__tuple[data-job-id="${targetId}"] button.unshared`);
      if (btn) { btn.click(); return; }
      await sleep(300);
    }
    // Button not found (already shared or no longer listed) — skip to next
    const nextIdx = idx + 1;
    if (nextIdx >= ids.length) {
      await store.remove(['nf_ear_ids', 'nf_ear_idx']);
      return;
    }
    await store.set({ nf_ear_idx: nextIdx });
    location.href = 'https://www.naukri.com/mnjuser/recommended-earjobs';
  }

  // ── Manual triggers from popup ────────────────────────────────────────
  window.addEventListener('message', e => {
    if (e.source !== window) return;
    if (e.data?.naukrifill === 'refill')     detectAndFill(true);
    if (e.data?.naukrifill === 'hunt')       startHunt();
    if (e.data?.naukrifill === 'stop_hunt')  stopHunt();
    if (e.data?.naukrifill === 'share_all')  earShareAll();
  });

  // EAR Phase 2: on saveApply page (no-op if EAR not active)
  // Do NOT return — fall through to maybeResumeHunt() so hunt advances correctly
  if (location.pathname.startsWith('/myapply/saveApply')) {
    earHandleSaveApply();
  }

  // EAR Phase 3: resume active share-all when landing on the listing page
  if (location.href.includes('recommended-earjobs')) {
    store.get(['nf_ear_ids', 'nf_ear_idx', 'nf_ear_autostart']).then(({ nf_ear_ids, nf_ear_idx, nf_ear_autostart }) => {
      if (nf_ear_autostart) {
        // Came from popup button on a non-EAR page — wait for React to render then auto-start
        store.remove('nf_ear_autostart');
        const tryStart = async () => {
          for (let i = 0; i < 20; i++) {
            if (document.querySelector('.tlc__tuple[data-job-id] button.unshared')) { earShareAll(); return; }
            await sleep(400);
          }
        };
        if (document.readyState === 'complete') tryStart(); else window.addEventListener('load', tryStart);
      } else if (nf_ear_ids?.length && nf_ear_idx > 0) {
        earResumeOnListingPage();
      }
    });
    // Also fire on bfcache restoration (persisted = true)
    window.addEventListener('pageshow', e => {
      if (!e.persisted) return;
      store.get(['nf_ear_ids', 'nf_ear_idx']).then(({ nf_ear_ids, nf_ear_idx }) => {
        if (nf_ear_ids?.length && nf_ear_idx > 0) earResumeOnListingPage();
      });
    });
  }

  maybeResumeHunt().then(() => {
    if (!window._nfHuntResumed) setTimeout(() => detectAndFill(), 1500);
  });
  setTimeout(() => { if (!S.panelRoot) detectAndFill(); }, 1600);

  // Handle messages from the background worker
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'naukri_hunt_trigger') {
      startHunt();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'naukri_stop_hunt') {
      stopHunt();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type !== 'naukri_resume_refresh') return false;
    const inp = document.getElementById('attachCV');
    if (!inp) { sendResponse({ ok: false, error: 'No #attachCV' }); return false; }
    try {
      const bytes = Uint8Array.from(atob(msg.b64), c => c.charCodeAt(0));
      const file  = new File([bytes], msg.name, { type: 'application/pdf', lastModified: Date.now() });
      const dt    = new DataTransfer();
      dt.items.add(file);
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return false;
  });
})();
