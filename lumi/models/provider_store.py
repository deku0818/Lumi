"""模型供应商配置（profile）持久化 — 用户自定义的 base_url / api_key / 多个 model。

一个 profile = 一套连接（name、base_url、api_key）+ 该连接下的一组模型 models
+ 按模型的思考档位 effort（model → level，只存非 auto）。
新配置显式保存 protocol / compatibility；旧配置留空时沿用名称判定。
active 指向「某 profile 下的某个 model」。存储为 ~/.lumi/lumi.json 的 "providers" 分区（含密钥，整体 chmod 600）：

    {"active": {"provider": "<id>", "model": "<model>"},
     "classifier": {"provider": "<id>", "model": "<model>"},   # auto 审批分类器模型，可缺省
     "titler": {"provider": "<id>", "model": "<model>"},       # 会话标题生成模型，可缺省
     "profiles": [{"id","name","base_url","api_key",
                   "models":["m1","m2"], "effort":{"m1":"high"}}, ...]}

classifier / titler 是独立于对话 active 的「用途指针」（auto 审批裁决 / 会话标题生成），
缺省/失效时回退会话 active 模型；经 get_pointers / resolve_pointer / set_pointer 读写。

无 textual 依赖，可在 headless 服务（lumi serve）中直接使用。
"""

from __future__ import annotations

import uuid
from dataclasses import asdict, dataclass, field, replace

from lumi.models import catalog
from lumi.models.connection import (
    OPENAI_FAMILY,
    effective_connection,
    validate_connection,
)
from lumi.models.manager import allowed_levels, get_default_model_name
from lumi.models.web_search import supports_builtin_search
from lumi.utils.config import user_store

# active 选中项：provider id + 该 provider 下的某个 model
Active = dict  # {"provider": str, "model": str}
_EMPTY_ACTIVE: Active = {"provider": "", "model": ""}

# 用途指针：独立于对话 active 的按用途模型选择（存储键 = 指针名）
_POINTER_KINDS = ("classifier", "titler")


@dataclass(frozen=True)
class ProviderProfile:
    id: str
    name: str
    base_url: str
    api_key: str
    models: tuple[str, ...]
    protocol: str = "openai"
    compatibility: str = "standard"
    preset: str = "custom"
    protocols: dict[str, str] = field(default_factory=dict)
    """按模型的协议覆盖（仅限 OpenAI 同族 openai ↔ responses，只存与默认不同的项）。"""
    effort: dict[str, str] = field(default_factory=dict)
    """按模型的思考档位（model → level），只存非 auto。"""
    context: dict[str, int] = field(default_factory=dict)
    """按模型的上下文窗口覆盖（model → tokens），只存用户显式配置的。"""
    max_tokens: dict[str, int] = field(default_factory=dict)
    """按模型的单次输出上限覆盖（model → tokens），只存用户显式配置的。"""
    catalog: dict[str, str] = field(default_factory=dict)
    """按模型的目录条目覆盖（model → models.dev 条目 id），只存用户显式指定的。

    代理别名（``plan-glm-5.2``）在目录里没有同名条目，自动匹配靠字符相似度猜，
    猜错则上下文窗口 / 输出上限 / 思考档位一起取自别的模型。存在这里、随模型
    增删一并清理，但生效是全局的（见 ``catalog.set_aliases`` 的按名不按连接）。"""
    web_search: dict[str, bool] = field(default_factory=dict)
    """按模型的原生内置搜索开关（仅在支持内置搜索的连接下生效，默认开启，仅存显式关闭 False）。"""
    web_search_unsupported: tuple[str, ...] = ()
    """测试实测确认不支持内置搜索的模型名（强制关闭，改连接或重测通过后清除）。"""

    def connection_for(self, model: str) -> tuple[str, str]:
        return effective_connection(
            self.protocol, self.compatibility, self.protocols.get(model, "")
        )


