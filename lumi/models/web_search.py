"""模型原生内置搜索能力判定、工具定义与服务端搜索结果提取。"""

from __future__ import annotations

from typing import Any

_ANTHROPIC_WEB_SEARCH_TYPE = "web_search_20250305"


def supports_builtin_search(protocol: str, compatibility: str) -> bool:
    """该连接是否原生支持服务端内置搜索工具。"""
    if protocol == "gemini":
        return compatibility == "gemini"
    if protocol == "responses":
        return compatibility in {"standard", "openrouter"}
    if protocol == "anthropic":
        return compatibility == "claude"
    return False


def builtin_search_tool(protocol: str, compatibility: str) -> dict[str, Any] | None:
    """返回传给 ``bind_tools`` 的原生搜索工具定义；不支持则返回 None。"""
    if not supports_builtin_search(protocol, compatibility):
        return None
    if protocol == "gemini":
        return {"google_search": {}}
    if protocol == "responses":
        return {"type": "web_search"}
    if protocol == "anthropic":
        return {"type": _ANTHROPIC_WEB_SEARCH_TYPE, "name": "web_search"}
    return None


def _action_query(action: Any) -> str:
    if not isinstance(action, dict):
        return ""
    if query := action.get("query"):
        return str(query)
    return ", ".join(q for q in (action.get("queries") or []) if isinstance(q, str))


def _collect_sources(
    items: Any, *, url_key: str = "url", item_type: str | None = None
) -> list[dict[str, str]]:
    if not isinstance(items, list):
        return []
    out: list[dict[str, str]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if item_type is not None and item.get("type") != item_type:
            continue
        if url := item.get(url_key):
            out.append({"title": str(item.get("title") or ""), "url": str(url)})
    return out


def _dedupe_sources(sources: list[dict[str, str]]) -> list[dict[str, str]]:
    seen: set[str] = set()
    out: list[dict[str, str]] = []
    for s in sources:
        url = (s.get("url") or "").strip()
        title = (s.get("title") or "").strip()
        if not url or url in seen:
            continue
        seen.add(url)
        out.append({"title": title or url, "url": url})
    return out


def format_search_output(sources: list[dict[str, str]]) -> str:
    """将来源列表格式化为可读文本，供工具输出展示与历史回放共用。"""
    if not sources:
        return ""
    lines = []
    for idx, src in enumerate(sources, 1):
        title = src.get("title") or src.get("url") or ""
        url = src.get("url") or ""
        if title and url and title != url:
            lines.append(f"{idx}. {title}\n   {url}")
        elif url:
            lines.append(f"{idx}. {url}")
    return "\n".join(lines)


def extract_streaming_search_starts(chunk: Any) -> list[dict[str, Any]]:
    """从流式 AIMessageChunk 提取新启动的服务端搜索（Anthropic / OpenAI Responses）。"""
    content = getattr(chunk, "content", None)
    if not isinstance(content, list):
        return []
    starts: list[dict[str, Any]] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        # 仅识别携带真实 id 的起始块；无 id 的增量分片跳过，避免与结束时的真实 id 失配
        call_id = block.get("id")
        if not call_id:
            continue
        btype = block.get("type")
        if btype == "server_tool_use" and block.get("name") == "web_search":
            inp = block.get("input")
            query = inp.get("query", "") if isinstance(inp, dict) else ""
            starts.append({"id": str(call_id), "query": str(query or "")})
        elif btype == "web_search_call":
            starts.append(
                {"id": str(call_id), "query": _action_query(block.get("action"))}
            )
    return starts


def _extract_content_searches(content: list[Any], msg_id: str) -> list[dict[str, Any]]:
    anthropic_results: dict[str, list[dict[str, str]]] = {}
    openai_citations: list[dict[str, str]] = []
    anthropic_citations: list[dict[str, str]] = []

    for block in content:
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype == "web_search_tool_result":
            tid = str(block.get("tool_use_id") or "")
            anthropic_results.setdefault(tid, []).extend(
                _collect_sources(block.get("content"))
            )
        elif btype == "text":
            openai_citations.extend(
                _collect_sources(block.get("annotations"), item_type="url_citation")
            )
            anthropic_citations.extend(_collect_sources(block.get("citations")))

    records: list[dict[str, Any]] = []
    openai_calls: list[dict[str, Any]] = []
    for idx, block in enumerate(content):
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype == "server_tool_use" and block.get("name") == "web_search":
            call_id = str(block.get("id") or f"{msg_id}:ws:{idx}")
            inp = block.get("input")
            query = inp.get("query", "") if isinstance(inp, dict) else ""
            sources = _dedupe_sources(
                anthropic_results.get(call_id) or anthropic_citations
            )
            records.append(
                {"id": call_id, "query": str(query or ""), "sources": sources}
            )
        elif btype == "web_search_call":
            call_id = str(block.get("id") or f"{msg_id}:ws:{idx}")
            action = block.get("action")
            action_sources = (
                _collect_sources(action.get("sources"))
                if isinstance(action, dict)
                else []
            )
            openai_calls.append(
                {
                    "id": call_id,
                    "query": _action_query(action),
                    "sources": _dedupe_sources(action_sources),
                }
            )

    if openai_calls:
        deduped_oa = _dedupe_sources(openai_citations)
        # 仅在末次调用自身无 sources 时挂载消息级 url_citation
        if deduped_oa and not openai_calls[-1]["sources"]:
            openai_calls[-1]["sources"] = deduped_oa
        records.extend(openai_calls)

    return records


def _extract_gemini_search(metadata: Any, msg_id: str) -> dict[str, Any] | None:
    grounding = (
        metadata.get("grounding_metadata") if isinstance(metadata, dict) else None
    )
    if not isinstance(grounding, dict):
        return None
    queries = [
        q.strip()
        for q in (grounding.get("web_search_queries") or [])
        if isinstance(q, str) and q.strip()
    ]
    web_items = [
        chunk.get("web")
        for chunk in (grounding.get("grounding_chunks") or [])
        if isinstance(chunk, dict)
    ]
    sources = _dedupe_sources(_collect_sources(web_items, url_key="uri"))
    if not queries and not sources:
        return None
    return {
        "id": f"{msg_id}:google_search",
        "query": " / ".join(queries),
        "sources": sources,
    }


def extract_web_searches(message: Any) -> list[dict[str, Any]]:
    """从完整 AIMessage 提取标准化的服务端搜索记录列表。

    每条结构：``{"id": str, "query": str, "sources": [{"title": str, "url": str}]}``。
    支持 Google Gemini (`grounding_metadata`)、OpenAI Responses (`web_search_call` +
    `url_citation`) 与 Anthropic (`server_tool_use` + `web_search_tool_result` / `citations`)。
    """
    msg_id = getattr(message, "id", "") or "msg"
    content = getattr(message, "content", None)
    records = (
        _extract_content_searches(content, msg_id) if isinstance(content, list) else []
    )
    if gemini := _extract_gemini_search(
        getattr(message, "response_metadata", None), msg_id
    ):
        records.append(gemini)
    return records
