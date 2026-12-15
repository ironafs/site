import shutil
import stat
import sys
from pathlib import Path
from zipfile import ZipFile


def unpack(archive, target):
    with ZipFile(archive) as zip_file:
        entries = {}
        for info in zip_file.infolist():
            name = info.orig_filename
            parts = name.removesuffix("/").split("/")
            directory = info.is_dir()
            mode = stat.S_IFMT(info.external_attr >> 16)
            if (
                "\\" in name or ":" in name or "\0" in name
                or any(part in ("", ".", "..") for part in parts)
                or mode not in (0, stat.S_IFDIR if directory else stat.S_IFREG)
                or (info.external_attr & 0x400)  # Windows reparse point
                or tuple(parts) in entries
            ):
                raise ValueError("Unsafe ZIP entry")
            entries[tuple(parts)] = info

        target.mkdir()
        for parts, info in entries.items():
            path = target.joinpath(*parts)
            if info.is_dir():
                path.mkdir(parents=True, exist_ok=True)
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                with zip_file.open(info) as source, path.open("xb") as output:
                    shutil.copyfileobj(source, output)


try:
    unpack(sys.argv[1], Path(sys.argv[2]))
except Exception:
    print("Artifact ZIP could not be safely unpacked", file=sys.stderr)
    sys.exit(1)
