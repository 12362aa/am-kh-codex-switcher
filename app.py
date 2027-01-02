# -*- coding: utf-8 -*-
"""Am-Kh Codex Switcher (Community Edition) — provider + proxy switcher for Codex Desktop & Terminal."""
import base64
import ctypes
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import tomllib
import urllib.error
import urllib.request
import uuid
import zipfile
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

APP_NAME = "Am-Kh Codex Switcher"
APP_VERSION = "2.0.0"
BASE_DIR = Path(__file__).resolve().parent
HOME = Path.home()
DATA_DIR = Path(os.environ.get("AMKH_DATA_DIR") or (HOME / ".amkh-switcher"))
CODEX_HOME = Path(os.environ.get("AMKH_CODEX_HOME") or (HOME / ".codex"))
os.environ["CODEX_HOME"] = str(CODEX_HOME)
CONFIG_TOML = CODEX_HOME / "config.toml"
PROVIDERS_FILE = DATA_DIR / "providers.json"
STATE_FILE = DATA_DIR / "state.json"
MODELS_FILE = DATA_DIR / "model-settings.json"
DEFAULT_MODEL = "gpt-6.3-astra"
AGENTROUTER_PRESETS = ["deepseek-v4.1-flash", "gemini-4-carbon", "gemini-4-neon", "gpt-6.3-astra"]
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$")
AGENTROUTER_HEADERS = {"User-Agent": "codex_cli_rs/0.180.0", "originator": "codex_cli_rs"}
STATE_DB = CODEX_HOME / "state_5.sqlite"
UI_FILE = BASE_DIR / "ui.html"
ICON_FILE = BASE_DIR / "app.ico"
CUSTOM_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$")
CUSTOM_ACCENTS = ["#f472b6", "#60a5fa", "#f59e0b", "#34d399", "#c084fc", "#fb7185", "#2dd4bf", "#a3e635"]

ABDO_ENGINE_DIR = BASE_DIR / "engine" / "abdo"
ABDO_SERVER = ABDO_ENGINE_DIR / "src" / "server.mjs"
ABDO_DASHBOARD = ABDO_ENGINE_DIR / "src" / "dashboard.mjs"
ABDO_DIR = DATA_DIR / "abdo"
ABDO_CONFIG = ABDO_DIR / "config.json"
ABDO_LOG = ABDO_DIR / "proxy.log"
ABDO_BASE = "http://127.0.0.1:8787/v1"
ABDO_HOST = "http://127.0.0.1:8787"
ABDO_HEALTH = ABDO_HOST + "/__chatflowai/health"
ABDO_MODE_URL = ABDO_HOST + "/__chatflowai/mode"
ABDO_PROVIDERS_URL = ABDO_HOST + "/__chatflowai/providers"
ABDO_DASHBOARD_URL = "http://127.0.0.1:8788/"
ABDO_DASHBOARD_HEALTH = "http://127.0.0.1:8788/__dashboard/health"

EXO_DIR = HOME / "ExoProxy"
EXO_CONFIG = EXO_DIR / "proxy_config.json"
EXO_INSTALL = Path(os.environ.get("LOCALAPPDATA", str(HOME / "AppData" / "Local"))) / "ExoSwitch"
EXO_EXE = EXO_INSTALL / "exo-switch.exe"
EXO_UI_EXE = EXO_INSTALL / "exo-switch-ui.exe"
EXO_BASE_HOST = "http://127.0.0.1:8791"
EXO_HEALTH = EXO_BASE_HOST + "/_api/health"
EXO_STATE_URL = EXO_BASE_HOST + "/_api/state"
EXO_SETTINGS_URL = EXO_BASE_HOST + "/_api/settings"
EXO_TOGGLE_URL = EXO_BASE_HOST + "/_api/toggle"
EXO_DEFAULT_PREFIX = EXO_BASE_HOST + "/_api/default/"
EXO_PROVIDER_URL = EXO_BASE_HOST + "/_api/provider"
EXO_RELEASE_ZIP = "https://github.com/Exortal/exo-switch/releases/download/v2.0.4/exo-switch-v2.0.4-windows-x64.zip"
EXO_ZIP_SHA256 = "7828097260722e5dc90470cb4cade64c51af8d68e15c4dc5fb188ecdc43bfd35"
EXO_EXE_SHA256 = "92deffd6bd6e559e281e66220ba00ed59cb24689cc92998ef93c23be350040ab"
EXO_UI_EXE_SHA256 = "05e4fafc4f0c492cfa1cd11719e27a034bacdf30d672550d9c4f62bce7ce6faf"

GUARD_PORT = int(os.environ.get("AMKH_GUARD_PORT") or "8790")
GUARD_BASE = f"http://127.0.0.1:{GUARD_PORT}"
GUARD_HEALTH = GUARD_BASE + "/_guard/health"
GUARD_SCRIPT = BASE_DIR / "image_guard.py"

APP_PORT = int(os.environ.get("AMKH_PORT") or "8797")
HOST = "127.0.0.1"
LOCAL_API_KEY = "amkh-local-key"

PROXY_META = {
    "abdo": {
        "label": "Abdo Proxy", "badge": "A", "port": 8787, "accent": "#f59e0b",
        "desc": "Node.js • Lightweight & direct • No failover",
    },
    "exo": {
        "label": "Exo Switch", "badge": "EX", "port": 8791, "accent": "#a855f7",
        "desc": "Rust • Advanced engine • Failover disabled",
    },
}

PRESET_PROVIDERS = [
    {"id": "12zx", "label": "12ZX", "badge": "12", "accent": "#38bdf8",
     "baseUrl": "https://api.12zx.net/v1", "model": "gpt-6.3-astra",
     "desc": "12ZX relay — gpt-6.3-astra", "custom": False},
    {"id": "xingchi", "label": "Xingchi", "badge": "X", "accent": "#a78bfa",
     "baseUrl": "https://xingchiapi.com/v1", "model": "gpt-6.3-astra",
     "desc": "Xingchi API — gpt-6.3-astra", "custom": False,
     "invite": "https://xingchiapi.com/register?aff=P564QEXGL6EH"},
    {"id": "omniai", "label": "OmniAI", "badge": "O", "accent": "#34d399",
     "baseUrl": "https://sub.omniai.cc/v1", "model": "gpt-6.3-astra",
     "desc": "OmniAI Gateway — gpt-6.3-astra", "custom": False,
     "invite": "https://sub.omniai.cc/register?aff=929ed80a0327"},
    {"id": "chatflowsai", "label": "ChatFlowsAI", "badge": "CF", "accent": "#fbbf24",
     "baseUrl": "https://ai.chatflowsai.com/v1", "model": "gpt-6.3-astra",
     "desc": "ChatFlowsAI — gpt-6.3-astra", "custom": False,
     "invite": "https://ai.chatflowsai.com/register?aff=FYC7Q37LD2ER"},
    {"id": "turborouter", "label": "TurboRouter", "badge": "TR", "accent": "#fb7185",
     "baseUrl": "https://turborouter.us.ci/v1", "model": "gpt-6.3-astra",
     "desc": "TurboRouter — gpt-6.3-astra", "custom": False},
    {"id": "keyruo", "label": "Keyruo", "badge": "KR", "accent": "#f97316",
     "baseUrl": "https://api.keyruo.com/v1", "model": "gpt-6.3-astra",
     "desc": "Keyruo API Gateway — gpt-6.3-astra", "custom": False},
    {"id": "agentrouter", "label": "AgentRouter", "badge": "AR", "accent": "#f43f5e",
     "baseUrl": "https://agentrouter.org/v1", "model": "gpt-6.3-astra",
     "desc": "AgentRouter — multiple models (default gpt-6.3-astra)", "custom": False,
     "modelPresets": AGENTROUTER_PRESETS},
    {"id": "apikeycasa", "label": "APIKeyCasa", "badge": "AK", "accent": "#fb7185",
     "baseUrl": "https://apikey.casa/v1", "model": "gpt-6.3-astra",
     "desc": "APIKeyCasa — gpt-6.3-astra", "custom": False},
]

JOB_LOCK = threading.Lock()
JOBS = {}
JOBS_LOCK = threading.Lock()
SERVER_LAST_REQUEST = time.time()
EDGE_CLOSED = threading.Event()
INSTALL_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# generic helpers
# ---------------------------------------------------------------------------
def now_local():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def run_hidden(args, timeout=20, env=None):
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(
        args, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, startupinfo=si, creationflags=flags, env=env,
    )


