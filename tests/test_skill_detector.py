# Feature: dynamic-skill-loading, Property 1: Digest 确定性与敏感性
"""SkillChangeDetector 属性测试

验证 _compute_digest() 的确定性（相同输入 → 相同 digest）
和敏感性（不同输入 → 不同 digest）。
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

from hypothesis import given, settings
from hypothesis import strategies as st

from lumi.agents.core.preprocessing.skill_detector import SkillChangeDetector

# --- 策略定义 ---

# 技能名称策略：生成合法的目录名
skill_name_st = st.from_regex(r"[a-z][a-z0-9_]{1,15}", fullmatch=True)

# 文件大小策略：通过控制 prompt 内容长度间接控制文件大小
prompt_content_st = st.text(
    alphabet=st.characters(categories=("L", "N", "Z")),
    min_size=1,
    max_size=200,
)

# 单个技能元数据策略
skill_entry_st = st.tuples(skill_name_st, prompt_content_st)

# 技能列表策略：至少 1 个技能，名称唯一
skill_list_st = (
    st.lists(skill_entry_st, min_size=1, max_size=8)
    .map(lambda entries: list({name: content for name, content in entries}.items()))
    .filter(lambda entries: len(entries) >= 1)
)


def _create_skill_file(base_dir: Path, name: str, content: str) -> Path:
    """在 base_dir 下创建 skill_name/SKILL.md 文件，返回文件路径。"""
    skill_dir = base_dir / name
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_file = skill_dir / "SKILL.md"
    skill_file.write_text(
        f"---\nname: {name}\ndescription: {name} description\n---\n{content}",
        encoding="utf-8",
    )
    return skill_file


# --- 属性测试 ---


# **Validates: Requirements 1.1, 1.4**
@settings(max_examples=100)
@given(skills=skill_list_st)
def test_digest_determinism(skills: list[tuple[str, str]]) -> None:
    """相同目录状态下，_compute_digest() 应产生相同的 digest。"""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        for name, content in skills:
            _create_skill_file(tmp_dir, name, content)

        detector = SkillChangeDetector(explicit_dir=tmp_dir)
        digest_a = detector._compute_digest()
        digest_b = detector._compute_digest()

        assert digest_a == digest_b, (
            f"相同目录状态下 digest 不一致: {digest_a!r} != {digest_b!r}"
        )
        # digest 非空（目录有文件时）
        assert digest_a != "", "目录包含 SKILL.md 时 digest 不应为空"


# **Validates: Requirements 1.1, 1.4**
@settings(max_examples=100)
@given(skills=skill_list_st)
def test_digest_sensitivity_on_size_change(skills: list[tuple[str, str]]) -> None:
    """修改任一 SKILL.md 的文件大小后，digest 应发生变化。"""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        paths: list[Path] = []
        for name, content in skills:
            p = _create_skill_file(tmp_dir, name, content)
            paths.append(p)

        detector = SkillChangeDetector(explicit_dir=tmp_dir)
        digest_before = detector._compute_digest()

        # 修改第一个文件的内容（改变 size）
        target = paths[0]
        original = target.read_text(encoding="utf-8")
        target.write_text(original + "\nextra content to change size", encoding="utf-8")

        digest_after = detector._compute_digest()

        assert digest_before != digest_after, "修改文件大小后 digest 应发生变化"


# **Validates: Requirements 1.1, 1.4**
@settings(max_examples=100)
@given(skills=skill_list_st)
def test_digest_sensitivity_on_mtime_change(skills: list[tuple[str, str]]) -> None:
    """修改任一 SKILL.md 的 mtime 后，digest 应发生变化。"""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        paths: list[Path] = []
        for name, content in skills:
            p = _create_skill_file(tmp_dir, name, content)
            paths.append(p)

        detector = SkillChangeDetector(explicit_dir=tmp_dir)
        digest_before = detector._compute_digest()

        # 修改第一个文件的 mtime（向过去偏移 10 秒）
        target = paths[0]
        stat = target.stat()
        new_mtime = stat.st_mtime - 10
        os.utime(target, (stat.st_atime, new_mtime))

        digest_after = detector._compute_digest()

        assert digest_before != digest_after, "修改文件 mtime 后 digest 应发生变化"
