#!/usr/bin/env python3
"""Turn the mihomo tunnel on or off. Only the tun.enable line is changed."""

import os
import re
import subprocess
import sys
from pathlib import Path

CONFIG = Path("/etc/mihomo/config.yaml")
SERVICE = "mihomo.service"


def local_proxy_url(text):
    ports = {}
    for line in text.splitlines():
        if not line or line[0] in " \t#":
            continue
        match = re.fullmatch(r"(mixed-port|port|socks-port):\s*(\d+)\s*(#.*)?", line.strip())
        if match:
            ports[match.group(1)] = match.group(2)
    port = ports.get("mixed-port") or ports.get("port")
    if not port:
        return ""
    return f"http://127.0.0.1:{port}"


def tun_enable(text):
    lines = text.splitlines()
    tun_indent = None
    for index, line in enumerate(lines):
        stripped = line.lstrip(" ")
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(stripped)
        if tun_indent is None:
            if re.fullmatch(r"tun:\s*", stripped):
                tun_indent = indent
            continue
        if indent <= tun_indent:
            break
        match = re.fullmatch(r"enable:\s*(true|false)\s*(#.*)?", stripped, re.IGNORECASE)
        if match:
            return index, match.group(1).lower() == "true"
    return None, None


def set_tun_enable(text, enabled):
    index, current = tun_enable(text)
    if index is None:
        raise ValueError("配置里没有隧道开关")
    if current is enabled:
        return text, False
    lines = text.splitlines(keepends=True)
    desired = "true" if enabled else "false"
    lines[index] = re.sub(
        r"(enable:\s*)(true|false)",
        lambda match: match.group(1) + desired,
        lines[index],
        count=1,
        flags=re.IGNORECASE,
    )
    return "".join(lines), True


def _write(text):
    mode = CONFIG.stat().st_mode & 0o777
    temporary = CONFIG.with_name(CONFIG.name + ".tmp")
    temporary.write_text(text, encoding="utf-8")
    os.chmod(temporary, mode)
    temporary.replace(CONFIG)


def _restart():
    subprocess.run(["systemctl", "restart", SERVICE], check=True, timeout=40)


def apply(enabled):
    original = CONFIG.read_text(encoding="utf-8")
    rewritten, changed = set_tun_enable(original, enabled)
    if not changed:
        return "on" if enabled else "off"
    _write(rewritten)
    try:
        _restart()
    except (OSError, subprocess.SubprocessError):
        _write(original)
        try:
            _restart()
        except (OSError, subprocess.SubprocessError):
            pass
        raise SystemExit("隧道改了，但 mihomo 没有重载成功，已改回去")
    return "on" if enabled else "off"


def main(argv):
    if len(argv) != 2 or argv[1] not in ("status", "on", "off", "proxy"):
        raise SystemExit("用法: gangting-mihomo-tun status|on|off|proxy")
    if argv[1] == "proxy":
        print(local_proxy_url(CONFIG.read_text(encoding="utf-8")) or "none")
        return
    if argv[1] == "status":
        _index, enabled = tun_enable(CONFIG.read_text(encoding="utf-8"))
        if enabled is None:
            raise SystemExit("配置里没有隧道开关")
        print("on" if enabled else "off")
        return
    print(apply(argv[1] == "on"))


if __name__ == "__main__":
    main(sys.argv)
