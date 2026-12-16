"""模型原生内置搜索：能力判定、配置持久化、工具绑定、跨模型过滤与结果提取。"""

from __future__ import annotations

import pytest
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.tools import tool

from lumi.gateway.bridge import providers as bridge_providers
from lumi.gateway.session import _history_items
from lumi.models import provider_store
from lumi.models.chain import tool_call_chain
from lumi.models.reasoning import ORIGIN, prepare_history
from lumi.models.web_search import (
    builtin_search_tool,
    extract_streaming_search_starts,
    extract_web_searches,
    format_search_output,
    supports_builtin_search,
)
from lumi.utils.config import user_store


@pytest.fixture
def store_path(tmp_path, monkeypatch):
    target = tmp_path / "lumi.json"
    monkeypatch.setattr(user_store, "CONFIG_FILE", target)
    return target


@tool
def dummy_tool(x: str) -> str:
    """dummy tool for bind_tools tests"""
    return x


@pytest.mark.parametrize(
    ("protocol", "compatibility", "expected"),
    [
        ("gemini", "gemini", True),
        ("responses", "standard", True),
        ("responses", "openrouter", True),
        ("anthropic", "claude", True),
        ("anthropic", "minimax", False),
        ("anthropic", "compatible", False),
        ("openai", "standard", False),
        ("openai", "deepseek", False),
        ("openai", "openrouter", False),
    ],
)
def test_supports_builtin_search(protocol, compatibility, expected):
    assert supports_builtin_search(protocol, compatibility) is expected
    assert (builtin_search_tool(protocol, compatibility) is not None) is expected


def test_provider_store_web_search_default_on_and_override(store_path):
    gem = provider_store.upsert(
        {
            "name": "Google Gemini",
            "base_url": "https://generativelanguage.googleapis.com",
            "api_key": "k",
            "protocol": "gemini",
            "compatibility": "gemini",
            "preset": "gemini",
            "models": ["gemini-3-pro-preview", "gemini-2.5-flash"],
        }
    )
    assert gem.web_search == {}
    assert provider_store.resolve("gemini-3-pro-preview", gem.id).web_search is True
    assert provider_store.resolve("gemini-2.5-flash", gem.id).web_search is True

    listing = bridge_providers.list_providers()
    assert listing["profiles"][0]["web_search"] == {
        "gemini-3-pro-preview": True,
        "gemini-2.5-flash": True,
    }

    # 关闭单个模型，仅持久化 False
    saved = bridge_providers.save_provider(
        {
            "id": gem.id,
            "name": "Google Gemini",
            "base_url": "https://generativelanguage.googleapis.com",
            "api_key": "k",
            "protocol": "gemini",
            "compatibility": "gemini",
            "preset": "gemini",
            "models": ["gemini-3-pro-preview", "gemini-2.5-flash"],
            "web_search": {
                "gemini-3-pro-preview": True,
                "gemini-2.5-flash": False,
            },
        }
    )
    assert saved["profiles"][0]["web_search"] == {
        "gemini-3-pro-preview": True,
        "gemini-2.5-flash": False,
    }
    assert provider_store.load()[0][0].web_search == {"gemini-2.5-flash": False}
    assert provider_store.resolve("gemini-3-pro-preview", gem.id).web_search is True
    assert provider_store.resolve("gemini-2.5-flash", gem.id).web_search is False

    # 不支持内置搜索的协议：web_search 恒为 False 且不持久化
    oa = provider_store.upsert(
        {
            "name": "DeepSeek",
            "base_url": "https://api.deepseek.com/v1",
            "api_key": "k",
            "protocol": "openai",
            "compatibility": "deepseek",
            "preset": "deepseek",
            "models": ["deepseek-chat"],
            "web_search": {"deepseek-chat": False},
        }
    )
    assert oa.web_search == {}
    assert provider_store.resolve("deepseek-chat", oa.id).web_search is False
    listed_oa = next(
        p for p in bridge_providers.list_providers()["profiles"] if p["id"] == oa.id
    )
    assert listed_oa["web_search"] == {}


