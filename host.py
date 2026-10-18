"""Host adapters: systemd, ini, logs, and RCON actions."""

import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import rcon
import sandbox
import steam
from parse import apply_server_rules, cpu_percent, cpu_sample, mark_online, memory_bytes, parse_chat, parse_ini, parse_players, parse_systemctl_show, parse_visits, public_config, quote_arg, uptime_from_monotonic

SERVICE_NAME = re_service = __import__("re").compile(r"^[a-zA-Z0-9_.@:-]+$")


class PanelError(Exception):
    pass


def _service_name(config):
    name = config.get("service") or "pzserver.service"
    if not SERVICE_NAME.match(name):
        raise PanelError("服务名不合法")
    return name


def _systemctl(config, verb, *args, privileged=False):
    command = ["/usr/bin/systemctl", verb, _service_name(config), *args]
    if privileged and config.get("useSudo"):
        command = ["sudo", "-n", *command]
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except FileNotFoundError as exc:
        raise PanelError("这台机器上没有 systemctl") from exc
    except subprocess.TimeoutExpired as exc:
        raise PanelError("系统服务没有及时回应") from exc
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        lowered = detail.lower()
        if "password is required" in lowered or "interactive authentication required" in lowered:
            raise PanelError("没能开关游戏服。系统没有把这项权限交给面板。")
        raise PanelError(detail or "系统服务拒绝了这个操作")
    return result.stdout


TUN_HELPER = "/usr/local/sbin/gangting-mihomo-tun"


def _tun_helper(argument):
    if argument not in ("status", "on", "off", "proxy"):
        raise PanelError("不认识这个隧道操作")
    command = ["sudo", "-n", TUN_HELPER, argument]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=45, check=False)
    except FileNotFoundError as exc:
        raise PanelError("这台机器上没有 sudo") from exc
    except subprocess.TimeoutExpired as exc:
        raise PanelError("隧道没有及时回应") from exc
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        raise PanelError(detail[-1] if detail else "隧道开关没有执行")
    return (result.stdout or "").strip()


_TUN_CACHE = {"at": 0.0, "value": None}


def read_tun():
    now = time.time()
    cached = _TUN_CACHE["value"]
    if cached is not None and now - _TUN_CACHE["at"] < 4:
        return cached
    try:
        state = _tun_helper("status")
    except PanelError as exc:
        value = {"ok": False, "enabled": False, "error": str(exc)}
    else:
        if state not in ("on", "off"):
            value = {"ok": False, "enabled": False, "error": "读不到隧道开关"}
        else:
            value = {"ok": True, "enabled": state == "on", "error": ""}
    _TUN_CACHE["at"] = now
    _TUN_CACHE["value"] = value
    return value


def set_tun(enabled):
    state = _tun_helper("on" if enabled else "off")
    if state not in ("on", "off"):
        raise PanelError("隧道开关没有执行")
    value = {"ok": True, "enabled": state == "on", "error": ""}
    _TUN_CACHE["at"] = time.time()
    _TUN_CACHE["value"] = value
    return value["enabled"]


_CPU_SAMPLE = None


def read_usage(config):
    usage = {
        "cpu": None,
        "memUsed": None,
        "memTotal": None,
        "diskUsed": None,
        "diskTotal": None,
        "gameMem": None,
    }
    global _CPU_SAMPLE
    try:
        sample = cpu_sample(Path("/proc/stat").read_text(encoding="utf-8"))
        if _CPU_SAMPLE is not None:
            usage["cpu"] = cpu_percent(_CPU_SAMPLE, sample)
        _CPU_SAMPLE = sample
    except (OSError, ValueError):
        pass
    try:
        usage["memUsed"], usage["memTotal"] = memory_bytes(Path("/proc/meminfo").read_text(encoding="utf-8"))
    except OSError:
        pass
    try:
        anchor = Path(config["iniPath"]).resolve().parent
        disk = shutil.disk_usage(anchor if anchor.exists() else "/")
        usage["diskUsed"] = disk.used
        usage["diskTotal"] = disk.total
    except OSError:
        pass
    try:
        status = read_status(config)
        pid = int(status.get("pid") or 0)
        if pid > 0 and status["running"]:
            for raw in Path(f"/proc/{pid}/status").read_text(encoding="utf-8").splitlines():
                if raw.startswith("VmRSS:"):
                    usage["gameMem"] = int(raw.split()[1]) * 1024
                    break
    except (OSError, ValueError, PanelError):
        pass
    return usage


