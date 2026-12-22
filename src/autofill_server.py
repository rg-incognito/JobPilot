"""
JobFill local server - feeds the Chrome extension (extension/) with Rohit's profile, the answer bank,
and the tailored resume / cover letter for whichever job the open application page belongs to.

  python src/autofill_server.py            # serves on http://127.0.0.1:8765 (localhost only)

Endpoints (only reachable from the extension: requests carrying a web-page Origin are refused):
  GET  /health                 -> {"ok": true}
  POST /context {"urls": [...]} -> profile, rules, matched job, resume + cover letter (base64)
  POST /report  {"job_id", "url", "report"} -> writes applications/<id>/form_report.json
                                  (or data/form_reports/<host>.json when no job matched)
  POST /applied {"job_id"} -> confirmation seen after Rohit's Submit: status applied + data/applied_log.csv
  POST /learn   {"job_id", "url", "items": [{label, kind, value}]} -> answers Rohit typed/picked himself.
                Short / choice answers -> data/learned.json (reused on every form, exact question match).
                Long free text or questions naming the company -> applications/<id>/answers.json only.
"""
import base64, collections, csv, json, os, re, subprocess, sys, threading, time, uuid as _uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

# ANSI colours for hunt log terminal output
_ANSI = {'INFO': '\033[0m', 'OK': '\033[32m', 'SKIP': '\033[33m',
         'ERR': '\033[31m', 'Q': '\033[36m', 'WAIT': '\033[90m'}
_RESET = '\033[0m'

# ── In-memory log ring buffer (server + extension logs, max 300 entries) ──────
_LOG_BUF: collections.deque = collections.deque(maxlen=300)
_LOG_LOCK = threading.Lock()
_LOG_SEQ  = 0

_ANSI_RE = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]')

def _clean_log_text(v, limit=2000) -> str:
    """Coerce any value to a safe str: strip ANSI/control chars (keep \\n, \\t), cap length."""
    if v is None:
        return ''
    if not isinstance(v, str):
        try:
            v = json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else str(v)
        except Exception:
            v = repr(v)
    v = _ANSI_RE.sub('', v)
    v = re.sub(r'[\x00-\x08\x0b\x0c\x0d\x0e-\x1f\x7f]', '', v)
    return v[:limit]

def _add_log(source: str, level: str, msg: str, extra: dict = None):
    """Append an entry to the in-memory log buffer (thread-safe)."""
    global _LOG_SEQ
    entry = {
        "ts":  time.strftime('%H:%M:%S'),
        "source": _clean_log_text(source, 20) or 'server',   # 'server' or 'extension'
        "level": (_clean_log_text(level, 10) or 'INFO').upper(),
        "msg": _clean_log_text(msg, 2000),
    }
    if extra:
        entry.update({k: (v if isinstance(v, (int, float)) else _clean_log_text(v, 200))
                      for k, v in extra.items() if v is not None and k not in entry and k != "seq"})
    with _LOG_LOCK:
        _LOG_SEQ += 1
        entry["seq"] = _LOG_SEQ
        _LOG_BUF.append(entry)

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get('JOBFILL_PORT', '8765'))

# Resolve claude CLI once at startup — prefer claude.exe over .CMD wrappers
def _find_claude() -> str:
    import shutil
    full = shutil.which("claude")
    if full:
        # If the resolved path is a .CMD wrapper, look for claude.exe next to it
        if full.upper().endswith(".CMD"):
            exe = Path(full).parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
            if exe.exists():
                return str(exe)
        return full
    for p in [
        Path.home() / ".local" / "bin" / "claude.exe",
        Path.home() / ".local" / "bin" / "claude",
    ]:
        if p.exists():
            return str(p)
    import glob
    env_bin = os.environ.get("CLAUDE_BIN")
    if env_bin and Path(env_bin).exists():
        return env_bin
    # nvm / volta / npm-global installs are not on PATH for desktop-launched servers
    cands = sorted(glob.glob(str(Path.home() / ".nvm" / "versions" / "node" / "*" / "bin" / "claude")), reverse=True)
    cands += [str(Path.home() / ".claude" / "local" / "claude"), str(Path.home() / ".volta" / "bin" / "claude"),
              "/usr/local/bin/claude", "/usr/bin/claude", str(Path.home() / ".npm-global" / "bin" / "claude")]
    for c in cands:
        if os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return "claude"  # will fail at call time with a clear FileNotFoundError

CLAUDE_CMD = _find_claude()
print(f"[server] claude CLI: {CLAUDE_CMD}", flush=True)


def active_profile_dir() -> Path:
    """Return the directory for the currently active profile (profiles/<name>/ or data/ as fallback)."""
    try:
        cfg = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
        name = cfg.get("active_profile", "")
        if name:
            d = ROOT / "profiles" / name
            if d.exists():
                return d
    except Exception:
        pass
    return ROOT / "data"


def list_profiles():
    """Return (profiles_list, active_name)."""
    p = ROOT / "profiles"
    profiles = sorted(d.name for d in p.iterdir() if d.is_dir()) if p.exists() else []
    try:
        active = json.loads((ROOT / "config.json").read_text(encoding="utf-8")).get("active_profile", "")
    except Exception:
        active = ""
    return profiles, active


def switch_profile(name: str) -> bool:
    """Update config.json active_profile. Returns True on success."""
    if not name or not (ROOT / "profiles" / name).exists():
        return False
    cfg_path = ROOT / "config.json"
    try:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["active_profile"] = name
        cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")
        return True
    except Exception:
        return False
MAX_BODY = 5 * 1024 * 1024
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}

COUNTRY_SALARY_KEY = {"United Kingdom": "UK/London", "UK": "UK/London"}
CITY_COUNTRY = [
    (r"berlin|munich|münchen|hamburg|frankfurt|cologne|köln|stuttgart|germany|deutschland", "Germany"),
    (r"amsterdam|rotterdam|utrecht|eindhoven|the hague|netherlands", "Netherlands"),
    (r"dublin|cork|ireland", "Ireland"),
    (r"london|manchester|edinburgh|cambridge|united kingdom|\buk\b", "UK"),
    (r"warsaw|warszawa|krakow|kraków|wroclaw|wrocław|gdansk|poland", "Poland"),
    (r"tokyo|osaka|fukuoka|japan", "Japan"),
    (r"helsinki|espoo|finland", "Finland"),
    (r"singapore", "Singapore"),
    (r"pune|mumbai|bangalore|bengaluru|hyderabad|chennai|delhi|noida|gurgaon|gurugram|kolkata|ahmedabad|india|naukri", "India"),
]


def load_jobs():
    p = ROOT / "data" / "jobs.csv"
    if not p.exists():
        return []
    with open(p, encoding="utf-8") as f:
        return list(csv.DictReader(f))


def match_job(urls):
    """Find the job whose ATS id appears in one of the page URLs (top tab URL or iframe URL)."""
    urls = [u for u in urls if u]
    best = None
    for job in load_jobs():
        parts = job["job_id"].split("-", 2)
        if len(parts) < 3:
            continue
        tail = parts[2]
        if len(tail) < 6:
            continue
        rx = re.compile(r"(?<![\w-])" + re.escape(tail) + r"(?![\w])", re.I)
        if any(rx.search(u) for u in urls):
            has_app = (ROOT / "applications" / job["job_id"]).exists()
            if best is None or (has_app and not best[1]):
                best = (job, has_app)
    if best:
        return best[0]
    # fall back to application folders (jobs.csv may have been refreshed without the job)
    for jf in (ROOT / "applications").glob("*/job.json"):
        job = json.loads(jf.read_text(encoding="utf-8"))
        if any(job.get("url") and job["url"].split("?")[0].rstrip("/") in u for u in urls):
            return job
    return None


def b64(path: Path):
    return base64.b64encode(path.read_bytes()).decode()


