"""设备码流程的等待登记：二维码有效期内只允许一个等待者，过期 / 取消即回收。

妙记用户授权与扫码接入共用同一套生命周期——发起后把设备码留在后端，desktop 只拿
``auth_id`` 与二维码；``wait`` 把「等用户在飞书里确认」这段挂起的三种结局（超时、
主动取消、连接断开）统一成状态。
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterator, Mapping
from dataclasses import dataclass
from uuid import uuid4

import segno


@dataclass
class Flow[T]:
    data: T
    deadline: float
    expiry: asyncio.TimerHandle
    task: asyncio.Task | None = None


class Flows[T](Mapping[str, Flow[T]]):
    """等待中的流程表。只读映射：条目只经 open / cancel / wait 增删，保证每条都带着
    活的过期定时器、移除时一并撤掉。"""

    def __init__(self) -> None:
        self._items: dict[str, Flow[T]] = {}

    def __getitem__(self, auth_id: str) -> Flow[T]:
        return self._items[auth_id]

    def __iter__(self) -> Iterator[str]:
        return iter(self._items)

    def __len__(self) -> int:
        return len(self._items)

    def open(self, data: T, deadline: float, url: str) -> dict:
        """登记一个等待中的流程，返回下发给 desktop 的发起应答（确认链接 + 二维码）。"""
        loop = asyncio.get_running_loop()
        remaining = deadline - loop.time()
        if remaining <= 0:
            return {"status": "expired"}
        auth_id = uuid4().hex
        self._items[auth_id] = Flow(
            data, deadline, loop.call_later(remaining, self.cancel, auth_id)
        )
        return {
            "status": "waiting",
            "auth_id": auth_id,
            "verification_url": url,
            "qr_code": segno.make(url).png_data_uri(scale=6, border=0),
            "expires_in": remaining,
        }

    def cancel(self, auth_id: str) -> dict:
        """幂等取消；二维码过期 / 关闭表单时回收等待中的任务。"""
        flow = self._items.pop(auth_id, None)
        if flow:
            flow.expiry.cancel()
            if flow.task:
                flow.task.cancel()
        return {"status": "cancelled"}

    async def wait(
        self, auth_id: str, poll: Callable[[T, float], Awaitable[dict]]
    ) -> dict:
        """在剩余有效期内跑 ``poll(data, 剩余秒数)`` 并回收流程。"""
        flow = self._items.get(auth_id)
        if flow is None:
            return {"status": "expired"}
        if flow.task:
            raise ValueError("正在等待此二维码的确认结果")
        flow.task = asyncio.current_task()
        loop = asyncio.get_running_loop()
        try:
            remaining = flow.deadline - loop.time()
            if remaining <= 0:
                return {"status": "expired"}
            return await poll(flow.data, remaining)
        except TimeoutError:
            return {"status": "expired"}
        except asyncio.CancelledError:
            # 主动取消已移除 flow，应答挂起的 finish RPC；连接收尾取消仍正常传播。
            if auth_id in self._items:
                raise
            return {
                "status": "expired" if loop.time() >= flow.deadline else "cancelled"
            }
        finally:
            self._items.pop(auth_id, None)
            flow.expiry.cancel()