def _coerce_profile(x: dict) -> ProviderProfile | None:
    """把一条当前格式记录转成 ProviderProfile。"""
    if not isinstance(x, dict) or "id" not in x or "name" not in x:
        return None
    validate_connection(x.get("protocol", ""), x.get("compatibility", ""))
    raw_models = x.get("models")
    models = tuple(
        m.strip() for m in (raw_models or []) if isinstance(m, str) and m.strip()
    )
    protocol = x.get("protocol", "")
    compatibility = x.get("compatibility", "")
    protocols = _coerce_protocols(x.get("protocols"), models, protocol)
    return ProviderProfile(
        id=x["id"],
        name=x.get("name", ""),
        base_url=x.get("base_url", ""),
        api_key=x.get("api_key", ""),
        models=models,
        protocol=protocol,
        compatibility=compatibility,
        preset=x.get("preset", "custom"),
        protocols=protocols,
        effort=_coerce_str_map(x.get("effort"), models),
        context=_coerce_limits(x.get("context"), models),
        max_tokens=_coerce_limits(x.get("max_tokens"), models),
        catalog=_coerce_str_map(x.get("catalog"), models),
        web_search=_coerce_web_search(
            x.get("web_search"), models, protocol, compatibility, protocols
        ),
        web_search_unsupported=_coerce_web_search_unsupported(
            x.get("web_search_unsupported"), models, protocol, compatibility, protocols
        ),
    )


def _coerce_protocols(
    raw: object, models: tuple[str, ...], protocol: str
) -> dict[str, str]:
    """按模型的协议覆盖表：仅在 OpenAI 同族下保留与默认协议不同的合法覆写。"""
    if protocol not in OPENAI_FAMILY or not isinstance(raw, dict):
        return {}
    return {
        m: v
        for m, v in raw.items()
        if m in models and isinstance(v, str) and v in OPENAI_FAMILY and v != protocol
    }


def _coerce_str_map(raw: object, models: tuple[str, ...]) -> dict[str, str]:
    """按模型的字符串覆盖表（思考档位 / 目录条目 id）：只留仍存在的模型 + 非空串。

    空串视同没配（档位回落 auto、目录回落自动匹配），使界面上的「恢复自动」= 提交空值。
    """
    if not isinstance(raw, dict):
        return {}
    return {
        m: v.strip()
        for m, v in raw.items()
        if m in models and isinstance(v, str) and v.strip()
    }


def _model_supports_search(
    model: str, protocol: str, compatibility: str, protocols: dict[str, str] | None
) -> bool:
    return supports_builtin_search(
        *effective_connection(protocol, compatibility, (protocols or {}).get(model, ""))
    )


def _coerce_web_search(
    raw: object,
    models: tuple[str, ...],
    protocol: str,
    compatibility: str,
    protocols: dict[str, str] | None = None,
) -> dict[str, bool]:
    """按模型的内置搜索覆写表：仅对该模型生效连接支持内置搜索时保留显式关闭的 False。"""
    if not isinstance(raw, dict):
        return {}
    return {
        m: False
        for m, v in raw.items()
        if m in models
        and v is False
        and _model_supports_search(m, protocol, compatibility, protocols)
    }


def _coerce_web_search_unsupported(
    raw: object,
    models: tuple[str, ...],
    protocol: str,
    compatibility: str,
    protocols: dict[str, str] | None = None,
) -> tuple[str, ...]:
    """实测不支持内置搜索的模型列表：仅对该模型生效连接支持内置搜索时保留，去重保序。"""
    if not isinstance(raw, (list, tuple)):
        return ()
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        if (
            isinstance(item, str)
            and item in models
            and item not in seen
            and _model_supports_search(item, protocol, compatibility, protocols)
        ):
            seen.add(item)
            out.append(item)
    return tuple(out)


def _coerce_limits(raw: object, models: tuple[str, ...]) -> dict[str, int]:
    """限制覆盖表（model → tokens）：只留仍存在的模型 + 正整数，其余丢弃。

    0 / 负数 / 非数字一律视同没配（回落 catalog 探测值），使「清空输入框」= 恢复自动。
    """
    if not isinstance(raw, dict):
        return {}
    out: dict[str, int] = {}
    for m, v in raw.items():
        if m not in models or isinstance(v, bool):
            continue
        try:
            n = int(v)
        except (TypeError, ValueError):
            continue
        if n > 0:
            out[m] = n
    return out


def _kept_pointer(profiles: list[ProviderProfile], pointer: object) -> dict:
    """规范化 (provider, model) 指针：指向真实存在的 profile+model 才保留，否则空 dict。"""
    ptr = pointer if isinstance(pointer, dict) else {}
    pid, model = ptr.get("provider", ""), ptr.get("model", "")
    prof = next((p for p in profiles if p.id == pid), None)
    return {"provider": pid, "model": model} if prof and model in prof.models else {}


