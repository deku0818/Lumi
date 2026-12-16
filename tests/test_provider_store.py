"""provider_store 持久化单元测试（隔离到 tmp 目录，不碰真实 ~/.lumi）。"""

from __future__ import annotations

import json
import stat

import pytest
from conftest import catalog_entry

from lumi.models import catalog, provider_store
from lumi.utils.config import user_store


@pytest.fixture
def store_path(tmp_path, monkeypatch):
    """把 lumi.json 指向 tmp 目录（provider 数据落在 "providers" 分区）。"""
    target = tmp_path / "lumi.json"
    monkeypatch.setattr(user_store, "CONFIG_FILE", target)
    return target


def _p(name="A", base="u", key="k", models=("m1",)):
    return {"name": name, "base_url": base, "api_key": key, "models": list(models)}


def test_explicit_connection_roundtrip_and_partial_update(store_path):
    saved = provider_store.upsert(
        {
            **_p(models=("claude-alias",)),
            "protocol": "openai",
            "compatibility": "qwen",
            "preset": "qwen",
        }
    )
    resolved = provider_store.resolve("claude-alias", saved.id)
    assert resolved.protocol == "openai"
    assert resolved.compatibility == "qwen"
    assert resolved.conn_kwargs()["protocol"] == "openai"
    updated = provider_store.upsert({**_p(models=("claude-alias",)), "id": saved.id})
    assert (updated.protocol, updated.compatibility, updated.preset) == (
        "openai",
        "qwen",
        "qwen",
    )
    reloaded = provider_store.load()[0][0]
    assert reloaded == updated
    with pytest.raises(ValueError, match="接口类型"):
        provider_store.upsert({**_p(), "protocol": "gemini", "compatibility": "qwen"})


@pytest.fixture
def pinned_catalog(monkeypatch):
    """钉住目录探测值：断言限制取值链的测试不能依赖本机 ~/.lumi/cache 是否存在。

    catalog 缓存在 home 下，store_path 只重定向了 lumi.json——不钉住的话，换台机器
    （CI / 全新环境 / docker）目录查不到，探测值全 0，测试静默失去意义或直接红。
    """
    entry = catalog_entry(
        context_length=1_000_000, max_output=64_000, model_id="claude-opus-4-6"
    )
    monkeypatch.setattr(
        catalog, "lookup", lambda name: entry if name == "claude-opus-4-6" else None
    )


def test_load_missing_returns_empty(store_path, monkeypatch, pinned_catalog):
    monkeypatch.setenv("LLM_MODEL_NAME", "env-model")
    assert provider_store.load() == ([], {"provider": "", "model": ""})
    # 无任何 profile 时 resolve 回退 env 默认模型、无连接覆盖
    assert provider_store.resolve() == provider_store.ResolvedModel("env-model", "", "")


def test_upsert_first_model_becomes_active(store_path, pinned_catalog):
    saved = provider_store.upsert(_p("我的代理", models=("claude-opus-4-6", "gpt-4o")))
    profiles, active = provider_store.load()
    assert active == {"provider": saved.id, "model": "claude-opus-4-6"}
    assert len(profiles) == 1 and profiles[0].models == ("claude-opus-4-6", "gpt-4o")
    r = provider_store.resolve()
    assert (r.model, r.base_url, r.api_key, r.effort) == (
        "claude-opus-4-6",
        "u",
        "k",
        "auto",
    )
    # 限制随解析一并带出；无用户覆盖时恒等于目录探测值（不写死数字，免受目录更新影响）
    assert (r.context_window, r.max_tokens) == (
        catalog.context_window("claude-opus-4-6"),
        catalog.max_output_tokens("claude-opus-4-6"),
    )


