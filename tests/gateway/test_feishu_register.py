"""扫码接入生命周期：不调用飞书，注册端点与机器人名称查询均为替身。"""

from __future__ import annotations

import asyncio
import base64
import gzip
import json
from urllib.parse import parse_qs, urlsplit

import pytest

from lumi.gateway import channel_rpc
from lumi.gateway.channels.feishu import register
from lumi.gateway.channels.feishu.scopes import ALL_SCOPES, MESSAGE_EVENT

BEGIN = {
    "device_code": "secret-device-code",
    "verification_uri_complete": "https://open.feishu.cn/page/launcher?user_code=AB-CD",
    "expires_in": 600,
    "interval": 0,
}
GRANTED = {"client_id": "cli_new", "client_secret": "s3cret"}


@pytest.fixture
def feishu(monkeypatch):
    """注册端点替身：begin 固定应答，poll 依次吐出 ``polls`` 里的应答。"""
    polls: list[dict] = []
    calls: list[dict] = []

    async def post(client, **form):
        calls.append(form)
        if form["action"] == "begin":
            return BEGIN
        answer = polls.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(register, "_post", post)
    monkeypatch.setattr(register, "_BACKOFF", 0)
    monkeypatch.setattr(register, "_bot_name", lambda app_id, secret: "研发助手")
    yield polls, calls
    for auth_id in tuple(register._flows):
        register.cancel(auth_id)


def _query(url: str) -> dict[str, str]:
    return {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}


def _addons(url: str) -> dict:
    packed = _query(url)["addons"]
    return json.loads(gzip.decompress(base64.urlsafe_b64decode(packed + "==")))


async def test_rpc_returns_credentials_and_keeps_device_code_on_backend(feishu):
    polls, calls = feishu
    polls += [{"error": "authorization_pending"}, GRANTED]

    started = await channel_rpc.HANDLERS["start_feishu_register"]({})
    assert started["status"] == "waiting"
    assert started["qr_code"].startswith("data:image/png;base64,")
    assert "secret-device-code" not in json.dumps(started)
    query = _query(started["verification_url"])
    assert query["user_code"] == "AB-CD" and "clientID" not in query

    result = await channel_rpc.HANDLERS["finish_feishu_register"](
        {"auth_id": started["auth_id"]}
    )
    assert result == {
        "status": "ok",
        "app_id": "cli_new",
        "app_secret": "s3cret",
        "name": "研发助手",
    }
    assert [c["action"] for c in calls] == ["begin", "poll", "poll"]
    assert not register._flows


async def test_link_carries_every_scope_the_diagnosis_checks(feishu):
    started = await register.start()
    addons = _addons(started["verification_url"])
    assert addons["scopes"]["tenant"] == list(ALL_SCOPES)
    assert addons["events"]["items"]["tenant"] == [MESSAGE_EVENT]


async def test_app_id_locks_the_link_to_that_app(feishu, monkeypatch):
    monkeypatch.setenv("FEISHU_APP_ID", "cli_from_env")
    started = await register.start("${FEISHU_APP_ID}")
    assert _query(started["verification_url"])["clientID"] == "cli_from_env"


@pytest.mark.parametrize(
    ("answer", "status"),
    [({"error": "access_denied"}, "denied"), ({"error": "expired_token"}, "expired")],
)
async def test_user_refusal_and_feishu_side_expiry_are_statuses(feishu, answer, status):
    polls, _ = feishu
    polls.append(answer)
    started = await register.start()
    assert await register.finish(started["auth_id"]) == {"status": status}
    assert not register._flows


async def test_network_blip_while_waiting_does_not_void_the_scanned_code(feishu):
    polls, _ = feishu
    polls += [register._Unreachable("断网"), {"error": "slow_down"}, GRANTED]
    started = await register.start()
    assert (await register.finish(started["auth_id"]))["app_id"] == "cli_new"


async def test_unknown_poll_error_surfaces_feishu_description(feishu):
    polls, _ = feishu
    polls.append({"error": "invalid_request", "error_description": "archetype 不支持"})
    started = await register.start()
    with pytest.raises(ValueError, match="archetype 不支持"):
        await register.finish(started["auth_id"])
    assert not register._flows


@pytest.mark.parametrize("answer", [{"error": "authorization_pending"}, GRANTED])
async def test_lark_tenant_is_rejected(feishu, answer):
    polls, _ = feishu
    polls.append({**answer, "user_info": {"tenant_brand": "lark"}})
    started = await register.start()
    with pytest.raises(ValueError, match="Lark"):
        await register.finish(started["auth_id"])


async def test_qr_expiry_is_disarmed_before_optional_name_lookup(feishu, monkeypatch):
    polls, _ = feishu
    polls.append(GRANTED)
    started = await register.start()
    auth_id = started["auth_id"]
    expiry = register._flows[auth_id].expiry

    def unavailable_name(app_id, app_secret):
        assert expiry.cancelled()
        return ""

    monkeypatch.setattr(register, "_bot_name", unavailable_name)
    assert await register.finish(auth_id) == {
        "status": "ok",
        "app_id": GRANTED["client_id"],
        "app_secret": GRANTED["client_secret"],
        "name": "",
    }


async def test_cancel_answers_the_pending_finish(feishu, monkeypatch):
    started = await register.start()
    entered = asyncio.Event()

    async def waiting(client, **form):
        entered.set()
        await asyncio.Future()

    monkeypatch.setattr(register, "_post", waiting)
    pending = asyncio.create_task(register.finish(started["auth_id"]))
    await entered.wait()
    assert await channel_rpc.HANDLERS["cancel_feishu_register"](
        {"auth_id": started["auth_id"]}
    ) == {"status": "cancelled"}
    assert await pending == {"status": "cancelled"}


async def test_malformed_begin_answer_opens_no_flow(feishu, monkeypatch):
    async def post(client, **form):
        return {"error": "server_error"}

    monkeypatch.setattr(register, "_post", post)
    with pytest.raises(ValueError):
        await register.start()
    assert not register._flows
