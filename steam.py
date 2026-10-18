"""Steam Workshop lookup for this server. No Steam password is stored."""

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

APP_ID = "108600"
# This workshop item ships a server Lua file Build 42 clients reject.
BLOCKED_WORKSHOP = "3809901056"
DETAILS_URL = "https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/"


def workshop_id(text):
    raw = (text or "").strip()
    if re.fullmatch(r"\d{6,12}", raw):
        return raw
    match = re.search(r"[?&]id=(\d{6,12})", raw)
    if match:
        return match.group(1)
    raise ValueError("这不是创意工坊编号或链接")


def valid_mod_id(mod_id):
    text = (mod_id or "").strip()
    if not text or len(text) > 180:
        return False
    return not any(char in text for char in ";\r\n=")


def _info_value(text, key):
    for line in text.splitlines():
        body = line.strip().lstrip("\ufeff")
        if "=" not in body:
            continue
        name, value = body.split("=", 1)
        if name.strip().lower() == key:
            return value.strip()
    return ""


def _info_ids(value):
    found = []
    for part in re.split(r"[\\,]", value or ""):
        item = part.strip()
        if item and item not in found:
            found.append(item)
    return found


def read_mod_record(text):
    mod_id = _info_value(text, "id")
    return {
        "id": mod_id,
        "name": _info_value(text, "name") or mod_id,
        "incompatible": _info_ids(_info_value(text, "incompatible")),
        "require": _info_ids(_info_value(text, "require")),
    }


def _poster_rel(info, text, root):
    named = _info_value(text, "poster").replace("\\", "/").split("/")[-1] or "poster.png"
    if not re.fullmatch(r"[\w .'-]+\.(?:png|jpg|jpeg)", named, re.IGNORECASE):
        named = "poster.png"
    base = root.resolve()
    for candidate in (info.parent / named, info.parent / "poster.png"):
        try:
            path = candidate.resolve()
        except OSError:
            continue
        if base not in path.parents or not path.is_file():
            continue
        if path.suffix.lower() not in {".png", ".jpg", ".jpeg"}:
            continue
        return path.relative_to(base).as_posix()
    return ""


def _version_tuple(name):
    if re.fullmatch(r"\d+(?:\.\d+)*", name or ""):
        return tuple(int(part) for part in name.split("."))
    return None


def collect_mods(folder):
    root = Path(folder)
    if not root.is_dir():
        return []
    groups = {}
    for info in root.rglob("mod.info"):
        if "media" in info.parts:
            continue
        relative = info.relative_to(root).parts
        if "mods" in relative:
            index = relative.index("mods")
            key = relative[:index + 2] if index + 1 < len(relative) else relative[:-1]
        else:
            key = relative[:1]
        groups.setdefault(key, []).append(info)
    chosen = []
    seen = set()
    for paths in groups.values():
        versioned = []
        plain = []
        for info in paths:
            if info.parent.name.lower() == "common":
                continue
            version = _version_tuple(info.parent.name)
            if version:
                versioned.append((version, info))
            else:
                plain.append(info)
        if versioned:
            version, info = max(versioned)
        elif plain:
            version, info = (), plain[0]
        else:
            continue
        try:
            text = _read_info(info)
        except OSError:
            continue
        record = read_mod_record(text)
        if not record["id"]:
            record["id"] = _folder_mod_id(info, root)
            if not record["name"]:
                record["name"] = record["id"]
        if not valid_mod_id(record["id"]) or record["id"] in seen:
            continue
        seen.add(record["id"])
        record["version"] = ".".join(str(part) for part in version)
        record["poster"] = _poster_rel(info, text, root)
        chosen.append(record)
    return chosen


def read_mod_ids(text):
    record = read_mod_record(text)
    return [record["id"]] if record["id"] else []


def collect_mod_ids(folder):
    return [item["id"] for item in collect_mods(folder)]


def _read_info(path):
    raw = path.read_bytes()
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    text = raw.decode("utf-8", errors="replace")
    if text.count("\x00") > 4:
        return raw.decode("utf-16", errors="replace")
    return text


def _folder_mod_id(info_path, root):
    parent = info_path.parent
    while parent != root:
        name = parent.name
        if name.lower() in {"common", "media", "contents", "mods"} or re.fullmatch(r"42([./]\d+)*", name):
            parent = parent.parent
            continue
        if re.fullmatch(r"[A-Za-z0-9_]+", name):
            return name
        parent = parent.parent
    return ""


def _append_token(value, token):
    parts = [item for item in value.split(";") if item]
    if token in parts:
        return ";".join(parts), False
    parts.append(token)
    return ";".join(parts), True