def _normalize_active(profiles: list[ProviderProfile], active: dict) -> Active:
    """保证 active 指向真实存在的 (provider, model)；无效时回退到首个可用模型。"""
    kept = _kept_pointer(profiles, active)
    if kept:
        return kept
    for p in profiles:  # 回退：第一个有模型的 profile 的第一个模型
        if p.models:
            return {"provider": p.id, "model": p.models[0]}
    return dict(_EMPTY_ACTIVE)


def _publish_aliases(profiles: list[ProviderProfile]) -> None:
    """把各 profile 的目录覆盖拍平发布给 catalog（全量替换，内容不变则 no-op）。"""
    catalog.set_aliases({m: cid for p in profiles for m, cid in p.catalog.items()})


def _read_data() -> dict:
    """读取 lumi.json 的 "providers" 分区一次；缺失/损坏返回空 dict。"""
    return user_store.read_section("providers", {})


def _parse(data: dict) -> tuple[list[ProviderProfile], Active, dict[str, dict]]:
    """从一次读盘的 data 解出 (profiles, 规范化 active, 规范化用途指针表)。

    顺带把各 profile 的目录覆盖拍平发布给 catalog——所有读盘都过这里，是让
    ``catalog.lookup`` 看见用户映射的唯一必经之路（它只拿得到模型名，没有 profile）。
    """
    profiles = [p for p in map(_coerce_profile, data.get("profiles", [])) if p]
    _publish_aliases(profiles)
    raw_active = data.get("active", {})
    pointers = {k: _kept_pointer(profiles, data.get(k)) for k in _POINTER_KINDS}
    return profiles, _normalize_active(profiles, raw_active), pointers


def _load_all() -> tuple[list[ProviderProfile], Active, dict[str, dict]]:
    """一次读盘解出 (profiles, active, pointers)——mutator 用它避免为指针再读一次。"""
    return _parse(_read_data())


def load() -> tuple[list[ProviderProfile], Active]:
    """读取全部 profile 与规范化后的 active；缺失/损坏返回 ([], 空 active)。"""
    profiles, active, _ = _load_all()
    return profiles, active


def _save(
    profiles: list[ProviderProfile], active: dict, pointers: dict[str, dict]
) -> None:
    # pointers 由调用方传入（写操作前已随 _load_all 一并读出，无需 _save 再读盘）；
    # 按当前 profiles 规范化，profile/model 被删时自动清失效指针。
    payload = {
        "active": _normalize_active(profiles, active),
        "profiles": [
            {
                **asdict(p),
                "models": list(p.models),
                "web_search_unsupported": list(p.web_search_unsupported),
            }
            for p in profiles
        ],
    }
    for kind, ptr in pointers.items():
        norm = _kept_pointer(profiles, ptr)
        if norm:
            payload[kind] = norm
    user_store.write_section("providers", payload)
    _publish_aliases(profiles)  # 写后立即生效，不等下一次读盘


def set_effort(provider_id: str, model: str, level: str) -> str | None:
    """设置某 (provider, model) 的思考档位并持久化；非法时返回 None。

    合法档位 = model_catalog.allowed_levels(model)；auto 永远合法
    且即删除记录（恢复"未设置=不传参数"，只存非 auto）。
    """
    profiles, active, pointers = _load_all()
    prof = next((p for p in profiles if p.id == provider_id), None)
    if prof is None or model not in prof.models:
        return None
    proto, _ = prof.connection_for(model)
    if level != "auto" and level not in allowed_levels(model, proto):
        return None
    effort = {m: lv for m, lv in prof.effort.items() if m != model}
    if level != "auto":
        effort[model] = level
    # 原位替换：同名模型按 profile 顺序反查，挪位会换掉解析结果
    out = [replace(p, effort=effort) if p.id == provider_id else p for p in profiles]
    _save(out, active, pointers)
    return level


@dataclass(frozen=True)
class ResolvedModel:
    """模型 + 连接 + 思考档位 + 限制的解析结果；base_url / api_key 为空表示用 env / SDK 默认。"""

    model: str
    base_url: str
    api_key: str
    effort: str = "auto"
    context_window: int = 0
    """生效上下文窗口：用户覆盖 > catalog 探测；0 = 两者都没有，调用方自行兜底。"""
    max_tokens: int = 0
    """生效单次输出上限：用户覆盖 > catalog 探测；0 = 两者都没有，调用方自行兜底。"""
    provider: str = ""
    """解析落在的 profile id；空 = 无连接覆盖（未匹配到任何 profile）。
    调用方回填 context.provider 时用它，后续 resolve 得以精确定位同一 profile。"""

    protocol: str = ""
    compatibility: str = ""
    web_search: bool = False

    def conn_kwargs(self) -> dict:
        """非空的 base_url / api_key 连接参数，直接 ** 进 create_llm / chain 工厂。"""
        return {
            k: v
            for k, v in (
                ("base_url", self.base_url),
                ("api_key", self.api_key),
                ("protocol", self.protocol),
                ("compatibility", self.compatibility),
                ("provider", self.provider),
            )
            if v
        }