def read_status(config):
    text = _systemctl(
        config,
        "show",
        "-p", "ActiveState",
        "-p", "SubState",
        "-p", "ActiveEnterTimestampMonotonic",
        "-p", "MainPID",
        "--no-pager",
    )
    status = parse_systemctl_show(text)
    status["uptimeSec"] = 0
    if status["running"] and status["monotonicUsec"]:
        try:
            booted_for = float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0])
        except (OSError, ValueError):
            booted_for = 0
        status["uptimeSec"] = int(uptime_from_monotonic(status["monotonicUsec"], booted_for))
    return status


def read_config_view(config):
    path = Path(config["iniPath"])
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        raise PanelError("读不到服务器配置") from exc
    values = parse_ini(text)
    return public_config(values)


def save_directory(config):
    server = Path(config["iniPath"]).stem
    return Path(config["iniPath"]).resolve().parent.parent / "Saves" / "Multiplayer" / server


def zomboid_root(config):
    return Path(config["iniPath"]).resolve().parent.parent


def _file_row(label, path):
    path = Path(path)
    row = {"label": label, "name": path.name, "exists": False, "kind": "", "bytes": None, "mtime": ""}
    try:
        if not path.exists():
            return row
        info = path.stat()
    except OSError:
        return row
    row["exists"] = True
    row["kind"] = "目录" if path.is_dir() else "文件"
    row["bytes"] = None if path.is_dir() else info.st_size
    row["mtime"] = time.strftime("%Y-%m-%d %H:%M", time.localtime(info.st_mtime))
    return row


def server_files(config):
    folder = Path(config["iniPath"]).resolve().parent
    server = Path(config["iniPath"]).stem
    log_path = (config.get("logPath") or "").strip()
    rows = [
        _file_row("服务器配置", folder / f"{server}.ini"),
        _file_row("沙盒", sandbox_file(config)),
        _file_row("出生点", folder / f"{server}_spawnpoints.lua"),
        _file_row("出生区域", folder / f"{server}_spawnregions.lua"),
        _file_row("控制台日志", log_path or folder / "missing-log"),
        _file_row("存档", save_directory(config)),
    ]
    backups = []
    root = zomboid_root(config) / "backups"
    if root.is_dir():
        for child in sorted(root.iterdir(), key=lambda item: item.name, reverse=True):
            if child.is_dir() and child.name.startswith(f"{server}-"):
                backups.append(child.name)
            if len(backups) >= 12:
                break
    return {
        "files": rows,
        "backups": backups,
        "note": "模组的查询、下载和开关在总览。",
    }


_WORKSHOP_LOCK = threading.Lock()
_JOB_LOCK = threading.Lock()
_JOB_PROC = None
_WORKER = None
_CANCEL = set()
_ITEMS = []
_TUN_OPENED = False
_QUEUE_PATH = Path(__file__).resolve().parent / "workshop-queue.json"


def _blank_item(file_id, title, size):
    try:
        size = int(size or 0)
    except (TypeError, ValueError):
        size = 0
    return {
        "id": file_id,
        "title": (title or file_id).strip()[:120],
        "bytes": max(0, size),
        "received": 0,
        "state": "queued",
        "message": "排队",
        "error": "",
        "mods": [],
        "started": 0,
    }


def _public_item(item, now):
    elapsed = 0
    if item["state"] == "running" and item["started"]:
        elapsed = max(0, int(now - item["started"]))
    return {
        "id": item["id"],
        "title": item["title"],
        "state": item["state"],
        "message": item["message"],
        "error": item["error"],
        "mods": list(item["mods"]),
        "elapsed": elapsed,
        "bytes": item["bytes"],
        "received": item["received"],
    }


def _save_queue():
    payload = {
        "tunOpened": _TUN_OPENED,
        "items": [
            {key: (list(item[key]) if key == "mods" else item[key]) for key in item}
            for item in _ITEMS
        ],
    }
    temporary = _QUEUE_PATH.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.chmod(temporary, 0o600)
    temporary.replace(_QUEUE_PATH)


def workshop_job():
    now = time.time()
    with _JOB_LOCK:
        kept = [item for item in _ITEMS if item["state"] not in ("done", "cancelled")]
        if len(kept) != len(_ITEMS):
            _ITEMS[:] = kept
            _save_queue()
        items = [_public_item(item, now) for item in _ITEMS]
    current = next((item for item in items if item["state"] == "running"), None)
    if current is None:
        current = next((item for item in items if item["state"] == "queued"), None)
    summary = current or {"state": "idle", "id": "", "message": "", "mods": [], "error": "", "elapsed": 0, "bytes": 0, "received": 0, "title": ""}
    return {**summary, "items": items}


