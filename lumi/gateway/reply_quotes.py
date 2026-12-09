"""回复引用的传输结构与模型正文。"""

import re
from xml.sax.saxutils import escape

from pydantic import BaseModel, Field, TypeAdapter, model_validator


class BodyOffsets(BaseModel):
    startOffset: int = Field(ge=0)
    endOffset: int

    @model_validator(mode="after")
    def ordered(self):
        if self.endOffset <= self.startOffset:
            raise ValueError("引用选区不能为空")
        return self


class QuoteSource(BaseModel):
    messageId: str = Field(min_length=1)
    bodyOffsets: BodyOffsets
    domText: str | None = None
    turn: int | None = Field(default=None, gt=0)
    question: str | None = None


class ReplyQuote(BaseModel):
    text: str = Field(min_length=1)
    comment: str = ""
    source: QuoteSource


_quotes = TypeAdapter(list[ReplyQuote])


def parse_quotes(value: object) -> list[dict]:
    return [
        quote.model_dump(exclude_none=True)
        for quote in _quotes.validate_python(value, strict=True)
    ]


def _text(value: str) -> str:
    clean = re.sub(
        r"[^\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]", "\ufffd", value
    )
    return escape(clean, {"\r": "&#13;"})


def quote_prefix(quotes: list[dict]) -> str:
    lines = ["<response-annotations>"]
    for index, quote in enumerate(quotes, 1):
        source = quote["source"]
        origin = f' source-turn="{source["turn"]}"' if source.get("turn") else ""
        lines.append(f'  <quote id="{index}"{origin}>')
        if question := source.get("question"):
            lines.append(f"    <source-question>{_text(question)}</source-question>")
        lines.append(f"    <text>{_text(quote['text'])}</text>")
        if comment := quote.get("comment", "").strip():
            lines.append(f"    <comment>{_text(comment)}</comment>")
        lines.append("  </quote>")
    return "\n".join([*lines, "</response-annotations>", ""])
