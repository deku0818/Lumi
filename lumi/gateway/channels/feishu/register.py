"""扫码接入：经飞书「应用注册」设备流拿到一个配置完备的机器人应用。

用户在飞书里点一次确认——新建应用或选一个已有应用——飞书即回传 App ID 与
App Secret，并按链接里的 addons 清单补齐权限与事件订阅、自动发布版本。带上
``app_id`` 则锁定该应用，只做补齐（体检「缺权限」的就地修复）。

链接参数沿用飞书官方 Node SDK ``registerApp`` 的约定（addons = JSON → gzip →
URL-safe base64 去填充），协议本身未见于开放平台文档。
"""

from __future__ import annotations

import asyncio
import base64
import gzip
import json
from dataclasses import dataclass
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

from lumi.gateway.channels.config import resolve_ref
from lumi.gateway.channels.feishu.device_flow import Flows
from lumi.gateway.channels.feishu.lark_call import bot_info
from lumi.gateway.channels.feishu.scopes import ALL_SCOPES, MESSAGE_EVENT

_ENDPOINT = "https://accounts.feishu.cn/oauth/v1/app/registration"
_ADDONS = {
    "scopes": {"tenant": list(ALL_SCOPES)},
    "events": {"items": {"tenant": [MESSAGE_EVENT]}},
}
# 飞书要求放慢（slow_down）或端点不可达时，轮询间隔每次加这么多秒
_BACKOFF = 5


class _Unreachable(ValueError):
    """请求没到飞书或应答读不出来——与飞书明确拒绝是两回事，轮询时可以重试。"""


@dataclass(frozen=True)
class _Pending:
    device_code: str
    interval: float


_flows: Flows[_Pending] = Flows()
cancel = _flows.cancel


def _link(url: str, app_id: str) -> str:
    """给飞书返回的确认链接补上接入参数；``app_id`` 非空即锁定为补齐该应用。"""
    packed = gzip.compress(json.dumps(_ADDONS, separators=(",", ":")).encode())
    params = {
        "from": "sdk",
        "tp": "sdk",
        "source": "node-sdk",
        "addons": base64.urlsafe_b64encode(packed).decode().rstrip("="),
    }
    if app_id:
        params["clientID"] = app_id
    parts = urlsplit(url)
    query = urlencode([*parse_qsl(parts.query), *params.items()])
    return urlunsplit(parts._replace(query=query))


async def _post(client: httpx.AsyncClient, **form: str) -> dict:
    """调一次注册端点。等待确认期间飞书以 4xx + JSON 应答，故不按状态码判错。"""
    try:
        data = (await client.post(_ENDPOINT, data=form)).json()
    except (httpx.HTTPError, ValueError):
        raise _Unreachable("连接飞书失败，请检查网络后重试") from None
    if not isinstance(data, dict):
        raise ValueError("飞书返回了无法识别的结果，请重试")
    return data


async def start(app_id: str = "") -> dict:
    """获取设备码与确认链接，本地生成二维码；设备码不下发给 desktop。"""
    loop = asyncio.get_running_loop()
    began = loop.time()
    async with httpx.AsyncClient(timeout=30) as client:
        data = await _post(
            client,
            action="begin",
            archetype="PersonalAgent",
            auth_method="client_secret",
            request_user_info="open_id tenant_brand",
        )
    url = data.get("verification_uri_complete")
    device_code = data.get("device_code")
    expires_in = data.get("expires_in")
    interval = data.get("interval")
    if (
        not url
        or not device_code
        or not isinstance(expires_in, int)
        or not isinstance(interval, int)
    ):
        raise ValueError("飞书未返回有效的接入二维码，请重试")
    return _flows.open(
        _Pending(device_code, interval),
        began + expires_in,
        _link(url, resolve_ref(app_id)),
    )


def _bot_name(app_id: str, app_secret: str) -> str:
    """机器人在飞书里的名称；取不到返回空串。"""
    import lark_oapi as lark

    client = lark.Client.builder().app_id(app_id).app_secret(app_secret).build()
    return bot_info(client).get("app_name") or ""


async def _poll(pending: _Pending, remaining: float) -> dict:
    interval = pending.interval
    async with asyncio.timeout(remaining), httpx.AsyncClient(timeout=30) as client:
        while True:
            try:
                data = await _post(
                    client, action="poll", device_code=pending.device_code
                )
            except _Unreachable:
                # 二维码有效期长达一小时，中途断一下网不该作废用户已经扫过的码
                data = {"error": "slow_down"}
            app_id, app_secret = data.get("client_id"), data.get("client_secret")
            if app_id and app_secret:
                break
            if (data.get("user_info") or {}).get("tenant_brand") == "lark":
                raise ValueError("暂不支持 Lark 国际版租户扫码接入")
            error = data.get("error")
            if error == "access_denied":
                return {"status": "denied"}
            if error == "expired_token":
                return {"status": "expired"}
            if error == "slow_down":
                interval += _BACKOFF
            elif error != "authorization_pending":
                raise ValueError(
                    data.get("error_description") or "飞书接入失败，请重试"
                )
            await asyncio.sleep(interval)
    return {
        "status": "ok",
        "app_id": app_id,
        "app_secret": app_secret,
        "name": await asyncio.to_thread(_bot_name, app_id, app_secret),
    }


async def finish(auth_id: str) -> dict:
    """等用户在飞书里确认，回传应用凭证与名称。"""
    return await _flows.wait(auth_id, _poll)