def _trim_queue():
    finished = [item for item in _ITEMS if item["state"] not in ("queued", "running")]
    if len(finished) <= 6:
        return
    drop = set(id(item) for item in finished[:-6])
    _ITEMS[:] = [item for item in _ITEMS if id(item) not in drop]


def start_workshop_download(config, text, title="", size=0):
    file_id = steam.workshop_id(text)
    if file_id == steam.BLOCKED_WORKSHOP:
        raise PanelError("这个工坊物品之前会让客户端进不去，不再下载")
    with _JOB_LOCK:
        for item in _ITEMS:
            if item["id"] == file_id and item["state"] in ("queued", "running"):
                job = None
                break
        else:
            _ITEMS[:] = [item for item in _ITEMS if item["id"] != file_id]
            _ITEMS.append(_blank_item(file_id, title, size))
            _trim_queue()
            _save_queue()
            job = True
    if job is None:
        snapshot = workshop_job()
        snapshot["accepted"] = False
        return snapshot
    _ensure_worker(config)
    snapshot = workshop_job()
    snapshot["accepted"] = True
    return snapshot


def _ensure_worker(config):
    global _WORKER
    with _JOB_LOCK:
        current = _WORKER
        if current is not None and current.is_alive() and current is not threading.current_thread():
            return
        _WORKER = threading.Thread(target=_queue_worker, args=(config,), daemon=True)
        _WORKER.start()


def _queue_worker(config):
    global _WORKER, _TUN_OPENED
    opened = False
    try:
        with _JOB_LOCK:
            pending = any(item["state"] == "queued" for item in _ITEMS)
        if not pending:
            return
        state = read_tun()
        if state.get("ok") and not state.get("enabled"):
            with _JOB_LOCK:
                for item in _ITEMS:
                    if item["state"] == "queued":
                        item["message"] = "正在打开隧道"
                        break
                _save_queue()
            try:
                set_tun(True)
                opened = True
                with _JOB_LOCK:
                    _TUN_OPENED = True
                    _save_queue()
            except PanelError:
                with _JOB_LOCK:
                    for item in _ITEMS:
                        if item["state"] == "queued":
                            item["message"] = "隧道没打开，仍在试 Steam"
                            break
                    _save_queue()
        while True:
            with _JOB_LOCK:
                current = next((item for item in _ITEMS if item["state"] == "queued"), None)
                if current is None:
                    break
                if current["id"] in _CANCEL:
                    current["state"] = "cancelled"
                    current["message"] = "已取消"
                    _CANCEL.discard(current["id"])
                    _save_queue()
                    continue
                current["state"] = "running"
                current["message"] = "正在下载"
                current["started"] = time.time()
                current["error"] = ""
                _save_queue()
                file_id = current["id"]
            _download_one(config, file_id)
    finally:
        close_tun = opened
        with _JOB_LOCK:
            close_tun = close_tun or _TUN_OPENED
        if close_tun:
            try:
                set_tun(False)
            except PanelError:
                pass
            with _JOB_LOCK:
                _TUN_OPENED = False
                _save_queue()
        with _JOB_LOCK:
            if _WORKER is threading.current_thread():
                _WORKER = None
            pending = any(item["state"] == "queued" for item in _ITEMS)
        if pending:
            _ensure_worker(config)