def build_context(urls, page_text=""):
    pdir = active_profile_dir()
    profile = json.loads((pdir / "profile.json").read_text(encoding="utf-8"))
    rules = overridden_rules(json.loads((pdir / "answers.json").read_text(encoding="utf-8"))["rules"])
    job = match_job(urls)
    ctx = {"profile": profile, "rules": rules, "job": job, "app_rules": [], "resume": None, "cover": None,
           "learned_rules": learned_rules()}

    country = (job or {}).get("country") or ""
    if not country:
        hay = " ".join(urls) + " " + page_text[:4000]
        for rx, c in CITY_COUNTRY:
            if re.search(rx, hay, re.I):
                country = c
                break
    ctx["country"] = country
    sal = profile.get("salary_expectations_by_location", {})
    ask = sal.get(COUNTRY_SALARY_KEY.get(country, country), "")
    ctx["salary_ask"] = ask
    ctx["why_country"] = profile.get("why_country_scripts", {}).get(country, "")

    # Rohit (2026-11-02): "i really dont want to submit them on own". Jobs the autopilot verified (to_submit) are
    # submitted by JobFill itself in his Chrome. If a CAPTCHA / emailed code appears, the tab stays open for him.
    ctx["autosubmit"] = False
    if job:
        try:
            st = json.loads((ROOT / "data" / "autopilot_state.json").read_text(encoding="utf-8")).get(job["job_id"], {})
            cfg = json.loads((ROOT / "config.json").read_text(encoding="utf-8")).get("autopilot", {})
            ctx["autosubmit"] = bool(st.get("to_submit")) and cfg.get("chrome_submit", True) and job.get("status") == "ready"
        except Exception:
            pass

    fname_prefix = profile.get("legal_name", "").replace(" ", "_") or "Resume"
    app_dir = ROOT / "applications" / job["job_id"] if job else None
    if app_dir and app_dir.exists():
        pdfs = [p for p in app_dir.glob(f"{fname_prefix}_*.pdf") if "cover" not in p.name.lower()]
        if not pdfs:  # fallback: any non-cover PDF
            pdfs = [p for p in app_dir.glob("*.pdf") if "cover" not in p.name.lower()]
        if pdfs:
            ctx["resume"] = {"name": pdfs[0].name, "type": "application/pdf", "b64": b64(pdfs[0])}
        cl = app_dir / f"{fname_prefix}_Cover_Letter.txt"
        if not cl.exists():
            cl = app_dir / "cover_letter.txt"
        if cl.exists():
            ctx["cover"] = {"name": cl.name, "type": "text/plain", "b64": b64(cl),
                            "text": cl.read_text(encoding="utf-8")}
        ans = app_dir / "answers.json"
        if ans.exists():
            data = json.loads(ans.read_text(encoding="utf-8"))
            if isinstance(data, dict) and "rules" not in data:   # simple {"question text": "answer"} map
                data = [{"q": re.escape(k.lower().strip()[:80]), "a": v} for k, v in data.items()]
            elif isinstance(data, dict):
                data = data["rules"]
            ctx["app_rules"] = data
    if ctx["resume"] is None:
        # Look for any PDF in the profile dir first, then fall back to the global master
        profile_pdfs = sorted(pdir.glob("*.pdf")) if pdir else []
        for m in (profile_pdfs + [ROOT / "resume" / "master.pdf"]):
            if m.exists():
                rname = fname_prefix + "_Resume.pdf" if fname_prefix != "Resume" else "Resume.pdf"
                ctx["resume"] = {"name": rname, "type": "application/pdf", "b64": b64(m)}
                break
    return ctx


