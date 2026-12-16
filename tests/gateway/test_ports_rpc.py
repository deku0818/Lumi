"""监听端口探测解析器测试。"""

from __future__ import annotations

import os
from pathlib import Path

from lumi.gateway.ports_rpc import (
    parse_lsof_listening,
    parse_proc_net_tcp,
    scan_linux_listening_ports,
)


def test_parse_proc_net_tcp_filters_listen_state():
    sample = """  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:143C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0
   1: 0100007F:9999 0100007F:0050 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000000000000000 100 0 0 10 0
"""
    parsed = parse_proc_net_tcp(sample)
    assert parsed == {5180: 12345}


def test_scan_linux_listening_ports_resolves_cmdline(tmp_path: Path):
    proc = tmp_path / "proc"
    (proc / "net").mkdir(parents=True)
    (proc / "net/tcp").write_text(
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
        "   0: 00000000:143C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555 1 0\n",
        encoding="utf-8",
    )
    pid_dir = proc / "449920"
    (pid_dir / "fd").mkdir(parents=True)
    (pid_dir / "cmdline").write_bytes(b"python3\x00-m\x00http.server\x005180\x00")
    os.symlink("socket:[55555]", pid_dir / "fd/3")

    ports = scan_linux_listening_ports(proc)
    assert ports == [
        {
            "port": 5180,
            "pid": 449920,
            "process": "python3 -m http.server 5180 (449920)",
        }
    ]


def test_parse_lsof_listening_merges_ps_command():
    lsof_out = "p449920\ncpython3\nf3\nn*:5180\nf4\nn127.0.0.1:5180\n"
    ps_map = {449920: "python3 -u -m http.server 5180"}
    assert parse_lsof_listening(lsof_out, ps_map) == [
        {
            "port": 5180,
            "pid": 449920,
            "process": "python3 -u -m http.server 5180 (449920)",
        }
    ]
