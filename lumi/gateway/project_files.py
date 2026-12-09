import asyncio
import heapq
import os
import stat
import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, replace
from pathlib import Path
from weakref import WeakValueDictionary

from lumi.utils.artifact_files import file_metadata


def _entries(root: Path, directory: str) -> Iterator[tuple[os.DirEntry, str]]:
    with os.scandir(directory) as entries:
        for entry in entries:
            target = entry.path
            if entry.is_symlink() or entry.is_junction():
                try:
                    resolved = Path(target).resolve(strict=True)
                except (OSError, RuntimeError):
                    continue
                if not resolved.is_relative_to(root):
                    continue
                target = str(resolved)
            yield entry, target


def list_entries(root: Path, path: str) -> dict:
    root = root.resolve(strict=True)
    directory = (root / path).resolve(strict=True)
    if not directory.is_relative_to(root):
        raise ValueError("Directory is outside the session workspace")
    dirs, files = [], []
    for entry, _ in _entries(root, str(directory)):
        try:
            if entry.is_dir():
                dirs.append({"name": entry.name, "path": entry.path})
            elif entry.is_file():
                files.append(file_metadata(entry.path, entry.stat().st_size))
        except OSError:
            continue
    return {
        "path": str(directory),
        "dirs": sorted(dirs, key=lambda d: d["name"].casefold()),
        "files": sorted(files, key=lambda f: f["name"].casefold()),
    }


@dataclass(frozen=True)
class FileIndex:
    root: Path
    paths: dict[str, str]
    directories: dict[str, os.stat_result]
    version: str

    @classmethod
    def scan(cls, workspace: Path) -> "FileIndex":
        root = workspace.resolve(strict=True)
        paths = {}
        directories = {}
        pending = [(str(root), "", (os.path.normcase(str(root)),))]
        while pending:
            directory, prefix, ancestors = pending.pop()
            try:
                directories[directory] = os.stat(directory)
                for entry, target in _entries(root, directory):
                    relative = prefix + entry.name
                    try:
                        if entry.is_dir():
                            identity = os.path.normcase(target)
                            if identity not in ancestors:
                                pending.append(
                                    (target, relative + "/", (*ancestors, identity))
                                )
                        elif entry.is_file():
                            paths[relative] = relative.lower()
                    except OSError:
                        continue
            except OSError:
                if directory == str(root):
                    raise
        return cls(root, paths, directories, uuid.uuid4().hex)

    def refresh(self, workspace: Path) -> "FileIndex":
        if workspace.resolve(strict=True) == self.root:
            try:
                for directory, previous in self.directories.items():
                    current = os.stat(directory)
                    if (
                        current.st_mtime_ns != previous.st_mtime_ns
                        or current.st_mode != previous.st_mode
                        or not os.path.samestat(previous, current)
                    ):
                        break
                else:
                    return self
            except OSError:
                pass
        updated = self.scan(workspace)
        if updated.root == self.root and updated.paths == self.paths:
            return replace(self, directories=updated.directories)
        return updated

    def search(self, workspace: Path, query: str, after: str) -> dict:
        needle = query.replace(os.sep, "/").lower()
        limit = 100

        def order(path: str, relative: str):
            name = path.rsplit("/", 1)[-1]
            return (
                name != needle,
                not name.startswith(needle),
                needle not in name,
                path,
                relative,
            )

        cursor = order(after.lower(), after) if after else None
        matches = (
            order(path, relative)
            for relative, path in self.paths.items()
            if needle in path
        )
        best = heapq.nsmallest(
            limit + 1, (key for key in matches if cursor is None or key > cursor)
        )
        files = []
        for *_, relative in best[:limit]:
            path = workspace / relative
            try:
                target = path.resolve(strict=True)
                if not target.is_relative_to(self.root):
                    continue
                info = target.stat()
                if stat.S_ISREG(info.st_mode):
                    files.append(
                        {
                            **file_metadata(str(path), info.st_size),
                            "relative_path": relative,
                        }
                    )
            except (OSError, RuntimeError):
                continue
        return {
            "files": files,
            "next_cursor": best[limit - 1][-1] if len(best) > limit else None,
        }


CHANGE_CHECK_INTERVAL = 4.0


class ProjectFileIndex:
    def __init__(self, workspace: Path) -> None:
        self.workspace = workspace
        self._snapshot: FileIndex | None = None
        self._building: asyncio.Task[FileIndex] | None = None
        self._checked = 0.0

    async def _update(self) -> FileIndex:
        try:
            scan = self._snapshot.refresh if self._snapshot else FileIndex.scan
            self._snapshot = await asyncio.to_thread(scan, self.workspace)
            self._checked = time.monotonic()
            return self._snapshot
        finally:
            self._building = None

    async def snapshot(self, *, check_changes: bool = False) -> FileIndex:
        if self._snapshot and time.monotonic() - self._checked < CHANGE_CHECK_INTERVAL:
            return self._snapshot
        if self._building is None:
            self._building = asyncio.create_task(self._update())
            # A warm search can return before its background refresh finishes.
            self._building.add_done_callback(
                lambda task: None if task.cancelled() else task.exception()
            )
        if self._snapshot and not check_changes:
            return self._snapshot
        return await asyncio.shield(self._building)


_indexes: WeakValueDictionary[Path, ProjectFileIndex] = WeakValueDictionary()


def index_for(workspace: Path) -> ProjectFileIndex:
    index = _indexes.get(workspace)
    if index is None:
        index = _indexes[workspace] = ProjectFileIndex(workspace)
    return index
