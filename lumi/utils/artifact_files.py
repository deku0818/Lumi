import mimetypes
import os

_KIND_BY_EXT: dict[str, str] = {
    ".png": "image",
    ".jpg": "image",
    ".jpeg": "image",
    ".gif": "image",
    ".webp": "image",
    ".bmp": "image",
    ".svg": "image",
    ".pdf": "pdf",
    ".mp4": "video",
    ".mov": "video",
    ".webm": "video",
    ".mkv": "video",
    ".mp3": "audio",
    ".wav": "audio",
    ".m4a": "audio",
    ".flac": "audio",
    ".zip": "archive",
    ".tar": "archive",
    ".gz": "archive",
    ".rar": "archive",
    ".7z": "archive",
    ".doc": "doc",
    ".docx": "doc",
    ".ppt": "doc",
    ".pptx": "doc",
    ".xls": "sheet",
    ".xlsx": "sheet",
    ".csv": "sheet",
}


def categorize(path: str, mime_type: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext in _KIND_BY_EXT:
        return _KIND_BY_EXT[ext]
    if mime_type.startswith("image/"):
        return "image"
    if mime_type.startswith("video/"):
        return "video"
    if mime_type.startswith("audio/"):
        return "audio"
    if mime_type.startswith("text/") or mime_type == "application/json":
        return "text"
    return "file"


def file_metadata(path: str, size: int) -> dict:
    mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
    return {
        "name": os.path.basename(path),
        "path": path,
        "size": size,
        "mime_type": mime,
        "kind": categorize(path, mime),
    }
