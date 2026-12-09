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


async def test_search_project_files_ranks_paths_and_preserves_workspace_alias(tmp_path):
    from types import SimpleNamespace

    import pytest

    root = tmp_path / "project"
    folder = root / ".notes"
    folder.mkdir(parents=True)
    (root / "note").touch()
    (root / "Notes.md").touch()
    (root / "my-note.txt").touch()
    (folder / "draft.xlsx").write_bytes(b"sheet")
    (folder / "loop").symlink_to(root, target_is_directory=True)
    (root / "alias").symlink_to(folder, target_is_directory=True)
    (root / "outside-notes").symlink_to(tmp_path, target_is_directory=True)
    (root / "external-note").symlink_to(tmp_path / "secret")
    (tmp_path / "secret").touch()
    workspace = tmp_path / "workspace"
    workspace.symlink_to(root, target_is_directory=True)
    bridge = SimpleNamespace(workspace_bound=True, workspace_dir=str(workspace))
    session = SimpleNamespace(_bridge=bridge)
    result = await session_mod._search_project_files(session, {"query": "NOTE"})
    assert [file["relative_path"] for file in result["files"]] == [
        "note",
        "Notes.md",
        "my-note.txt",
        ".notes/draft.xlsx",
    ]
    assert result["next_cursor"] is None
    sheet = result["files"][-1]
    assert (sheet["path"], sheet["kind"], sheet["size"]) == (
        str(workspace / ".notes/draft.xlsx"),
        "sheet",
        5,
    )
    alias = await session_mod._search_project_files(session, {"query": "alias/draft"})
    assert alias["files"][0]["path"] == str(workspace / "alias/draft.xlsx")
    bridge.workspace_bound = False
    with pytest.raises(ValueError, match="No workspace"):
        await session_mod._search_project_files(session, {"query": "notes"})


async def test_search_project_files_limits_after_ranking(tmp_path):
    from types import SimpleNamespace

    for index in range(102):
        (tmp_path / f"test-{index}.py").touch()
    (tmp_path / "test").touch()
    session = SimpleNamespace(
        _bridge=SimpleNamespace(workspace_bound=True, workspace_dir=str(tmp_path)),
    )
    result = await session_mod._search_project_files(session, {"query": "test"})
    assert result["next_cursor"]
    assert len(result["files"]) == 100
    assert result["files"][0]["name"] == "test"

    more = await session_mod._search_project_files(
        session, {"query": "test", "after": result["next_cursor"]}
    )
    assert more["next_cursor"] is None
    paths = {file["path"] for file in result["files"] + more["files"]}
    assert len(paths) == 103


async def test_project_index_shared_cold_scan_and_refresh(tmp_path, monkeypatch):
    import asyncio
    import threading
    from types import SimpleNamespace

    from lumi.gateway import project_files

    directory = tmp_path / "docs"
    directory.mkdir()
    (directory / "old.md").touch()
    bridge = SimpleNamespace(workspace_bound=True, workspace_dir=str(tmp_path))
    first, second = SimpleNamespace(_bridge=bridge), SimpleNamespace(_bridge=bridge)
    scan = project_files.FileIndex.scan
    scans = []
    release = threading.Event()
    entered = threading.Event()

    def delayed(workspace):
        scans.append(workspace)
        entered.set()
        assert release.wait(5)
        return scan(workspace)

    monkeypatch.setattr(project_files.FileIndex, "scan", staticmethod(delayed))
    warmup = asyncio.create_task(session_mod._project_file_index_version(first, {}))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        lookup = asyncio.create_task(
            session_mod._search_project_files(second, {"query": "md"})
        )
        await asyncio.sleep(0)
        warmup.cancel()
    finally:
        release.set()
    await asyncio.gather(warmup, return_exceptions=True)
    assert (await lookup)["files"][0]["relative_path"] == "docs/old.md"
    version = await session_mod._project_file_index_version(first, {})
    for query in ("ol", "old", ".md"):
        assert (await session_mod._search_project_files(first, {"query": query}))[
            "files"
        ]
    assert scans == [tmp_path]

    (directory / "old.md").rename(directory / "renamed.md")
    (directory / "new.md").touch()
    monkeypatch.setattr(project_files, "CHANGE_CHECK_INTERVAL", 0)
    assert await session_mod._project_file_index_version(second, {}) != version
    result = await session_mod._search_project_files(first, {"query": "md"})
    assert {f["name"] for f in result["files"]} == {"renamed.md", "new.md"}
    (directory / "new.md").unlink()
    await session_mod._project_file_index_version(second, {})
    result = await session_mod._search_project_files(first, {"query": "new.md"})
    assert not result["files"]


def test_path_index_version_survives_atomic_save(tmp_path):
    from lumi.gateway.project_files import FileIndex

    note = tmp_path / "note.md"
    note.write_text("draft")
    index = FileIndex.scan(tmp_path)
    replacement = tmp_path / ".save"
    replacement.write_text("new contents")
    replacement.replace(note)
    refreshed = index.refresh(tmp_path)
    assert refreshed.version == index.version
    assert refreshed.search(tmp_path, "note", "")["files"][0]["size"] == len(
        "new contents"
    )
    assert refreshed.refresh(tmp_path) is refreshed
