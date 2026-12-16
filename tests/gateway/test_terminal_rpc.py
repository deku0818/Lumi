"""PTY 终端 RPC 与环形缓冲单元测试。"""

from __future__ import annotations

import asyncio
import base64
import sys

import pytest

from lumi.gateway.terminal_rpc import RingBuffer, TerminalManager


def test_ring_buffer_monotonic_slice():
    buf = RingBuffer(capacity=10)
    assert buf.append(b"abcdef") == 6
    assert buf.slice_after(0) == (b"abcdef", 6)
    assert buf.slice_after(4) == (b"ef", 6)

    assert buf.append(b"01234567") == 14
    assert buf.slice_after(0) == (b"ef01234567", 14)
    assert buf.slice_after(6) == (b"01234567", 14)
    assert buf.slice_after(14) == (b"", 14)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX PTY test")
async def test_terminal_open_input_attach_and_close(tmp_path):
    mgr = TerminalManager()
    outputs: list[tuple[str, int, bytes]] = []
    exits: list[tuple[str, int]] = []
    mgr.bind_callbacks(
        lambda tid, seq, data: outputs.append((tid, seq, base64.b64decode(data))),
        lambda tid, code: exits.append((tid, code)),
    )
    try:
        snap = mgr.open_terminal(str(tmp_path), 90, 28)
        tid = snap["term_id"]
        assert snap["alive"] is True
        assert mgr.resize_terminal(tid, 100, 32) is True

        cmd = base64.b64encode("printf 'LUMI_PTY_你好\\n'\n".encode()).decode("ascii")
        assert await mgr.write_input(tid, cmd) is True

        deadline = asyncio.get_running_loop().time() + 4.0
        attached_bytes = b""
        while asyncio.get_running_loop().time() < deadline:
            current = mgr.attach_terminal(tid, 0)
            attached_bytes = base64.b64decode(current["buffer"])
            if "LUMI_PTY_你好".encode() in attached_bytes:
                break
            await asyncio.sleep(0.05)

        assert "LUMI_PTY_你好".encode() in attached_bytes
        assert len(mgr.list_for_workspace(str(tmp_path))) == 1
        assert len(mgr.list_for_workspace("")) == 0

        exit_cmd = base64.b64encode(b"exit\n").decode("ascii")
        assert await mgr.write_input(tid, exit_cmd) is True
        while asyncio.get_running_loop().time() < deadline and not exits:
            await asyncio.sleep(0.05)
        assert exits and exits[0][0] == tid
        assert mgr.list_for_workspace(str(tmp_path)) == []
    finally:
        await mgr.shutdown_all()