def save_report(body):
    job_id = body.get("job_id")
    if job_id is not None and (not isinstance(job_id, str) or not JOB_ID_RX.match(job_id)):
        job_id = None
    report = body.get("report") or {}
    if not isinstance(report, dict):
        raise ValueError("report must be an object")
    for k in ("needs", "consent", "filled"):
        if k in report and not isinstance(report[k], list):
            raise ValueError(f"report.{k} must be a list")
    report["url"] = body.get("url")
    report["saved_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    if job_id and (ROOT / "applications" / job_id).exists():
        out = ROOT / "applications" / job_id / "form_report.json"
    else:
        host = re.sub(r"[^\w.-]", "_", urlparse(body.get("url") or "").netloc or "unknown")
        out = ROOT / "data" / "form_reports" / f"{host}.json"
        out.parent.mkdir(parents=True, exist_ok=True)
    # merge per frame: Greenhouse embeds etc. report from several frames
    old = {}
    if out.exists():
        try:
            old = json.loads(out.read_text(encoding="utf-8"))
        except Exception:
            old = {}
    frames = old.get("frames", {}) if old.get("url_top") == body.get("url_top") else {}
    frames[str(body.get("frame_url") or "top")] = report
    merged = {"job_id": job_id, "url_top": body.get("url_top"), "saved_at": report["saved_at"], "frames": frames}
    frames = {k: v for k, v in frames.items() if isinstance(v, dict)}
    needs = [f for fr in frames.values() for f in fr.get("needs", [])]
    consent = [f for fr in frames.values() for f in fr.get("consent", [])]
    merged["summary"] = {"filled": sum(len(fr.get("filled", [])) for fr in frames.values()),
                         "needs_input": len(needs), "consent_for_rohit": len(consent)}
    out.write_text(json.dumps(merged, indent=2, ensure_ascii=False), encoding="utf-8")
    return str(out.relative_to(ROOT))


def _learned_path() -> Path:
    d = active_profile_dir()
    return d / "learned.json"

JOB_ID_RX = re.compile(r"^(?!\.)[\w.-]{3,120}$")
LONG_ANSWER = 150          # longer free text is usually specific to one company / role


def norm_q(s):
    return re.sub(r"\s+", " ", str(s or "").replace("*", "")).strip().lower()


_LEARN_LOCK = threading.RLock()


def load_learned():
    try:
        return json.loads(_learned_path().read_text(encoding="utf-8"))
    except Exception:
        return {"_note": "Answers typed or picked on application forms (learned by JobFill). "
                         "Edit or delete entries freely.", "answers": {}}


def synonyms(v):
    """Extra option patterns so an answer picked on one form matches the wording on other forms."""
    l = v.lower()
    out = []
    if re.fullmatch(r"(cis ?(gender)? ?)?(male|man)", l):
        out.append(r"^(cis ?(gender)? ?)?(male|man)\b")
    elif re.fullmatch(r"(cis ?(gender)? ?)?(female|woman)", l):
        out.append(r"^(cis ?(gender)? ?)?(female|woman)\b")
    if re.search(r"(?<!american )\bindian\b", l):
        out += [r"^(?!.*american indian).*\bindian\b", r"south asian", r"^asian\b(?!.*(chinese|pakistani|bangladeshi|any other|other asian))"]
    elif re.search(r"south asian", l):
        out += [r"south asian", r"^asian\b"]
    if re.search(r"heterosexual|straight", l):
        out.append(r"heterosexual|straight")
    if re.fullmatch(r"(yes|no)\b.*", l):
        out.append("^" + l.split()[0] + r"\b")
    if re.search(r"not a (protected )?veteran|i am not a", l):
        out.append(r"not a (protected )?veteran|^i am not\b")
    return out


def overridden_rules(rules):
    """Rohit's corrections to a generic rule (e.g. eeo_gender) replace that rule's answer on every form."""
    ov = load_learned().get("overrides", {})
    out = []
    for r in rules:
        o = ov.get(r.get("id"))
        if o and o.get("values"):
            r = dict(r)
            vals = o["values"]
            r["a"] = vals[0]
            exact = "|".join("^" + re.escape(x.strip().lower()) + "$" for x in vals)
            r["pick"] = "||".join([exact] + [p for x in vals for p in synonyms(x)])
            r.pop("choice_only", None)
            r.pop("avoid", None)
            r["_learned"] = True
        out.append(r)
    return out


def learned_rules():
    out = []
    for k, e in load_learned().get("answers", {}).items():
        if not e.get("a"):
            continue
        r = {"id": "learned", "q": "^" + re.escape(k[:120]), "a": e["a"]}
        if " | " in e["a"]:                     # multi-select: accept any of the picked options
            r["pick"] = "|".join("^" + re.escape(x.strip().lower()) + "$" for x in e["a"].split(" | "))
        out.append(r)
    return out


def save_learned(body):
    with _LEARN_LOCK:
        return _save_learned(body)


def _save_learned(body):
    job_id = str(body.get("job_id") or "")
    app_dir = ROOT / "applications" / job_id if JOB_ID_RX.match(job_id) else None
    if app_dir and not app_dir.is_dir():
        app_dir = None
    company = ""
    if app_dir and (app_dir / "job.json").exists():
        try:
            company = json.loads((app_dir / "job.json").read_text(encoding="utf-8")).get("company", "")
        except Exception:
            pass
    company_l = company.lower().strip()
    host = urlparse(body.get("url") or "").netloc
    data = load_learned()
    ans = data.setdefault("answers", {})
    ovs = data.setdefault("overrides", {})
    base_rules = {r.get("id"): r for r in json.loads((active_profile_dir() / "answers.json").read_text(encoding="utf-8"))["rules"]}
    job_answers, saved = {}, {"global": 0, "job": 0, "rule": 0}
    items = body.get("items") or []
    if not isinstance(items, list):
        raise ValueError("items must be a list")
    for it in items[:60]:
        if not isinstance(it, dict):
            continue
        label = re.sub(r"\s+", " ", str(it.get("label", ""))).strip()[:300]
        value = str(it.get("value", "")).strip()[:4000]
        if len(label) < 3 or not value:
            continue
        rule = base_rules.get(it.get("rule"))
        templated = bool(rule and "{" in (str(rule.get("a", "")) + str(rule.get("pick", ""))))  # job_city, salary...
        # a correction of a generic rule's answer (gender, ethnicity, relocation...) becomes the new answer everywhere
        if rule and not templated and not rule.get("never") and not rule.get("ack") and len(value) <= LONG_ANSWER:
            o = ovs.setdefault(rule["id"], {"values": []})
            o["values"] = [value] + [x for x in o["values"] if x.lower() != value.lower()][:9]
            o["last"] = time.strftime("%Y-%m-%d")
            o.setdefault("replaced", it.get("old"))
            saved["rule"] += 1
        job_specific = templated or (it.get("kind") == "text" and len(value) > LONG_ANSWER) or (
            len(company_l) > 2 and company_l in label.lower())
        if job_specific:
            if app_dir:
                job_answers[label] = value
                saved["job"] += 1
            continue
        k = norm_q(label)
        old = ans.get(k, {})
        ans[k] = {"q": label, "a": value, "kind": it.get("kind"), "seen": old.get("seen", 0) + 1,
                  "first": old.get("first") or time.strftime("%Y-%m-%d"), "last": time.strftime("%Y-%m-%d"),
                  "from": host, "job_id": job_id or None}
        saved["global"] += 1
    if saved["global"] or saved["rule"]:
        _atomic_write(_learned_path(), json.dumps(data, indent=1, ensure_ascii=False))
    if job_answers:
        f = app_dir / "answers.json"
        cur = {}
        if f.exists():
            try:
                cur = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                cur = {}
        if isinstance(cur, dict) and "rules" not in cur:
            cur.update(job_answers)
            f.write_text(json.dumps(cur, indent=2, ensure_ascii=False), encoding="utf-8")
    return saved


def mark_applied(body):
    """The extension saw an ATS confirmation after Rohit clicked Submit: mark the job applied + log it."""
    import csv, subprocess, sys
    from datetime import date
    job_id = str(body.get("job_id") or "")
    if not JOB_ID_RX.match(job_id):
        return False
    rows = list(csv.DictReader(open(ROOT / "data" / "jobs.csv", encoding="utf-8")))
    row = next((r for r in rows if r["job_id"] == job_id), None)
    if not row or row["status"] in ("applied", "interview", "offer", "rejected"):
        return False
    how = "jobfill-auto" if body.get("how") == "jobfill-auto" else "submit-queue"
    who = "submitted by JobFill (auto)" if how == "jobfill-auto" else "submitted by Rohit"
    subprocess.run([sys.executable, str(ROOT / "src" / "app.py"), "status", job_id, "applied",
                    f"{who} {date.today()} (confirmation seen by JobFill)"], cwd=ROOT, check=True)
    led = ROOT / "data" / "applied_log.csv"
    new = not led.exists()
    with open(led, "a", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        if new:
            w.writerow(["date", "job_id", "company", "how"])
        w.writerow([str(date.today()), job_id, row["company"], how])
    st = ROOT / "data" / "autopilot_state.json"
    if st.exists():
        s = json.loads(st.read_text(encoding="utf-8"))
        if job_id in s:
            s[job_id]["to_submit"] = False; s[job_id]["result"] = "applied"
            st.write_text(json.dumps(s, indent=1), encoding="utf-8")
    return True


CHATBOT_NEEDS   = ROOT / "data" / "chatbot_needs.json"
CHATBOT_ANSWERS = ROOT / "data" / "chatbot_answers.json"


# ── QA cache helpers ──────────────────────────────────────────────────────────
def _qa_cache_path() -> Path:
    return active_profile_dir() / "qa_cache.json"

def _normalize_q(q: str) -> str:
    return re.sub(r'[^\w ]+|_', ' ', q.lower()).strip()[:150]   # \w keeps non-Latin text distinct (was a-z0-9: all Hindi/Japanese questions collided on key '')

def _load_qa_cache() -> dict:
    p = _qa_cache_path()
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}

def _atomic_write(path: Path, text: str):
    tmp = path.with_name(path.name + f".{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)

def _save_qa_cache(cache: dict):
    _atomic_write(_qa_cache_path(), json.dumps(cache, indent=2, ensure_ascii=False))

_REFUSAL_RX = re.compile(
    r"\bi (can't|cannot|can not|am unable to|am not able to) (answer|determine|say|tell|provide|find|confirm)"
    r"|\bi (don't|do not) (know|have (enough |any |the )?(information|details|data|record))"
    r"|\bi have no (information|data|details|record|way)"
    r"|\bi'?m not (sure|certain|able to (answer|determine|say))"
    r"|\bnot sure\b|\bunable to (answer|determine)\b|\binsufficient (information|data)\b"
    r"|\bnot (available|mentioned|specified) in (the|her|his) (profile|resume)\b"
    r"|\bno information\b|\bnothing in the (profile|resume)\b", re.I)


def _is_flagged(answer: str) -> bool:
    """True when the reply is a refusal / 'cannot answer' rather than an answer (e.g. 'No, I have not worked at X' is an answer)."""
    return bool(_REFUSAL_RX.search(answer or ""))


_CB_LOCK = threading.RLock()            # guards chatbot_needs / chatbot_answers / qa_cache read-modify-write
_CLAUDE_SEM = threading.Semaphore(3)    # cap concurrent `claude -p` processes
_FLAG = "FLAG"                          # sentinel stored as the answer when Claude cannot / did not answer
_CLAUDE_CWD = None

def _claude_cwd() -> str:
    """Neutral cwd outside the project (so CLAUDE.md is not loaded). TEMP is Windows-only; use tempfile."""
    import tempfile
    return tempfile.gettempdir()

def _run_claude(prompt: str, timeout: int):
    """Run `claude -p`. Returns (stdout, "") on success or (None, error_text). Kills the whole process group on timeout."""
    import signal
    global CLAUDE_CMD
    if CLAUDE_CMD == "claude":
        CLAUDE_CMD = _find_claude()          # PATH may have changed since startup
    with _CLAUDE_SEM:
        try:
            kw = {"start_new_session": True} if os.name == "posix" else {}
            p = subprocess.Popen([CLAUDE_CMD, "-p", prompt, "--model", "claude-haiku-5-5", "--allowedTools", ""],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True, encoding="utf-8", errors="replace", cwd=_claude_cwd(), **kw)
        except FileNotFoundError:
            return None, f"claude not found at: {CLAUDE_CMD}"
        except Exception as e:
            return None, f"spawn error: {e}"
        try:
            out, err = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                if os.name == "posix": os.killpg(p.pid, signal.SIGKILL)
                else: p.kill()
            except Exception:
                pass
            try: p.communicate(timeout=5)
            except Exception: pass
            return None, f"timeout after {timeout}s"
    out = (out or "").strip()
    if p.returncode != 0:
        # on failure the CLI prints errors ("Invalid API key", "credit balance too low") to stdout: never use as an answer
        return None, f"exit {p.returncode}: {(err or out).strip()[:160]}"
    if not out:
        return None, f"empty reply: {(err or '').strip()[:120]}"
    return out, ""

def _opt_norm(t: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s+#/.-]", " ", str(t).lower())).strip().rstrip(".").strip()

def _match_option(ans: str, options: list):
    """Map a free-form model reply onto one of the exact option strings, or None."""
    la = _opt_norm(ans)
    if not la:
        return None
    on = [(o, _opt_norm(o)) for o in options]
    for o, n in on:
        if n == la: return o
    for o, n in sorted(on, key=lambda x: -len(x[1])):          # "Yes, I agree" -> option "Yes"
        if n and (la.startswith(n + " ")): return o
    cands = [o for o, n in on if n and n.startswith(la + " ")]  # "yes" -> sole option "Yes, I am"
    if len(cands) == 1: return cands[0]
    cands = [o for o, n in on if n and re.search(r"(^| )" + re.escape(n) + r"( |$)", la)]
    if len(cands) == 1: return cands[0]
    return None

_META_RX = re.compile(r"\b(her|his|their) (resume|cv|profile)\b|\b(the|this) (resume|cv|candidate|applicant|profile)\b|\b(resume|profile) (lists|shows|states|mentions|does not|doesn't|has no)\b", re.I)


def _clean_answer(ans: str, options: list, qtype: str) -> str:
    """(see below)"""
    """Strip markdown fences / quotes / 'Answer:' labels; map option answers to exact option text; FLAG if impossible."""
    a = (ans or "").strip()
    a = re.sub(r"^```[A-Za-z]*\s*\n?", "", a)
    a = re.sub(r"\n?```\s*$", "", a).strip()
    a = re.sub(r"^\s*(final answer|answer|reply|response)\s*[:\-]\s*", "", a, flags=re.I)
    a = re.sub(r"^\*\*(.+?)\*\*$", r"\1", a, flags=re.S).strip()
    if len(a) >= 2 and a[0] == a[-1] and a[0] in "\"'`":
        a = a[1:-1].strip()
    if not a or a.strip().strip(".!").upper() == _FLAG:
        return _FLAG
    # Model reasoned out loud and ended with the sentinel ("...Per the rules, that means FLAG.\n\nFLAG"): still a flag
    if re.search(r"(^|\n)\s*\**FLAG\**\s*[.!]?\s*$", a) and (len(a) > 40 or "\n" in a):
        return _FLAG
    # The model talked ABOUT the applicant instead of answering as them ("Her resume lists ...", "the candidate has ..."),
    # or said Yes while admitting there is no such experience: never send that to a recruiter.
    if _META_RX.search(a) or re.match(r"^\W*yes\b", a, re.I) and re.search(r"\b(no|not any|without|nothing)\b[^.\n]{0,40}\b(experience|exposure|work)\b[^.\n]{0,30}\b(listed|mentioned|found|in (the |her |his )?(resume|profile))", a, re.I):
        return _FLAG
    if options:
        if qtype == "multi_chips":
            picks = []
            for part in re.split(r"\s*\|\s*|\n", a):
                m = _match_option(part, options)
                if m and m not in picks: picks.append(m)
            return " | ".join(picks) if picks else _FLAG
        m = _match_option(a.split("\n")[0] if _match_option(a.split("\n")[0], options) else a, options)
        return m if m else _FLAG
    return a

def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default
    except Exception:
        return default

def _store_chatbot_answer(qid: str, answer: str):
    with _CB_LOCK:
        data = _read_json(CHATBOT_ANSWERS, {})
        if not isinstance(data, dict): data = {}
        data[qid] = answer
        _atomic_write(CHATBOT_ANSWERS, json.dumps(data, indent=1, ensure_ascii=False))


_RESUME_CACHE = {}   # path -> (mtime, text)


def _resume_text(pdir) -> str:
    """Text of the active profile's resume PDF (cached by mtime). Empty string if unavailable."""
    try:
        pdfs = sorted(Path(pdir).glob("*.pdf"))
        if not pdfs:
            return ""
        pdf = pdfs[0]
        mt = pdf.stat().st_mtime
        hit = _RESUME_CACHE.get(str(pdf))
        if hit and hit[0] == mt:
            return hit[1]
        from pypdf import PdfReader
        text = "\n".join((pg.extract_text() or "") for pg in PdfReader(str(pdf)).pages).strip()
        text = re.sub(r"[ \t]+", " ", text)[:6000]
        _RESUME_CACHE[str(pdf)] = (mt, text)
        return text
    except Exception as e:
        print(f"\033[33m[claude] resume text unavailable: {e!r}\033[0m", flush=True)
        return ""


def _claude_answer_question(qid: str, question: str, options: list, job_id: str, qtype: str = "chips"):
    """Background thread: calls `claude -p` to answer a chatbot question, writes to chatbot_answers.json."""
    try:
        pdir = active_profile_dir()
        profile = json.loads((pdir / "profile.json").read_text(encoding="utf-8"))
    except Exception:
        profile = {}
    name        = profile.get("legal_name", "the applicant")
    title       = profile.get("current_title", "")
    employer    = profile.get("current_employer", "")
    yr          = profile.get("years_experience", "")
    city        = profile.get("city", "")
    nationality = profile.get("nationality", "Indian")
    passport    = profile.get("passport", {}).get("valid", False)
    linkedin    = profile.get("linkedin", "")
    phone       = profile.get("phone", "")
    email       = profile.get("email", "")
    edu         = profile.get("education", {})
    degree      = edu.get("degree", "")
    degree_level = edu.get("degree_level", degree)
    school      = edu.get("school_short") or edu.get("school", "")
    grad_yr     = edu.get("end_year", "")
    grad_mo     = edu.get("end_month", "")
    start_yr    = edu.get("start_year", "")
    notice      = profile.get("notice_period_days", "")
    notice_mo   = profile.get("notice_period_months", round(int(notice)/30) if notice else "")
    ctc         = profile.get("current_ctc_lpa", "")
    exp_ctc     = profile.get("expected_ctc_lpa", "")
    gender      = profile.get("gender", "")
    dob         = profile.get("date_of_birth", "")
    pan         = profile.get("pan", "")
    pronoun     = "she" if str(gender).lower() in ("female", "f") else "he"
    marital     = profile.get("marital_status", "")
    differently_abled = profile.get("differently_abled", False)
    requires_sponsorship = profile.get("requires_sponsorship", False)
    relocate    = profile.get("work_mode", [])

    # Derive current age from DOB
    age_str = ""
    if dob:
        try:
            from datetime import date as _date
            bd = _date.fromisoformat(dob)
            today = _date.today()
            age = today.year - bd.year - ((today.month, today.day) < (bd.month, bd.day))
            age_str = f"{age} years old"
        except Exception:
            pass

    work_auth_india = "Authorised to work in India"
    work_auth_abroad = ("Will require employer visa sponsorship"
                        if requires_sponsorship else "Authorised to work (no sponsorship needed)")
    profile_block = (
        f"Name: {name}\n"
        f"Gender: {gender}\n"
        f"Marital status: {marital}\n"
        f"Date of birth: {dob} ({age_str})\n"
        f"Phone: {phone}\n"
        f"Email: {email}\n"
        f"Nationality: {nationality} (Indian citizen)\n"
        f"Has valid passport: {'Yes' if passport else 'No'}\n"
        f"Work authorization (India): {work_auth_india}\n"
        f"Work authorization (abroad): {work_auth_abroad}\n"
        f"Location: {city}, Maharashtra, India\n"
        f"LinkedIn: {linkedin}\n\n"
        f"Education:\n"
        f"  Degree: {degree} ({degree_level})\n"
        f"  Institution: {school}\n"
        f"  Duration: {start_yr} – {grad_mo} {grad_yr} (COMPLETED)\n\n"
        f"Work experience ({yr} years total):\n"
        f"  Current: {title} at {employer} ({city})\n\n"
        f"Job preferences:\n"
        f"  Notice period: {notice} days ({notice_mo} months)\n"
        f"  Current CTC: {ctc} LPA\n"
        f"  Expected CTC: {exp_ctc} LPA\n"
        f"  PAN: {pan}\n"
        f"  Differently abled: {'Yes' if differently_abled else 'No'}\n\n"
        f"Key assumptions to use when answering:\n"
        f"  - For work authorisation / visa (India): 'Authorised to work'\n"
        f"  - For work authorisation (outside India): '{work_auth_abroad}'\n"
        f"  - For gender: {gender}\n"
        f"  - For marital status: {marital}\n"
        f"  - For differently abled / disability: {'Yes' if differently_abled else 'No'}\n"
        f"  - For fresher/experienced: Experienced\n"
        f"  - For highest qualification: {degree_level} ({degree})\n"
        f"  - For current salary: {ctc} LPA\n"
        f"  - For expected salary: {exp_ctc} LPA\n"
        f"  - For notice period: {notice} days / {notice_mo} months\n"
        f"  - For relocation (ANY question about relocating): always Yes\n"
        f"  - For 'living in / ready to relocate to Pune': Yes ({pronoun} is in Pune)\n"
        f"  - For 'willing to relocate to [any Indian city]': Yes, open to relocation\n"
        f"  - For immediate joiner: No, {notice} days notice\n"
        f"  - For years of relevant experience: ~{yr} years\n"
    )

    opts_str = ""
    if options:
        if qtype == "multi_chips":
            opts_str = (
                f"\nOptions (multi-select — pick ALL that apply, joined by ' | ', EXACTLY as written): "
                f"{' | '.join(options[:15])}"
            )
        else:
            opts_str = f"\nOptions (pick one EXACTLY as written, no rephrasing): {' | '.join(options[:10])}"

    pick_rule = (
        "- Options given (multi-select) → reply with ALL applicable options joined by ' | ', exact text.\n"
        if qtype == "multi_chips" else
        "- Options given → reply with ONLY the exact option text that best fits.\n"
    )
    _rt = _resume_text(pdir) if 'pdir' in locals() else ""
    resume_block = (f"=== RESUME (full text: the source of truth for employment history, employers, skills, projects) ===\n"
                    f"{_rt}\n\n") if _rt else ""
    prompt = (
        f"Fill in a job application form field for the applicant whose profile is below.\n"
        f"Output ONLY the answer — a single value or 1-2 sentences. No preamble, no reasoning, no labels.\n\n"
        f"=== APPLICANT PROFILE ===\n{profile_block}\n"
        f"{resume_block}"
        f"{opts_str}\n\n"
        f"Question: {question}\n\n"
        f"Rules:\n"
        f"{pick_rule}"
        f"- Free text → reply with 1-2 sentences max, truthful, using only the profile above.\n"
        f"- Use the 'Key assumptions' section to answer standard questions confidently.\n"
        f"- Employment-history questions (previously/ever employed or worked at <company>, former employee, worked here before): "
        f"answer from the RESUME work experience. If the company appears there (current OR past employer) the answer is Yes "
        f"(for free text say so briefly, e.g. 'Yes, currently at <company>'). If it is not listed anywhere in the resume the answer is "
        f"No (for free text: 'No, I have not worked at <company>'). Never reply FLAG for these questions.\n"
        f"- Skills/experience questions: answer from the profile and RESUME only; never claim a skill or years that are not there.\n"
        f"- If a question cannot be answered from the profile and resume, reply with the word: FLAG"
    )
    print(f"\033[36m[claude] → [{qid[:8]}] profile={name} | Q: {question[:70]}\033[0m", flush=True)
    if options:
        print(f"\033[36m[claude]   opts: {' | '.join(options[:6])}\033[0m", flush=True)
    t0 = time.time()
    answer, err = None, ""
    for attempt in (1, 2):
        answer, err = _run_claude(prompt, 45)
        if answer or err.startswith(("timeout", "claude not found")) or time.time() - t0 > 15:
            break
        time.sleep(1)   # transient empty reply / non-zero exit: retry once
    elapsed = round(time.time() - t0, 1)
    if not answer:
        print(f"\033[31m[claude] ✗ [{qid[:8]}] {err} ({elapsed}s)\033[0m", flush=True)
        _add_log('server', 'ERR', f"Claude [{qid[:8]}] failed: {err[:100]}")
        _store_chatbot_answer(qid, _FLAG)   # fail fast: extension falls back to manual instead of waiting 50s
        return
    answer = _clean_answer(answer, options, qtype)
    flagged = answer == _FLAG or _is_flagged(answer)
    _store_chatbot_answer(qid, answer)
    if not flagged and _normalize_q(question):
        # Save to per-profile QA cache so the same question is never sent to Claude again
        try:
            with _CB_LOCK:
                cache = _load_qa_cache()
                cache[_normalize_q(question)] = {
                    "question": question, "answer": answer, "options": options,
                    "ts": int(time.time()), "source": "claude", "flagged": False,
                }
                _save_qa_cache(cache)
        except Exception as ce:
            print(f"\033[33m[cache] write error: {ce}\033[0m", flush=True)
    flag_warn = " ⚠ flagged" if flagged else ""
    print(f"\033[32m[claude] ✓ [{qid[:8]}] {elapsed}s → \"{answer[:70]}\"{flag_warn}\033[0m", flush=True)
    _add_log('server', 'OK' if not flagged else 'WAIT',
             f"Claude [{qid[:8]}] {elapsed}s → \"{answer[:60]}\"{flag_warn}")


def save_chatbot_question(body):
    if not str(body.get("question", "")).strip():
        raise ValueError("question required")
    qid = _uuid.uuid4().hex
    q = {
        "id": qid,
        "question": str(body.get("question", ""))[:500],
        "options": [str(o)[:100] for o in (body.get("options") or [])[:20]],
        "type": str(body.get("type", "text")),
        "job_id": str(body.get("job_id", "")),
        "ts": int(time.time()),
    }
    with _CB_LOCK:
        items = _read_json(CHATBOT_NEEDS, [])
        if not isinstance(items, list): items = []
        items.append(q)
        _atomic_write(CHATBOT_NEEDS, json.dumps(items[-200:], indent=1, ensure_ascii=False))
    kind = "chips" if q["options"] else "text"
    # Check QA cache first — skip Claude if we already know the answer (and it still fits the options offered now)
    nk = _normalize_q(q["question"])
    with _CB_LOCK:
        entry = _load_qa_cache().get(nk)
    if entry and entry.get("answer"):
        cached_ans = entry["answer"]
        if q["options"]:
            cached_ans = _clean_answer(cached_ans, q["options"], q["type"])   # exact option text, or FLAG
            if cached_ans == _FLAG:
                entry = None                                                  # stale for this option list: ask again
        if entry:
            _store_chatbot_answer(qid, _FLAG if entry.get("flagged") else cached_ans)
            print(f"\033[32m[cache] ✓ [{qid[:8]}] | {q['question'][:60]} → \"{cached_ans[:50]}\"\033[0m", flush=True)
            _add_log('server', 'OK', f"Cache hit → \"{cached_ans[:55]}\"", {"question": q['question'][:80]})
            return qid
    print(f"\033[90m[chatbot] [{qid[:8]}] type={kind} | {q['question'][:70]}\033[0m", flush=True)
    _add_log('server', 'WAIT', f"→ Claude [{qid[:8]}] | {q['question'][:70]}")
    # Answer asynchronously via Claude CLI
    t = threading.Thread(target=_claude_answer_question,
                         args=(qid, q["question"], q["options"], q["job_id"], q["type"]),
                         daemon=True)
    t.start()
    return qid


def get_chatbot_answer(qid):
    """Returns None while pending, else {"answer": str, "flagged": bool} (and removes it)."""
    with _CB_LOCK:
        data = _read_json(CHATBOT_ANSWERS, {})
        if not isinstance(data, dict) or qid not in data:
            return None
        answer = data.pop(qid)
        _atomic_write(CHATBOT_ANSWERS, json.dumps(data, indent=1, ensure_ascii=False))
        items = _read_json(CHATBOT_NEEDS, [])
        if isinstance(items, list):
            _atomic_write(CHATBOT_NEEDS, json.dumps([i for i in items if i.get("id") != qid], indent=1, ensure_ascii=False))
    flagged = str(answer).strip() == _FLAG or _is_flagged(str(answer))
    print(f"\033[32m[chatbot] delivered [{qid[:8]}] → \"{str(answer)[:60]}\"\033[0m", flush=True)
    return {"answer": "" if flagged else answer, "flagged": flagged}


def hunt_log(body):
    if not isinstance(body, dict):
        body = {'msg': body}
    level = _clean_log_text(body.get('level'), 10).upper() or 'INFO'
    msg   = _clean_log_text(body.get('msg'), 5000)
    idx   = body.get('job_idx')
    total = body.get('job_total')
    title = _clean_log_text(body.get('job_title'), 200)
    ts    = time.strftime('%H:%M:%S')
    color = _ANSI.get(level, _ANSI['INFO'])
    prefix = f'[Hunt {idx}/{total}]' if (idx is not None and total) else '[Hunt]'
    tpart  = f' "{title}"' if title else ''
    # Truncate very long messages in terminal but save full HTML to file
    display_msg = msg[:300] + '…' if len(msg) > 300 else msg
    print(f'{color}{ts} {prefix}{tpart} {display_msg}{_RESET}', flush=True)
    # Also add to the in-memory log buffer so the /logs page can show extension events
    _add_log('extension', level, f"{prefix}{tpart} {msg[:1500]}",
             {"job_idx": idx, "job_total": total, "job_title": title})
    if body.get('html') and isinstance(body['html'], str):
        log_dir = ROOT / 'data' / 'logs'
        log_dir.mkdir(parents=True, exist_ok=True)
        fname = log_dir / f'chatbot_debug_{time.strftime("%H%M%S")}.html'
        fname.write_text(body['html'], encoding='utf-8')
        print(f'{_ANSI["INFO"]}{ts} {prefix} HTML saved → {fname.name}{_RESET}', flush=True)


_HUNT_SCHED = {}   # published by the extension: {enabled, intervalMins, nextRun (epoch ms), running, updated}


def _set_hunt_schedule(body):
    if not isinstance(body, dict):
        return
    def num(v):
        return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None
    _HUNT_SCHED.clear()
    _HUNT_SCHED.update({"enabled": bool(body.get("enabled")), "intervalMins": num(body.get("intervalMins")),
                        "nextRun": num(body.get("nextRun")), "running": bool(body.get("running")),
                        "updated": int(time.time() * 1000)})


def save_ext_result(body):
    """A company-site application opened from Naukri finished (or stopped): log it + append data/ext_apply_log.csv."""
    import csv
    from datetime import datetime
    if not isinstance(body, dict):
        return False
    def clip(v, n=300):
        return re.sub(r"[\r\n,]+", " ", str(v or ""))[:n].strip()
    status = clip(body.get("status"), 20)
    if status not in ("applied", "review", "unsupported", "noform", "timeout", "closed", "notab", "lost"):
        return False
    row = [datetime.now().strftime("%Y-%m-%d %H:%M"), status, clip(body.get("host"), 80), clip(body.get("title"), 120),
           clip(body.get("url"), 300), clip(body.get("naukri_url"), 300), clip(body.get("note"), 120)]
    led = ROOT / "data" / "ext_apply_log.csv"
    with _CB_LOCK:
        new = not led.exists()
        with open(led, "a", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            if new:
                w.writerow(["when", "status", "host", "title", "company_url", "naukri_url", "note"])
            w.writerow(row)
    return True


_LOGS_PAGE_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live Logs</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font:12px/1.4 'Consolas','Courier New',monospace;background:#0a0f1a;color:#cbd5e1;padding:16px}
h1{font:600 15px system-ui,sans-serif;color:#f1f5f9;margin-bottom:4px}
.sub{font:12px system-ui;color:#64748b;margin-bottom:12px}
.sub a{color:#38bdf8;text-decoration:none}
.toolbar{display:flex;gap:8px;margin-bottom:10px;align-items:center;flex-wrap:wrap}
.filter-btn{font:11px system-ui;border:1px solid #334155;border-radius:5px;padding:3px 10px;
  cursor:pointer;background:#1e293b;color:#94a3b8}
.filter-btn.on{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
.pause-btn{font:11px system-ui;border:0;border-radius:5px;padding:4px 12px;cursor:pointer;
  background:#1e3a5f;color:#93c5fd;margin-left:auto}
.pause-btn.paused{background:#78350f;color:#fde68a}
.search{padding:4px 10px;background:#1e293b;border:1px solid #334155;border-radius:5px;
  color:#e2e8f0;font:12px 'Consolas',monospace;outline:none;width:200px}
#log{height:calc(100vh - 110px);overflow-y:auto;border:1px solid #1e293b;border-radius:6px;padding:6px}
.row{padding:2px 4px;border-radius:3px;display:flex;gap:8px;align-items:baseline}
.row:hover{background:#111f35}
.ts{color:#8b9bb0;white-space:nowrap;min-width:60px}
.src{font:10px system-ui;border-radius:3px;padding:1px 5px;white-space:nowrap;min-width:68px;text-align:center}
.src-server{background:#1e3a5f;color:#93c5fd}
.src-extension{background:#164e63;color:#67e8f9}
.msg{word-break:break-word;overflow-wrap:anywhere;white-space:pre-wrap;flex:1;min-width:0}
.OK{color:#22c55e}.WAIT{color:#fb923c}.ERR{color:#f87171}.Q{color:#38bdf8}
.INFO{color:#94a3b8}.SKIP{color:#a78bfa}
.empty{color:#8b9bb0;text-align:center;padding:40px;font:13px system-ui}
.sched{margin:6px 12px;padding:8px 12px;border-radius:8px;background:#16202e;border:1px solid #2b3a4f;color:#c9d6e6;font:13px system-ui}
.sched b{color:#fff;font-variant-numeric:tabular-nums;font-size:15px}
.sched.run{border-color:#2e7d4f;color:#8be0b0}.sched.off{color:#8b9bb0}
</style>
</head>
<body>
<h1>Live Logs</h1>
<div class="sub">
  Server + Extension &middot; auto-refreshes every 2s &nbsp;&middot;&nbsp;
  <a href="#" onclick="rows=[];render();return false">clear view</a> &nbsp;&middot;&nbsp;
  <a href="/review">Q&amp;A cache</a>
</div>
<div id="sched" class="sched">Scheduler: loading…</div>
<div class="toolbar">
  <button class="filter-btn on" data-src="all"   onclick="setFilter('all',this)">All</button>
  <button class="filter-btn"   data-src="server"    onclick="setFilter('server',this)">Server</button>
  <button class="filter-btn"   data-src="extension" onclick="setFilter('extension',this)">Extension</button>
  <input  class="search" id="search" placeholder="search…" oninput="render()">
  <button class="pause-btn" id="pbtn" onclick="togglePause()">⏸ Pause</button>
</div>
<div id="log"><div class="empty" id="empty">Waiting for logs…</div></div>
<script>
const EMPTY_EL = document.getElementById('empty');
let rows = [], seq = 0, paused = false, srcFilter = 'all', busy = false;
const LEVEL_COLOR = {OK:'OK',WAIT:'WAIT',ERR:'ERR',Q:'Q',INFO:'INFO',SKIP:'SKIP'};
async function poll() {
  if (paused || busy) return;
  busy = true;
  try {
    const r = await fetch('/log_stream?since=' + seq, {cache: 'no-store'});
    if (!r.ok) return;
    const { entries, seq: newSeq } = await r.json();
    if (typeof newSeq === 'number' && newSeq < seq) {   // server restarted: seq counter reset
      rows = []; seq = 0; render();
      return;                                          // next poll re-fetches from 0
    }
    if (entries && entries.length) {
      rows.push(...entries);
      if (rows.length > 500) rows = rows.slice(-500);
      render();
    }
    if (typeof newSeq === 'number') seq = newSeq;
  } catch {} finally { busy = false; }
}
let sched = null;
async function loadSched() {
  try { const r = await fetch('/hunt_schedule', {cache: 'no-store'}); if (r.ok) sched = await r.json(); } catch {}
}
function fmt(ms) {
  const t = Math.max(0, Math.round(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60;
  const p = n => String(n).padStart(2, '0');
  return (h ? h + ':' + p(m) : m) + ':' + p(s);
}
function tickSched() {
  const el = document.getElementById('sched');
  if (!sched || !sched.updated) { el.className = 'sched off'; el.textContent = 'Scheduler: no data from the extension yet (reload JobFill, then toggle Auto-hunt)'; return; }
  const every = sched.intervalMins ? (sched.intervalMins < 60 ? sched.intervalMins + ' min' : (sched.intervalMins / 60) + ' h') : '?';
  if (!sched.enabled) { el.className = 'sched off'; el.textContent = 'Auto-hunt schedule is OFF'; return; }
  if (sched.running) { el.className = 'sched run'; el.innerHTML = '\u25B6 Hunt running now \u00B7 schedule every ' + every; return; }
  if (!sched.nextRun) { el.className = 'sched off'; el.textContent = 'Auto-hunt every ' + every + ' \u00B7 next run time unknown'; return; }
  const left = sched.nextRun - Date.now();
  el.className = 'sched';
  el.innerHTML = left > 0 ? '\u23F1 Next hunt in <b>' + fmt(left) + '</b> \u00B7 every ' + every
                          : '\u23F1 Next hunt due now \u00B7 every ' + every + ' (waiting for the extension alarm)';
}
loadSched().then(tickSched); setInterval(loadSched, 5000); setInterval(tickSched, 1000);
function render() {
  const q = (document.getElementById('search').value || '').toLowerCase();
  const filtered = rows.filter(e =>
    (srcFilter === 'all' || e.source === srcFilter) &&
    (!q || String(e.msg||'').toLowerCase().includes(q) || String(e.question||'').toLowerCase().includes(q))
  );
  const log = document.getElementById('log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const prevTop = log.scrollTop;
  if (!filtered.length) { log.innerHTML = ''; log.appendChild(EMPTY_EL); return; }  // EMPTY_EL kept: innerHTML below destroys it from the DOM
  log.innerHTML = filtered.map(e => {
    const lvl = LEVEL_COLOR[String(e.level||'').toUpperCase()] || 'INFO';
    return '<div class="row">'
      + '<span class="ts">' + esc(e.ts) + '</span>'
      + '<span class="src src-' + esc(String(e.source).replace(/[^a-z]/g,''))  + '">' + esc(e.source) + '</span>'
      + '<span class="msg ' + lvl + '">' + esc(e.msg) + (e.question ? ' <span style="color:#475569">← ' + esc(e.question.slice(0,60)) + '</span>' : '') + '</span>'
      + '</div>';
  }).join('');
  log.scrollTop = atBottom ? log.scrollHeight : prevTop;
}
function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function setFilter(src, btn) {
  srcFilter = src;
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('on', b === btn));
  render();
}
function togglePause() {
  paused = !paused;
  const btn = document.getElementById('pbtn');
  btn.textContent = paused ? '▶ Resume' : '⏸ Pause';
  btn.classList.toggle('paused', paused);
}
setInterval(poll, 2000);
poll();
</script>
</body>
</html>"""


_REVIEW_PAGE_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Q&amp;A Cache</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font:14px/1.5 system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px 28px}
h1{font-size:20px;color:#f1f5f9;margin-bottom:4px}
.sub{color:#64748b;font-size:12px;margin-bottom:20px}
.sub a{color:#38bdf8;text-decoration:none}
.toolbar{display:flex;gap:10px;margin-bottom:16px;align-items:center}
.search{flex:1;max-width:500px;padding:7px 12px;background:#1e293b;border:1px solid #334155;
  border-radius:7px;color:#e2e8f0;font-size:13px;outline:none}
.search:focus{border-color:#3b82f6}
.badge{font-size:11px;background:#1e3a5f;color:#93c5fd;border-radius:999px;padding:2px 8px}
table{width:100%;border-collapse:collapse}
th{text-align:left;font-size:11px;color:#475569;padding:7px 10px;border-bottom:1px solid #1e293b;
   white-space:nowrap}
td{padding:8px 10px;border-bottom:1px solid #1e293b;vertical-align:top}
tr:hover td{background:#111f35}
tr.flagged td{background:#1a1200}
.q{font-size:12px;color:#94a3b8;max-width:340px;line-height:1.4}
.opts{font-size:10px;color:#475569;margin-top:3px}
.a{width:100%;min-width:200px;background:#1e293b;border:1px solid #334155;border-radius:5px;
   color:#e2e8f0;font-size:12px;padding:5px 8px;resize:vertical}
.a:focus{outline:none;border-color:#3b82f6}
.src{font-size:10px;border-radius:999px;padding:2px 7px;white-space:nowrap}
.src-claude{background:#1d4ed8;color:#bfdbfe}
.src-user{background:#065f46;color:#a7f3d0}
.flag{font-size:10px;color:#fbbf24;display:block;margin-top:3px}
.ts{font-size:10px;color:#334155;white-space:nowrap}
.btn{border:0;border-radius:5px;padding:4px 11px;cursor:pointer;font-size:11px;font-weight:600}
.save-btn{background:#1d4ed8;color:#fff}.save-btn:hover{background:#1e40af}
.del-btn{background:#991b1b;color:#fff;margin-left:4px}.del-btn:hover{background:#7f1d1d}
.acts{white-space:nowrap;vertical-align:middle}
.empty{color:#475569;text-align:center;padding:48px 0;display:none}
.toast{position:fixed;bottom:24px;right:24px;background:#22c55e;color:#fff;padding:10px 20px;
  border-radius:8px;font-weight:600;display:none;z-index:999}
</style>
</head>
<body>
<h1>Q&amp;A Cache</h1>
<div class="sub">
  <span id="profile-name">loading…</span> &mdash;
  <span id="count">0</span> entries &nbsp;&middot;&nbsp;
  <a href="/review" onclick="load();return false">refresh</a>
</div>
<div class="toolbar">
  <input class="search" id="search" placeholder="Filter questions…" oninput="filter()">
  <span class="badge" id="flag-count"></span>
</div>
<table>
  <thead><tr>
    <th style="width:36%">Question</th>
    <th style="width:36%">Answer</th>
    <th>Source</th>
    <th>When</th>
    <th></th>
  </tr></thead>
  <tbody id="tbody"></tbody>
</table>
<div class="empty" id="empty">No cached Q&amp;As yet. Run the hunt and they will appear here.</div>
<div class="toast" id="toast"></div>
<script>
let allRows = [];
async function load() {
  const r = await fetch('/qa_list');
  const { profile, entries } = await r.json();
  document.getElementById('profile-name').textContent = profile;
  allRows = entries || [];
  document.getElementById('count').textContent = allRows.length;
  const flagged = allRows.filter(e => e.flagged).length;
  const fc = document.getElementById('flag-count');
  fc.textContent = flagged ? flagged + ' need review' : '';
  fc.style.background = flagged ? '#78350f' : '';
  fc.style.color = flagged ? '#fde68a' : '';
  render(allRows);
}
function ts(t) {
  if (!t) return '';
  const d = new Date(t * 1000);
  return d.toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'2-digit'}) + ' '
       + d.toLocaleTimeString('en',{hour:'2-digit',minute:'2-digit',hour12:false});
}
function render(rows) {
  const tbody = document.getElementById('tbody');
  tbody.innerHTML = '';
  if (!rows.length) { document.getElementById('empty').style.display = 'block'; return; }
  document.getElementById('empty').style.display = 'none';
  rows.forEach(e => {
    const tr = document.createElement('tr');
    if (e.flagged) tr.className = 'flagged';

    const qTd = document.createElement('td');
    const qDiv = document.createElement('div');
    qDiv.className = 'q'; qDiv.textContent = e.question;
    qTd.appendChild(qDiv);
    if (e.options && e.options.length) {
      const od = document.createElement('div');
      od.className = 'opts'; od.textContent = 'chips: ' + e.options.join(' | ');
      qTd.appendChild(od);
    }

    const aTd = document.createElement('td');
    const ta = document.createElement('textarea');
    ta.className = 'a'; ta.rows = 2; ta.value = e.answer;
    aTd.appendChild(ta);

    const srcTd = document.createElement('td');
    const sb = document.createElement('span');
    sb.className = 'src src-' + (e.source || 'claude');
    sb.textContent = e.source || 'claude';
    srcTd.appendChild(sb);
    if (e.flagged) {
      const fl = document.createElement('span');
      fl.className = 'flag'; fl.title = 'Claude was uncertain — edit and save';
      fl.textContent = '⚠ review'; srcTd.appendChild(fl);
    }

    const tsTd = document.createElement('td');
    const tss = document.createElement('span');
    tss.className = 'ts'; tss.textContent = ts(e.ts);
    tsTd.appendChild(tss);

    const actTd = document.createElement('td'); actTd.className = 'acts';
    const sv = document.createElement('button'); sv.className = 'btn save-btn'; sv.textContent = 'Save';
    sv.onclick = async () => {
      const ans = ta.value.trim();
      if (!ans) return;
      await fetch('/qa_save',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({key:e.key,question:e.question,answer:ans,options:e.options||[],source:'user'})});
      const idx = allRows.findIndex(x => x.key === e.key);
      if (idx >= 0) { allRows[idx].answer = ans; allRows[idx].source = 'user'; allRows[idx].flagged = false; }
      sb.className = 'src src-user'; sb.textContent = 'user';
      tr.className = '';
      toast('Saved!');
    };
    const dl = document.createElement('button'); dl.className = 'btn del-btn'; dl.textContent = 'Delete';
    dl.onclick = async () => {
      if (!confirm('Delete this Q&A entry?')) return;
      await fetch('/qa_delete',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({key:e.key})});
      allRows = allRows.filter(x => x.key !== e.key);
      document.getElementById('count').textContent = allRows.length;
      tr.remove();
      if (!tbody.children.length) document.getElementById('empty').style.display = 'block';
      toast('Deleted');
    };
    actTd.appendChild(sv); actTd.appendChild(dl);
    tr.append(qTd, aTd, srcTd, tsTd, actTd);
    tbody.appendChild(tr);
  });
}
function filter() {
  const q = document.getElementById('search').value.toLowerCase();
  render(q ? allRows.filter(e => e.question.toLowerCase().includes(q) || e.answer.toLowerCase().includes(q)) : allRows);
}
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(t._tid); t._tid = setTimeout(() => t.style.display = 'none', 1800);
}
load();
</script>
</body>
</html>"""


class _Srv(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True


class H(BaseHTTPRequestHandler):
    def _guard(self):
        origin = self.headers.get("Origin", "")
        if self.headers.get("Host", "") not in ALLOWED_HOSTS:          # DNS-rebinding guard
            return False
        if self.path.startswith(("/resume_b64", "/qa_list", "/switch_profile")):
            # personal data / state change: no foreign web-page origins
            if origin and not origin.startswith(("chrome-extension://", "http://127.0.0.1", "http://localhost")):
                return False
            return True
        if self.path.startswith("/hunt_log") or self.path.startswith("/hunt_schedule") or self.path.startswith("/save_debug") \
                or self.path.startswith("/chatbot_question") or self.path.startswith("/chatbot_answer") \
                or self.path.startswith("/profiles") or self.path.startswith("/active_profile") \
                or self.path.startswith("/switch_profile") or self.path.startswith("/active_profile_data") \
                or self.path.startswith("/review") or self.path.startswith("/qa_") \
                or self.path.startswith("/logs") or self.path.startswith("/log_stream") \
                or self.path.startswith("/resume_b64") or self.path.startswith("/naukri_refresh_now") \
                or self.path.startswith("/test_claude"):
            return True
        if origin and not origin.startswith("chrome-extension://") \
                and not origin.startswith("http://127.0.0.1"):  # web pages may not read profile
            return False
        return True

    def _send_html(self, html: str):
        data = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send(self, code, obj, cors=False):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        if cors:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        """CORS preflight for /hunt_log (called from naukri.com page context)."""
        if not self.headers.get("Host", "") in ALLOWED_HOSTS:
            self.send_response(403); self.end_headers(); return
        if self.path.startswith("/hunt_log") or self.path.startswith("/hunt_schedule") or self.path.startswith("/save_debug") \
                or self.path.startswith("/chatbot_question") or self.path.startswith("/chatbot_answer") \
                or self.path.startswith("/qa_") or self.path.startswith("/review") \
                or self.path.startswith("/logs") or self.path.startswith("/log_stream"):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.end_headers()
        else:
            self.send_response(405); self.end_headers()

    def do_GET(self):
        if not self._guard():
            return self._send(403, {"error": "forbidden"})
        if self.path.startswith("/health"):
            return self._send(200, {"ok": True})
        if self.path.startswith("/test_claude"):
            import time as _t
            t0 = _t.time()
            try:
                r = subprocess.run(
                    [CLAUDE_CMD, "-p", "Reply with exactly: OK", "--model", "claude-haiku-5-5", "--allowedTools", ""],
                    capture_output=True, text=True, timeout=30, encoding="utf-8",
                    stdin=subprocess.DEVNULL,
                    cwd=_claude_cwd(),
                )
                elapsed = round(_t.time() - t0, 1)
                answer = (r.stdout or "").strip()
                if answer:
                    return self._send(200, {"ok": True, "elapsed": elapsed, "answer": answer[:80]}, cors=True)
                else:
                    err = (r.stderr or "").strip()[:200]
                    return self._send(200, {"ok": False, "elapsed": elapsed, "error": err or "empty reply"}, cors=True)
            except subprocess.TimeoutExpired:
                return self._send(200, {"ok": False, "error": "timeout after 30s"}, cors=True)
            except FileNotFoundError:
                return self._send(200, {"ok": False, "error": f"claude not found at: {CLAUDE_CMD}"}, cors=True)
            except Exception as e:
                return self._send(200, {"ok": False, "error": str(e)}, cors=True)
        if self.path.startswith("/chatbot_answer"):
            from urllib.parse import parse_qs, urlparse as _up
            qid = parse_qs(_up(self.path).query).get("id", [""])[0]
            res = get_chatbot_answer(qid) if qid else None
            return self._send(200, ({"answer": res["answer"], "flagged": res["flagged"]} if res else {"answer": None}), cors=True)
        if self.path.startswith("/profiles"):
            profiles, active = list_profiles()
            return self._send(200, {"profiles": profiles, "active": active})
        if self.path.startswith("/active_profile_data"):
            pdir = active_profile_dir()
            try:
                data = json.loads((pdir / "profile.json").read_text(encoding="utf-8"))
            except Exception:
                data = {}
            return self._send(200, data)
        if self.path.startswith("/active_profile"):
            _, active = list_profiles()
            return self._send(200, {"active": active})
        if self.path.startswith("/hunt_schedule"):
            return self._send(200, dict(_HUNT_SCHED), cors=True)
        if self.path.startswith("/log_stream"):
            from urllib.parse import parse_qs, urlparse as _up
            try:
                since = int(parse_qs(_up(self.path).query).get("since", ["0"])[0])
            except ValueError:
                since = 0
            with _LOG_LOCK:
                buf = list(_LOG_BUF)
            entries = [e for e in buf if e.get("seq", 0) > since]
            seq_max = buf[-1].get("seq", 0) if buf else 0
            return self._send(200, {"entries": entries, "seq": seq_max}, cors=True)  # page resets if seq_max < since (server restart)
        if self.path.startswith("/logs"):
            return self._send_html(_LOGS_PAGE_HTML)
        if self.path.startswith("/resume_b64"):
            # Returns the active profile's PDF as base64 for Naukri resume upload.
            # Looks in: 1) profile dir  2) resume/master.pdf  3) resume/<name>.pdf
            pdir = active_profile_dir()
            pdfs = sorted(pdir.glob("*.pdf")) if pdir else []
            pdf = pdfs[0] if pdfs else None
            if not pdf or not pdf.exists():
                # fallback: resume/master.pdf or first PDF in resume/
                resume_dir = ROOT / "resume"
                master = resume_dir / "master.pdf"
                if master.exists():
                    pdf = master
                else:
                    fallbacks = sorted(resume_dir.glob("*.pdf"))
                    pdf = fallbacks[0] if fallbacks else None
            if not pdf or not pdf.exists():
                return self._send(404, {"error": "no PDF in active profile or resume/"}, cors=True)
            import base64 as _b64
            data = _b64.b64encode(pdf.read_bytes()).decode()
            _add_log("server", "INFO", f"Served resume_b64 ({pdf.stat().st_size//1024}KB)")
            return self._send(200, {"b64": data, "name": pdf.name, "profile": pdir.name}, cors=True)
        if self.path.startswith("/naukri_refresh_now"):
            # Manual trigger endpoint: logs a request so the extension's panel can trigger it.
            _add_log("server", "INFO", "Manual Naukri refresh requested via /naukri_refresh_now")
            return self._send(200, {"ok": True, "msg": "Post naukrifill:resume_refresh to the Naukri profile tab"}, cors=True)
        if self.path.startswith("/qa_list"):
            _, profile = list_profiles()
            cache = _load_qa_cache()
            entries = [{"key": k, **v} for k, v in cache.items()]
            entries.sort(key=lambda e: e.get("ts", 0), reverse=True)
            return self._send(200, {"profile": profile or "default", "entries": entries}, cors=True)
        if self.path.startswith("/review"):
            return self._send_html(_REVIEW_PAGE_HTML)
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._guard():
            return self._send(403, {"error": "forbidden"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._send(400, {"error": "bad content-length"})
        if n < 0 or n > MAX_BODY:
            return self._send(400, {"error": "body too large"})
        try:
            self.connection.settimeout(10)
            raw = self.rfile.read(n) if n else b""
            if len(raw) < n:
                return self._send(400, {"error": "short body"})
            body = json.loads(raw or b"{}")
        except Exception:
            return self._send(400, {"error": "bad json"})
        if not isinstance(body, dict):
            return self._send(400, {"error": "json object expected"})
        if self.path.startswith("/switch_profile") and "json" not in (self.headers.get("Content-Type") or "").lower():
            return self._send(400, {"error": "application/json required"})
        try:
            if self.path.startswith("/context"):
                urls = body.get("urls", [])
                pt = body.get("page_text", "")
                if urls is None:
                    urls = []
                if not isinstance(urls, list) or not all(isinstance(u, str) for u in urls) or not isinstance(pt, (str, type(None))):
                    return self._send(400, {"error": "urls must be list of strings, page_text a string"})
                return self._send(200, build_context(urls, pt or ""))
            if self.path.startswith("/report"):
                if not isinstance(body.get("report") or {}, dict):
                    return self._send(400, {"error": "report must be an object"})
                return self._send(200, {"saved": save_report(body)})
            if self.path.startswith("/learn"):
                if not isinstance(body.get("items") or [], list):
                    return self._send(400, {"error": "items must be a list"})
                return self._send(200, {"learned": save_learned(body)})
            if self.path.startswith("/applied"):
                return self._send(200, {"applied": mark_applied(body)})
            if self.path.startswith("/ext_result"):
                return self._send(200, {"ok": save_ext_result(body)})
            if self.path.startswith("/chatbot_question"):
                return self._send(200, {"id": save_chatbot_question(body)}, cors=True)
            if self.path.startswith("/hunt_schedule"):
                _set_hunt_schedule(body)
                return self._send(200, {"ok": True}, cors=True)
            if self.path.startswith("/hunt_log"):
                hunt_log(body)
                return self._send(200, {"ok": True}, cors=True)
            if self.path.startswith("/save_debug"):
                hunt_log(body)   # also prints truncated msg
                return self._send(200, {"ok": True}, cors=True)
            if self.path.startswith("/switch_profile"):
                name = str(body.get("name", ""))
                ok = switch_profile(name)
                if ok:
                    print(f"[profile] switched to: {name}", flush=True)
                return self._send(200 if ok else 404, {"ok": ok, "active": name if ok else ""})
            if self.path.startswith("/qa_save"):
                key      = str(body.get("key", "")).strip()[:150]
                question = str(body.get("question", "")).strip()[:500]
                answer   = str(body.get("answer", "")).strip()[:1000]
                options  = [str(o)[:100] for o in (body.get("options") or [])[:20]]
                source   = str(body.get("source", "user"))
                if not key or not answer:
                    return self._send(400, {"error": "key and answer required"})
                cache = _load_qa_cache()
                cache[key] = {
                    "question": question,
                    "answer": answer,
                    "options": options,
                    "ts": int(time.time()),
                    "source": source,
                    "flagged": False,
                }
                _save_qa_cache(cache)
                print(f"\033[32m[qa] saved [{key[:40]}] → \"{answer[:60]}\"\033[0m", flush=True)
                return self._send(200, {"ok": True}, cors=True)
            if self.path.startswith("/qa_delete"):
                key = str(body.get("key", "")).strip()[:150]
                if not key:
                    return self._send(400, {"error": "key required"})
                cache = _load_qa_cache()
                removed = key in cache
                cache.pop(key, None)
                _save_qa_cache(cache)
                print(f"\033[33m[qa] deleted [{key[:40]}]\033[0m", flush=True)
                return self._send(200, {"ok": True, "removed": removed}, cors=True)
        except ValueError as e:
            return self._send(400, {"error": str(e)})
        except Exception as e:  # keep the server alive, report the error to the extension
            return self._send(500, {"error": repr(e)})
        self._send(404, {"error": "not found"})

    def log_message(self, fmt, *args):
        sys.stderr.write("[jobfill] " + (fmt % args) + "\n")


if __name__ == "__main__":
    print("=" * 55)
    print(f"  JobFill server  ->  http://127.0.0.1:{PORT}")
    print(f"  claude CLI      ->  {CLAUDE_CMD}")
    try:
        cfg = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
        print(f"  active profile  ->  {cfg.get('active_profile', '(none)')}")
    except Exception:
        pass
    print("=" * 55)
    print("  Watching for chatbot questions from the extension…")
    print("  Colors:  \033[36mcyan\033[0m = question in  |  \033[32mgreen\033[0m = answer out  |  \033[31mred\033[0m = error")
    print("=" * 55)
    try:
        srv = _Srv(("127.0.0.1", PORT), H)
    except OSError as e:
        print(f"\n\033[31m[ERROR] Cannot bind to port {PORT}: {e}\033[0m")
        print(f"\033[31m        Another server is already running. Kill it first:\033[0m")
        print(f"\033[31m        taskkill /F /IM python.exe\033[0m")
        sys.exit(1)
    srv.serve_forever()