def test_tool_call_chain_binds_builtin_search_per_protocol(store_path):
    gem = provider_store.upsert(
        {
            "name": "Gemini",
            "base_url": "https://generativelanguage.googleapis.com",
            "api_key": "fake",
            "protocol": "gemini",
            "compatibility": "gemini",
            "models": ["gemini-3-pro-preview"],
        }
    )
    resp = provider_store.upsert(
        {
            "name": "OpenAI Responses",
            "base_url": "https://api.openai.com/v1",
            "api_key": "fake",
            "protocol": "responses",
            "compatibility": "standard",
            "models": ["gpt-5.2"],
        }
    )
    claude = provider_store.upsert(
        {
            "name": "Anthropic",
            "base_url": "https://api.anthropic.com",
            "api_key": "fake",
            "protocol": "anthropic",
            "compatibility": "claude",
            "models": ["claude-sonnet-4-6"],
        }
    )

    c_gem = tool_call_chain(
        [dummy_tool],
        model_name="gemini-3-pro-preview",
        provider=gem.id,
        use_cache=False,
        builtin_search=True,
    )
    gem_tools = c_gem.last.kwargs["tools"]
    assert any(
        isinstance(t, dict) and t.get("google_search") is not None for t in gem_tools
    )

    c_gem_off = tool_call_chain(
        [dummy_tool],
        model_name="gemini-3-pro-preview",
        provider=gem.id,
        use_cache=False,
        builtin_search=False,
    )
    assert not any(
        isinstance(t, dict) and t.get("google_search") is not None
        for t in c_gem_off.last.kwargs["tools"]
    )

    c_resp = tool_call_chain(
        [dummy_tool],
        model_name="gpt-5.2",
        provider=resp.id,
        use_cache=False,
        builtin_search=True,
    )
    assert any(
        isinstance(t, dict) and t.get("type") == "web_search"
        for t in c_resp.last.kwargs["tools"]
    )

    c_claude = tool_call_chain(
        [dummy_tool],
        model_name="claude-sonnet-4-6",
        provider=claude.id,
        use_cache=False,
        builtin_search=True,
    )
    assert any(
        isinstance(t, dict) and t.get("type") == "web_search_20250305"
        for t in c_claude.last.kwargs["tools"]
    )


def test_prepare_history_strips_foreign_server_search_blocks():
    origin_a = ("p1", "https://api.anthropic.com", "anthropic", "claude-sonnet-4-6")
    origin_b = ("p2", "https://api.openai.com/v1", "openai", "gpt-5.2")
    msg = AIMessage(
        content=[
            {
                "type": "server_tool_use",
                "id": "srv_1",
                "name": "web_search",
                "input": {"query": "lumi"},
            },
            {
                "type": "web_search_tool_result",
                "tool_use_id": "srv_1",
                "content": [],
            },
            {"type": "web_search_call", "id": "ws_1", "status": "completed"},
            {"type": "text", "text": "hello"},
        ],
        response_metadata={ORIGIN: origin_a},
    )

    same = prepare_history([msg], origin_a)
    assert len(same[0].content) == 4

    cross = prepare_history([msg], origin_b)
    assert cross[0].content == [{"type": "text", "text": "hello"}]