def resolve(model_name: str | None = None, provider: str = "") -> ResolvedModel:
    """解析模型 + 连接 + 档位的单一事实源（一次读盘）。

    model_name 为 None → 用 active (profile, model)，无 active 回退 env 默认模型；
    指定 model_name → provider 非空时精确取该 profile（(连接, 模型) 才是完整身份，
    同名模型存在于多个 profile 时按名反查会张冠李戴——连接/档位/限额取错家）；
    provider 为空或已失效（profile 被删 / 模型被移出）时退回按名反查
    （active 优先），查不到则无连接覆盖。
    """
    profiles, active = load()
    if model_name is None:
        prof = next((p for p in profiles if p.id == active["provider"]), None)
        if prof and active["model"]:
            model = active["model"]
            return _resolved(model, prof, prof.effort.get(model, "auto"))
        return _resolved(get_default_model_name(), None)

    if provider:
        prof = next((p for p in profiles if p.id == provider), None)
        if prof and model_name in prof.models:
            return _resolved(model_name, prof, prof.effort.get(model_name, "auto"))
    for p in sorted(profiles, key=lambda p: p.id != active["provider"]):
        if model_name in p.models:
            return _resolved(model_name, p, p.effort.get(model_name, "auto"))
    return _resolved(model_name, None)


def limits(prof: ProviderProfile | None, model: str) -> tuple[int, int]:
    """(上下文窗口, 输出上限) 的取值链：用户覆盖 > catalog 探测 > 0（未知）。

    兜底常量刻意不在这里兑现：0 必须原样透出，「未探测到」与「探测到恰好等于
    兜底值」是两件事——``session`` 靠 0 触发渠道别名回查、前端靠 0 隐藏上下文环、
    设置页靠 0 显示「未探测到 · 兜底 N」。消费侧各自 ``or`` 上自己那个常量。

    收 profile 而非模型名：``resolve()`` 按名反查时恒偏向 active profile，
    同名模型存在于多个 profile 时会张冠李戴——wire 层按 profile 列限制，必须走这里。
    """
    from lumi.models.catalog import context_window, max_output_tokens

    ctx = (prof.context.get(model) if prof else 0) or context_window(model)
    out = (prof.max_tokens.get(model) if prof else 0) or max_output_tokens(model)
    return ctx, out


def _resolved(
    model: str, prof: ProviderProfile | None, effort: str = "auto"
) -> ResolvedModel:
    """按 profile（可为 None = 无连接覆盖）组装 ResolvedModel，限制一并解析。

    存在的意义是位置参数只写一处：``ResolvedModel`` 往后再加字段时，五个解析
    出口不必各自跟着调整顺序。
    """
    proto, compat = prof.connection_for(model) if prof else ("", "")
    return ResolvedModel(
        model,
        prof.base_url if prof else "",
        prof.api_key if prof else "",
        effort,
        *limits(prof, model),
        provider=prof.id if prof else "",
        protocol=proto,
        compatibility=compat,
        web_search=(
            supports_builtin_search(proto, compat)
            and model not in prof.web_search_unsupported
            and prof.web_search.get(model, True)
            if prof
            else False
        ),
    )


def resolve_vision() -> ResolvedModel | None:
    """解析视觉辅助模型 + 连接（来自 config.json 的 vision 配置）；未配 model → None。

    base_url / api_key 留空则反查 providers 分区里含该模型的 profile 连接（resolve）；
    仍查不到则连接为空（create_llm 用 env / SDK 默认）。档位恒 auto。
    """
    from lumi.utils.config import get_config

    cfg = get_config().config.vision
    if not cfg.model:
        return None
    if cfg.base_url or cfg.api_key:
        # 连接来自 config.vision 而非 profile，故不走 _resolved
        return ResolvedModel(
            cfg.model, cfg.base_url, cfg.api_key, "auto", *limits(None, cfg.model)
        )
    return replace(resolve(cfg.model), effort="auto")


