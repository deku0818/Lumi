"""本机 TCP 监听端口探测与增量变更推送。"""

from __future__ import annotations

import asyncio
import contextlib
import os
import subprocess
import sys
from pathlib import Path

_POLL_INTERVAL = 2.0


def parse_proc_net_tcp(content: str) -> dict[int, int]:
    ports: dict[int, int] = {}
    for line in content.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 10 or parts[3].upper() != "0A":
            continue
        local = parts[1]
        colon = local.rfind(":")
        if colon < 0:
            continue
        try:
            port = int(local[colon + 1 :], 16)
            inode = int(parts[9])
        except ValueError:
            continue
        if 1 <= port <= 65535 and (port not in ports or ports[port] == 0):
            ports[port] = inode
    return ports


def _read_proc_command(pid_dir: Path, pid: int) -> str:
    with contextlib.suppress(OSError):
        raw = (pid_dir / "cmdline").read_bytes()
        if raw:
            cmd = (
                raw.rstrip(b"\x00")
                .replace(b"\x00", b" ")
                .decode("utf-8", "replace")
                .strip()
            )
            if cmd:
                return f"{cmd} ({pid})"
    with contextlib.suppress(OSError):
        comm = (pid_dir / "comm").read_text("utf-8", errors="replace").strip()
        if comm:
            return f"{comm} ({pid})"
    return ""


def scan_linux_listening_ports(proc_root: Path = Path("/proc")) -> list[dict]:
    port_inodes: dict[int, int] = {}
    for name in ("net/tcp", "net/tcp6"):
        table = proc_root / name
        with contextlib.suppress(OSError):
            for port, inode in parse_proc_net_tcp(
                table.read_text("utf-8", "replace")
            ).items():
                if port not in port_inodes or (port_inodes[port] == 0 and inode > 0):
                    port_inodes[port] = inode
    if not port_inodes:
        return []

    target_inodes = {inode for inode in port_inodes.values() if inode > 0}
    inode_owner: dict[int, tuple[int, str]] = {}
    if target_inodes:
        with contextlib.suppress(OSError):
            for entry in os.scandir(proc_root):
                if not entry.name.isdigit():
                    continue
                pid = int(entry.name)
                fd_dir = Path(entry.path) / "fd"
                matched: list[int] = []
                with contextlib.suppress(OSError):
                    for fd_entry in os.scandir(fd_dir):
                        with contextlib.suppress(OSError):
                            link = os.readlink(fd_entry.path)
                            if link.startswith("socket:[") and link.endswith("]"):
                                ino = int(link[8:-1])
                                if ino in target_inodes and ino not in inode_owner:
                                    matched.append(ino)
                if matched:
                    cmd = _read_proc_command(Path(entry.path), pid)
                    for ino in matched:
                        inode_owner[ino] = (pid, cmd)
                    if len(inode_owner) >= len(target_inodes):
                        break

    results: list[dict] = []
    for port in sorted(port_inodes):
        pid, process = inode_owner.get(port_inodes[port], (0, ""))
        results.append({"port": port, "pid": pid, "process": process})
    return results


def parse_lsof_listening(
    lsof_out: str, ps_map: dict[int, str] | None = None
) -> list[dict]:
    ps_lookup = ps_map or {}
    by_port: dict[int, tuple[int, str]] = {}
    pid = 0
    comm = ""
    for line in lsof_out.splitlines():
        if not line:
            continue
        tag, val = line[0], line[1:]
        if tag == "p":
            with contextlib.suppress(ValueError):
                pid = int(val)
                comm = ""
        elif tag == "c":
            comm = val
        elif tag == "n":
            colon = val.rfind(":")
            if colon < 0:
                continue
            with contextlib.suppress(ValueError):
                port = int(val[colon + 1 :])
                if 1 <= port <= 65535 and port not in by_port:
                    full = ps_lookup.get(pid, "").strip() or comm
                    label = f"{full} ({pid})" if full and pid else full
                    by_port[port] = (pid, label)
    return [
        {"port": port, "pid": by_port[port][0], "process": by_port[port][1]}
        for port in sorted(by_port)
    ]


def _scan_darwin_listening_ports() -> list[dict]:
    try:
        res = subprocess.run(
            ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"],
            capture_output=True,
            text=True,
            timeout=3,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if not res.stdout:
        return []

    pids: set[int] = set()
    for line in res.stdout.splitlines():
        if line.startswith("p"):
            with contextlib.suppress(ValueError):
                pids.add(int(line[1:]))

    ps_map: dict[int, str] = {}
    if pids:
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            ps_res = subprocess.run(
                [
                    "ps",
                    "-ww",
                    "-p",
                    ",".join(str(p) for p in sorted(pids)),
                    "-o",
                    "pid=,command=",
                ],
                capture_output=True,
                text=True,
                timeout=2,
            )
            for raw in ps_res.stdout.splitlines():
                stripped = raw.strip()
                if not stripped:
                    continue
                parts = stripped.split(None, 1)
                if len(parts) == 2 and parts[0].isdigit():
                    ps_map[int(parts[0])] = parts[1]
    return parse_lsof_listening(res.stdout, ps_map)


def _scan_windows_listening_ports() -> list[dict]:
    try:
        res = subprocess.run(
            ["netstat", "-ano", "-p", "tcp"],
            capture_output=True,
            text=True,
            timeout=3,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    by_port: dict[int, int] = {}
    for line in res.stdout.splitlines():
        parts = line.split()
        if (
            len(parts) >= 5
            and parts[0].upper() == "TCP"
            and parts[3].upper() == "LISTENING"
        ):
            colon = parts[1].rfind(":")
            if colon < 0:
                continue
            with contextlib.suppress(ValueError):
                port = int(parts[1][colon + 1 :])
                pid = int(parts[4])
                if 1 <= port <= 65535 and port not in by_port:
                    by_port[port] = pid
    return [
        {"port": port, "pid": pid, "process": f"PID {pid}" if pid else ""}
        for port, pid in sorted(by_port.items())
    ]


def list_listening_ports_sync() -> list[dict]:
    if sys.platform.startswith("linux") and Path("/proc/net/tcp").is_file():
        return scan_linux_listening_ports()
    if sys.platform == "win32":
        return _scan_windows_listening_ports()
    return _scan_darwin_listening_ports()


async def _list_listening_ports(_params: dict) -> dict:
    ports = await asyncio.to_thread(list_listening_ports_sync)
    return {"ports": ports}


async def watch_listening_ports(hub) -> None:
    last_sig: tuple[tuple[int, int], ...] | None = None
    while True:
        await asyncio.sleep(_POLL_INTERVAL)
        if not hub.has_connections():
            last_sig = None
            continue
        ports = await asyncio.to_thread(list_listening_ports_sync)
        sig = tuple((p["port"], p["pid"]) for p in ports)
        if last_sig is not None and sig != last_sig:
            hub.on_ports_listening(ports)
        last_sig = sig


HANDLERS = {
    "list_listening_ports": _list_listening_ports,
}