def test_resolve_limits_prefer_user_override(store_path, pinned_catalog):
    """按模型配的覆盖值压过目录探测值——这是「模型换了名字/目录不准」时的唯一出路。"""
    saved = provider_store.upsert(_p("代理", models=("claude-opus-4-6",)))
    probe = provider_store.resolve("claude-opus-4-6")
    assert (probe.context_window, probe.max_tokens) == (1_000_000, 64_000)  # 目录探测值

    provider_store.upsert(
        {
            "id": saved.id,
            "name": "代理",
            "base_url": "u",
            "api_key": "k",
            "models": ["claude-opus-4-6"],
            "context": {"claude-opus-4-6": 262144},
            "max_tokens": {"claude-opus-4-6": 4096},
        }
    )
    r = provider_store.resolve("claude-opus-4-6")
    assert (r.context_window, r.max_tokens) == (262144, 4096)


def test_resolve_named_model_prefers_active_profile(store_path):
    a = provider_store.upsert(_p("A", base="ua", key="ka", models=("m1",)))
    b = provider_store.upsert(_p("B", base="ub", key="kb", models=("m1", "m2")))
    provider_store.set_active(a.id, "m1")
    # 同名模型存在于多个 profile：active 优先
    assert provider_store.resolve("m1") == provider_store.ResolvedModel(
        "m1", "ua", "ka", protocol="openai", compatibility="standard", provider=a.id
    )
    # 不在 active profile 的模型：兜底反查其他 profile
    assert provider_store.resolve("m2") == provider_store.ResolvedModel(
        "m2", "ub", "kb", protocol="openai", compatibility="standard", provider=b.id
    )
    assert b.id != a.id


def test_resolve_with_provider_pins_profile(store_path):
    """(连接, 模型) 是完整身份：带 provider 时精确取该 profile 的连接与限额覆盖，
    不再被 active 上的同名模型张冠李戴；provider 失效则回退按名反查。"""
    a = provider_store.upsert(_p("A", base="ua", key="ka", models=("m1",)))
    b = provider_store.upsert(
        {
            "name": "B",
            "base_url": "ub",
            "api_key": "kb",
            "models": ["m1"],
            "context": {"m1": 32768},
        }
    )
    provider_store.set_active(a.id, "m1")
    # 老路径（无 provider）：按名反查偏向 active，B 上的覆盖静默丢失——正是要修的 bug
    assert provider_store.resolve("m1").context_window == 0
    # 带 provider：连接、覆盖、归属全部来自 B
    r = provider_store.resolve("m1", b.id)
    assert (r.base_url, r.context_window, r.provider) == ("ub", 32768, b.id)
    # provider 失效（profile 已删）→ 回退按名反查（active 优先），不炸
    assert provider_store.resolve("m1", "ghost").base_url == "ua"


def test_resolve_unknown_model_has_no_connection(store_path):
    provider_store.upsert(_p(models=("m1",)))
    assert provider_store.resolve("other") == provider_store.ResolvedModel(
        "other", "", ""
    )


def test_upsert_dedupes_and_strips_models(store_path):
    s = provider_store.upsert(_p(models=("m1", " m1 ", "m2", "")))
    assert s.models == ("m1", "m2")


def test_set_active_to_another_model_same_provider(store_path):
    s = provider_store.upsert(_p(models=("m1", "m2")))
    assert provider_store.set_active(s.id, "m2") == {"provider": s.id, "model": "m2"}
    assert provider_store.load()[1] == {"provider": s.id, "model": "m2"}


def test_set_active_rejects_unknown_model_or_provider(store_path):
    s = provider_store.upsert(_p(models=("m1",)))
    assert provider_store.set_active(s.id, "nope") is None
    assert provider_store.set_active("badid", "m1") is None


def test_editing_active_provider_removing_model_renormalizes(store_path):
    s = provider_store.upsert(_p(models=("m1", "m2")))
    provider_store.set_active(s.id, "m2")
    # 编辑该 provider，去掉 m2 → active 失效，应回退到剩余 m1
    provider_store.upsert({"id": s.id, **_p(models=("m1",))})
    assert provider_store.load()[1] == {"provider": s.id, "model": "m1"}


