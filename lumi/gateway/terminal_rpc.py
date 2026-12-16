"""交互式 PTY 终端管理与 Gateway RPC。"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import os
import shutil
import signal
import struct
import subprocess
import sys
import uuid
from collections.abc import Callable
from pathlib import Path

from lumi.agents.runtime.shell_env import provided_env

_RING_CAPACITY = 128 * 1024
_FLUSH_INTERVAL = 0.016
_MAX_BROADCAST_CHUNK = 64 * 1024


class RingBuffer:
    __slots__ = ("_buf", "_capacity", "_seq")

    def __init__(self, capacity: int = _RING_CAPACITY) -> None:
        self._buf = bytearray()
        self._capacity = capacity
        self._seq = 0

    @property
    def seq(self) -> int:
        return self._seq

    def append(self, data: bytes) -> int:
        if not data:
            return self._seq
        self._seq += len(data)
        if len(data) >= self._capacity:
            self._buf[:] = data[-self._capacity :]
            return self._seq
        self._buf.extend(data)
        overflow = len(self._buf) - self._capacity
        if overflow > 0:
            del self._buf[:overflow]
        return self._seq

    def slice_after(self, after_seq: int = 0) -> tuple[bytes, int]:
        start_seq = self._seq - len(self._buf)
        if after_seq <= start_seq:
            return bytes(self._buf), self._seq
        if after_seq >= self._seq:
            return b"", self._seq
        return bytes(self._buf[after_seq - start_seq :]), self._seq


def _clamp_dim(value: int, default: int, upper: int = 500) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        return default
    return max(2, min(upper, value))


def _resolve_workspace(workspace: str) -> str:
    if workspace:
        candidate = Path(workspace).expanduser()
        if candidate.is_dir():
            return str(candidate.resolve())
    home = Path.home()
    return str(home if home.is_dir() else Path.cwd())


def _default_posix_shell() -> tuple[list[str], str]:
    env_shell = os.environ.get("SHELL", "")
    for candidate in (env_shell, "/bin/zsh", "/bin/bash", "/bin/sh"):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            name = os.path.basename(candidate)
            args = [candidate, "-l"] if name in {"zsh", "bash", "fish"} else [candidate]
            return args, name
    return ["/bin/sh"], "sh"


class _PosixPtyBackend:
    def __init__(
        self,
        cwd: str,
        cols: int,
        rows: int,
        on_data: Callable[[bytes], None],
        on_exit: Callable[[int], None],
    ) -> None:
        import fcntl
        import pty
        import termios

        self._fcntl = fcntl
        self._termios = termios
        self._on_data = on_data
        self._on_exit = on_exit
        self._closed = False
        self._loop = asyncio.get_running_loop()

        argv, self.title = _default_posix_shell()
        master_fd, slave_fd = pty.openpty()
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            struct.pack("HHHH", rows, cols, 0, 0),
        )
        env = {
            **provided_env(cwd),
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
        }

        def _attach_ctty() -> None:
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        try:
            self._proc = subprocess.Popen(
                argv,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                cwd=cwd,
                env=env,
                close_fds=True,
                preexec_fn=_attach_ctty,
            )
        except BaseException:
            os.close(slave_fd)
            os.close(master_fd)
            raise
        os.close(slave_fd)
        os.set_blocking(master_fd, False)
        self._master_fd: int | None = master_fd
        self.pid: int = self._proc.pid
        self._loop.add_reader(master_fd, self._read_ready)
        self._wait_task = asyncio.create_task(self._watch_exit())

    def _read_ready(self) -> None:
        fd = self._master_fd
        if fd is None:
            return
        try:
            chunk = os.read(fd, 32768)
        except BlockingIOError:
            return
        except OSError:
            self._detach_reader()
            return
        if not chunk:
            self._detach_reader()
            return
        self._on_data(chunk)

    def _detach_reader(self) -> None:
        fd = self._master_fd
        if fd is not None:
            with contextlib.suppress(Exception):
                self._loop.remove_reader(fd)

    def _drain_remaining(self) -> None:
        fd = self._master_fd
        if fd is None:
            return
        while True:
            try:
                chunk = os.read(fd, 32768)
                if not chunk:
                    break
                self._on_data(chunk)
            except OSError:
                break

    async def _watch_exit(self) -> None:
        code = await asyncio.to_thread(self._proc.wait)
        self._detach_reader()
        self._drain_remaining()
        self._close_fd()
        self._on_exit(code if isinstance(code, int) else 0)

    def _close_fd(self) -> None:
        fd = self._master_fd
        if fd is not None:
            self._master_fd = None
            with contextlib.suppress(OSError):
                os.close(fd)

    def write_sync(self, data: bytes) -> None:
        fd = self._master_fd
        if fd is None or self._closed:
            return
        view = memoryview(data)
        offset = 0
        import select

        while offset < len(view) and self._master_fd is not None:
            try:
                written = os.write(fd, view[offset:])
                offset += written
            except BlockingIOError:
                select.select([], [fd], [], 0.1)
            except OSError:
                break

    def resize(self, cols: int, rows: int) -> None:
        fd = self._master_fd
        if fd is None or self._closed:
            return
        with contextlib.suppress(OSError):
            self._fcntl.ioctl(
                fd,
                self._termios.TIOCSWINSZ,
                struct.pack("HHHH", rows, cols, 0, 0),
            )

    async def terminate(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._detach_reader()
        if self._proc.poll() is None:
            for sig, wait_s in ((signal.SIGHUP, 0.3), (signal.SIGKILL, 0.2)):
                with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
                    os.killpg(self._proc.pid, sig)
                try:
                    await asyncio.wait_for(
                        asyncio.shield(self._wait_task), timeout=wait_s
                    )
                    break
                except TimeoutError:
                    continue
        self._close_fd()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await self._wait_task


class _WindowsConPtyBackend:
    def __init__(
        self,
        cwd: str,
        cols: int,
        rows: int,
        on_data: Callable[[bytes], None],
        on_exit: Callable[[int], None],
    ) -> None:
        import ctypes
        from ctypes import wintypes

        self._ctypes = ctypes
        self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._on_data = on_data
        self._on_exit = on_exit
        self._closed = False
        self._loop = asyncio.get_running_loop()

        shell = shutil.which("pwsh") or shutil.which("powershell") or "cmd.exe"
        self.title = Path(shell).stem.lower()
        cmd = (
            f'"{shell}" -NoLogo'
            if "powershell" in self.title or "pwsh" in self.title
            else shell
        )

        in_read, in_write = wintypes.HANDLE(), wintypes.HANDLE()
        out_read, out_write = wintypes.HANDLE(), wintypes.HANDLE()
        if not self._kernel32.CreatePipe(
            ctypes.byref(in_read), ctypes.byref(in_write), None, 0
        ):
            raise OSError(ctypes.get_last_error(), "CreatePipe failed")
        if not self._kernel32.CreatePipe(
            ctypes.byref(out_read), ctypes.byref(out_write), None, 0
        ):
            self._kernel32.CloseHandle(in_read)
            self._kernel32.CloseHandle(in_write)
            raise OSError(ctypes.get_last_error(), "CreatePipe failed")

        class COORD(ctypes.Structure):
            _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

        self._coord_cls = COORD
        hpc = wintypes.HANDLE()
        hr = self._kernel32.CreatePseudoConsole(
            COORD(cols, rows), in_read, out_write, wintypes.DWORD(0), ctypes.byref(hpc)
        )
        self._kernel32.CloseHandle(in_read)
        self._kernel32.CloseHandle(out_write)
        if hr != 0:
            self._kernel32.CloseHandle(in_write)
            self._kernel32.CloseHandle(out_read)
            raise OSError(hr, "CreatePseudoConsole failed")

        self._hpc = hpc
        self._in_write = in_write
        self._out_read = out_read

        size = ctypes.c_size_t(0)
        self._kernel32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
        attr_buf = (ctypes.c_byte * size.value)()
        attr_list = ctypes.cast(attr_buf, ctypes.c_void_p)
        self._kernel32.InitializeProcThreadAttributeList(
            attr_list, 1, 0, ctypes.byref(size)
        )
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
        self._kernel32.UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            hpc,
            ctypes.sizeof(hpc),
            None,
            None,
        )

        class STARTUPINFO(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("lpReserved", wintypes.LPWSTR),
                ("lpDesktop", wintypes.LPWSTR),
                ("lpTitle", wintypes.LPWSTR),
                ("dwX", wintypes.DWORD),
                ("dwY", wintypes.DWORD),
                ("dwXSize", wintypes.DWORD),
                ("dwYSize", wintypes.DWORD),
                ("dwXCountChars", wintypes.DWORD),
                ("dwYCountChars", wintypes.DWORD),
                ("dwFillAttribute", wintypes.DWORD),
                ("dwFlags", wintypes.DWORD),
                ("wShowWindow", wintypes.WORD),
                ("cbReserved2", wintypes.WORD),
                ("lpReserved2", ctypes.c_void_p),
                ("hStdInput", wintypes.HANDLE),
                ("hStdOutput", wintypes.HANDLE),
                ("hStdError", wintypes.HANDLE),
            ]

        class STARTUPINFOEX(ctypes.Structure):
            _fields_ = [
                ("StartupInfo", STARTUPINFO),
                ("lpAttributeList", ctypes.c_void_p),
            ]

        class PROCESS_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("hProcess", wintypes.HANDLE),
                ("hThread", wintypes.HANDLE),
                ("dwProcessId", wintypes.DWORD),
                ("dwThreadId", wintypes.DWORD),
            ]

        si = STARTUPINFOEX()
        si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEX)
        si.lpAttributeList = attr_list
        pi = PROCESS_INFORMATION()
        EXTENDED_STARTUPINFO_PRESENT = 0x00080000
        cmd_buf = ctypes.create_unicode_buffer(cmd)
        ok = self._kernel32.CreateProcessW(
            None,
            cmd_buf,
            None,
            None,
            False,
            EXTENDED_STARTUPINFO_PRESENT,
            None,
            cwd,
            ctypes.byref(si),
            ctypes.byref(pi),
        )
        self._kernel32.DeleteProcThreadAttributeList(attr_list)
        if not ok:
            err = ctypes.get_last_error()
            self._cleanup_handles()
            raise OSError(err, "CreateProcessW failed")
        self._kernel32.CloseHandle(pi.hThread)
        self._hproc = pi.hProcess
        self.pid = int(pi.dwProcessId)
        self._read_task = asyncio.create_task(asyncio.to_thread(self._read_loop))
        self._wait_task = asyncio.create_task(self._watch_exit())

    def _read_loop(self) -> None:
        ctypes = self._ctypes
        from ctypes import wintypes

        buf = (ctypes.c_char * 16384)()
        read_bytes = wintypes.DWORD(0)
        while not self._closed and self._out_read:
            ok = self._kernel32.ReadFile(
                self._out_read, buf, len(buf), ctypes.byref(read_bytes), None
            )
            if not ok or read_bytes.value == 0:
                break
            chunk = bytes(buf[: read_bytes.value])
            self._loop.call_soon_threadsafe(self._on_data, chunk)

    async def _watch_exit(self) -> None:
        from ctypes import wintypes

        await asyncio.to_thread(
            self._kernel32.WaitForSingleObject, self._hproc, 0xFFFFFFFF
        )
        code = wintypes.DWORD(0)
        self._kernel32.GetExitCodeProcess(self._hproc, self._ctypes.byref(code))
        if self._hpc:
            self._kernel32.ClosePseudoConsole(self._hpc)
            self._hpc = None
        with contextlib.suppress(Exception):
            await self._read_task
        self._cleanup_handles()
        self._on_exit(int(code.value))

    def _cleanup_handles(self) -> None:
        if getattr(self, "_hpc", None):
            self._kernel32.ClosePseudoConsole(self._hpc)
            self._hpc = None
        for attr in ("_in_write", "_out_read", "_hproc"):
            handle = getattr(self, attr, None)
            if handle:
                setattr(self, attr, None)
                self._kernel32.CloseHandle(handle)

    def write_sync(self, data: bytes) -> None:
        if self._closed or not self._in_write:
            return
        from ctypes import wintypes

        written = wintypes.DWORD(0)
        self._kernel32.WriteFile(
            self._in_write, data, len(data), self._ctypes.byref(written), None
        )

    def resize(self, cols: int, rows: int) -> None:
        if self._closed or not self._hpc:
            return
        self._kernel32.ResizePseudoConsole(self._hpc, self._coord_cls(cols, rows))

    async def terminate(self) -> None:
        if self._closed:
            return
        self._closed = True
        if getattr(self, "_hproc", None):
            self._kernel32.TerminateProcess(self._hproc, 1)
        self._cleanup_handles()
        with contextlib.suppress(Exception):
            await self._wait_task


class TerminalInstance:
    def __init__(
        self,
        term_id: str,
        workspace: str,
        cols: int,
        rows: int,
        emit_output: Callable[[str, int, str], None],
        emit_exit: Callable[[str, int], None],
    ) -> None:
        self.term_id = term_id
        self.workspace = workspace
        self.buffer = RingBuffer()
        self.alive = True
        self.exit_code: int | None = None
        self._emit_output = emit_output
        self._emit_exit = emit_exit
        self._pending = bytearray()
        self._flush_handle: asyncio.TimerHandle | None = None
        self._write_lock = asyncio.Lock()

        backend_cls = (
            _WindowsConPtyBackend if sys.platform == "win32" else _PosixPtyBackend
        )
        self._backend = backend_cls(
            workspace,
            cols,
            rows,
            self._on_raw_data,
            self._on_exit,
        )
        self.title: str = self._backend.title
        self.pid: int = self._backend.pid

    def _on_raw_data(self, chunk: bytes) -> None:
        self.buffer.append(chunk)
        self._pending.extend(chunk)
        if len(self._pending) >= _MAX_BROADCAST_CHUNK:
            self._flush_now()
            return
        if self._flush_handle is None:
            self._flush_handle = asyncio.get_running_loop().call_later(
                _FLUSH_INTERVAL, self._flush_now
            )

    def _flush_now(self) -> None:
        if self._flush_handle is not None:
            self._flush_handle.cancel()
            self._flush_handle = None
        if not self._pending:
            return
        raw = bytes(self._pending)
        self._pending.clear()
        self._emit_output(
            self.term_id,
            self.buffer.seq,
            base64.b64encode(raw).decode("ascii"),
        )

    def _on_exit(self, code: int) -> None:
        self._flush_now()
        self.alive = False
        self.exit_code = code
        self._emit_exit(self.term_id, code)

    def summary(self) -> dict:
        return {
            "term_id": self.term_id,
            "title": self.title,
            "workspace": self.workspace,
            "alive": self.alive,
            "pid": self.pid,
        }

    def snapshot(self, after_seq: int = 0) -> dict:
        # 先把尚未广播的 _pending 刷出，保证 snapshot.seq 与已排队的广播边界一致
        self._flush_now()
        raw, seq = self.buffer.slice_after(after_seq)
        return {
            "term_id": self.term_id,
            "title": self.title,
            "workspace": self.workspace,
            "alive": self.alive,
            "seq": seq,
            "buffer": base64.b64encode(raw).decode("ascii"),
        }

    async def write_input(self, data: bytes) -> None:
        if not self.alive or not data:
            return
        async with self._write_lock:
            await asyncio.to_thread(self._backend.write_sync, data)

    def resize(self, cols: int, rows: int) -> None:
        if self.alive:
            self._backend.resize(cols, rows)

    async def close(self) -> None:
        if self._flush_handle is not None:
            self._flush_handle.cancel()
            self._flush_handle = None
        self._pending.clear()
        await self._backend.terminate()


class TerminalManager:
    def __init__(self) -> None:
        self._terms: dict[str, TerminalInstance] = {}
        self._on_output: Callable[[str, int, str], None] = lambda *_: None
        self._on_exit: Callable[[str, int], None] = lambda *_: None

    def bind_callbacks(
        self,
        on_output: Callable[[str, int, str], None],
        on_exit: Callable[[str, int], None],
    ) -> None:
        self._on_output = on_output
        self._on_exit = on_exit

    def _emit_output(self, term_id: str, seq: int, data: str) -> None:
        self._on_output(term_id, seq, data)

    def _handle_exit(self, term_id: str, code: int) -> None:
        self._terms.pop(term_id, None)
        self._on_exit(term_id, code)

    def list_for_workspace(self, workspace: str) -> list[dict]:
        resolved = _resolve_workspace(workspace)
        return [
            inst.summary()
            for inst in self._terms.values()
            if inst.alive and inst.workspace == resolved
        ]

    def open_terminal(self, workspace: str, cols: int, rows: int) -> dict:
        resolved = _resolve_workspace(workspace)
        term_id = uuid.uuid4().hex[:12]
        inst = TerminalInstance(
            term_id=term_id,
            workspace=resolved,
            cols=_clamp_dim(cols, 80),
            rows=_clamp_dim(rows, 24),
            emit_output=self._emit_output,
            emit_exit=self._handle_exit,
        )
        self._terms[term_id] = inst
        return inst.snapshot(0)

    def attach_terminal(self, term_id: str, after_seq: int = 0) -> dict:
        inst = self._terms.get(term_id)
        if inst is None:
            raise ValueError(f"终端不存在或已关闭: {term_id}")
        return inst.snapshot(max(0, int(after_seq)))

    async def write_input(self, term_id: str, encoded: str) -> bool:
        inst = self._terms.get(term_id)
        if inst is None or not inst.alive:
            return False
        raw = base64.b64decode(encoded, validate=True)
        await inst.write_input(raw)
        return True

    def resize_terminal(self, term_id: str, cols: int, rows: int) -> bool:
        inst = self._terms.get(term_id)
        if inst is None or not inst.alive:
            return False
        inst.resize(_clamp_dim(cols, 80), _clamp_dim(rows, 24))
        return True

    async def close_terminal(self, term_id: str) -> bool:
        inst = self._terms.pop(term_id, None)
        if inst is None:
            return False
        await inst.close()
        return True

    async def shutdown_all(self) -> None:
        items = list(self._terms.values())
        self._terms.clear()
        if items:
            await asyncio.gather(
                *(inst.close() for inst in items), return_exceptions=True
            )


terminal_manager = TerminalManager()


async def _term_list(params: dict) -> dict:
    return {
        "terminals": terminal_manager.list_for_workspace(params.get("workspace", ""))
    }


async def _term_open(params: dict) -> dict:
    return terminal_manager.open_terminal(
        params.get("workspace", ""),
        params.get("cols", 80),
        params.get("rows", 24),
    )


async def _term_attach(params: dict) -> dict:
    return terminal_manager.attach_terminal(
        params["term_id"],
        params.get("after_seq", 0),
    )


async def _term_input(params: dict) -> dict:
    ok = await terminal_manager.write_input(params["term_id"], params.get("data", ""))
    return {"ok": ok}


async def _term_resize(params: dict) -> dict:
    ok = terminal_manager.resize_terminal(
        params["term_id"],
        params.get("cols", 80),
        params.get("rows", 24),
    )
    return {"ok": ok}


async def _term_close(params: dict) -> dict:
    return {"closed": await terminal_manager.close_terminal(params["term_id"])}


HANDLERS = {
    "term_list": _term_list,
    "term_open": _term_open,
    "term_attach": _term_attach,
    "term_input": _term_input,
    "term_resize": _term_resize,
    "term_close": _term_close,
}