def _download_one(config, file_id):
    global _JOB_PROC
    log_lines = []
    proc = None
    try:
        steamcmd, _server, folder = workshop_paths(config)
        dest = folder / file_id
        if _workshop_ready(dest):
            _finish_item(file_id, "done", message="已下载", mods=steam.collect_mod_ids(dest))
            return
        if not steamcmd.is_file():
            _finish_item(file_id, "error", error="这台机器上没有 steamcmd")
            return
        env = os.environ.copy()
        proxy = _steam_proxy()
        if proxy:
            env["http_proxy"] = env["https_proxy"] = env["HTTP_PROXY"] = env["HTTPS_PROXY"] = proxy
            env["all_proxy"] = env["ALL_PROXY"] = "socks5h://" + proxy[len("http://"):]
        _stop_other_downloads(file_id)
        command = [str(steamcmd), "+login", "anonymous", "+workshop_download_item", steam.APP_ID, file_id, "+quit"]
        if shutil.which("stdbuf"):
            command = ["stdbuf", "-oL", "-eL", *command]
        proc = subprocess.Popen(
            command,
            cwd=str(steamcmd.parent),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            env=env,
            start_new_session=True,
        )
        with _JOB_LOCK:
            _JOB_PROC = proc

        def _drain():
            if proc.stdout is None:
                return
            for line in proc.stdout:
                log_lines.append(line)

        threading.Thread(target=_drain, daemon=True).start()
        deadline = time.time() + 1800
        reason = ""
        while proc.poll() is None:
            if file_id in _CANCEL:
                reason = "cancel"
                _kill_download(proc)
                break
            if time.time() > deadline:
                reason = "timeout"
                _kill_download(proc)
                break
            located = _locate_workshop_download(steamcmd, file_id, "".join(log_lines))
            if _workshop_ready(dest) or (located is not None and _workshop_ready(located)):
                reason = "ready"
                _kill_download(proc)
                break
            _note_progress(file_id, "".join(log_lines), _staged_bytes(steamcmd, file_id))
            time.sleep(0.4)
        log_text = "".join(log_lines)
        if reason == "cancel" or file_id in _CANCEL:
            _finish_item(file_id, "cancelled", message="已取消")
            return
        if reason == "timeout":
            _finish_item(file_id, "error", error="Steam 下载没有完成")
            return
        source = None
        for _ in range(10):
            source = _locate_workshop_download(steamcmd, file_id, log_text)
            if _workshop_ready(dest):
                source = dest
                break
            if source is not None and source.is_dir():
                break
            time.sleep(0.4)
        if source is None or not source.is_dir():
            _finish_item(file_id, "error", error=_workshop_failure(log_text))
            return
        for _ in range(30):
            if file_id in _CANCEL:
                _finish_item(file_id, "cancelled", message="已取消")
                return
            if any(source.rglob("mod.info")):
                break
            time.sleep(0.5)
        _finish_item(file_id, "running", message="正在放进服务器目录")
        if source.resolve() != dest.resolve():
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(source, dest, dirs_exist_ok=True)
        if file_id in _CANCEL:
            _finish_item(file_id, "cancelled", message="已取消")
            return
        if not dest.is_dir():
            _finish_item(file_id, "error", error=_workshop_failure(log_text))
            return
        _finish_item(file_id, "done", message="已下载", mods=steam.collect_mod_ids(dest))
    except Exception:
        if file_id in _CANCEL:
            _finish_item(file_id, "cancelled", message="已取消")
        else:
            _finish_item(file_id, "error", error="Steam 下载没有完成")
    finally:
        with _JOB_LOCK:
            if _JOB_PROC is proc:
                _JOB_PROC = None
            _CANCEL.discard(file_id)


def _workshop_ready(path):
    try:
        return path.is_dir() and any(path.rglob("mod.info"))
    except OSError:
        return False


def _note_progress(file_id, log_text, disk_bytes=0):
    received, total = steam.download_progress(log_text)
    amount = steam.progress_bytes(received, disk_bytes)
    if not amount and not total:
        return
    with _JOB_LOCK:
        for item in _ITEMS:
            if item["id"] == file_id and item["state"] == "running":
                item["received"] = amount
                if total:
                    item["bytes"] = total
                elif item["bytes"] and amount > item["bytes"]:
                    item["bytes"] = amount
                item["message"] = "正在下载"
                break


def _staged_bytes(steamcmd, file_id):
    relative = Path("steamapps") / "workshop" / "downloads" / steam.APP_ID / str(file_id)
    total = 0
    for root in _workshop_roots(steamcmd):
        folder = root / relative
        if not folder.is_dir():
            continue
        for child in folder.rglob("*"):
            if not child.is_file():
                continue
            try:
                total += child.stat().st_size
            except OSError:
                pass
    return total