def test_extract_web_searches_and_history_items():
    # Gemini
    gem_msg = AIMessage(
        id="ai-gem",
        content="answer",
        response_metadata={
            "grounding_metadata": {
                "web_search_queries": ["gemini grounding", "tool combos"],
                "grounding_chunks": [
                    {
                        "web": {
                            "uri": "https://ai.google.dev/docs",
                            "title": "Google AI",
                        }
                    },
                    {"web": {"uri": "https://ai.google.dev/docs", "title": "Dup"}},
                ],
            }
        },
    )
    gem_res = extract_web_searches(gem_msg)
    assert len(gem_res) == 1
    assert gem_res[0]["query"] == "gemini grounding / tool combos"
    assert gem_res[0]["sources"] == [
        {"title": "Google AI", "url": "https://ai.google.dev/docs"}
    ]

    # OpenAI Responses
    oa_msg = AIMessage(
        id="ai-oa",
        content=[
            {
                "type": "web_search_call",
                "id": "ws_oa_1",
                "status": "completed",
                "action": {"type": "search", "query": "openai web search"},
            },
            {
                "type": "text",
                "text": "result",
                "annotations": [
                    {
                        "type": "url_citation",
                        "url": "https://platform.openai.com/docs",
                        "title": "OpenAI Docs",
                    }
                ],
            },
        ],
    )
    oa_res = extract_web_searches(oa_msg)
    assert oa_res == [
        {
            "id": "ws_oa_1",
            "query": "openai web search",
            "sources": [
                {"title": "OpenAI Docs", "url": "https://platform.openai.com/docs"}
            ],
        }
    ]

    # Anthropic + streaming start
    chunk = AIMessageChunk(
        content=[
            {
                "type": "server_tool_use",
                "id": "srv_a_1",
                "name": "web_search",
                "input": {"query": "claude web search"},
            }
        ]
    )
    assert extract_streaming_search_starts(chunk) == [
        {"id": "srv_a_1", "query": "claude web search"}
    ]
    an_msg = AIMessage(
        id="ai-an",
        content=[
            {
                "type": "server_tool_use",
                "id": "srv_a_1",
                "name": "web_search",
                "input": {"query": "claude web search"},
            },
            {
                "type": "web_search_tool_result",
                "tool_use_id": "srv_a_1",
                "content": [
                    {
                        "type": "web_search_result",
                        "url": "https://docs.anthropic.com/ws",
                        "title": "Anthropic WS",
                    }
                ],
            },
            {"type": "text", "text": "done"},
        ],
    )
    items = _history_items([an_msg])
    assert [it["kind"] for it in items] == ["tool", "assistant"]
    assert items[0]["name"] == "web_search"
    assert items[0]["args"] == {"query": "claude web search"}
    assert items[0]["output"] == format_search_output(
        [{"title": "Anthropic WS", "url": "https://docs.anthropic.com/ws"}]
    )


def test_provider_store_web_search_unsupported_forces_off(store_path):
    gem = provider_store.upsert(
        {
            "name": "Google Gemini",
            "base_url": "https://generativelanguage.googleapis.com",
            "api_key": "k",
            "protocol": "gemini",
            "compatibility": "gemini",
            "models": ["gemini-3-pro-preview", "gemini-2.5-flash"],
            "web_search": {
                "gemini-3-pro-preview": True,
                "gemini-2.5-flash": True,
            },
            "web_search_unsupported": ["gemini-2.5-flash", "missing-model"],
        }
    )
    assert gem.web_search_unsupported == ("gemini-2.5-flash",)
    assert provider_store.resolve("gemini-3-pro-preview", gem.id).web_search is True
    assert provider_store.resolve("gemini-2.5-flash", gem.id).web_search is False

    reloaded = provider_store.load()[0][0]
    assert reloaded.web_search_unsupported == ("gemini-2.5-flash",)
    listing = bridge_providers.list_providers()["profiles"][0]
    assert listing["web_search"] == {
        "gemini-3-pro-preview": True,
        "gemini-2.5-flash": False,
    }
    assert listing["web_search_unsupported"] == ["gemini-2.5-flash"]