def add_mod_to_ini(text, workshop_id_value, mod_id):
    mod_id = (mod_id or "").strip()
    if not valid_mod_id(mod_id):
        raise ValueError("模组编号不对")
    workshop_id(workshop_id_value)
    if workshop_id_value == BLOCKED_WORKSHOP:
        raise ValueError("这个工坊物品之前会让客户端进不去，不再写回配置")
    changed = False
    saw_mods = False
    saw_workshop = False
    lines = []
    for line in text.splitlines(keepends=True):
        body = line.rstrip("\r\n")
        ending = line[len(body):]
        if body.startswith("Mods="):
            saw_mods = True
            value, did = _append_token(body[len("Mods="):], mod_id)
            if did:
                body = "Mods=" + value
                changed = True
            line = body + ending
        elif body.startswith("WorkshopItems="):
            saw_workshop = True
            value, did = _append_token(body[len("WorkshopItems="):], workshop_id_value)
            if did:
                body = "WorkshopItems=" + value
                changed = True
            line = body + ending
        lines.append(line)
    if not saw_mods or not saw_workshop:
        raise ValueError("配置里没有模组名单")
    return "".join(lines), changed


def remove_mod_from_ini(text, mod_id):
    mod_id = (mod_id or "").strip()
    if not valid_mod_id(mod_id):
        raise ValueError("模组编号不对")
    index = None
    for line in text.splitlines():
        if line.startswith("Mods="):
            parts = [item for item in line[len("Mods="):].split(";") if item]
            if mod_id not in parts:
                return text, False
            index = parts.index(mod_id)
            break
    else:
        raise ValueError("配置里没有模组名单")
    changed = False
    lines = []
    for line in text.splitlines(keepends=True):
        body = line.rstrip("\r\n")
        ending = line[len(body):]
        if body.startswith("Mods="):
            parts = [item for item in body[len("Mods="):].split(";") if item]
            if mod_id in parts:
                parts.remove(mod_id)
                body = "Mods=" + ";".join(parts)
                changed = True
            line = body + ending
        elif body.startswith("WorkshopItems=") and index is not None:
            parts = [item for item in body[len("WorkshopItems="):].split(";") if item]
            if index < len(parts):
                parts.pop(index)
                body = "WorkshopItems=" + ";".join(parts)
                changed = True
            line = body + ending
        lines.append(line)
    return "".join(lines), changed


def _plain(text, limit=420):
    raw = text or ""
    raw = re.sub(r"\[[^\]]+\]", " ", raw)
    raw = re.sub(r"<[^>]+>", " ", raw)
    raw = (raw.replace("&quot;", '"').replace("&#39;", "'").replace("&amp;", "&")
           .replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " "))
    raw = re.sub(r"\s+", " ", raw).strip()
    if len(raw) > limit:
        raw = raw[:limit].rstrip() + "…"
    return raw


def download_progress(text):
    received = total = None
    for match in re.finditer(r"\((\d+)\s*/\s*(\d+)\)", text or ""):
        received, total = int(match.group(1)), int(match.group(2))
    return received, total


def progress_bytes(log_received, disk_bytes):
    return max(int(log_received or 0), int(disk_bytes or 0))


def path_from_steamcmd_log(text):
    found = re.findall(r'Downloaded item \d+ to "([^"]+)"', text or "")
    if not found:
        return None
    return Path(found[-1])


def workshop_item_dirs(file_id, roots):
    relative = Path("steamapps") / "workshop" / "content" / APP_ID / str(file_id)
    found = []
    for root in roots:
        candidate = Path(root) / relative
        if candidate.is_dir():
            found.append(candidate)
    return found


def fetch_details(workshop_value):
    file_id = workshop_id(workshop_value)
    body = urllib.parse.urlencode({
        "itemcount": "1",
        "publishedfileids[0]": file_id,
    }).encode("ascii")
    request = urllib.request.Request(
        DETAILS_URL,
        data=body,
        headers={"User-Agent": "gangting"},
    )
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        raise ValueError("Steam 没有回应") from exc
    details = (payload.get("response") or {}).get("publishedfiledetails") or []
    item = details[0] if details else {}
    if item.get("result") != 1:
        raise ValueError("Steam 上没有这个创意工坊物品")
    size = item.get("file_size") or 0
    try:
        size = int(size)
    except (TypeError, ValueError):
        size = 0
    preview = item.get("preview_url") or ""
    if not str(preview).startswith("https://"):
        preview = ""
    return {
        "id": file_id,
        "title": item.get("title") or file_id,
        "bytes": size,
        "preview": preview,
        "summary": _plain(item.get("description") or ""),
        "blocked": file_id == BLOCKED_WORKSHOP,
    }
