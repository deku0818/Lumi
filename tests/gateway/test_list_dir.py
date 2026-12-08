from __future__ import annotations

from lumi.gateway import session as session_mod


def test_windows_drive_root_parent_is_virtual_root(monkeypatch):
    monkeypatch.setattr(session_mod.os, "name", "nt", raising=False)

    assert session_mod._parent_for_list_dir("C:\\") == session_mod._WINDOWS_ROOTS_PATH
    assert session_mod._parent_for_list_dir("D:/") == session_mod._WINDOWS_ROOTS_PATH
    assert session_mod._parent_for_list_dir("C:\\Users") == "C:\\"
    assert session_mod._parent_for_list_dir("\\\\server\\share\\") is None
    assert (
        session_mod._parent_for_list_dir("\\\\server\\share\\folder")
        == "\\\\server\\share\\"
    )


def test_posix_root_still_has_no_parent(monkeypatch):
    monkeypatch.setattr(session_mod.os, "name", "posix", raising=False)

    assert session_mod._parent_for_list_dir("/") is None


async def test_list_dir_windows_virtual_root(monkeypatch):
    monkeypatch.setattr(session_mod.os, "name", "nt", raising=False)
    monkeypatch.setattr(session_mod, "_windows_drive_roots", lambda: ["C:\\", "D:\\"])

    result = await session_mod._list_dir(
        None, {"path": session_mod._WINDOWS_ROOTS_PATH}
    )

    assert result == {
        "path": "",
        "parent": None,
        "dirs": ["C:\\", "D:\\"],
        "selectable": False,
    }


async def test_project_files_are_scoped_and_use_artifact_metadata(tmp_path):
    from types import SimpleNamespace

    import pytest

    project = tmp_path / "project"
    project.mkdir()
    (project / ".config").mkdir()
    (project / "résumé.xlsx").write_bytes(b"sample")
    (project / "stale-link").symlink_to(project / "résumé.xlsx" / "missing")
    (project / "outside").symlink_to(tmp_path, target_is_directory=True)
    bridge = SimpleNamespace(workspace_dir=str(project), workspace_bound=True)
    session = SimpleNamespace(_bridge=bridge)
    result = await session_mod._list_project_files(session, {})
    assert result["dirs"] == [{"name": ".config", "path": str(project / ".config")}]
    assert [(f["name"], f["kind"], f["size"]) for f in result["files"]] == [
        ("résumé.xlsx", "sheet", 6)
    ]
    with pytest.raises(ValueError, match="outside"):
        await session_mod._list_project_files(
            session, {"path": str(project / "outside")}
        )
    bridge.workspace_bound = False
    with pytest.raises(ValueError, match="No workspace"):
        await session_mod._list_project_files(session, {})