def test_delete_active_provider_reassigns(store_path):
    a = provider_store.upsert(_p("A", models=("m1",)))
    b = provider_store.upsert(_p("B", models=("n1",)))
    provider_store.set_active(b.id, "n1")
    provider_store.delete(b.id)
    profiles, active = provider_store.load()
    assert [p.id for p in profiles] == [a.id]
    assert active == {"provider": a.id, "model": "m1"}


def test_effort_per_model_set_and_resolve(store_path, monkeypatch):
    # 隔离 models.dev 能力：m1 支持 low/high，m2 仅 auto
    monkeypatch.setattr(
        provider_store,
        "allowed_levels",
        lambda m, protocol="": ("auto", "low", "high") if m == "m1" else ("auto",),
    )
    s = provider_store.upsert(_p(models=("m1", "m2")))
    assert provider_store.set_effort(s.id, "m1", "high") == "high"
    assert provider_store.resolve("m1").effort == "high"
    assert provider_store.resolve("m2").effort == "auto"
    # 非法档位 / 不存在的 model / provider → None
    assert provider_store.set_effort(s.id, "m1", "nope") is None
    assert provider_store.set_effort(s.id, "m2", "high") is None
    assert provider_store.set_effort("badid", "m1", "low") is None
    # auto 即删除记录
    assert provider_store.set_effort(s.id, "m1", "auto") == "auto"
    assert provider_store.load()[0][0].effort == {}


def test_effort_survives_profile_edit(store_path, monkeypatch):
    monkeypatch.setattr(
        provider_store, "allowed_levels", lambda m, protocol="": ("auto", "max")
    )
    s = provider_store.upsert(_p(models=("m1", "m2")))
    provider_store.set_effort(s.id, "m1", "max")
    # 编辑 profile（不带 effort 字段）→ 档位记忆保留；删掉的模型记录被清理
    provider_store.upsert({"id": s.id, **_p(models=("m1",))})
    prof = provider_store.load()[0][0]
    assert prof.effort == {"m1": "max"}


_KINDS = ("classifier", "titler")


@pytest.mark.parametrize("kind", _KINDS)
def test_pointer_unset_falls_back_to_session_model(store_path, kind):
    """未配指针：get 为空，resolve_pointer 回退会话 active 模型。"""
    s = provider_store.upsert(_p(base="ua", key="ka", models=("m1",)))
    assert provider_store.get_pointers()[kind] == {}
    # 回退 = resolve()（会话模型 + 其连接）
    assert provider_store.resolve_pointer(kind) == provider_store.ResolvedModel(
        "m1", "ua", "ka", protocol="openai", compatibility="standard", provider=s.id
    )
    assert s.models == ("m1",)


def test_unset_classifier_follows_given_session_model(store_path):
    """分类器未单独配置时跟随「本会话」模型，而不是新会话默认（/model 切过的会话）。"""
    provider_store.upsert(_p("A", base="ua", key="ka", models=("m1",)))
    b = provider_store.upsert(_p("B", base="ub", key="kb", models=("m2",)))
    assert provider_store.resolve_pointer(
        "classifier", "m2", b.id
    ) == provider_store.ResolvedModel(
        "m2", "ub", "kb", protocol="openai", compatibility="standard", provider=b.id
    )


@pytest.mark.parametrize("kind", _KINDS)
def test_pointer_set_resolves_exact_connection(store_path, kind):
    """指针指向另一 profile：按 provider id 精确取该 profile 的连接。"""
    provider_store.upsert(_p("A", base="ua", key="ka", models=("m1",)))
    b = provider_store.upsert(_p("B", base="ub", key="kb", models=("haiku",)))
    assert provider_store.set_pointer(kind, b.id, "haiku") == {
        "provider": b.id,
        "model": "haiku",
    }
    assert provider_store.get_pointers()[kind] == {"provider": b.id, "model": "haiku"}
    # active 仍是 A 的 m1，但指针解析到 B 的连接
    assert provider_store.resolve_pointer(kind) == provider_store.ResolvedModel(
        "haiku", "ub", "kb", protocol="openai", compatibility="standard", provider=b.id
    )