def _stop_other_downloads(file_id):
    needle = f"workshop_download_item {steam.APP_ID} {file_id}"
    try:
        result = subprocess.run(["ps", "-u", str(os.getuid()), "-o", "pid=,args="], capture_output=True, text=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return
    for line in (result.stdout or "").splitlines():
        pid_text, _, args = line.strip().partition(" ")
        if needle not in args:
            continue
        try:
            os.kill(int(pid_text), signal.SIGTERM)
        except (OSError, ValueError):
            pass


def _finish_item(file_id, state, message="", error="", mods=None):
    with _JOB_LOCK:
        for item in _ITEMS:
            if item["id"] != file_id:
                continue
            item["state"] = state
            if message:
                item["message"] = message
            if error:
                item["error"] = error
            if mods is not None:
                item["mods"] = list(mods)
            break
        _save_queue()


def _steam_proxy():
    try:
        value = _tun_helper("proxy")
    except PanelError:
        return ""
    if value.startswith("http://127.0.0.1:"):
        return value
    return ""


def cancel_workshop_download(file_id=""):
    proc = None
    with _JOB_LOCK:
        target = str(file_id or "")
        if not target:
            for item in _ITEMS:
                if item["state"] == "running":
                    target = item["id"]
                    break
        for item in _ITEMS:
            if item["id"] != target:
                continue
            if item["state"] == "queued":
                item["state"] = "cancelled"
                item["message"] = "已取消"
            elif item["state"] == "running":
                _CANCEL.add(item["id"])
                item["message"] = "正在取消"
                proc = _JOB_PROC
            break
        _save_queue()
    if proc is not None:
        _kill_download(proc)
    return workshop_job()


def resume_downloads(config):
    global _TUN_OPENED, _ITEMS
    if not _QUEUE_PATH.is_file():
        return
    try:
        payload = json.loads(_QUEUE_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return
    items = []
    for raw in payload.get("items") or []:
        if not isinstance(raw, dict) or not str(raw.get("id") or "").isdigit():
            continue
        item = _blank_item(raw.get("id"), raw.get("title") or "", raw.get("bytes") or 0)
        state = raw.get("state") or "queued"
        if state == "running":
            state = "queued"
        if state in ("queued", "done", "error", "cancelled"):
            state = "queued" if state == "running" else state
        if state in ("done", "cancelled"):
            continue
        item["state"] = state
        item["message"] = "接着下" if state == "queued" else (raw.get("message") or "")
        item["error"] = raw.get("error") or ""
        item["mods"] = list(raw.get("mods") or [])
        item["received"] = int(raw.get("received") or 0)
        items.append(item)
    with _JOB_LOCK:
        _ITEMS = items
        _TUN_OPENED = bool(payload.get("tunOpened"))
    if any(item["state"] == "queued" for item in items):
        _ensure_worker(config)
        return
    if _TUN_OPENED:
        try:
            set_tun(False)
        except PanelError:
            return
        with _JOB_LOCK:
            _TUN_OPENED = False
            _save_queue()


def _workshop_failure(log_text):
    for line in (log_text or "").splitlines():
        if "ERROR!" not in line:
            continue
        lowered = line.lower()
        if "access denied" in lowered:
            return "Steam 拒绝了这次下载"
        if "timeout" in lowered or "no connection" in lowered or "failed" in lowered:
            return "连不上 Steam"
    return "Steam 没有把这个物品下下来"


def _kill_download(proc):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (OSError, ProcessLookupError):
        return
    try:
        proc.wait(timeout=8)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (OSError, ProcessLookupError):
            pass


def _workshop_roots(steamcmd):
    home = Path.home()
    return [
        steamcmd.parent,
        steamcmd.parent / ".steamhome" / "Steam",
        home / "Steam",
        home / ".steam" / "steam",
        home / ".steam" / "root",
        home / ".local" / "share" / "Steam",
    ]


def _locate_workshop_download(steamcmd, file_id, log_text):
    logged = steam.path_from_steamcmd_log(log_text)
    if logged is not None and logged.is_dir():
        return logged
    found = steam.workshop_item_dirs(file_id, _workshop_roots(steamcmd))
    return found[0] if found else None


def workshop_paths(config):
    server = Path(config.get("serverDir") or "/home/zomboid/pzserver")
    steamcmd = Path(config.get("steamcmd") or "/home/zomboid/steamcmd/steamcmd.sh")
    folder = server / "steamapps" / "workshop" / "content" / steam.APP_ID
    return steamcmd, server, folder


def installed_workshop_ids(config):
    folder = workshop_paths(config)[2]
    if not folder.is_dir():
        return []
    return sorted(path.name for path in folder.iterdir() if path.is_dir() and path.name.isdigit())


def workshop_lookup(config, text):
    file_id = steam.workshop_id(text)
    details = steam.fetch_details(file_id)
    folder = workshop_paths(config)[2] / file_id
    details["installed"] = folder.is_dir()
    details["mods"] = steam.collect_mod_ids(folder) if folder.is_dir() else []
    return details


def download_workshop(config, text):
    return start_workshop_download(config, text)


def enable_workshop_mod(config, workshop_text, mod_id):
    file_id = steam.workshop_id(workshop_text)
    path = Path(config["iniPath"])
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PanelError("读不到服务器配置") from exc
    rewritten, changed = steam.add_mod_to_ini(text, file_id, (mod_id or "").strip())
    if not changed:
        return False
    backup = path.with_suffix(path.suffix + ".bak")
    temporary = path.with_suffix(path.suffix + ".tmp")
    try:
        backup.write_text(text, encoding="utf-8")
        temporary.write_text(rewritten, encoding="utf-8")
        temporary.replace(path)
    except OSError as exc:
        raise PanelError("模组名单没有写上") from exc
    return True


def _replace_ini(path, text, rewritten):
    backup = path.with_name(path.name + ".bak")
    temporary = path.with_name(path.name + ".tmp")
    backup.write_bytes(path.read_bytes())
    temporary.write_bytes(rewritten.encode("utf-8"))
    temporary.replace(path)


def mod_choices(config):
    shown = read_config_view(config)
    enabled = {item["id"] for item in shown.get("mods") or []}
    folder = workshop_paths(config)[2]
    choices = []
    seen = set()
    if folder.is_dir():
        for child in sorted(path for path in folder.iterdir() if path.is_dir() and path.name.isdigit()):
            if child.name == steam.BLOCKED_WORKSHOP:
                continue
            records = steam.collect_mods(child)
            if not records:
                choices.append({
                    "id": "",
                    "workshop": child.name,
                    "enabled": False,
                    "installed": True,
                })
                continue
            for record in records:
                if record["id"] in seen:
                    continue
                seen.add(record["id"])
                choices.append({
                    "id": record["id"],
                    "name": record["name"],
                    "version": record["version"],
                    "workshop": child.name,
                    "enabled": record["id"] in enabled,
                    "installed": True,
                    "poster": bool(record.get("poster")),
                    "incompatible": [other for other in record["incompatible"] if other != record["id"]],
                    "require": record["require"],
                })
    for item in shown.get("mods") or []:
        if item["id"] not in seen:
            choices.append({"id": item["id"], "name": item["id"], "workshop": item.get("workshop") or "", "enabled": True, "installed": False})
    known = {item["id"]: item for item in choices if item.get("id")}
    for item in choices:
        missing = []
        for need in item.get("require") or []:
            match = known.get(need)
            if match and match.get("enabled"):
                continue
            label = (match or {}).get("name") or need
            if label not in missing:
                missing.append(label)
        item["missing"] = missing
        item.pop("require", None)
    return choices


def mod_poster(config, workshop, mod_id):
    workshop_value = str(workshop or "")
    mod_id = (mod_id or "").strip()
    if not workshop_value.isdigit() or not steam.valid_mod_id(mod_id):
        raise PanelError("没有图标")
    folder = workshop_paths(config)[2] / workshop_value
    if not folder.is_dir():
        raise PanelError("没有图标")
    base = folder.resolve()
    for record in steam.collect_mods(folder):
        poster = record.get("poster") or ""
        if record["id"] != mod_id or not poster:
            continue
        path = (folder / poster).resolve()
        if base not in path.parents or not path.is_file():
            break
        if path.suffix.lower() not in {".png", ".jpg", ".jpeg"}:
            break
        return path
    raise PanelError("没有图标")


def set_mod_enabled(config, mod_id, enabled, workshop=""):
    mod_id = (mod_id or "").strip()
    if not steam.valid_mod_id(mod_id):
        raise PanelError("模组编号不对")
    path = Path(config["iniPath"])
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PanelError("读不到服务器配置") from exc
    if enabled:
        folder = workshop_paths(config)[2]
        workshop_value = str(workshop or "")
        if not (workshop_value.isdigit() and folder.joinpath(workshop_value).is_dir() and mod_id in steam.collect_mod_ids(folder / workshop_value)):
            workshop_value = ""
            if folder.is_dir():
                for child in folder.iterdir():
                    if child.is_dir() and mod_id in steam.collect_mod_ids(child):
                        workshop_value = child.name
                        break
        if not workshop_value:
            raise PanelError("服务器上还没有这个模组的文件")
        try:
            rewritten, changed = steam.add_mod_to_ini(text, workshop_value, mod_id)
        except ValueError as exc:
            raise PanelError(str(exc)) from exc
    else:
        try:
            rewritten, changed = steam.remove_mod_from_ini(text, mod_id)
        except ValueError as exc:
            raise PanelError(str(exc)) from exc
    if not changed:
        return False
    try:
        _replace_ini(path, text, rewritten)
    except OSError as exc:
        raise PanelError("模组名单没有写上") from exc
    return True


def backup_world(config):
    source = save_directory(config)
    if not source.is_dir():
        raise PanelError("还没有存档目录")
    root = zomboid_root(config) / "backups"
    root.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest = root / f"{source.name}-{stamp}"
    if dest.exists():
        raise PanelError("这一秒的备份已经有了")
    try:
        shutil.copytree(source, dest, symlinks=False)
    except OSError as exc:
        raise PanelError("备份没有写完") from exc
    return dest.name


def sandbox_file(config):
    folder = Path(config["iniPath"]).resolve().parent
    return folder / f"{Path(config['iniPath']).stem}_SandboxVars.lua"


def read_sandbox(config):
    path = sandbox_file(config)
    if not path.is_file():
        raise PanelError("还没有沙盒文件")
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PanelError("读不到沙盒文件") from exc
    return sandbox.parse_sandbox(text)


def write_sandbox(config, updates):
    path = sandbox_file(config)
    if not path.is_file():
        raise PanelError("还没有沙盒文件")
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PanelError("读不到沙盒文件") from exc
    rewritten, changed = sandbox.apply_sandbox(text, updates)
    if not changed:
        return []
    backup = path.with_name(path.name + ".bak")
    temporary = path.with_name(path.name + ".tmp")
    try:
        backup.write_bytes(path.read_bytes())
        temporary.write_bytes(rewritten.encode("utf-8"))
        temporary.replace(path)
    except OSError as exc:
        raise PanelError("沙盒文件没有写入") from exc
    return changed


def write_server_rules(config, updates):
    path = Path(config["iniPath"])
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PanelError("读不到服务器配置") from exc
    rewritten, changed = apply_server_rules(text, updates)
    if not changed:
        return []
    backup = path.with_name(path.name + ".bak")
    temporary = path.with_name(path.name + ".tmp")
    try:
        backup.write_bytes(path.read_bytes())
        temporary.write_bytes(rewritten.encode("utf-8"))
        temporary.replace(path)
    except OSError as exc:
        raise PanelError("服规没有写上") from exc
    return changed


def read_saved_positions(config):
    database = save_directory(config) / "players.db"
    if not database.is_file():
        raise PanelError("还没有存档，地图上没有人")
    uri = database.resolve().as_uri() + "?mode=ro"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error as exc:
        raise PanelError("存档正被服务器占用，这次没读到坐标") from exc
    try:
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "networkPlayers" not in tables:
            raise PanelError("存档里没有玩家坐标表")
        columns = {row[1] for row in connection.execute("PRAGMA table_info(networkPlayers)")}
        name_col = next((item for item in ("username", "name") if item in columns), None)
        if not name_col or not {"x", "y", "z"} <= columns:
            raise PanelError("存档里的玩家表没有坐标")
        dead = "isDead" in columns
        saved = []
        if "username" in columns and "name" in columns:
            chosen = "username, name, x, y, z" + (", isDead" if dead else "")
            for row in connection.execute(f"SELECT {chosen} FROM networkPlayers"):
                account, character, x, y, z = row[0], row[1], row[2], row[3], row[4]
                saved.append({
                    "name": character or account or "",
                    "account": account or "",
                    "x": x,
                    "y": y,
                    "z": z,
                    "dead": bool(row[5]) if dead else False,
                })
            return saved
        chosen = f"{name_col}, x, y, z" + (", isDead" if dead else "")
        for row in connection.execute(f"SELECT {chosen} FROM networkPlayers"):
            saved.append({
                "name": row[0] or "",
                "account": row[0] or "",
                "x": row[1],
                "y": row[2],
                "z": row[3],
                "dead": bool(row[4]) if dead else False,
            })
        return saved
    except sqlite3.Error as exc:
        raise PanelError("存档正被服务器占用，这次没读到坐标") from exc
    finally:
        connection.close()


def read_map(config, online_names):
    return mark_online(read_saved_positions(config), online_names)


def vehicle_rows(database, bounds, limit=1200):
    path = Path(database)
    if not path.is_file():
        return [], False
    minx, maxx, miny, maxy = bounds
    uri = path.resolve().as_uri() + "?mode=ro"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error as exc:
        raise PanelError("存档正被服务器占用，这次没读到车辆") from exc
    try:
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "vehicles" not in tables:
            return [], False
        columns = {row[1] for row in connection.execute("PRAGMA table_info(vehicles)")}
        if not {"x", "y"} <= columns:
            return [], False
        ident = "id" if "id" in columns else "rowid"
        query = (
            f"SELECT {ident}, x, y FROM vehicles "
            "WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ? LIMIT ?"
        )
        rows = []
        for vehicle_id, x, y in connection.execute(query, (minx, maxx, miny, maxy, limit)):
            if x is None or y is None:
                continue
            rows.append({"id": vehicle_id, "x": x, "y": y})
        return rows, len(rows) >= limit
    except sqlite3.Error as exc:
        raise PanelError("存档正被服务器占用，这次没读到车辆") from exc
    finally:
        connection.close()


def read_vehicles(config, bounds):
    return vehicle_rows(save_directory(config) / "vehicles.db", bounds)


def vehicle_saved_at(config):
    path = save_directory(config) / "vehicles.db"
    if not path.is_file():
        return None
    return path.stat().st_mtime


def read_activity(config):
    root = Path(config["iniPath"]).resolve().parent.parent / "Logs"
    if not root.is_dir():
        return [], []
    visit_file = _newest(root, "_connections.txt")
    chat_file = _newest(root, "_chat.txt")
    visits = parse_visits(_tail(visit_file, 80)) if visit_file else []
    chat = parse_chat(_tail(chat_file, 80)) if chat_file else []
    return visits, chat


def _newest(directory, suffix):
    files = [item for item in directory.glob(f"*{suffix}") if item.is_file()]
    if not files:
        return None
    return max(files, key=lambda item: item.stat().st_mtime)


def read_logs(config, lines=120):
    lines = max(20, min(int(lines), 400))
    log_path = (config.get("logPath") or "").strip()
    if log_path:
        path = Path(log_path)
        if path.is_dir():
            files = sorted(path.glob("*.txt"), key=lambda item: item.stat().st_mtime)
            path = files[-1] if files else None
        if path and path.is_file():
            return _tail(path, lines)
    return _journal(config, lines)


def _tail(path, lines):
    try:
        with path.open("rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            block = min(size, lines * 400)
            handle.seek(size - block)
            data = handle.read().decode("utf-8", errors="replace")
    except OSError as exc:
        raise PanelError("读不到日志") from exc
    return data.splitlines()[-lines:]


def _journal(config, lines):
    command = [
        "journalctl", "-u", _service_name(config),
        "-n", str(lines), "--no-pager", "-o", "cat",
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=15, check=False)
    except (FileNotFoundError, subprocess.TimeoutExpired) as exc:
        raise PanelError("读不到日志") from exc
    if result.returncode != 0:
        raise PanelError((result.stderr or "读不到日志").strip())
    return result.stdout.splitlines()


def _rcon(config, command):
    try:
        return rcon.execute(
            config.get("rconHost") or "127.0.0.1",
            config.get("rconPort") or 27015,
            config.get("rconPassword") or "",
            command,
        )
    except rcon.RconError as exc:
        raise PanelError(str(exc)) from exc


def list_players(config):
    text = _rcon(config, "players")
    return parse_players(text), text


_ROLE_LABELS = {
    "banned": "封禁",
    "user": "普通玩家",
    "priority": "优先",
    "observer": "观察",
    "gm": "游戏主持",
    "moderator": "协管",
    "admin": "管理员",
}


def account_database(config):
    server = Path(config["iniPath"]).stem
    return Path(config["iniPath"]).resolve().parent.parent / "db" / f"{server}.db"


def list_accounts(config):
    path = account_database(config)
    if not path.is_file():
        return []
    uri = path.resolve().as_uri() + "?mode=ro"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error as exc:
        raise PanelError("注册账号这次没读到") from exc
    try:
        rows = connection.execute(
            """
            SELECT whitelist.username, role.name, whitelist.lastConnection
            FROM whitelist
            LEFT JOIN role ON role.id = whitelist.role
            ORDER BY whitelist.username
            """
        ).fetchall()
    except sqlite3.Error as exc:
        raise PanelError("注册账号这次没读到") from exc
    finally:
        connection.close()
    accounts = []
    for username, role, seen in rows:
        name = (username or "").strip()
        if not name:
            continue
        role_name = (role or "user").strip() or "user"
        accounts.append({
            "name": name,
            "role": role_name,
            "roleLabel": _ROLE_LABELS.get(role_name, role_name),
            "seen": seen or "",
            "online": False,
        })
    return accounts


def save_world(config):
    return _rcon(config, "save")


def run_command(config, line):
    return _rcon(config, line)


def send_message(config, message):
    text = quote_arg(message.strip(), "消息")
    if len(text) > 200:
        raise PanelError("消息太长了")
    return _rcon(config, f'servermsg "{text}"')


def kick_player(config, username, reason):
    name = quote_arg(username, "玩家名")
    command = f'kickuser "{name}"'
    if reason and reason.strip():
        why = quote_arg(reason.strip(), "原因")
        command += f' -r "{why}"'
    return _rcon(config, command)


def change_power(config, action):
    if action not in ("start", "stop", "restart"):
        raise PanelError("不认识这个操作")
    if action in ("stop", "restart"):
        try:
            _rcon(config, "save")
        except PanelError:
            # A stopped server has no management port. The power change still proceeds.
            pass
    _systemctl(config, action, privileged=True)
    return action
