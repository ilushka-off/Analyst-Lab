"""Restore public source permissions after a restrictive checkout umask.

Only Git-index regular files and their containing directories are changed. This
host operator tool never writes file contents, follows symlinks, or visits private
installation data. Generated frontend/dist needs a separate permission review.
"""
from __future__ import annotations

import json
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
PRIVATE = {".git", ".local", ".aws", ".ssh"}


def require(value, message):
    if not value:
        raise RuntimeError(message)


def git_index(root):
    # Do not let caller overrides select another index, repository or worktree.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env["LC_ALL"] = "C"
    def git(*args):
        result = subprocess.run(["git", "-C", str(root), *args], env=env,
                                capture_output=True, timeout=30)
        require(result.returncode == 0, "Cannot read this checkout's Git index")
        return result.stdout
    require(Path(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n"))).resolve() == root,
            "Run the repair at the Git checkout root")
    raw = git("ls-files", "--stage", "-z")
    require(raw and len(raw) <= 16 * 1024**2 and raw.endswith(b"\0"), "Unexpected Git index inventory")
    rows = []
    for entry in raw[:-1].split(b"\0"):
        metadata, separator, name = entry.partition(b"\t")
        fields = metadata.split()
        require(separator and len(fields) == 3 and fields[2] == b"0", "Resolve the Git index before permission repair")
        relative = PurePosixPath(os.fsdecode(name))
        require(not relative.is_absolute() and relative.parts and str(relative) == os.fsdecode(name)
                and not any(part in {".", ".."} for part in relative.parts), "Unsafe indexed path")
        require(fields[0] in {b"100644", b"100755", b"120000", b"160000"}, "Unsupported Git index mode")
        rows.append((fields[0], relative.parts))
    require(len(rows) <= 100000, "Git index inventory exceeds the repair limit")
    return rows


def open_path(root_fd, parts, *, directory=False):
    """Walk directory descriptors so neither ancestors nor the target are followed."""
    current = os.dup(root_fd)
    try:
        for number, part in enumerate(parts):
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            if directory or number < len(parts) - 1:
                flags |= os.O_DIRECTORY
            following = os.open(part, flags, dir_fd=current)
            os.close(current)
            current = following
        return current
    except BaseException:
        os.close(current)
        raise


def checked_info(root_fd, parts, *, directory=False):
    try:
        descriptor = open_path(root_fd, parts, directory=directory)
    except OSError as error:
        raise RuntimeError("Missing or unsafe indexed path or parent: " + "/".join(parts)) from error
    try:
        info = os.fstat(descriptor)
        require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode),
                "Indexed source must be a regular file with directory parents")
        require(info.st_uid == os.geteuid(), "Source permissions must be repaired by the checkout owner")
        require(directory or info.st_nlink == 1, "Hardlinked source refused; no permission repair applied")
        return info
    finally:
        os.close(descriptor)


def normalize(root=ROOT):
    root = Path(root)
    require(not root.is_symlink(), "Checkout root cannot be a symlink")
    root = root.resolve(strict=True)
    rows = git_index(root)
    directories, files = {}, []
    skipped = {"private": 0, "symlinks": 0, "gitlinks": 0}
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require(os.fstat(root_fd).st_uid == os.geteuid(), "Run the repair as the checkout owner")
        # Validate the entire inventory before changing any permission.
        for mode, parts in rows:
            if any(part.lower() in PRIVATE for part in parts):
                skipped["private"] += 1
                continue
            if mode in {b"120000", b"160000"}:
                # Symlinks and submodules are never traversed or chmodded.
                try:
                    parent = open_path(root_fd, parts[:-1], directory=True)
                    try:
                        info = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
                    finally:
                        os.close(parent)
                except FileNotFoundError:
                    require(mode == b"160000", "Indexed symlink is missing")
                    info = None
                except OSError as error:
                    raise RuntimeError("Unsafe parent of indexed link") from error
                require((info is None or stat.S_ISDIR(info.st_mode)) if mode == b"160000" else stat.S_ISLNK(info.st_mode),
                        "Indexed link has an unexpected file type")
                skipped["symlinks" if mode == b"120000" else "gitlinks"] += 1
                continue
            for depth in range(1, len(parts)):
                parent = parts[:depth]
                if parent not in directories:
                    directories[parent] = checked_info(root_fd, parent, directory=True)
            files.append((parts, 0o755 if mode == b"100755" else 0o644, checked_info(root_fd, parts)))
        plan = [(parts, 0o755, info, True) for parts, info in sorted(directories.items(), key=lambda item: (len(item[0]), item[0]))]
        plan += [(parts, mode, info, False) for parts, mode, info in files]
        changed_files = changed_directories = 0
        for parts, mode, original, directory in plan:
            descriptor = open_path(root_fd, parts, directory=directory)
            try:
                current = os.fstat(descriptor)
                require((current.st_dev, current.st_ino, current.st_uid, current.st_nlink)
                        == (original.st_dev, original.st_ino, original.st_uid, original.st_nlink),
                        "Source changed during permission repair; stop concurrent checkout operations")
                if stat.S_IMODE(current.st_mode) != mode:
                    os.fchmod(descriptor, mode)
                    changed_directories += int(directory)
                    changed_files += int(not directory)
            finally:
                os.close(descriptor)
    finally:
        os.close(root_fd)
    generated_present = os.path.lexists(root / "frontend/dist")
    return {"repaired": True, "filesChecked": len(files), "directoriesChecked": len(directories),
            "filesChanged": changed_files, "directoriesChanged": changed_directories, "skipped": skipped,
            "rootDirectoryChanged": False, "fileContentsChanged": False,
            "warnings": ["Generated frontend/dist was not modified; review its permissions separately before deployment."] if generated_present else []}


def main():
    try:
        result = normalize()
        for warning in result["warnings"]:
            print("Source permission warning: " + warning, file=sys.stderr)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        raise SystemExit("Source permission repair refused: " + str(error)) from None


if __name__ == "__main__":
    main()