@pytest.mark.parametrize("kind", _KINDS)
def test_pointer_clear_and_invalid_pointer(store_path, kind):
    s = provider_store.upsert(_p(models=("m1",)))
    provider_store.set_pointer(kind, s.id, "m1")
    # 空参数 → 清除
    assert provider_store.set_pointer(kind, "", "") == {}
    assert provider_store.get_pointers()[kind] == {}
    # 指向不存在的 model → 规范化丢弃（视为未配，回退会话模型）
    assert provider_store.set_pointer(kind, s.id, "nope") == {}
    assert provider_store.get_pointers()[kind] == {}


def test_pointer_survives_unrelated_writes(store_path, monkeypatch):
    """set_effort / set_active / 另一指针的写操作不丢失既有指针。"""
    monkeypatch.setattr(
        provider_store, "allowed_levels", lambda m, protocol="": ("auto", "high")
    )
    s = provider_store.upsert(_p(models=("m1", "m2")))
    provider_store.set_pointer("classifier", s.id, "m2")
    provider_store.set_pointer("titler", s.id, "m1")
    provider_store.set_effort(s.id, "m1", "high")
    provider_store.set_active(s.id, "m1")
    assert provider_store.get_pointers()["classifier"] == {
        "provider": s.id,
        "model": "m2",
    }
    assert provider_store.get_pointers()["titler"] == {"provider": s.id, "model": "m1"}


@pytest.mark.parametrize("kind", _KINDS)
def test_pointer_auto_cleared_when_target_deleted(store_path, kind):
    a = provider_store.upsert(_p("A", models=("m1",)))
    b = provider_store.upsert(_p("B", models=("haiku",)))
    provider_store.set_pointer(kind, b.id, "haiku")
    # 删除指针所在 profile → 指针自动失效清空
    provider_store.delete(b.id)
    assert provider_store.get_pointers()[kind] == {}
    assert a.id != b.id


def test_catalog_override_round_trips_and_publishes(store_path):
    """目录条目覆盖：存进 profile → 读盘即发布给 catalog → lookup 按名就能看见。

    发布是必须的：思考档位那条链（allowed_levels / effort_params /
    rejects_forced_tool_choice）全程只有模型名、拿不到 profile，覆盖值只能经
    catalog 的全局别名表送达。
    """
    saved = provider_store.upsert(
        {**_p(models=("plan-glm-5.2",)), "catalog": {"plan-glm-5.2": "glm-5.2"}}
    )
    assert saved.catalog == {"plan-glm-5.2": "glm-5.2"}
    assert catalog._aliases == {"plan-glm-5.2": "glm-5.2"}

    # 清空后重新读盘（模拟新进程）也能拿到
    catalog.set_aliases({})
    provider_store.load()
    assert catalog._aliases == {"plan-glm-5.2": "glm-5.2"}

    # 模型被移出 profile → 覆盖一并清理，不留孤儿别名
    provider_store.upsert({"id": saved.id, **_p(models=("other",))})
    assert catalog._aliases == {}


def test_catalog_override_empty_means_auto(store_path):
    """空串视同没配（界面「恢复自动匹配」提交的就是空串）。"""
    saved = provider_store.upsert(
        {**_p(models=("m1",)), "catalog": {"m1": "  ", "ghost": "glm-5.2"}}
    )
    assert saved.catalog == {}  # 空值丢弃，不存在的模型也丢弃
    assert catalog._aliases == {}


def test_file_is_chmod_600_and_plaintext(store_path):
    provider_store.upsert(_p(key="sk-secret", models=("m1",)))
    assert stat.S_IMODE(store_path.stat().st_mode) == 0o600
    providers = json.loads(store_path.read_text(encoding="utf-8"))["providers"]
    assert providers["profiles"][0]["api_key"] == "sk-secret"
    assert providers["profiles"][0]["models"] == ["m1"]


