"""供应商显式接口配置。"""

OPENAI_FAMILY = frozenset({"openai", "responses"})

COMPATIBILITY = {
    "openai": {
        "standard",
        "qwen",
        "deepseek",
        "kimi",
        "glm",
        "mimo",
        "minimax",
        "openrouter",
        "local",
    },
    "responses": {"standard", "openrouter"},
    "anthropic": {"claude", "minimax", "compatible"},
    "gemini": {"gemini"},
}

_DEFAULT_COMPATIBILITY = {
    "openai": "standard",
    "responses": "standard",
    "anthropic": "compatible",
    "gemini": "gemini",
}


def validate_connection(protocol: str, compatibility: str) -> None:
    if protocol not in COMPATIBILITY or compatibility not in COMPATIBILITY[protocol]:
        raise ValueError("接口类型与兼容规则不匹配")


def resolve_compatibility(protocol: str, compatibility: str) -> str:
    valid = COMPATIBILITY.get(protocol, ())
    if compatibility in valid:
        return compatibility
    return _DEFAULT_COMPATIBILITY.get(protocol, "")


def effective_connection(
    protocol: str, compatibility: str, model_protocol: str = ""
) -> tuple[str, str]:
    if (
        protocol in OPENAI_FAMILY
        and model_protocol in OPENAI_FAMILY
        and model_protocol != protocol
    ):
        return model_protocol, resolve_compatibility(model_protocol, compatibility)
    return protocol, compatibility
