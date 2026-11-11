"""Agent 清单缓存与项目覆盖行为；共享 digest 算法由技能 detector 测试覆盖。"""

from __future__ import annotations

import tempfile
from pathlib import Path

from lumi.agents.core.preprocessing.agent_detector import AgentChangeDetector


def _create_agent_file(base_dir: Path, name: str, content: str) -> Path:
    """在 base_dir 下创建 <name>.md 文件（带 YAML frontmatter），返回文件路径。"""
    agent_file = base_dir / f"{name}.md"
    agent_file.write_text(
        f"---\nname: {name}\ndescription: {name} description\n---\n{content}",
        encoding="utf-8",
    )
    return agent_file


def test_cache_correctness_after_modification() -> None:
    """新增用户 agent 文件后 peek() 应反映最新列表。"""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        _create_agent_file(tmp_dir, "alpha", "alpha 提示词")

        detector = AgentChangeDetector(explicit_dir=tmp_dir)
        assert "alpha" in {a.name for a in detector.peek()}

        # 新增一个 agent 文件
        _create_agent_file(tmp_dir, "beta", "beta 提示词")
        assert {"alpha", "beta"} <= {a.name for a in detector.peek()}


def test_project_override_refreshes_builtin_agent(tmp_path, isolated_config):
    """项目覆盖新增、删除后，缓存须在项目版本与内置版本间切换。"""
    detector = AgentChangeDetector.get_instance(tmp_path)
    builtin = next(a for a in detector.peek() if a.name == "explore")
    agents_dir = tmp_path / ".lumi" / "agents"
    agents_dir.mkdir(parents=True)
    override = _create_agent_file(agents_dir, "explore", "项目探索指令")
    assert next(a for a in detector.peek() if a.name == "explore").system_prompt == (
        "项目探索指令"
    )
    override.unlink()
    assert next(a for a in detector.peek() if a.name == "explore") == builtin