def test_edits_keep_profile_order(store_path):
    """改档位 / 编辑保存不改变 profile 顺序：同名模型按顺序反查，挪到末尾会换掉解析结果。"""
    a, b, c = (provider_store.upsert(_p(n, models=("m",))) for n in "ABC")
    ids = lambda: [p.id for p in provider_store._load_all()[0]]  # noqa: E731
    provider_store.set_effort(b.id, "m", "auto")
    assert ids() == [a.id, b.id, c.id]
    provider_store.upsert({**_p("B2", models=("m",)), "id": b.id})
    assert ids() == [a.id, b.id, c.id]


def test_per_model_protocol_override_within_openai_family(store_path):
    saved = provider_store.upsert(
        {
            "name": "OpenAI",
            "base_url": "https://api.openai.com/v1",
            "api_key": "sk-oa",
            "protocol": "responses",
            "compatibility": "standard",
            "models": ["gpt-5.4", "gpt-4o"],
            "protocols": {
                "gpt-5.4": "responses",  # 与默认相同，不落盘
                "gpt-4o": "openai",
                "missing": "openai",  # 不在 models 里，丢弃
            },
        }
    )
    assert saved.protocols == {"gpt-4o": "openai"}

    r_resp = provider_store.resolve("gpt-5.4", saved.id)
    assert (r_resp.protocol, r_resp.compatibility, r_resp.web_search) == (
        "responses",
        "standard",
        True,
    )

    r_chat = provider_store.resolve("gpt-4o", saved.id)
    assert (r_chat.protocol, r_chat.compatibility, r_chat.web_search) == (
        "openai",
        "standard",
        False,
    )


def test_per_model_protocol_override_compatibility_and_family_guards(store_path):
    # OpenRouter 下 openai 覆盖为 responses 保留 openrouter 兼容规则并解锁内置搜索
    or_prof = provider_store.upsert(
        {
            "name": "OpenRouter",
            "base_url": "https://openrouter.ai/api/v1",
            "api_key": "sk-or",
            "protocol": "openai",
            "compatibility": "openrouter",
            "models": ["claude", "gpt-5.4"],
            "protocols": {"gpt-5.4": "responses"},
            "web_search": {"claude": False, "gpt-5.4": False},
        }
    )
    assert or_prof.protocols == {"gpt-5.4": "responses"}
    assert or_prof.web_search == {"gpt-5.4": False}
    r_or = provider_store.resolve("gpt-5.4", or_prof.id)
    assert (r_or.protocol, r_or.compatibility, r_or.web_search) == (
        "responses",
        "openrouter",
        False,
    )

    # 非 responses 方言（deepseek）下模型覆写为 responses 自动落回 standard
    ds_prof = provider_store.upsert(
        {
            "name": "Relay",
            "base_url": "https://relay.example.com/v1",
            "api_key": "sk-r",
            "protocol": "openai",
            "compatibility": "deepseek",
            "models": ["deepseek-v4", "gpt-5.4"],
            "protocols": {"gpt-5.4": "responses"},
        }
    )
    r_relay = provider_store.resolve("gpt-5.4", ds_prof.id)
    assert (r_relay.protocol, r_relay.compatibility, r_relay.web_search) == (
        "responses",
        "standard",
        True,
    )

    # 非 OpenAI 族连接忽略所有单模型协议覆写
    anth_prof = provider_store.upsert(
        {
            "name": "Anthropic",
            "base_url": "https://api.anthropic.com",
            "api_key": "sk-a",
            "protocol": "anthropic",
            "compatibility": "claude",
            "models": ["claude-sonnet-4-6"],
            "protocols": {"claude-sonnet-4-6": "responses"},
        }
    )
    assert anth_prof.protocols == {}
    r_anth = provider_store.resolve("claude-sonnet-4-6", anth_prof.id)
    assert (r_anth.protocol, r_anth.compatibility) == ("anthropic", "claude")