def get_pointers() -> dict[str, dict]:
    """一次读盘返回全部用途指针表 {kind: {provider, model}}；未配/失效为空 dict。"""
    _, _, pointers = _load_all()
    return pointers


def resolve_pointer(
    kind: str, model_name: str | None = None, provider: str = ""
) -> ResolvedModel:
    """解析某用途指针的模型 + 连接（按 provider id 精确取 base_url/api_key）。

    未配置或指针失效 → 回退给定的会话模型（调用方不在会话里则为新会话默认）。
    """
    profiles, _, pointers = _load_all()
    ptr = pointers[kind]
    if not ptr:
        return resolve(model_name, provider)
    # ptr 已由 _parse 对同一 profiles 规范化，provider 必存在
    prof = next(p for p in profiles if p.id == ptr["provider"])
    return _resolved(ptr["model"], prof)


def set_pointer(kind: str, provider_id: str, model: str) -> dict:
    """设置/清除某用途指针并持久化，返回规范化后的指针（清除时为空 dict）。

    provider_id 与 model 均空 → 清除（跟随会话模型）；指向不存在的 (provider, model)
    → 同样视为清除（规范化丢弃，回退会话模型）。其余指针原样保留。
    """
    profiles, active, pointers = _load_all()
    ptr = {"provider": provider_id, "model": model} if provider_id and model else {}
    _save(profiles, active, {**pointers, kind: ptr})
    return _kept_pointer(profiles, ptr)


def upsert(profile: dict) -> ProviderProfile:
    """新增或按 id 更新一个 profile（models 为列表，去空去重保序）。

    思考档位不经此通道（set_effort 专用）：保留旧记录中仍存在的模型的档位。
    上下文窗口 / 输出上限 / 目录条目的覆盖相反——编辑供应商的表单就是它们的唯一
    入口，故以传入值为准（表单里清空 = 该模型恢复跟随 catalog 自动匹配）。
    """
    profiles, active, pointers = _load_all()
    pid = profile.get("id") or uuid.uuid4().hex[:8]
    seen: set[str] = set()
    models = tuple(
        m
        for m in (s.strip() for s in profile.get("models", []) if isinstance(s, str))
        if m and not (m in seen or seen.add(m))
    )
    old = next((p for p in profiles if p.id == pid), None)
    effort = {m: lv for m, lv in old.effort.items() if m in models} if old else {}
    protocol = profile.get("protocol", old.protocol if old else "openai")
    compatibility = profile.get(
        "compatibility", old.compatibility if old else "standard"
    )
    validate_connection(protocol, compatibility)
    protocols = _coerce_protocols(profile.get("protocols"), models, protocol)
    saved = ProviderProfile(
        id=pid,
        name=profile.get("name", ""),
        base_url=profile.get("base_url", ""),
        api_key=profile.get("api_key", ""),
        models=models,
        protocol=protocol,
        compatibility=compatibility,
        preset=profile.get("preset", old.preset if old else "custom"),
        protocols=protocols,
        effort=effort,
        context=_coerce_limits(profile.get("context"), models),
        max_tokens=_coerce_limits(profile.get("max_tokens"), models),
        catalog=_coerce_str_map(profile.get("catalog"), models),
        web_search=_coerce_web_search(
            profile.get("web_search"), models, protocol, compatibility, protocols
        ),
        web_search_unsupported=_coerce_web_search_unsupported(
            profile.get("web_search_unsupported"),
            models,
            protocol,
            compatibility,
            protocols,
        ),
    )
    # 编辑原位替换（同 set_effort 的理由），新增追加末尾
    out = [saved if p.id == pid else p for p in profiles]
    if old is None:
        out.append(saved)
    _save(out, active, pointers)  # active 由 _save 规范化（首条/失效自动归位）
    return saved


def delete(pid: str) -> None:
    profiles, active, pointers = _load_all()
    _save([p for p in profiles if p.id != pid], active, pointers)


def set_active(provider_id: str, model: str) -> Active | None:
    """切换 active 到 (provider, model)；provider 或 model 不存在返回 None。"""
    profiles, _, pointers = _load_all()
    prof = next((p for p in profiles if p.id == provider_id), None)
    if prof is None or model not in prof.models:
        return None
    active = {"provider": provider_id, "model": model}
    _save(profiles, active, pointers)
    return active