async def test_test_provider_probes_web_search_states(monkeypatch):
    from lumi.models import manager as model_manager

    calls: list[str] = []

    class _FakeBound:
        def __init__(self, fail: bool):
            self._fail = fail

        async def ainvoke(self, messages):
            calls.append("bound")
            if self._fail:
                raise RuntimeError("tool combination not supported")
            return AIMessage(content="pong")

    class _FakeLLM:
        def __init__(self, fail_bound: bool = False, fail_plain: bool = False):
            self._fail_bound = fail_bound
            self._fail_plain = fail_plain
            self.bound_tools = None

        def bind_tools(self, tools):
            self.bound_tools = tools
            return _FakeBound(self._fail_bound)

        async def ainvoke(self, messages):
            calls.append("plain")
            if self._fail_plain:
                raise RuntimeError("401 unauthorized")
            return AIMessage(content="pong")

    # 1. 支持内置搜索：一次通过
    fake1 = _FakeLLM(fail_bound=False)
    monkeypatch.setattr(model_manager, "create_llm", lambda **kw: fake1)
    r1 = await bridge_providers.test_provider(
        "https://generativelanguage.googleapis.com",
        "k",
        "gemini-3-pro-preview",
        protocol="gemini",
        compatibility="gemini",
    )
    assert r1["ok"] is True and r1["web_search"] is True
    assert calls == ["bound"]
    assert any(isinstance(t, dict) and "google_search" in t for t in fake1.bound_tools)

    # 2. 不支持内置搜索：降级普通 ping 通过，返回 web_search=False
    calls.clear()
    fake2 = _FakeLLM(fail_bound=True, fail_plain=False)
    monkeypatch.setattr(model_manager, "create_llm", lambda **kw: fake2)
    r2 = await bridge_providers.test_provider(
        "https://proxy.example.com",
        "k",
        "gemini-2.5-flash",
        protocol="gemini",
        compatibility="gemini",
    )
    assert r2["ok"] is True and r2["web_search"] is False
    assert calls == ["bound", "plain"]

    # 3. 连接/认证本身失败：返回 ok=False，不含 web_search
    calls.clear()
    fake3 = _FakeLLM(fail_bound=True, fail_plain=True)
    monkeypatch.setattr(model_manager, "create_llm", lambda **kw: fake3)
    r3 = await bridge_providers.test_provider(
        "https://proxy.example.com",
        "bad-key",
        "gemini-2.5-flash",
        protocol="gemini",
        compatibility="gemini",
    )
    assert r3["ok"] is False and "web_search" not in r3
    assert "401 unauthorized" in r3["error"]

    # 4. probe_web_search=False 或不支持搜索的协议：直接普通 ping
    calls.clear()
    fake4 = _FakeLLM()
    monkeypatch.setattr(model_manager, "create_llm", lambda **kw: fake4)
    r4 = await bridge_providers.test_provider(
        "https://generativelanguage.googleapis.com",
        "k",
        "gemini-3-pro-preview",
        protocol="gemini",
        compatibility="gemini",
        probe_web_search=False,
    )
    assert r4["ok"] is True and "web_search" not in r4
    assert calls == ["plain"]


def test_streaming_search_starts_skip_idless_chunks_and_cleanup_on_error():
    from lumi.gateway.bridge import AgentBridge, EventKind

    # 无 id 的增量分片不伪造 fallback id
    idless = AIMessageChunk(
        content=[{"type": "server_tool_use", "name": "web_search", "input": {}}]
    )
    assert extract_streaming_search_starts(idless) == []

    bridge = AgentBridge()
    start_chunk = AIMessageChunk(
        content=[
            {
                "type": "server_tool_use",
                "id": "srv_err_1",
                "name": "web_search",
                "input": {"query": "test"},
            }
        ]
    )
    start_evts = list(
        bridge._translate_event(
            {
                "event": "on_chat_model_stream",
                "run_id": "run_1",
                "parent_ids": [],
                "data": {"chunk": start_chunk},
            }
        )
    )
    assert [e.kind for e in start_evts] == [EventKind.TOOL_START]
    assert start_evts[0].tool_call_id == "srv_err_1"

    err_evts = list(
        bridge._translate_event(
            {
                "event": "on_chat_model_error",
                "run_id": "run_1",
                "parent_ids": [],
                "data": {"error": RuntimeError("upstream failed")},
            }
        )
    )
    assert len(err_evts) == 1
    assert err_evts[0].kind == EventKind.TOOL_COMPLETE
    assert err_evts[0].tool_call_id == "srv_err_1"
    assert err_evts[0].is_error is True
    assert bridge._active_web_searches == {}