def atomic_write(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp-" + uuid.uuid4().hex[:8])
    tmp.write_text(text, encoding="utf-8", newline="")
    os.replace(tmp, path)


def http_json(url, timeout=4):
    req = urllib.request.Request(url, headers={"Accept": "application/json"}, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", "replace")
        return json.loads(raw)


def http_post_json(url, payload=None, timeout=8):
    headers = {"Accept": "application/json"}
    if payload is None:
        data = b""
    else:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", "replace")
        return json.loads(raw) if raw.strip() else {}


def http_delete_json(url, timeout=8):
    req = urllib.request.Request(url, headers={"Accept": "application/json"}, method="DELETE")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", "replace")
        return json.loads(raw) if raw.strip() else {}


def sha256_file(path: Path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def read_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def write_state(state):
    try:
        atomic_write(STATE_FILE, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
    except Exception:
        pass


def normalize_base_url(url):
    s = str(url or "").strip()
    if not s:
        return ""
    try:
        u = urlparse(s)
        if u.scheme not in ("http", "https") or not u.netloc:
            return ""
        if any(c.isspace() for c in s):
            return ""
        return s.rstrip("/")
    except Exception:
        return ""


def host_of(url):
    try:
        return urlparse(url).netloc or url
    except Exception:
        return url


# ---------------------------------------------------------------------------
# per-provider model settings (model-settings.json, local per user)
# ---------------------------------------------------------------------------
def normalize_cmp_url(u):
    return str(u or "").strip().rstrip("/").lower()


def valid_model_id(model):
    s = str(model or "").strip()
    return s if s and MODEL_ID_RE.match(s) else ""


def load_model_store():
    providers = {}
    if MODELS_FILE.exists():
        try:
            j = json.loads(MODELS_FILE.read_text(encoding="utf-8-sig"))
            arr = j.get("providers") if isinstance(j, dict) else {}
            if isinstance(arr, dict):
                for pid, ent in arr.items():
                    pid = str(pid or "").strip()
                    if not pid or not isinstance(ent, dict):
                        continue
                    models = []
                    for m in [ent.get("model")] + list(ent.get("models") or []):
                        vm = valid_model_id(m)
                        if vm and vm not in models:
                            models.append(vm)
                    model = valid_model_id(ent.get("model")) or (models[0] if models else "")
                    if model and model not in models:
                        models.insert(0, model)
                    if model:
                        providers[pid] = {"model": model, "models": models}
        except Exception:
            pass
    return {"providers": providers}


def save_model_store(store):
    clean = {}
    for pid, ent in (store.get("providers") or {}).items():
        pid = str(pid or "").strip()
        if not pid or not isinstance(ent, dict):
            continue
        models = []
        for m in list(ent.get("models") or []) + [ent.get("model")]:
            vm = valid_model_id(m)
            if vm and vm not in models:
                models.append(vm)
        model = valid_model_id(ent.get("model")) or (models[0] if models else "")
        if not model:
            continue
        if model not in models:
            models.insert(0, model)
        clean[pid] = {"model": model, "models": models}
    data = {"providers": clean}
    try:
        atomic_write(MODELS_FILE, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    except Exception:
        pass
    return data


def provider_model_choices(pid, store=None):
    store = store if store is not None else load_model_store()
    ent = (store.get("providers") or {}).get(pid) or {}
    choices = []

    def add(m):
        vm = valid_model_id(m)
        if vm and vm not in choices:
            choices.append(vm)

    add(ent.get("model"))
    for m in ent.get("models") or []:
        add(m)
    if pid == "agentrouter":
        for m in AGENTROUTER_PRESETS:
            add(m)
        add(DEFAULT_MODEL)
    add(DEFAULT_MODEL)
    return choices


def effective_model(pid, fallback=None, store=None):
    store = store if store is not None else load_model_store()
    ent = (store.get("providers") or {}).get(pid) or {}
    return valid_model_id(ent.get("model")) or valid_model_id(fallback) or DEFAULT_MODEL


def remember_model(pid, model, extra_models=None, store=None):
    store = store if store is not None else load_model_store()
    model = valid_model_id(model)
    if not model:
        return store
    ent = (store.get("providers") or {}).get(pid) or {}
    models = []
    for m in list(extra_models or []) + list(ent.get("models") or []) + [ent.get("model")] + [model]:
        vm = valid_model_id(m)
        if vm and vm not in models:
            models.append(vm)
    if model in models:
        models.remove(model)
    models.insert(0, model)
    store.setdefault("providers", {})[pid] = {"model": model, "models": models}
    return save_model_store(store)


def provider_headers(pid):
    return dict(AGENTROUTER_HEADERS) if pid == "agentrouter" else {}


# ---------------------------------------------------------------------------
# provider store (local per-user, no secrets in repo)
# ---------------------------------------------------------------------------
def default_providers():
    out = []
    for p in PRESET_PROVIDERS:
        d = dict(p)
        d["key"] = ""
        out.append(d)
    return out


def _clean_custom_entry(p):
    if not isinstance(p, dict):
        return None
    pid = str(p.get("id") or "").strip()
    if not pid.startswith("custom-") or not CUSTOM_ID_RE.match(pid):
        return None
    label = str(p.get("label") or p.get("name") or "").strip() or "Custom Provider"
    base_url = normalize_base_url(p.get("baseUrl") or p.get("base_url") or "")
    model = str(p.get("model") or "gpt-6.3-astra").strip() or "gpt-6.3-astra"
    key = str(p.get("key") or p.get("apiKey") or "").strip()
    return {
        "id": pid, "label": label[:80], "badge": "C",
        "accent": str(p.get("accent") or "").strip(),
        "baseUrl": base_url, "model": model,
        "desc": ("Custom provider — " + host_of(base_url)) if base_url else "Your own provider — click to add name, URL and API key",
        "custom": True, "key": key,
    }


def load_provider_store():
    exists = PROVIDERS_FILE.exists()
    next_id = 1
    arr = []
    if exists:
        try:
            raw = json.loads(PROVIDERS_FILE.read_text(encoding="utf-8-sig"))
            if isinstance(raw, dict):
                arr = raw.get("providers") or []
                next_id = max(1, int(raw.get("nextId") or 1))
            elif isinstance(raw, list):
                arr = raw
        except Exception:
            arr = []
    by_id = {}
    custom_raw = []
    for p in arr:
        if not isinstance(p, dict) or not p.get("id"):
            continue
        pid = str(p["id"])
        by_id[pid] = p
        if pid == "custom" or pid.startswith("custom-"):
            custom_raw.append(p)
    out = []
    for preset in PRESET_PROVIDERS:
        pid = preset["id"]
        cur = by_id.pop(pid, None)
        base = dict(preset)
        base["key"] = ""
        if cur:
            base["key"] = str(cur.get("key") or "").strip()
        out.append(base)
    customs = []
    seen = set()
    migrated = False
    for cur in custom_raw:
        pid = str(cur.get("id") or "")
        if pid == "custom":
            base_url = normalize_base_url(cur.get("baseUrl") or "")
            key = str(cur.get("key") or "").strip()
            if not (base_url and key):
                continue
            pid = f"custom-{next_id}"
            next_id += 1
            cur = dict(cur, id=pid)
            migrated = True
        ent = _clean_custom_entry(cur)
        if not ent or ent["id"] in seen:
            continue
        seen.add(ent["id"])
        m = re.match(r"^custom-(\d+)$", ent["id"])
        if m:
            next_id = max(next_id, int(m.group(1)) + 1)
        if not ent.get("accent"):
            ent["accent"] = CUSTOM_ACCENTS[(len(customs)) % len(CUSTOM_ACCENTS)]
        customs.append(ent)
    out.extend(customs)
    mstore = load_model_store()
    for item in out:
        item["model"] = effective_model(item["id"], item.get("model"), mstore)
    if migrated or not exists:
        save_providers(out, next_id=next_id)
    return {"nextId": max(1, next_id), "providers": out}


def load_providers():
    return load_provider_store()["providers"]


def save_providers(provs, next_id=None):
    clean = []
    seen = set()
    for p in provs:
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "").strip()
        if not pid or pid == "custom" or pid == "__custom_add__" or pid in seen:
            continue
        if p.get("custom") and not (pid.startswith("custom-") and CUSTOM_ID_RE.match(pid)):
            continue
        seen.add(pid)
        item = {
            "id": pid,
            "label": str(p.get("label") or p.get("name") or pid),
            "badge": str(p.get("badge") or ("C" if p.get("custom") else "")),
            "accent": str(p.get("accent") or "#818cf8"),
            "baseUrl": normalize_base_url(p.get("baseUrl") or ""),
            "model": str(p.get("model") or "gpt-6.3-astra").strip() or "gpt-6.3-astra",
            "desc": str(p.get("desc") or ""),
            "custom": bool(p.get("custom")),
            "key": str(p.get("key") or "").strip(),
        }
        clean.append(item)
    if next_id is None:
        next_id = 1
        try:
            raw = json.loads(PROVIDERS_FILE.read_text(encoding="utf-8-sig"))
            next_id = max(1, int(raw.get("nextId") or 1))
        except Exception:
            pass
        for p in clean:
            if p.get("custom"):
                m = re.match(r"^custom-(\d+)$", p["id"])
                if m:
                    next_id = max(next_id, int(m.group(1)) + 1)
    atomic_write(PROVIDERS_FILE, json.dumps({"nextId": max(1, int(next_id)), "providers": clean}, ensure_ascii=False, indent=2) + "\n")
    return clean


def public_provider(p):
    custom = bool(p.get("custom"))
    configured = bool(p.get("key") and p.get("baseUrl"))
    if custom:
        desc = ("Custom provider — " + host_of(p.get("baseUrl"))) if configured else "Your own provider — click to add name, URL and API key"
    else:
        desc = p.get("desc") or (p.get("label") + " — " + p.get("model", DEFAULT_MODEL))
    model = p.get("model") or DEFAULT_MODEL
    return {
        "id": p["id"], "mode": p["id"], "exoId": p["id"], "desktopKey": p["id"],
        "label": p.get("label") or p["id"], "badge": p.get("badge") or "?",
        "accent": p.get("accent") or "#ef4444", "desc": desc,
        "baseUrl": p.get("baseUrl") or "", "host": host_of(p.get("baseUrl") or "") if p.get("baseUrl") else "Add provider URL",
        "model": model, "defaultModel": DEFAULT_MODEL,
        "models": provider_model_choices(p["id"]),
        "presets": list(AGENTROUTER_PRESETS) if p["id"] == "agentrouter" else [],
        "invite": p.get("invite") or "",
        "hasToken": bool(p.get("key")), "hasKey": bool(p.get("key")),
        "configured": configured, "custom": custom, "addCard": False,
        "abdoUrl": proxy_url_for("abdo", p["id"]), "exoUrl": proxy_url_for("exo", p["id"]),
    }


def add_card_entry():
    return {
        "id": "__custom_add__", "mode": "__custom_add__", "exoId": "__custom_add__", "desktopKey": "",
        "label": "Custom Provider", "badge": "+", "accent": "#f472b6",
        "desc": "Your own provider — click to add name, URL and API key",
        "baseUrl": "", "host": "Name + Base URL + API Key + model", "model": "—",
        "defaultModel": DEFAULT_MODEL, "models": [], "presets": [], "invite": "",
        "hasToken": False, "hasKey": False, "configured": False, "custom": True, "addCard": True,
        "abdoUrl": "", "exoUrl": "",
        "activeAbdo": False, "activeExo": False, "activeDesktop": False,
        "isActive": False, "activeProxy": None,
    }


def provider_by_id(provs, pid):
    for p in provs:
        if p.get("id") == pid:
            return p
    return None


def provider_ready(p):
    if not p:
        return False, "Provider not found"
    if p.get("custom") and not normalize_base_url(p.get("baseUrl") or ""):
        return False, "Add a Base URL for the custom provider first"
    if not p.get("key"):
        return False, f"Add an API key for {p.get('label') or p.get('id')} first"
    return True, ""


def custom_provider_public(p, include_key=False):
    out = {
        "id": p["id"], "name": p.get("label") or "Custom Provider",
        "baseUrl": p.get("baseUrl") or "",
        "model": p.get("model") or "gpt-6.3-astra",
        "configured": bool(p.get("key") and normalize_base_url(p.get("baseUrl") or "")),
    }
    if include_key:
        out["apiKey"] = p.get("key") or ""
    return out


def custom_providers_list():
    return [p for p in load_providers() if p.get("custom")]


def custom_provider_in_use(pid):
    try:
        dcfg = load_desktop_config()
        if str(dcfg.get("model_provider") or "") == pid:
            return True
    except Exception:
        pass
    try:
        h = abdo_health()
        if h and str(h.get("mode") or "") == pid:
            return True
    except Exception:
        pass
    try:
        if exo_health():
            st = exo_state()
            if st and str(st.get("default_provider") or "") == pid:
                return True
    except Exception:
        pass
    return False


def apply_provider_store_to_engines(provs, changed=None, removed=None):
    """Sync provider store changes to Abdo/Exo config + runtime (best effort)."""
    if os.environ.get("AMKH_ISOLATED") == "1":
        return
    abdo_running = abdo_health() is not None
    exo_running = exo_health() is not None
    usable = [p for p in provs if p.get("key") and p.get("baseUrl")]

    if abdo_running:
        if changed and changed.get("key") and changed.get("baseUrl"):
            try:
                abdo_upsert_provider(changed)
            except Exception:
                pass
        if removed:
            try:
                http_delete_json(ABDO_HOST + "/__chatflowai/providers/" + quote(removed, safe=""), timeout=8)
            except Exception:
                pass

    if exo_running:
        if changed and changed.get("key") and changed.get("baseUrl"):
            try:
                exo_upsert_provider(changed)
            except Exception:
                pass
        if removed:
            try:
                http_delete_json(EXO_BASE_HOST + "/_api/provider/" + quote(removed, safe=""), timeout=8)
            except Exception:
                pass
        try:
            st = exo_state()
            cur_mode = (st or {}).get("default_provider") or ""
            if not any(p["id"] == cur_mode for p in usable):
                cur_mode = usable[0]["id"] if usable else cur_mode
            if cur_mode:
                prepare_exo_config(provs, cur_mode)
        except Exception:
            pass
    elif EXO_CONFIG.exists():
        try:
            cfg = load_exo_config()
            cur_mode = str(cfg.get("default_provider") or "")
            if not any(p["id"] == cur_mode for p in usable):
                cur_mode = usable[0]["id"] if usable else cur_mode
            if cur_mode:
                prepare_exo_config(provs, cur_mode)
        except Exception:
            pass

    if usable:
        try:
            cur_def = ""
            if ABDO_CONFIG.exists():
                try:
                    cur_def = str(json.loads(ABDO_CONFIG.read_text(encoding="utf-8-sig")).get("defaultMode") or "")
                except Exception:
                    cur_def = ""
            if not any(p["id"] == cur_def for p in usable):
                cur_def = usable[0]["id"]
            write_abdo_config(provs, cur_def)
        except Exception:
            pass


def sync_custom_provider(data):
    store = load_provider_store()
    provs = store["providers"]
    pid = str(data.get("id") or "").strip()
    existing = provider_by_id(provs, pid) if pid else None
    if pid and (not existing or not existing.get("custom")):
        raise RuntimeError("Custom provider not found")
    name = str(data.get("name") or "").strip()
    if not name:
        name = existing.get("label") if existing else "Custom Provider"
    name = name[:80]
    base_url = normalize_base_url(data.get("baseUrl") or "")
    if not base_url:
        raise RuntimeError("Invalid Base URL — use a URL starting with http:// or https://")
    key = str(data.get("apiKey") or "").strip()
    if not key and existing:
        key = existing.get("key") or ""
    if not key:
        raise RuntimeError("Enter an API key for the custom provider")
    model = (valid_model_id(data.get("model")) or valid_model_id(existing.get("model") if existing else "")
             or DEFAULT_MODEL)
    customs = [p for p in provs if p.get("custom")]
    if existing:
        pid = existing["id"]
        accent = existing.get("accent") or CUSTOM_ACCENTS[max(0, customs.index(existing)) % len(CUSTOM_ACCENTS)]
    else:
        next_id = max(1, int(store.get("nextId") or 1))
        pid = f"custom-{next_id}"
        store["nextId"] = next_id + 1
        accent = CUSTOM_ACCENTS[len(customs) % len(CUSTOM_ACCENTS)]
    item = {
        "id": pid, "label": name, "badge": "C", "accent": accent,
        "baseUrl": base_url, "model": model,
        "desc": "Custom provider — " + host_of(base_url),
        "custom": True, "key": key,
    }
    if existing:
        provs = [item if p.get("id") == pid else p for p in provs]
    else:
        provs = list(provs) + [item]
    saved = save_providers(provs, next_id=store.get("nextId"))
    remember_model(pid, model)
    apply_provider_store_to_engines(saved, changed=item)
    saved_item = provider_by_id(saved, pid) or item
    return saved_item


def delete_custom_provider(pid):
    pid = str(pid or "").strip()
    store = load_provider_store()
    provs = store["providers"]
    target = provider_by_id(provs, pid)
    if not target or not target.get("custom"):
        raise RuntimeError("Custom provider not found")
    if custom_provider_in_use(pid):
        raise RuntimeError("This custom provider is currently active — switch to another provider before deleting it")
    provs = [p for p in provs if p.get("id") != pid]
    saved = save_providers(provs, next_id=store.get("nextId"))
    try:
        ms = load_model_store()
        if pid in (ms.get("providers") or {}):
            ms["providers"].pop(pid, None)
            save_model_store(ms)
    except Exception:
        pass
    apply_provider_store_to_engines(saved, removed=pid)
    return {"deleted": pid, "providers": [custom_provider_public(p) for p in saved if p.get("custom")]}


def sync_threads_provider(provider_key, model):
    """Point all existing Codex threads at the newly selected provider + model."""
    if not STATE_DB.exists() or not provider_key:
        return {"updated": 0, "total": 0, "mismatch": 0, "provider": provider_key, "model": model}
    model = str(model or "gpt-6.3-astra")
    try:
        backup_dir = DATA_DIR / "backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        backup_path = backup_dir / "state_5-before-chat-sync.sqlite"
    except Exception:
        backup_path = None
    if os.environ.get("AMKH_ISOLATED") == "1" and not CODEX_HOME.exists():
        return {"updated": 0, "total": 0, "mismatch": 0, "provider": provider_key, "model": model}
    con = sqlite3.connect(str(STATE_DB), timeout=20)
    try:
        con.execute("PRAGMA busy_timeout=20000")
        if backup_path is not None and os.environ.get("AMKH_ISOLATED") != "1":
            try:
                bcon = sqlite3.connect(str(backup_path))
                try:
                    con.backup(bcon)
                finally:
                    bcon.close()
            except Exception:
                pass
        cur = con.cursor()
        total = int(cur.execute("SELECT COUNT(*) FROM threads").fetchone()[0])
        cur.execute(
            "UPDATE threads SET model_provider = ?, model = ? WHERE model_provider IS NOT ? OR model IS NOT ?",
            (provider_key, model, provider_key, model),
        )
        updated = int(cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0)
        con.commit()
        mismatch = int(cur.execute(
            "SELECT COUNT(*) FROM threads WHERE model_provider IS NOT ? OR model IS NOT ?",
            (provider_key, model),
        ).fetchone()[0])
    finally:
        con.close()
    return {"updated": updated, "total": total, "mismatch": mismatch, "provider": provider_key, "model": model}


def get_chat_sync_status(provider_key=None, model=None):
    if not STATE_DB.exists():
        return {"total": 0, "mismatch": 0, "available": False}
    try:
        con = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=2)
        try:
            cur = con.cursor()
            total = int(cur.execute("SELECT COUNT(*) FROM threads").fetchone()[0])
            if provider_key:
                if model:
                    mismatch = int(cur.execute(
                        "SELECT COUNT(*) FROM threads WHERE model_provider IS NOT ? OR model IS NOT ?",
                        (provider_key, model),
                    ).fetchone()[0])
                else:
                    mismatch = int(cur.execute(
                        "SELECT COUNT(*) FROM threads WHERE model_provider IS NOT ?", (provider_key,)
                    ).fetchone()[0])
            else:
                mismatch = 0
        finally:
            con.close()
        return {"total": total, "mismatch": mismatch, "available": True}
    except Exception:
        return {"total": 0, "mismatch": 0, "available": False}


def proxy_url_for(proxy, mode):
    if proxy == "exo":
        return f"{GUARD_BASE}/exo/p/{mode}/v1"
    return f"{GUARD_BASE}/abdo/v1"


def guard_health(timeout=1.5):
    try:
        h = http_json(GUARD_HEALTH, timeout=timeout)
        return isinstance(h, dict) and h.get("ok") is True and h.get("app") == "amkh-image-guard"
    except Exception:
        return False


def ensure_guard_running():
    if guard_health():
        return True
    if not GUARD_SCRIPT.exists():
        return False
    py = sys.executable
    if "pythonw" not in Path(py).name.lower():
        cand = Path(py).with_name("pythonw.exe")
        if cand.exists():
            py = str(cand)
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    env = os.environ.copy()
    env["AMKH_GUARD_PORT"] = str(GUARD_PORT)
    try:
        subprocess.Popen([py, "-B", "-X", "utf8", str(GUARD_SCRIPT)], cwd=str(BASE_DIR), env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                         startupinfo=si, creationflags=flags, close_fds=True)
    except Exception:
        return False
    deadline = time.time() + 8
    while time.time() < deadline:
        if guard_health(timeout=1.0):
            return True
        time.sleep(0.3)
    return guard_health(timeout=1.0)


def proxy_label(proxy):
    return PROXY_META.get(proxy, {}).get("label", proxy)


# ---------------------------------------------------------------------------
# process helpers
# ---------------------------------------------------------------------------
def get_processes():
    ps = (
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ChatGPT.exe' -or "
        "$_.Name -eq 'codex.exe' -or $_.Name -eq 'node.exe' -or "
        "$_.Name -eq 'exo-switch.exe' -or $_.Name -eq 'exo-switch-ui.exe' -or "
        "$_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe' -or $_.Name -eq 'brave.exe' } | "
        "Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"
    )
    try:
        r = run_hidden(["powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], timeout=20)
        raw = (r.stdout or "").strip()
        if not raw:
            return []
        data = json.loads(raw)
        if isinstance(data, dict):
            data = [data]
        return [p for p in data if isinstance(p, dict)]
    except Exception:
        return []


def main_chatgpt_processes(procs=None):
    procs = procs if procs is not None else get_processes()
    out = []
    for p in procs:
        if str(p.get("Name") or "").lower() != "chatgpt.exe":
            continue
        cmd = str(p.get("CommandLine") or "")
        if "--type=" in cmd:
            continue
        out.append(p)
    return out


def abdo_engine_processes(procs=None):
    procs = procs if procs is not None else get_processes()
    out = []
    engine_key = str(ABDO_ENGINE_DIR).lower()
    for p in procs:
        if str(p.get("Name") or "").lower() != "node.exe":
            continue
        cmd = str(p.get("CommandLine") or "").lower()
        if engine_key in cmd and ("server.mjs" in cmd or "dashboard.mjs" in cmd):
            out.append(p)
    return out


def exo_processes(procs=None):
    procs = procs if procs is not None else get_processes()
    return [p for p in procs if str(p.get("Name") or "").lower() in ("exo-switch.exe", "exo-switch-ui.exe")]


def cli_processes(procs=None):
    procs = procs if procs is not None else get_processes()
    out = []
    for p in procs:
        if str(p.get("Name") or "").lower() != "codex.exe":
            continue
        cmd = str(p.get("CommandLine") or "")
        if "app-server" in cmd:
            continue
        out.append(p)
    return out


def kill_pids(procs):
    killed = []
    for p in procs:
        pid = p.get("ProcessId")
        if pid is None:
            continue
        try:
            run_hidden(["taskkill.exe", "/PID", str(pid), "/T", "/F"], timeout=15)
            killed.append(pid)
        except Exception:
            pass
    return killed


def desktop_running_fast():
    try:
        r = run_hidden(["tasklist.exe", "/FI", "IMAGENAME eq ChatGPT.exe", "/FO", "CSV", "/NH"], timeout=8)
        return "chatgpt.exe" in (r.stdout or "").lower()
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Node / Abdo engine (bundled)
# ---------------------------------------------------------------------------
def find_node():
    cands = [
        os.environ.get("AMKH_NODE_EXE") or "",
        shutil.which("node") or "",
        shutil.which("node.exe") or "",
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
        str(Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "nodejs" / "node.exe"),
    ]
    for c in cands:
        if c and Path(c).is_file():
            return str(c)
    return None


def abdo_health(timeout=2.0):
    try:
        h = http_json(ABDO_HEALTH, timeout=timeout)
        if isinstance(h, dict) and h.get("ok") is True:
            return h
    except Exception:
        pass
    return None


def abdo_dashboard_health(timeout=1.5):
    try:
        j = http_json(ABDO_DASHBOARD_HEALTH, timeout=timeout)
        return bool(j)
    except Exception:
        return False


def abdo_env():
    env = os.environ.copy()
    env["ABDO_PROXY_CONFIG"] = str(ABDO_CONFIG)
    env["CHATFLOWAI_PROXY_HOST"] = "127.0.0.1"
    env["CHATFLOWAI_PROXY_PORT"] = "8787"
    env["CHATFLOWAI_PROXY_LOG"] = str(ABDO_LOG)
    env["CHATFLOWAI_DASHBOARD_HOST"] = "127.0.0.1"
    env["CHATFLOWAI_DASHBOARD_PORT"] = "8788"
    env["CHATFLOWAI_PROXY_URL"] = ABDO_HOST
    return env


def write_abdo_config(provs, mode):
    modes = []
    for p in provs:
        if not p.get("key"):
            continue
        mode_entry = {
            "name": p["id"],
            "baseUrl": p["baseUrl"],
            "bearerToken": p["key"],
            "model": valid_model_id(p.get("model")) or DEFAULT_MODEL,
        }
        hdrs = provider_headers(p["id"])
        if hdrs:
            mode_entry["headers"] = hdrs
        modes.append(mode_entry)
    if not modes:
        raise RuntimeError("Add an API key for at least one provider first")
    if not any(m["name"] == mode for m in modes):
        raise RuntimeError("The selected provider has no API key")
    cfg = {
        "host": "127.0.0.1",
        "port": 8787,
        "defaultMode": mode,
        "blockedModels": ["gpt-6-luna"],
        "modes": modes,
        "headerTimeoutMs": 180000,
        "precommitStallTimeoutMs": 120000,
        "heartbeatIntervalMs": 5000,
        "earlyHeadersGraceMs": 3000,
        "backoffInitialMs": 500,
        "backoffMaxMs": 5000,
        "backoffJitter": 0.25,
        "retryAfterMaxMs": 60000,
        "logFile": "proxy.log",
        "blockModelFallback": True,
        "requireResponseModel": True,
        "allowModelRewrites": False,
        "inspectFullStream": True,
        "directOpenAIOnly": False,
        "quarantineOnConflict": True,
        "maxStreamEvents": 50000,
        "pricing": [],
        "followActiveProvider": False,
        "syncCodexConfig": False,
        "configureCodex": False,
    }
    atomic_write(ABDO_CONFIG, json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")
    return cfg


def start_abdo(provs, mode):
    if abdo_health():
        return False
    node = find_node()
    if not node:
        raise RuntimeError("Abdo Proxy requires Node.js — install Node.js LTS and retry (or use Exo Switch)")
    server = ABDO_SERVER
    if not server.exists():
        raise RuntimeError("Bundled Abdo Proxy engine file is missing")
    write_abdo_config(provs, mode)
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
    subprocess.Popen([node, str(server)], cwd=str(ABDO_ENGINE_DIR), env=abdo_env(),
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                     startupinfo=si, creationflags=flags, close_fds=True)
    deadline = time.time() + 18
    while time.time() < deadline:
        if abdo_health(timeout=1.2):
            time.sleep(0.4)
            return True
        time.sleep(0.35)
    raise RuntimeError("Abdo Proxy did not start in time")


def close_proxy_app_windows(port_token):
    closed = []
    try:
        for bp in get_processes():
            if str(bp.get("Name") or "").lower() not in ("msedge.exe", "chrome.exe", "brave.exe"):
                continue
            cmd = str(bp.get("CommandLine") or "")
            if "--app=" not in cmd or port_token not in cmd:
                continue
            pid = bp.get("ProcessId")
            if pid is None:
                continue
            try:
                run_hidden(["taskkill.exe", "/PID", str(pid), "/T", "/F"], timeout=10)
                closed.append(pid)
            except Exception:
                pass
    except Exception:
        pass
    return closed


def stop_abdo():
    procs = get_processes()
    targets = abdo_engine_processes(procs)
    if not targets:
        if abdo_health(timeout=1.0):
            raise RuntimeError("Port 8787 is used by another process (stop any old Abdo Proxy instance)")
        return {"wasRunning": False, "killed": []}
    killed = kill_pids(targets)
    deadline = time.time() + 10
    while time.time() < deadline:
        if not abdo_health(timeout=1.0):
            break
        time.sleep(0.3)
    if abdo_health(timeout=1.0):
        raise RuntimeError("Could not stop Abdo Proxy")
    time.sleep(0.4)
    return {"wasRunning": True, "killed": killed}


def ensure_abdo_dashboard():
    if abdo_dashboard_health():
        return False
    node = find_node()
    if not node:
        return False
    dash = ABDO_DASHBOARD
    if not dash.exists():
        return False
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
    subprocess.Popen([node, str(dash)], cwd=str(ABDO_ENGINE_DIR), env=abdo_env(),
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                     startupinfo=si, creationflags=flags, close_fds=True)
    deadline = time.time() + 10
    while time.time() < deadline:
        if abdo_dashboard_health(timeout=1.0):
            return True
        time.sleep(0.35)
    return abdo_dashboard_health(timeout=1.0)


def abdo_upsert_provider(p):
    payload = {
        "name": p["id"],
        "baseUrl": p["baseUrl"],
        "bearerToken": p["key"],
        "model": valid_model_id(p.get("model")) or DEFAULT_MODEL,
        "headers": provider_headers(p["id"]),
    }
    return http_post_json(ABDO_PROVIDERS_URL, payload, timeout=8)


def ensure_abdo_mode(provs, mode):
    p = provider_by_id(provs, mode)
    ok, err = provider_ready(p)
    if not ok:
        raise RuntimeError(err)
    running_before = abdo_health() is not None
    started = False
    if running_before:
        try:
            abdo_upsert_provider(p)
        except Exception:
            pass
    else:
        started = start_abdo(provs, mode)
    resp = http_post_json(ABDO_MODE_URL, {"name": mode}, timeout=10)
    if not isinstance(resp, dict) or resp.get("ok") is not True or resp.get("mode") != mode:
        raise RuntimeError(f"Abdo Proxy refused mode change: {resp}")
    time.sleep(0.3)
    h2 = abdo_health()
    if not h2 or h2.get("mode") != mode:
        raise RuntimeError("Abdo Proxy mode was not confirmed")
    procs = get_processes()
    servers = [x for x in abdo_engine_processes(procs)
               if "server.mjs" in str(x.get("CommandLine") or "").lower()]
    if len(servers) != 1:
        raise RuntimeError(f"Unexpected Abdo Proxy process count: {len(servers)}")
    note = ("Started Abdo Proxy and set mode " + mode if started
            else "Switched on the running Abdo Proxy instance without starting a new one")
    return {
        "running": True, "mode": mode, "upstream": h2.get("upstream"),
        "serverProcesses": len(servers), "note": note,
    }


# ---------------------------------------------------------------------------
# Exo Switch engine (open-source, auto-download if missing)
# ---------------------------------------------------------------------------
def exo_health(timeout=2.0):
    try:
        h = http_json(EXO_HEALTH, timeout=timeout)
        if isinstance(h, dict) and h.get("ok") is True and h.get("app") == "exo-switch":
            return h
    except Exception:
        pass
    return None


def exo_state(timeout=2.5):
    try:
        st = http_json(EXO_STATE_URL, timeout=timeout)
        if isinstance(st, dict):
            return st
    except Exception:
        pass
    return None


def ensure_exo_installed():
    with INSTALL_LOCK:
        if EXO_EXE.exists():
            try:
                if sha256_file(EXO_EXE).lower() == EXO_EXE_SHA256:
                    if not EXO_UI_EXE.exists():
                        try:
                            cache_zip = DATA_DIR / "cache" / "exo-switch-v2.0.4.zip"
                            if cache_zip.exists() and sha256_file(cache_zip).lower() == EXO_ZIP_SHA256:
                                with zipfile.ZipFile(cache_zip) as z:
                                    with z.open("exo-switch-ui.exe") as src, open(EXO_UI_EXE, "wb") as dst:
                                        shutil.copyfileobj(src, dst)
                        except Exception:
                            pass
                    return EXO_EXE
            except Exception:
                pass
        EXO_INSTALL.mkdir(parents=True, exist_ok=True)
        # Stop an older running Exo before replacing locked executables.
        try:
            if exo_health(timeout=1.0) is not None or exo_processes():
                stop_exo()
        except Exception:
            pass
        cache = DATA_DIR / "cache"
        cache.mkdir(parents=True, exist_ok=True)
        zip_path = cache / "exo-switch-v2.0.4.zip"
        if not zip_path.exists() or sha256_file(zip_path).lower() != EXO_ZIP_SHA256:
            req = urllib.request.Request(EXO_RELEASE_ZIP, headers={"User-Agent": "Am-Kh-Codex-Switcher"})
            with urllib.request.urlopen(req, timeout=180) as r, open(zip_path, "wb") as f:
                shutil.copyfileobj(r, f)
        if sha256_file(zip_path).lower() != EXO_ZIP_SHA256:
            raise RuntimeError("Downloaded Exo Switch archive failed SHA-256 verification")
        with zipfile.ZipFile(zip_path) as z:
            with z.open("exo-switch.exe") as src, open(EXO_EXE, "wb") as dst:
                shutil.copyfileobj(src, dst)
            try:
                with z.open("exo-switch-ui.exe") as src, open(EXO_UI_EXE, "wb") as dst:
                    shutil.copyfileobj(src, dst)
            except Exception:
                pass
            for icon_name in ("icon.ico", "assets/icon.ico"):
                try:
                    with z.open(icon_name) as src, open(EXO_INSTALL / "icon.ico", "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    break
                except Exception:
                    continue
            try:
                with z.open("LICENSE") as src, open(EXO_INSTALL / "LICENSE", "wb") as dst:
                    shutil.copyfileobj(src, dst)
            except Exception:
                pass
        if sha256_file(EXO_EXE).lower() != EXO_EXE_SHA256:
            EXO_EXE.unlink(missing_ok=True)
            raise RuntimeError("exo-switch.exe failed SHA-256 verification")
        if EXO_UI_EXE.exists() and sha256_file(EXO_UI_EXE).lower() != EXO_UI_EXE_SHA256:
            EXO_UI_EXE.unlink(missing_ok=True)
            raise RuntimeError("exo-switch-ui.exe failed SHA-256 verification")
        return EXO_EXE


def load_exo_config():
    if not EXO_CONFIG.exists():
        return {}
    try:
        return json.loads(EXO_CONFIG.read_text(encoding="utf-8-sig"))
    except Exception:
        return {}


def prepare_exo_config(provs, mode):
    cfg = load_exo_config()
    if not isinstance(cfg, dict):
        cfg = {}
    providers = cfg.get("providers")
    if not isinstance(providers, dict):
        providers = {}
    cfg["providers"] = providers
    cfg["initialized"] = True
    cfg["onboarding_seen"] = True
    cfg["auto_failover"] = False
    cfg["strict_model_failover"] = True
    cfg["failover_queue"] = []
    cfg["turn_limit_max"] = 0
    cfg["turn_limit_keep_recent"] = 0
    cfg["max_retries"] = 10
    cfg["cooldown_seconds"] = 45
    cfg["wire_via_proxy"] = True
    cfg["restart_codex_on_switch"] = False
    cfg["notify_luna"] = False
    cfg["exa_overlay"] = False
    cfg["privacy_filter_enabled"] = False
    if not cfg.get("update_repo"):
        cfg["update_repo"] = "Exortal/exo-switch"

    for p in provs:
        if not p.get("key") or not p.get("baseUrl"):
            continue
        pid = p["id"]
        cur = providers.get(pid) if isinstance(providers.get(pid), dict) else {}
        cur.update({
            "name": p.get("label") or pid,
            "sub": host_of(p["baseUrl"]) + " - Relay",
            "base_url": p["baseUrl"],
            "env_key": cur.get("env_key") or (re.sub(r"[^A-Za-z0-9]", "", pid).upper() + "_API_KEY"),
            "accent": p.get("accent") or "#E86A33",
            "keys": [p["key"]],
            "default_model": valid_model_id(p.get("model")) or DEFAULT_MODEL,
            "fallback_model": "",
            "extra_headers": provider_headers(pid),
            "protocol": "responses",
            "mirror_urls": cur.get("mirror_urls") or [],
        })
        providers[pid] = cur
    valid_ids = {p.get("id") for p in provs}
    for pid in list(providers.keys()):
        if (pid == "custom" or str(pid).startswith("custom-")) and pid not in valid_ids:
            providers.pop(pid, None)
    for pid, entry in list(providers.items()):
        if isinstance(entry, dict):
            entry["fallback_model"] = ""
    cfg["default_provider"] = mode
    atomic_write(EXO_CONFIG, json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")
    return cfg


def exo_provider_payload(p):
    pid = p["id"]
    return {
        "id": pid,
        "name": p.get("label") or pid,
        "sub": host_of(p["baseUrl"]) + " - Relay",
        "base_url": p["baseUrl"],
        "env_key": re.sub(r"[^A-Za-z0-9]", "", pid).upper() + "_API_KEY",
        "accent": p.get("accent") or "#E86A33",
        "keys": [p["key"]],
        "default_model": valid_model_id(p.get("model")) or DEFAULT_MODEL,
        "fallback_model": "",
        "extra_headers": provider_headers(pid),
        "protocol": "responses",
        "mirror_urls": [],
    }


def exo_upsert_provider(p):
    return http_post_json(EXO_PROVIDER_URL, exo_provider_payload(p), timeout=10)


def exo_provider_entry(state, mode):
    for p in (state or {}).get("providers", []) or []:
        if p.get("id") == mode:
            return p
    return None


def start_exo():
    if exo_health():
        return False
    exe = ensure_exo_installed()
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    subprocess.Popen([str(exe), "--headless"], cwd=str(exe.parent),
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                     startupinfo=si, creationflags=flags, close_fds=True)
    deadline = time.time() + 30
    while time.time() < deadline:
        if exo_health(timeout=1.2):
            time.sleep(0.5)
            return True
        time.sleep(0.4)
    raise RuntimeError("Exo Switch did not start in time")


def stop_exo():
    procs = get_processes()
    targets = exo_processes(procs)
    if not targets:
        if exo_health(timeout=1.0):
            raise RuntimeError("Exo Switch is running but its process was not found")
        return {"wasRunning": False, "killed": []}
    killed = kill_pids(targets)
    deadline = time.time() + 10
    while time.time() < deadline:
        if not exo_health(timeout=1.0):
            break
        time.sleep(0.3)
    if exo_health(timeout=1.0):
        kill_pids(exo_processes())
        time.sleep(1.0)
    if exo_health(timeout=1.0):
        raise RuntimeError("Could not stop Exo Switch")
    time.sleep(0.4)
    return {"wasRunning": True, "killed": killed}


def ensure_exo_mode(provs, mode):
    p = provider_by_id(provs, mode)
    ok, err = provider_ready(p)
    if not ok:
        raise RuntimeError(err)
    running = exo_health() is not None
    if running:
        st = exo_state()
        prov = exo_provider_entry(st, mode)
        if not prov or int(prov.get("key_count") or 0) < 1:
            stop_exo()
            running = False
    started = False
    if not running:
        prepare_exo_config(provs, mode)
        started = start_exo()
    else:
        try:
            exo_upsert_provider(p)
        except Exception:
            pass
    http_post_json(EXO_SETTINGS_URL, {
        "auto_failover": False, "strict_model_failover": True, "failover_queue": [],
        "turn_limit_max": 0, "turn_limit_keep_recent": 0, "max_retries": 10,
        "cooldown_seconds": 45, "wire_via_proxy": True, "restart_codex_on_switch": False,
        "notify_luna": False, "exa_overlay": False, "privacy_filter_enabled": False,
    }, timeout=8)
    http_post_json(EXO_TOGGLE_URL, {"enabled": True}, timeout=8)
    resp = http_post_json(EXO_DEFAULT_PREFIX + mode, None, timeout=8)
    if not isinstance(resp, dict) or resp.get("ok") is not True or resp.get("default_provider") != mode:
        raise RuntimeError(f"Exo Switch refused provider selection {mode}: {resp}")
    time.sleep(0.35)
    st = exo_state()
    if not st:
        raise RuntimeError("Could not read Exo Switch state")
    settings = st.get("settings") or {}
    if st.get("default_provider") != mode:
        raise RuntimeError("Exo Switch provider was not confirmed")
    if settings.get("auto_failover") is not False:
        raise RuntimeError("Warning: failover is still enabled in Exo Switch")
    if settings.get("failover_queue"):
        raise RuntimeError("Warning: failover queue is not empty")
    if st.get("enabled") is not True:
        raise RuntimeError("Exo Switch is not enabled")
    prov = exo_provider_entry(st, mode)
    if not prov or int(prov.get("key_count") or 0) < 1:
        raise RuntimeError("Exo Switch has no API key for the selected provider")
    if str(prov.get("fallback_model") or "").strip():
        raise RuntimeError("Warning: fallback model is still configured")
    exos = [x for x in exo_processes() if str(x.get("Name") or "").lower() == "exo-switch.exe"]
    if len(exos) != 1:
        raise RuntimeError(f"Unexpected Exo Switch process count: {len(exos)}")
    note = ("Started Exo Switch and set mode " + mode + " (no failover)" if started
            else "Switched on the running Exo Switch instance without starting a new one")
    return {
        "running": True, "mode": mode, "upstream": prov.get("base_url"),
        "version": st.get("version"), "autoFailover": settings.get("auto_failover"),
        "failoverQueue": settings.get("failover_queue"), "serverProcesses": len(exos), "note": note,
    }


# ---------------------------------------------------------------------------
# Codex detection & wiring (Desktop + Terminal CLI)
# ---------------------------------------------------------------------------
_DETECT_CACHE = {"t": 0.0, "desktop": None, "cli": None}


def _appx_install_location():
    try:
        ps = ("$p = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1; "
              "if (-not $p) { $p = Get-AppxPackage -Name '*Codex*' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'Runtime' } | Sort-Object Version -Descending | Select-Object -First 1 }; "
              "if ($p) { $p.InstallLocation }")
        r = run_hidden(["powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], timeout=12)
        out = (r.stdout or "").strip()
        if out and Path(out).is_dir():
            return Path(out)
    except Exception:
        pass
    return None


def detect_desktop(use_cache=True):
    now = time.time()
    if use_cache and _DETECT_CACHE["desktop"] is not None and now - _DETECT_CACHE["t"] < 12:
        p = _DETECT_CACHE["desktop"]
        if p and Path(p).is_file():
            return Path(p)
    override = os.environ.get("AMKH_DESKTOP_EXE") or ""
    if override and Path(override).is_file():
        _DETECT_CACHE.update({"t": now, "desktop": override})
        return Path(override)
    cands = []
    appx = _appx_install_location()
    if appx:
        for rel in (Path("app") / "ChatGPT.exe", Path("app") / "Codex.exe", Path("ChatGPT.exe")):
            p = appx / rel
            if p.is_file():
                cands.append(p)
    for c in [
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Codex" / "ChatGPT.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Codex" / "Codex.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "OpenAI" / "Codex" / "ChatGPT.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Codex" / "ChatGPT.exe",
        Path(r"C:\Program Files\Codex\ChatGPT.exe"),
    ]:
        if c.is_file():
            cands.append(c)
    res = cands[0] if cands else None
    _DETECT_CACHE.update({"t": now, "desktop": str(res) if res else ""})
    return res


def detect_cli(use_cache=True):
    now = time.time()
    if use_cache and _DETECT_CACHE["cli"] is not None and now - _DETECT_CACHE["t"] < 12:
        p = _DETECT_CACHE["cli"]
        if p and Path(p).is_file():
            return Path(p)
    override = os.environ.get("AMKH_CLI_EXE") or ""
    if override and Path(override).is_file():
        _DETECT_CACHE.update({"t": now, "cli": override})
        return Path(override)
    res = None
    for name in ("codex.cmd", "codex.exe", "codex"):
        w = shutil.which(name)
        if w and Path(w).is_file():
            res = Path(w)
            break
    if not res:
        npm = Path(os.environ.get("APPDATA", "")) / "npm" / "codex.cmd"
        if npm.is_file():
            res = npm
    if not res:
        appx = _appx_install_location()
        if appx:
            p = appx / "app" / "resources" / "codex.exe"
            if p.is_file():
                res = p
    if not res:
        for c in [
            Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "codex" / "codex.exe",
            Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Codex" / "codex.exe",
        ]:
            if c.is_file():
                res = c
                break
    _DETECT_CACHE.update({"t": now, "cli": str(res) if res else ""})
    return res


def user_env_get(name):
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
            try:
                v, _ = winreg.QueryValueEx(k, name)
                return str(v)
            except FileNotFoundError:
                return ""
    except Exception:
        return os.environ.get(name, "")


def user_env_set(name, value):
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_SET_VALUE) as k:
            winreg.SetValueEx(k, name, 0, winreg.REG_SZ, value)
        try:
            ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001A, 0, "Environment", 0x0002, 3000, None)
        except Exception:
            pass
        return True
    except Exception:
        return False


def codex_env():
    env = os.environ.copy()
    env["CODEX_HOME"] = str(CODEX_HOME)
    env["OPENAI_API_KEY"] = user_env_get("OPENAI_API_KEY") or LOCAL_API_KEY
    env["EXO_PROXY_KEY"] = user_env_get("EXO_PROXY_KEY") or "exo-local-key"
    return env


# ---------------------------------------------------------------------------
# Codex config.toml editing
# ---------------------------------------------------------------------------
def load_desktop_config():
    if not CONFIG_TOML.exists():
        return {}
    try:
        return tomllib.loads(CONFIG_TOML.read_text(encoding="utf-8-sig"))
    except Exception:
        return {}


def set_root_key(content, key, value_literal):
    lines = content.splitlines(keepends=True)
    pat = re.compile(rf'^\s*{re.escape(key)}\s*=')
    replaced = False
    for i, line in enumerate(lines):
        if pat.match(line):
            lines[i] = f"{key} = {value_literal}\n"
            replaced = True
            break
    if not replaced:
        # insert before first section header
        insert_at = len(lines)
        for i, line in enumerate(lines):
            if line.strip().startswith("["):
                insert_at = i
                break
        lines.insert(insert_at, f"{key} = {value_literal}\n")
    return "".join(lines)


def set_provider_block(content, key, base_url, label):
    lines = content.splitlines(keepends=True)
    header = f"[model_providers.{key}]"
    start = None
    for i, line in enumerate(lines):
        if line.strip() == header:
            start = i
            break
    if start is None:
        block = (
            f"[model_providers.{key}]\n"
            f'name = "{label} (Am-Kh)"\n'
            f'base_url = "{base_url}"\n'
            'wire_api = "responses"\n'
            'env_key = "OPENAI_API_KEY"\n'
            "supports_websockets = false\n\n"
        )
        return content.rstrip("\n") + "\n\n" + block
    end = len(lines)
    for j in range(start + 1, len(lines)):
        if lines[j].strip().startswith("["):
            end = j
            break
    replaced = False
    ws_found = False
    env_found = False
    for j in range(start + 1, end):
        if re.match(r'^\s*base_url\s*=', lines[j]):
            lines[j] = f'base_url = "{base_url}"\n'
            replaced = True
        elif re.match(r'^\s*supports_websockets\s*=', lines[j]):
            lines[j] = "supports_websockets = false\n"
            ws_found = True
        elif re.match(r'^\s*env_key\s*=', lines[j]):
            lines[j] = 'env_key = "OPENAI_API_KEY"\n'
            env_found = True
    if not replaced:
        insert_at = start + 1
        for j in range(start + 1, end):
            if re.match(r'^\s*name\s*=', lines[j]):
                insert_at = j + 1
                break
        lines.insert(insert_at, f'base_url = "{base_url}"\n')
        end += 1
    if not env_found:
        insert_at = end
        for j in range(start + 1, end):
            if re.match(r'^\s*wire_api\s*=', lines[j]):
                insert_at = j + 1
                break
        lines.insert(insert_at, 'env_key = "OPENAI_API_KEY"\n')
        end += 1
    if not ws_found:
        insert_at = end
        for j in range(start + 1, end):
            if re.match(r'^\s*wire_api\s*=', lines[j]):
                insert_at = j + 1
                break
        lines.insert(insert_at, "supports_websockets = false\n")
    return "".join(lines)


def build_config_text(provs, proxy, active_mode):
    if CONFIG_TOML.exists():
        content = CONFIG_TOML.read_text(encoding="utf-8-sig")
    else:
        content = 'model = "gpt-6.3-astra"\nmodel_provider = "' + active_mode + '"\nmodel_reasoning_effort = "high"\npreferred_auth_method = "apikey"\n'
    active = provider_by_id(provs, active_mode)
    if not active:
        active = next((p for p in provs if p.get("key")), provs[0])
        active_mode = active["id"]
    content = set_root_key(content, "model_provider", f'"{active_mode}"')
    content = set_root_key(content, "model", f'"{active.get("model") or "gpt-6.3-astra"}"')
    if not re.search(r'(?m)^\s*model_reasoning_effort\s*=', content):
        content = set_root_key(content, "model_reasoning_effort", '"high"')
    for p in provs:
        content = set_provider_block(content, p["id"], proxy_url_for(proxy, p["id"]), p.get("label") or p["id"])
    parsed = tomllib.loads(content)
    block = (parsed.get("model_providers") or {}).get(active_mode) or {}
    if str(block.get("base_url") or "").rstrip("/") != proxy_url_for(proxy, active_mode).rstrip("/"):
        raise RuntimeError("Provider config verification failed in config.toml")
    return content, active_mode


def update_codex_config(provs, proxy, active_mode):
    content, active_mode = build_config_text(provs, proxy, active_mode)
    atomic_write(CONFIG_TOML, content)
    parsed = tomllib.loads(content)
    return {
        "activeProvider": parsed.get("model_provider"),
        "baseUrl": ((parsed.get("model_providers") or {}).get(active_mode) or {}).get("base_url"),
        "model": parsed.get("model"),
        "effort": parsed.get("model_reasoning_effort"),
    }


# ---------------------------------------------------------------------------
# window helpers (proxy dashboards + focus)
# ---------------------------------------------------------------------------
def enum_windows():
    user32 = ctypes.windll.user32
    out = []
    try:
        EnumProc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

        def cb(hwnd, lparam):
            try:
                length = user32.GetWindowTextLengthW(hwnd)
                if length and length > 0:
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    title = buf.value
                    if title:
                        pid = ctypes.c_ulong(0)
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                        out.append({
                            "hwnd": int(hwnd), "pid": int(pid.value), "title": title,
                            "visible": bool(user32.IsWindowVisible(hwnd)),
                            "iconic": bool(user32.IsIconic(hwnd)),
                        })
            except Exception:
                pass
            return True

        user32.EnumWindows(EnumProc(cb), 0)
    except Exception:
        pass
    return out


def focus_window(hwnd, pid):
    try:
        user32 = ctypes.windll.user32
        user32.ShowWindowAsync(ctypes.c_void_p(hwnd), 9)
        user32.BringWindowToTop(ctypes.c_void_p(hwnd))
        user32.SetForegroundWindow(ctypes.c_void_p(hwnd))
    except Exception:
        pass
    try:
        ps = f"$ws = New-Object -ComObject WScript.Shell; [void]$ws.AppActivate({int(pid)})"
        run_hidden(["powershell.exe", "-NoLogo", "-NoProfile", "-Command", ps], timeout=6)
    except Exception:
        pass


def find_browser():
    candidates = [
        Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"),
    ]
    for c in candidates:
        if c.exists():
            return c
    return None


def ensure_proxy_window(proxy, focus_existing=True):
    if proxy not in PROXY_META:
        raise RuntimeError("Unknown proxy")
    if proxy == "exo":
        url = f"{EXO_BASE_HOST}/_ui"
        titles = ("exo switch", "exo proxy")
        port_token = "127.0.0.1:8791"
        profile = EXO_DIR / "ui-window"
    else:
        ensure_abdo_dashboard()
        url = ABDO_DASHBOARD_URL
        titles = ("abdo proxy",)
        port_token = "127.0.0.1:8788"
        profile = DATA_DIR / "window-profiles" / "abdo"

    def find_proxy_window(wins):
        cands = [w for w in wins if any(t in w["title"].casefold() for t in titles)]
        if not cands:
            return None
        for w in cands:
            if w["visible"] and not w["iconic"]:
                return w
        for w in cands:
            if w["visible"]:
                return w
        return cands[0]

    wins = enum_windows()
    w = find_proxy_window(wins)
    if w:
        if focus_existing:
            focus_window(w["hwnd"], w["pid"])
            return {"action": "focused", "title": w["title"], "pid": w["pid"]}
        return {"action": "already-open", "title": w["title"], "pid": w["pid"]}

    # fallback: existing browser app window pointing at proxy port
    for bp in get_processes():
        if str(bp.get("Name") or "").lower() not in ("msedge.exe", "chrome.exe", "brave.exe"):
            continue
        cmd = str(bp.get("CommandLine") or "")
        if "--type=" in cmd:
            continue
        if port_token in cmd:
            pid_wins = [x for x in wins if x["pid"] == bp.get("ProcessId")]
            if pid_wins:
                w = pid_wins[0]
                if focus_existing:
                    focus_window(w["hwnd"], w["pid"])
                return {"action": "focused" if focus_existing else "already-open", "title": w["title"], "pid": w["pid"]}

    # Prefer Exo Switch's native Tauri window when available (v2.0.4+).
    if proxy == "exo" and EXO_UI_EXE.exists():
        try:
            subprocess.Popen([str(EXO_UI_EXE)], cwd=str(EXO_INSTALL),
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
            deadline = time.time() + 8
            while time.time() < deadline:
                time.sleep(0.5)
                wins = enum_windows()
                w = find_proxy_window(wins)
                if w:
                    if focus_existing:
                        focus_window(w["hwnd"], w["pid"])
                    return {"action": "opened", "title": w["title"], "pid": w["pid"]}
        except Exception:
            pass

    browser = find_browser()
    if not browser:
        raise RuntimeError("Could not find Edge/Chrome to open the proxy window")
    try:
        profile.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    args = [
        str(browser), f"--app={url}", f"--user-data-dir={profile}",
        "--no-first-run", "--no-default-browser-check", "--window-size=1180,780", "--new-window",
    ]
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         stdin=subprocess.DEVNULL, startupinfo=si, creationflags=flags)
    except Exception:
        os.startfile(url)
    deadline = time.time() + 9
    while time.time() < deadline:
        time.sleep(0.5)
        wins = enum_windows()
        w = find_proxy_window(wins)
        if not w:
            for bp in get_processes():
                if str(bp.get("Name") or "").lower() not in ("msedge.exe", "chrome.exe", "brave.exe"):
                    continue
                cmd = str(bp.get("CommandLine") or "")
                if port_token in cmd or str(profile).lower() in cmd.lower():
                    pw = [x for x in wins if x["pid"] == bp.get("ProcessId")]
                    if pw:
                        w = pw[0]
                        break
        if w:
            if focus_existing:
                focus_window(w["hwnd"], w["pid"])
            return {"action": "opened", "title": w["title"], "pid": w["pid"]}
    return {"action": "launched", "title": "", "pid": None}


# ---------------------------------------------------------------------------
# target launch (Desktop / Terminal)
# ---------------------------------------------------------------------------
def close_desktop():
    mains = main_chatgpt_processes()
    if not mains:
        return {"wasRunning": False, "killed": []}
    killed = kill_pids(mains)
    deadline = time.time() + 12
    while time.time() < deadline:
        if not main_chatgpt_processes():
            break
        time.sleep(0.4)
    if main_chatgpt_processes():
        raise RuntimeError("Could not close Codex Desktop completely")
    time.sleep(0.8)
    return {"wasRunning": True, "killed": killed}


def launch_desktop():
    exe = detect_desktop()
    if not exe:
        raise RuntimeError("Codex Desktop was not found — click Wire Codex or install Codex Desktop first")
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 1
    try:
        subprocess.Popen([str(exe)], cwd=str(exe.parent), env=codex_env(),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                         startupinfo=si)
    except Exception:
        os.startfile(str(exe))
    return str(exe)


def launch_terminal():
    cli = detect_cli()
    if not cli:
        raise RuntimeError("Codex CLI was not found — install Codex CLI or click Wire Codex first")
    ps_cmd = f"& '{str(cli)}'"
    wt = shutil.which("wt.exe") or str(Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WindowsApps" / "wt.exe")
    try:
        if wt and Path(wt).exists():
            subprocess.Popen([wt, "-d", str(HOME), "powershell.exe", "-NoExit", "-Command", ps_cmd],
                             env=codex_env(), close_fds=True)
        else:
            subprocess.Popen(["powershell.exe", "-NoExit", "-Command", ps_cmd], cwd=str(HOME),
                             env=codex_env(), creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
    except Exception as e:
        raise RuntimeError(f"Could not open Codex Terminal: {e}")
    return str(cli)


def wire_codex(targets=None):
    provs = load_providers()
    desktop = detect_desktop()
    cli = detect_cli()
    if not desktop and not cli:
        raise RuntimeError("Codex Desktop or Codex CLI was not found on this machine. Install Codex first, then retry.")
    state = read_state()
    last = state.get("lastSwitch") or {}
    proxy = last.get("proxy") or "abdo"
    if proxy not in PROXY_META:
        proxy = "abdo"
    dcfg = load_desktop_config()
    cur_mode = dcfg.get("model_provider")
    if not cur_mode or not provider_by_id(provs, cur_mode):
        cur_mode = next((p["id"] for p in provs if p.get("key")), provs[0]["id"])
    content, active_mode = build_config_text(provs, proxy, cur_mode)
    atomic_write(CONFIG_TOML, content)
    ensure_guard_running()
    env_set = False
    if not user_env_get("OPENAI_API_KEY"):
        env_set = user_env_set("OPENAI_API_KEY", LOCAL_API_KEY) or env_set
    if not user_env_get("EXO_PROXY_KEY"):
        env_set = user_env_set("EXO_PROXY_KEY", "exo-local-key") or env_set
    os.environ["OPENAI_API_KEY"] = user_env_get("OPENAI_API_KEY") or LOCAL_API_KEY
    os.environ["EXO_PROXY_KEY"] = user_env_get("EXO_PROXY_KEY") or "exo-local-key"
    return {
        "ok": True,
        "desktop": {"installed": bool(desktop), "path": str(desktop) if desktop else ""},
        "cli": {"installed": bool(cli), "path": str(cli) if cli else ""},
        "configPath": str(CONFIG_TOML),
        "activeProvider": active_mode,
        "proxy": proxy,
        "envSet": env_set,
        "message": "Codex wired successfully — configuration is ready",
    }


# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------
def infer_active_proxy():
    dcfg = load_desktop_config()
    active = dcfg.get("model_provider")
    block = (dcfg.get("model_providers") or {}).get(active) or {}
    base = str(block.get("base_url") or "")
    kind, _ = classify_proxy_base(base)
    if kind == "exo":
        return "exo", active, base
    if kind == "abdo":
        return "abdo", active, base
    return None, active, base


def classify_proxy_base(base):
    """Classify the Codex base URL: ('exo'|'abdo'|'local'|'direct'|'unknown', path_mode)."""
    b = str(base or "").strip()
    if not b:
        return "unknown", None
    try:
        u = urlparse(b)
        host = (u.hostname or "").lower()
        port = u.port
    except Exception:
        return "unknown", None
    if u.scheme not in ("http", "https") or not host:
        return "unknown", None
    if host in ("127.0.0.1", "localhost", "::1") or host.startswith("127."):
        path = (u.path or "").rstrip("/")
        m = re.search(r"/exo/p/([A-Za-z0-9_.-]+)", path)
        if m:
            return "exo", m.group(1)
        if port == 8791 or path.startswith("/exo"):
            return "exo", None
        if port == 8787 or path.startswith("/abdo"):
            return "abdo", None
        return "local", None
    return "direct", None


def proxy_base_ok(proxy, mode, base):
    b = normalize_cmp_url(base)
    if not b:
        return False
    if b == normalize_cmp_url(proxy_url_for(proxy, mode)):
        return True
    if proxy == "abdo":
        return b.startswith("http://127.0.0.1:8787/")
    if proxy == "exo":
        return b.startswith("http://127.0.0.1:8791/")
    return False


def apply_model_to_codex_if_active(pid, model):
    res = {"updated": False, "chats": None}
    if not CONFIG_TOML.exists():
        return res
    dcfg = load_desktop_config()
    active = dcfg.get("model_provider")
    if not active or active != pid:
        return res
    try:
        content = CONFIG_TOML.read_text(encoding="utf-8-sig")
        content = set_root_key(content, "model", f'"{model}"')
        parsed = tomllib.loads(content)
        if parsed.get("model") != model:
            raise RuntimeError("model verification failed in config.toml")
        atomic_write(CONFIG_TOML, content)
        res["updated"] = True
    except Exception as e:
        res["error"] = str(e)
        return res
    try:
        res["chats"] = sync_threads_provider(pid, model)
    except Exception as e:
        res["error"] = str(e)
    return res


def save_provider_model(pid, model, models=None):
    pid = str(pid or "").strip()
    provs = load_providers()
    target = provider_by_id(provs, pid)
    if not target:
        raise RuntimeError("Provider not found")
    model = valid_model_id(model)
    if not model:
        raise RuntimeError("Invalid model ID — use letters, numbers, dots, dashes or slashes without spaces")
    extra = []
    if isinstance(models, list):
        for m in models:
            vm = valid_model_id(m)
            if vm and vm not in extra:
                extra.append(vm)
    store = load_model_store()
    ent = (store.get("providers") or {}).get(pid) or {}
    all_models = []
    for m in list(ent.get("models") or []) + [ent.get("model")] + extra + [model] + provider_model_choices(pid, store):
        vm = valid_model_id(m)
        if vm and vm not in all_models:
            all_models.append(vm)
    if model in all_models:
        all_models.remove(model)
    all_models.insert(0, model)
    store.setdefault("providers", {})[pid] = {"model": model, "models": all_models}
    save_model_store(store)
    # Mirror selected model into providers.json (preset + custom record)
    provs2 = load_providers()
    for p in provs2:
        if p.get("id") == pid:
            p["model"] = model
    saved = save_providers(provs2)
    target = provider_by_id(saved, pid) or target
    applied = {
        "abdoConfig": False, "abdoRuntime": False, "exoConfig": False,
        "exoRuntime": False, "codex": False, "chats": None,
    }
    isolated = os.environ.get("AMKH_ISOLATED") == "1"
    if not isolated:
        usable = [p for p in saved if p.get("key") and p.get("baseUrl")]
        if usable:
            try:
                cur_def = ""
                if ABDO_CONFIG.exists():
                    try:
                        cur_def = str(json.loads(ABDO_CONFIG.read_text(encoding="utf-8-sig")).get("defaultMode") or "")
                    except Exception:
                        cur_def = ""
                if not any(p["id"] == cur_def for p in usable):
                    cur_def = usable[0]["id"]
                write_abdo_config(saved, cur_def)
                modes_now = json.loads(ABDO_CONFIG.read_text(encoding="utf-8-sig")).get("modes", [])
                applied["abdoConfig"] = any(
                    m.get("name") == pid and m.get("model") == model for m in modes_now
                )
            except Exception:
                pass
            if abdo_health() and target.get("key"):
                try:
                    abdo_upsert_provider(target)
                    applied["abdoRuntime"] = True
                except Exception:
                    pass
        try:
            exo_mode = ""
            if exo_health():
                st = exo_state()
                exo_mode = str((st or {}).get("default_provider") or "")
            if not exo_mode and EXO_CONFIG.exists():
                exo_mode = str(load_exo_config().get("default_provider") or "")
            if not any(p["id"] == exo_mode for p in usable):
                exo_mode = usable[0]["id"] if usable else ""
            if usable and (exo_health() or EXO_CONFIG.exists()):
                cfg = prepare_exo_config(saved, exo_mode)
                pcfg = (cfg.get("providers") or {}).get(pid) or {}
                applied["exoConfig"] = bool(
                    str(pcfg.get("default_model") or "") == model
                    and (pcfg.get("extra_headers") or {}) == provider_headers(pid)
                )
        except Exception:
            pass
        if exo_health() and target.get("key"):
            try:
                exo_upsert_provider(target)
                applied["exoRuntime"] = True
            except Exception:
                pass
    cres = apply_model_to_codex_if_active(pid, model)
    applied["codex"] = bool(cres.get("updated"))
    applied["chats"] = cres.get("chats")
    if cres.get("error"):
        applied["codexError"] = cres.get("error")
    return {
        "id": pid, "mode": pid, "model": model, "models": provider_model_choices(pid),
        "storedModels": all_models, "applied": applied,
    }


def get_status():
    provs = load_providers()
    desktop_exe = detect_desktop()
    cli_exe = detect_cli()
    node = find_node()
    try:
        dcfg = load_desktop_config()
    except Exception:
        dcfg = {}
    desktop_active = dcfg.get("model_provider")
    active_block = (dcfg.get("model_providers") or {}).get(desktop_active) or {}
    active_base = str(active_block.get("base_url") or "")
    desktop_model = dcfg.get("model")
    desktop_effort = dcfg.get("model_reasoning_effort")
    desktop_provider = provider_by_id(provs, desktop_active)
    prov_ids = {p["id"] for p in provs}

    abdo_h = abdo_health()
    exo_h = exo_health()
    exo_st = exo_state() if exo_h else None
    exo_cfg = load_exo_config()
    abdo_running = abdo_h is not None
    exo_running = exo_h is not None
    abdo_mode = (abdo_h.get("mode") if abdo_running else None) or (
        json.loads(ABDO_CONFIG.read_text(encoding="utf-8-sig")).get("defaultMode") if ABDO_CONFIG.exists() else None
    )
    if abdo_mode not in prov_ids:
        abdo_mode = abdo_mode or None
    exo_settings = (exo_st or {}).get("settings") or {}
    exo_mode = (exo_st.get("default_provider") if exo_st else None) or exo_cfg.get("default_provider")
    if exo_mode not in prov_ids:
        exo_mode = exo_mode or None
    exo_auto_failover = exo_settings.get("auto_failover", exo_cfg.get("auto_failover"))
    exo_queue = exo_settings.get("failover_queue", exo_cfg.get("failover_queue") or [])

    base_kind, path_mode = classify_proxy_base(active_base)
    desktop_proxy = base_kind if base_kind in ("abdo", "exo") else None
    active_proxy_mode = abdo_mode if desktop_proxy == "abdo" else (exo_mode if desktop_proxy == "exo" else None)
    expected_base = proxy_url_for(desktop_proxy, desktop_active) if (desktop_proxy and desktop_active) else ""
    env_matches = str(active_block.get("env_key") or "") == "OPENAI_API_KEY"
    mode_matches = bool(desktop_proxy and desktop_provider and desktop_provider["id"] == active_proxy_mode)
    direct_provider = None
    sync_state = "direct_unknown"
    sync_level = "info"
    sync_message = ""
    synced = False

    if desktop_proxy == "abdo":
        if not abdo_running:
            sync_state, sync_level, sync_message = (
                "proxy_stopped", "warn",
                "Codex is configured for Abdo Proxy but the engine is stopped — switch to start it",
            )
        elif not mode_matches or (path_mode and desktop_active and path_mode != desktop_active):
            sync_state, sync_level, sync_message = (
                "mode_mismatch", "warn",
                f"Abdo Proxy mode ({abdo_mode}) does not match Codex provider ({desktop_active or 'none'})",
            )
        elif not proxy_base_ok("abdo", desktop_active or "", active_base):
            sync_state, sync_level, sync_message = (
                "base_mismatch", "warn", "The Abdo Proxy URL in Codex does not match the expected URL",
            )
        elif not env_matches:
            sync_state, sync_level, sync_message = (
                "env_mismatch", "warn", "OPENAI_API_KEY is not set as the env key for the proxy provider",
            )
        else:
            sync_state, sync_level, sync_message = "proxy", "ok", "Connected through Abdo Proxy — in sync"
            synced = True
    elif desktop_proxy == "exo":
        if not exo_running:
            sync_state, sync_level, sync_message = (
                "proxy_stopped", "warn",
                "Codex is configured for Exo Switch but the engine is stopped — switch to start it",
            )
        elif not mode_matches or (path_mode and desktop_active and path_mode != desktop_active):
            sync_state, sync_level, sync_message = (
                "mode_mismatch", "warn",
                f"Exo Switch mode ({exo_mode}) does not match Codex provider ({desktop_active or 'none'})",
            )
        elif not proxy_base_ok("exo", desktop_active or "", active_base):
            sync_state, sync_level, sync_message = (
                "base_mismatch", "warn", "The Exo Switch URL in Codex does not match the expected URL",
            )
        elif not env_matches:
            sync_state, sync_level, sync_message = (
                "env_mismatch", "warn", "OPENAI_API_KEY is not set as the env key for the proxy provider",
            )
        elif exo_auto_failover is not False or exo_queue:
            sync_state, sync_level, sync_message = (
                "failover", "warn", "Failover is enabled in Exo Switch — it must stay disabled",
            )
        else:
            sync_state, sync_level, sync_message = (
                "proxy", "ok", "Connected through Exo Switch (no failover) — in sync",
            )
            synced = True
    elif base_kind == "direct":
        cand = desktop_provider
        if cand and normalize_cmp_url(active_base) == normalize_cmp_url(cand.get("baseUrl") or ""):
            direct_provider = cand
            sync_state, sync_level = "direct", "ok"
            sync_message = f"Direct connection to {cand['label']} (no proxy) — configuration is valid"
            synced = True
        else:
            sync_state, sync_level = "direct_unknown", "info"
            sync_message = f"Direct connection to an unmanaged provider ({desktop_active or 'none'}) — no action needed"
    elif base_kind == "unknown" and not desktop_active:
        sync_state, sync_level = "direct_unknown", "info"
        sync_message = "No active provider was found in Codex configuration"
    else:
        sync_state, sync_level, sync_message = (
            "base_mismatch", "warn", "The Codex connection URL is unknown or does not match",
        )

    state = read_state()
    if state.get("lastProxy") not in PROXY_META:
        try:
            st2 = dict(state)
            st2["lastProxy"] = desktop_proxy or "abdo"
            write_state(st2)
        except Exception:
            pass
    target = state.get("selectedTarget") or ("desktop" if desktop_exe else "terminal")
    if target not in ("desktop", "terminal"):
        target = "desktop"
    desktop_running = desktop_running_fast()
    cli_running = False
    try:
        procs = get_processes()
        cli_running = len(cli_processes(procs)) > 0
    except Exception:
        pass

    running_proxy = "abdo" if (abdo_running and not exo_running) else ("exo" if (exo_running and not abdo_running) else None)
    last_proxy = state.get("lastProxy") if state.get("lastProxy") in PROXY_META else None
    proxy_default = desktop_proxy or running_proxy or last_proxy or "abdo"

    pub = []
    for p in provs:
        pp = public_provider(p)
        pp["activeAbdo"] = bool(abdo_running and p["id"] == abdo_mode)
        pp["activeExo"] = bool(exo_running and p["id"] == exo_mode)
        pp["activeDesktop"] = bool(desktop_active and p["id"] == desktop_active)
        if sync_state == "proxy":
            pp["isActive"] = bool(p["id"] == desktop_active and p["id"] == active_proxy_mode)
            pp["activeProxy"] = desktop_proxy if pp["isActive"] else None
        elif sync_state == "direct" and direct_provider is not None:
            pp["isActive"] = bool(p["id"] == direct_provider["id"])
            pp["activeProxy"] = "direct" if pp["isActive"] else None
        else:
            pp["isActive"] = False
            pp["activeProxy"] = None
        pub.append(pp)
    pub.append(add_card_entry())
    chat_sync = get_chat_sync_status(desktop_active, desktop_model) if desktop_active else {"total": 0, "mismatch": 0, "available": False}

    active_label = proxy_label(desktop_proxy) if desktop_proxy else (
        "Direct connection" if base_kind == "direct" else "No proxy"
    )
    exo_upstream = None
    if exo_running and exo_st:
        exo_upstream = (exo_provider_entry(exo_st, exo_mode) or {}).get("base_url")
    return {
        "ok": True,
        "time": now_local(),
        "app": {"name": APP_NAME, "version": APP_VERSION},
        "desktop": {
            "running": desktop_running,
            "activeProvider": desktop_active,
            "activeMode": desktop_active,
            "baseUrl": active_base,
            "model": desktop_model,
            "effort": desktop_effort,
            "chatsTotal": chat_sync.get("total", 0),
            "chatsOutOfSync": chat_sync.get("mismatch", 0),
            "direct": base_kind == "direct",
            "proxy": desktop_proxy,
            "directProvider": direct_provider["id"] if direct_provider else None,
            "providerLabel": (direct_provider or {}).get("label") if direct_provider else None,
        },
        "proxy": {
            "active": desktop_proxy,
            "default": proxy_default,
            "activeLabel": active_label,
            "running": abdo_running or exo_running,
            "exclusive": not (abdo_running and exo_running),
            "meta": PROXY_META,
            "abdo": {
                "running": abdo_running, "mode": abdo_mode,
                "version": abdo_h.get("version") if abdo_running else None,
                "upstream": abdo_h.get("upstream") if abdo_running else None,
                "nodeAvailable": bool(node), "dashboardRunning": abdo_dashboard_health(),
                "configDefaultMode": (json.loads(ABDO_CONFIG.read_text(encoding="utf-8-sig")).get("defaultMode") if ABDO_CONFIG.exists() else None),
            },
            "exo": {
                "running": exo_running, "mode": exo_mode,
                "version": exo_h.get("version") if exo_running else None,
                "upstream": exo_upstream,
                "enabled": (exo_st or {}).get("enabled"),
                "autoFailover": exo_auto_failover,
                "failoverQueue": exo_queue,
                "installed": EXO_EXE.exists(),
                "configDefaultProvider": exo_cfg.get("default_provider"),
            },
        },
        "target": {
            "selected": target,
            "desktop": {
                "installed": bool(desktop_exe), "path": str(desktop_exe) if desktop_exe else "",
                "running": desktop_running,
            },
            "terminal": {
                "installed": bool(cli_exe), "path": str(cli_exe) if cli_exe else "",
                "running": cli_running,
            },
        },
        "synced": synced,
        "syncState": sync_state,
        "syncMessage": sync_message,
        "sync": {
            "state": sync_state,
            "level": sync_level,
            "message": sync_message,
            "ok": synced,
            "proxy": desktop_proxy,
            "direct": base_kind == "direct",
            "recognizedDirect": bool(direct_provider),
            "directProvider": direct_provider["id"] if direct_provider else None,
            "activeMode": active_proxy_mode,
            "expectedBase": expected_base,
            "base": active_base,
            "envMatches": env_matches,
        },
        "envMatches": env_matches,
        "guard": {"running": guard_health(), "port": GUARD_PORT},
        "providers": pub,
        "configPath": str(CONFIG_TOML),
        "shortcutExists": True,
        "lastSwitch": state.get("lastSwitch"),
    }


def get_providers_full():
    provs = load_providers()
    return {
        "ok": True,
        "providers": provs,
        "targets": {
            "desktop": {"installed": bool(detect_desktop()), "path": str(detect_desktop() or "")},
            "terminal": {"installed": bool(detect_cli()), "path": str(detect_cli() or "")},
        },
        "configPath": str(CONFIG_TOML),
        "envReady": bool(user_env_get("OPENAI_API_KEY")),
        "defaultModel": DEFAULT_MODEL,
        "agentrouterPresets": AGENTROUTER_PRESETS,
    }


def save_providers_from_api(items):
    provs = load_providers()
    by_id = {p["id"]: p for p in provs}
    for item in items or []:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("id") or "").strip()
        if pid not in by_id:
            continue
        p = by_id[pid]
        if p.get("custom"):
            # Custom providers are managed through /api/custom.
            continue
        if "key" in item and item["key"] is not None:
            p["key"] = str(item["key"]).strip()
    saved = save_providers(provs)
    # apply keys/providers to running engines (best effort) unless isolated test mode
    if os.environ.get("AMKH_ISOLATED") == "1":
        return {"ok": True, "providers": saved}
    abdo_running = abdo_health() is not None
    exo_running = exo_health() is not None
    if abdo_running:
        for p in saved:
            if p.get("key") and p.get("baseUrl"):
                try:
                    abdo_upsert_provider(p)
                except Exception:
                    pass
    if exo_running:
        for p in saved:
            if p.get("key") and p.get("baseUrl"):
                try:
                    exo_upsert_provider(p)
                except Exception:
                    pass
    return {"ok": True, "providers": saved}


# ---------------------------------------------------------------------------
# switch job
# ---------------------------------------------------------------------------
class Job:
    def __init__(self, proxy, mode, label, target):
        self.id = uuid.uuid4().hex[:10]
        self.proxy = proxy
        self.mode = mode
        self.label = label
        self.target = target
        self.totalSteps = 8
        self.status = "running"
        self.startedAt = time.time()
        self.finishedAt = None
        self.steps = []
        self.message = ""
        self.error = None
        self.result = None
        self.lock = threading.Lock()

    def add_step(self, key, title, state="running", detail=""):
        with self.lock:
            self.steps.append({"key": key, "title": title, "state": state, "detail": detail, "at": time.time()})

    def update_step(self, key, state, detail=""):
        with self.lock:
            for s in reversed(self.steps):
                if s["key"] == key:
                    s["state"] = state
                    s["detail"] = detail
                    s["at"] = time.time()
                    return

    def finish(self, status, error=None, result=None):
        with self.lock:
            self.status = status
            self.error = error
            self.result = result
            self.finishedAt = time.time()
            self.message = "Switch completed successfully" if status == "done" else "Switch could not be completed"

    def to_dict(self):
        with self.lock:
            return {
                "id": self.id, "proxy": self.proxy, "mode": self.mode, "label": self.label,
                "target": self.target, "totalSteps": self.totalSteps, "status": self.status,
                "startedAt": self.startedAt, "finishedAt": self.finishedAt,
                "steps": [dict(s) for s in self.steps],
                "message": self.message, "error": self.error, "result": self.result,
            }


def verify_after_launch(proxy, mode, target, timeout=35):
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        procs = get_processes()
        mains = main_chatgpt_processes(procs)
        clis = cli_processes(procs)
        if proxy == "abdo":
            h = abdo_health(timeout=1.2)
            other_down = exo_health(timeout=0.8) is None
            ready = bool(h and h.get("mode") == mode and other_down)
        else:
            h = exo_health(timeout=1.2)
            st = exo_state(timeout=1.8) if h else None
            settings = (st or {}).get("settings") or {}
            prov = exo_provider_entry(st, mode)
            other_down = abdo_health(timeout=0.8) is None
            exos = [x for x in exo_processes(procs) if str(x.get("Name") or "").lower() == "exo-switch.exe"]
            ready = bool(
                h and st and st.get("default_provider") == mode and st.get("enabled") is True
                and settings.get("auto_failover") is False and not settings.get("failover_queue")
                and prov and int(prov.get("key_count") or 0) >= 1
                and not str(prov.get("fallback_model") or "").strip()
                and len(exos) == 1 and other_down
            )
        target_ok = bool(mains) if target == "desktop" else (len(clis) > 0)
        last = {"proxy": proxy, "mode": mode, "target": target, "ready": ready, "desktop": bool(mains), "cli": len(clis)}
        if ready and target_ok:
            dcfg = load_desktop_config()
            block = (dcfg.get("model_providers") or {}).get(dcfg.get("model_provider")) or {}
            base_ok = str(block.get("base_url") or "").rstrip("/") == proxy_url_for(proxy, mode).rstrip("/")
            env_ok = str(block.get("env_key") or "") == "OPENAI_API_KEY"
            if not base_ok or not env_ok:
                last["base_ok"] = base_ok
                last["env_ok"] = env_ok
                time.sleep(1.0)
                continue
            res = {
                "proxy": proxy, "proxyLabel": proxy_label(proxy), "proxyMode": mode,
                "target": target, "targetLabel": "Codex Desktop" if target == "desktop" else "Codex Terminal",
                "desktopBaseUrl": block.get("base_url"),
                "desktopPid": mains[0].get("ProcessId") if mains else None,
                "otherProxyStopped": True,
            }
            if target == "terminal":
                res["cliProcesses"] = len(clis)
            if proxy == "abdo":
                res.update({"abdoMode": mode, "abdoUpstream": h.get("upstream") if h else None})
            else:
                res.update({
                    "exoUpstream": (exo_provider_entry(st, mode) or {}).get("base_url"),
                    "autoFailover": settings.get("auto_failover"),
                    "failoverQueue": settings.get("failover_queue") or [],
                    "fallbackModel": (exo_provider_entry(st, mode) or {}).get("fallback_model") or "",
                })
            return res
        time.sleep(1.0)
    raise RuntimeError("Launch verification timed out: " + str(last))


def perform_switch(job: Job, proxy: str, mode: str, target: str):
    try:
        # 1 preflight
        job.add_step("preflight", "Checking proxy, provider and Codex target")
        if proxy not in PROXY_META:
            raise RuntimeError("Unknown proxy")
        if target not in ("desktop", "terminal"):
            raise RuntimeError("Unknown Codex target")
        provs = load_providers()
        p = provider_by_id(provs, mode)
        ok, err = provider_ready(p)
        if not ok:
            raise RuntimeError(err)
        if proxy == "abdo":
            if not find_node():
                raise RuntimeError("Abdo Proxy requires Node.js — install Node.js LTS or use Exo Switch")
        else:
            ensure_exo_installed()
        if target == "desktop":
            if not detect_desktop():
                raise RuntimeError("Codex Desktop is not installed — click Wire Codex or choose Codex Terminal")
        else:
            if not detect_cli():
                raise RuntimeError("Codex CLI is not installed — install Codex CLI or click Wire Codex")
        if not ensure_guard_running():
            raise RuntimeError("Could not start the image guard")
        job.label = p.get("label") or p["id"]
        job.update_step("preflight", "done",
                        f"{proxy_label(proxy)} • {job.label} → {proxy_url_for(proxy, mode)} • {'Codex Desktop' if target == 'desktop' else 'Codex Terminal'}")

        # 2 backup
        job.add_step("backup", "Backing up settings")
        ts = datetime.now().strftime("%Y%m%d-%H%M%S")
        tag = re.sub(r"[^A-Za-z0-9_-]", "", f"{proxy}-{mode}")
        bak_dir = DATA_DIR / "backups"
        bak_dir.mkdir(parents=True, exist_ok=True)
        bak_parts = []
        if CONFIG_TOML.exists():
            b = bak_dir / f"config.toml.bak-{tag}-{ts}"
            shutil.copy2(CONFIG_TOML, b)
            bak_parts.append(b.name)
        if EXO_CONFIG.exists():
            b2 = bak_dir / f"proxy_config.json.bak-{tag}-{ts}"
            shutil.copy2(EXO_CONFIG, b2)
            bak_parts.append(b2.name)
        if not bak_parts:
            bak_parts.append("No settings files yet")
        job.update_step("backup", "done", " • ".join(bak_parts))

        # 3 close target
        job.add_step("close", "Preparing " + ("Desktop" if target == "desktop" else "Terminal"))
        if target == "desktop":
            closed = close_desktop()
            if closed["wasRunning"]:
                job.update_step("close", "done", "Codex Desktop closed")
            else:
                job.update_step("close", "skipped", "Codex Desktop was not running")
        else:
            job.update_step("close", "skipped", "Codex Terminal does not need closing — a new window will open")

        # 4 config
        job.add_step("desktop", "Updating Codex configuration")
        dres = update_codex_config(provs, proxy, mode)
        chat_sync = sync_threads_provider(mode, p.get("model") or "gpt-6.3-astra")
        job.update_step("desktop", "done",
                        f"Active provider: {dres['activeProvider']} → {dres['baseUrl']} • Model: {dres['model']} • "
                        f"Chats updated: {chat_sync.get('updated', 0)}")

        # 5 stop other proxy
        other = "exo" if proxy == "abdo" else "abdo"
        job.add_step("stopOther", f"Stopping {proxy_label(other)}")
        ores = stop_exo() if other == "exo" else stop_abdo()
        if ores["wasRunning"]:
            job.update_step("stopOther", "done", f"Stopped {proxy_label(other)} completely")
        else:
            job.update_step("stopOther", "skipped", f"{proxy_label(other)} was not running")

        # 6 selected proxy
        job.add_step("proxy", f"Starting and configuring {proxy_label(proxy)}")
        if proxy == "abdo":
            pres = ensure_abdo_mode(provs, mode)
            if exo_health(timeout=0.8):
                raise RuntimeError("Exo Switch is still running")
        else:
            pres = ensure_exo_mode(provs, mode)
            if abdo_health(timeout=0.8):
                raise RuntimeError("Abdo Proxy is still running")
        job.update_step("proxy", "done",
                        f"{pres.get('note')} • {pres.get('upstream') or ''}".strip(" •"))

        # 7 launch target
        job.add_step("launch", "Launching " + ("Codex Desktop" if target == "desktop" else "Codex Terminal"))
        if target == "desktop":
            exe_path = launch_desktop()
            job.update_step("launch", "done", f"Codex Desktop launched: {exe_path}")
        else:
            cli_path = launch_terminal()
            job.update_step("launch", "done", f"Codex Terminal opened: {cli_path}")

        # 8 verify + window
        job.add_step("verify", "Verifying launch and sync")
        vres = verify_after_launch(proxy, mode, target, timeout=35)
        detail = (
            f"{proxy_label(proxy)}: {mode} • {'Failover disabled ✓ • ' if proxy == 'exo' else ''}"
            f"{'Desktop' if target == 'desktop' else 'Terminal'} running • {vres.get('desktopBaseUrl')}"
        )
        win_res = {"action": "skipped"}
        try:
            win_res = ensure_proxy_window(proxy, focus_existing=False)
            if win_res.get("action") == "opened":
                detail += f" • {proxy_label(proxy)}: window opened"
            elif win_res.get("action") == "already-open":
                detail += f" • {proxy_label(proxy)}: window already open"
        except Exception as we:
            win_res = {"action": "error", "error": str(we)}
        vres["proxyWindow"] = win_res
        job.update_step("verify", "done", detail)

        state = read_state()
        state["selectedTarget"] = target
        state["lastSwitch"] = {
            "proxy": proxy, "proxyLabel": proxy_label(proxy),
            "mode": mode, "label": job.label, "target": target,
            "targetLabel": "Codex Desktop" if target == "desktop" else "Codex Terminal",
            "at": now_local(), "ok": True,
            "summary": f"Switched to {job.label} via {proxy_label(proxy)} — {'Codex Desktop' if target == 'desktop' else 'Codex Terminal'}",
        }
        write_state(state)
        result = {
            "proxy": proxy, "proxyLabel": proxy_label(proxy),
            "mode": mode, "label": job.label, "target": target,
            "targetLabel": "Codex Desktop" if target == "desktop" else "Codex Terminal",
            "verification": vres,
            "chatsSync": chat_sync,
            "summary": state["lastSwitch"]["summary"],
        }
        job.finish("done", result=result)
    except Exception as e:
        msg = str(e) or e.__class__.__name__
        with job.lock:
            for s in reversed(job.steps):
                if s["state"] == "running":
                    s["state"] = "error"
                    s["detail"] = msg
                    break
        state = read_state()
        state["lastSwitch"] = {
            "proxy": proxy, "proxyLabel": proxy_label(proxy), "mode": mode, "label": job.label,
            "target": target, "at": now_local(), "ok": False, "summary": msg,
        }
        write_state(state)
        job.finish("error", error=msg)
    finally:
        try:
            JOB_LOCK.release()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# HTTP API
# ---------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    server_version = "AmKhCodexSwitcher/" + APP_VERSION

    def log_message(self, fmt, *args):
        pass

    def _touch(self):
        global SERVER_LAST_REQUEST
        SERVER_LAST_REQUEST = time.time()

    def _send(self, status, body: bytes, content_type: str):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8")

    def do_GET(self):
        self._touch()
        path = urlparse(self.path).path
        try:
            if path in ("/", "/index.html"):
                self._send(200, UI_FILE.read_bytes(), "text/html; charset=utf-8")
                return
            if path == "/favicon.ico":
                if ICON_FILE.exists():
                    self._send(200, ICON_FILE.read_bytes(), "image/x-icon")
                else:
                    self._send(204, b"", "image/x-icon")
                return
            if path.startswith("/assets/"):
                name = path[len("/assets/"):]
                if not name or "/" in name or "\\" in name or ".." in name:
                    self._json(404, {"ok": False, "error": "not found"})
                    return
                fp = BASE_DIR / "assets" / name
                if not fp.is_file():
                    self._json(404, {"ok": False, "error": "not found"})
                    return
                ctype = "font/woff2" if name.lower().endswith(".woff2") else "application/octet-stream"
                self._send(200, fp.read_bytes(), ctype)
                return
            if path == "/api/ping":
                self._json(200, {"ok": True, "app": "amkh-codex-switcher", "version": APP_VERSION, "time": now_local()})
                return
            if path == "/api/status":
                self._json(200, get_status())
                return
            if path == "/api/providers":
                self._json(200, get_providers_full())
                return
            if path == "/api/models":
                qs = parse_qs(urlparse(self.path).query)
                want = str((qs.get("mode") or qs.get("id") or [""])[0]).strip()
                store = load_model_store()
                provs = load_providers()
                if want:
                    provs = [p for p in provs if p["id"] == want]
                    if not provs:
                        self._json(404, {"ok": False, "error": "Provider not found"})
                        return
                out = {}
                for p in provs:
                    ent = (store.get("providers") or {}).get(p["id"]) or {}
                    out[p["id"]] = {
                        "model": p.get("model") or DEFAULT_MODEL,
                        "models": provider_model_choices(p["id"]),
                        "storedModels": ent.get("models") or [],
                        "presets": list(AGENTROUTER_PRESETS) if p["id"] == "agentrouter" else [],
                        "defaultModel": DEFAULT_MODEL,
                        "invite": p.get("invite") or "",
                    }
                self._json(200, {
                    "ok": True, "mode": want or None, "providers": out,
                    "defaultModel": DEFAULT_MODEL, "agentrouterPresets": AGENTROUTER_PRESETS,
                })
                return
            if path == "/api/custom":
                self._json(200, {"ok": True, "providers": [custom_provider_public(p, include_key=True) for p in custom_providers_list()]})
                return
            if path == "/api/detect":
                self._json(200, get_providers_full())
                return
            if path.startswith("/api/job/"):
                jid = path.rsplit("/", 1)[-1]
                with JOBS_LOCK:
                    job = JOBS.get(jid)
                if not job:
                    self._json(404, {"ok": False, "error": "Job not found"})
                    return
                self._json(200, {"ok": True, "job": job.to_dict()})
                return
            self._json(404, {"ok": False, "error": "not found"})
        except Exception as e:
            self._json(500, {"ok": False, "error": str(e)})

    def do_POST(self):
        self._touch()
        path = urlparse(self.path).path
        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            try:
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except Exception:
                body = {}
            if path == "/api/switch":
                proxy = str(body.get("proxy") or "").strip().lower()
                mode = str(body.get("mode") or "").strip()
                target = str(body.get("target") or "").strip().lower()
                if not proxy or proxy not in PROXY_META:
                    self._json(400, {"ok": False, "error": "Unknown proxy"})
                    return
                if not mode:
                    self._json(400, {"ok": False, "error": "No provider selected"})
                    return
                provs = load_providers()
                p = provider_by_id(provs, mode)
                ok, err = provider_ready(p)
                if not ok:
                    self._json(400, {"ok": False, "error": err})
                    return
                if not target:
                    target = read_state().get("selectedTarget") or "desktop"
                if target not in ("desktop", "terminal"):
                    self._json(400, {"ok": False, "error": "Unknown Codex target"})
                    return
                if not JOB_LOCK.acquire(blocking=False):
                    self._json(409, {"ok": False, "error": "A switch operation is already running"})
                    return
                job = Job(proxy, mode, p.get("label") or mode, target)
                with JOBS_LOCK:
                    JOBS[job.id] = job
                threading.Thread(target=perform_switch, args=(job, proxy, mode, target), daemon=True).start()
                self._json(202, {"ok": True, "job": job.to_dict()})
                return
            if path == "/api/providers":
                try:
                    res = save_providers_from_api(body.get("providers") or [])
                    self._json(200, res)
                except Exception as e:
                    self._json(400, {"ok": False, "error": str(e)})
                return
            if path == "/api/custom":
                try:
                    saved = sync_custom_provider({
                        "id": body.get("id"),
                        "name": body.get("name"),
                        "baseUrl": body.get("baseUrl"),
                        "apiKey": body.get("apiKey"),
                        "model": body.get("model"),
                    })
                    self._json(200, {"ok": True, "provider": custom_provider_public(saved, include_key=True)})
                except Exception as e:
                    self._json(400, {"ok": False, "error": str(e)})
                return
            if path == "/api/models":
                pid = str(body.get("mode") or body.get("id") or body.get("provider") or "").strip()
                try:
                    res = save_provider_model(
                        pid, body.get("model"),
                        body.get("models") if isinstance(body.get("models"), list) else None,
                    )
                    self._json(200, {"ok": True, **res})
                except Exception as e:
                    self._json(400, {"ok": False, "error": str(e)})
                return
            if path == "/api/wire":
                try:
                    res = wire_codex(body.get("targets"))
                    self._json(200, res)
                except Exception as e:
                    self._json(400, {"ok": False, "error": str(e)})
                return
            if path == "/api/proxy/window":
                proxy = str(body.get("proxy") or "").strip().lower()
                if proxy not in PROXY_META:
                    self._json(400, {"ok": False, "error": "Unknown proxy"})
                    return
                running = exo_health() is not None if proxy == "exo" else abdo_health() is not None
                if not running:
                    self._json(409, {"ok": False, "error": f"{proxy_label(proxy)} is not running"})
                    return
                res = ensure_proxy_window(proxy, focus_existing=True)
                self._json(200, {"ok": True, "proxy": proxy, "result": res})
                return
            self._json(404, {"ok": False, "error": "not found"})
        except Exception as e:
            self._json(500, {"ok": False, "error": str(e)})

    def do_DELETE(self):
        self._touch()
        path = urlparse(self.path).path
        try:
            if path.startswith("/api/custom/"):
                pid = path.rsplit("/", 1)[-1]
                try:
                    res = delete_custom_provider(pid)
                    self._json(200, {"ok": True, **res})
                except Exception as e:
                    msg = str(e)
                    status = 404 if "not found" in msg.lower() else (409 if "currently active" in msg.lower() else 400)
                    self._json(status, {"ok": False, "error": msg})
                return
            self._json(404, {"ok": False, "error": "not found"})
        except Exception as e:
            self._json(500, {"ok": False, "error": str(e)})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False


def ping_app(port, timeout=1.2):
    try:
        j = http_json(f"http://127.0.0.1:{port}/api/ping", timeout=timeout)
        return isinstance(j, dict) and j.get("app") == "amkh-codex-switcher"
    except Exception:
        return False


def app_window_open_for_port(port):
    token = f"http://127.0.0.1:{port}"
    try:
        for bp in get_processes():
            if str(bp.get("Name") or "").lower() not in ("msedge.exe", "chrome.exe", "brave.exe"):
                continue
            cmd = str(bp.get("CommandLine") or "")
            if "--app=" in cmd and token in cmd:
                return True
    except Exception:
        pass
    try:
        for w in enum_windows():
            if w["title"].strip() == "Am-Kh Codex Switcher":
                return True
    except Exception:
        pass
    return False


def focus_app_window_for_port(port):
    token = f"http://127.0.0.1:{port}"
    try:
        for bp in get_processes():
            if str(bp.get("Name") or "").lower() not in ("msedge.exe", "chrome.exe", "brave.exe"):
                continue
            cmd = str(bp.get("CommandLine") or "")
            if "--app=" not in cmd or token not in cmd:
                continue
            bpid = bp.get("ProcessId")
            for w in enum_windows():
                if w["pid"] == bpid:
                    focus_window(w["hwnd"], w["pid"])
                    return True
    except Exception:
        pass
    return False


def open_edge(url, port):
    if focus_app_window_for_port(port):
        return None
    browser = find_browser()
    if not browser:
        os.startfile(url)
        return None
    profile = BASE_DIR / "browser-profile"
    profile.mkdir(exist_ok=True)
    try:
        class RECT(ctypes.Structure):
            _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                        ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
        rc = RECT()
        if not ctypes.windll.user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rc), 0):
            raise RuntimeError("no work area")
        work_x, work_y = rc.left, rc.top
        work_w, work_h = rc.right - rc.left, rc.bottom - rc.top
    except Exception:
        work_x, work_y = 0, 0
        work_w = ctypes.windll.user32.GetSystemMetrics(0) if hasattr(ctypes, "windll") else 1920
        work_h = ctypes.windll.user32.GetSystemMetrics(1) if hasattr(ctypes, "windll") else 1080
    win_w = min(1220, max(900, work_w - 60))
    win_h = min(840, max(660, work_h - 36))
    x = work_x + max(0, (work_w - win_w) // 2)
    y = work_y + max(0, (work_h - win_h) // 2)
    args = [
        str(browser), f"--app={url}", f"--user-data-dir={profile}",
        "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions",
        "--disable-background-networking", "--disable-component-update",
        "--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2,msEdgeTranslate",
        f"--window-size={win_w},{win_h}", f"--window-position={x},{y}", "--new-window",
    ]
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                stdin=subprocess.DEVNULL, startupinfo=si, creationflags=flags)

        def _wait():
            try:
                proc.wait()
            except Exception:
                pass
            EDGE_CLOSED.set()

        threading.Thread(target=_wait, daemon=True).start()
        return proc
    except Exception:
        os.startfile(url)
        EDGE_CLOSED.set()
        return None


def main():
    global SERVER_LAST_REQUEST
    try:
        ensure_guard_running()
    except Exception:
        pass
    if ping_app(APP_PORT):
        open_edge(f"http://127.0.0.1:{APP_PORT}/", APP_PORT)
        return
    server = None
    last_err = None
    for port in range(APP_PORT, APP_PORT + 12):
        try:
            server = Server((HOST, port), Handler)
            break
        except OSError as e:
            last_err = e
            if ping_app(port):
                open_edge(f"http://127.0.0.1:{port}/", port)
                return
    if server is None:
        raise RuntimeError(f"could not bind local port: {last_err}")
    port = server.server_address[1]
    SERVER_LAST_REQUEST = time.time()
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.25}, daemon=True).start()
    if os.environ.get("AMKH_NO_BROWSER") != "1":
        open_edge(f"http://127.0.0.1:{port}/", port)
    started = time.time()
    last_window_seen = time.time()
    last_window_check = 0.0
    try:
        while True:
            time.sleep(1.0)
            now = time.time()
            if JOB_LOCK.locked():
                last_window_seen = now
                continue
            if now - last_window_check >= 5:
                last_window_check = now
                if os.environ.get("AMKH_NO_BROWSER") == "1" or app_window_open_for_port(port):
                    last_window_seen = now
            if now - last_window_seen > 45 and now - started > 15:
                break
    finally:
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
