"""Inspect/remove known unused public-runtime C++ components, never package metadata.

Only build stages may strip. A staged root's absolute symlinks are interpreted
inside that root, not on the host. ELF files are read, never executed.
"""
from __future__ import annotations

import argparse
from collections import deque
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import struct

SCAN_ROOTS = ("bin", "sbin", "lib", "lib64", "usr", "opt", "app")
CPP_FILE = re.compile(r"^(?:libstdc\+\+|libsupc\+\+).*\.(?:so(?:\.\d+)*|a)$")
CPP_SYMBOL = re.compile(r"^(?:_ZSt|_ZNK?S|_ZT[ISV]N?S|_Zn[aw].*St11align_val_t)|__gnu_pbds|__gnu_parallel")


def require(value, message):
    if not value:
        raise RuntimeError(message)


def image_target(root, value):
    root = Path(root).resolve()
    value = Path(value)
    if value.is_absolute():
        relative = value.relative_to(root) if value.is_relative_to(root) else Path(str(value).lstrip("/"))
    else:
        relative = value
    parts = deque(relative.parts)
    resolved, links = [], 0
    while parts:
        part = parts.popleft()
        if part in {"", ".", "/"}:
            continue
        if part == "..":
            if resolved:
                resolved.pop()
            continue
        current = root.joinpath(*resolved, part)
        if current.is_symlink():
            links += 1
            require(links <= 40, "Image symlink depth exceeds limit")
            target = PurePosixPath(os.readlink(current))
            if target.is_absolute():
                resolved = []
            parts.extendleft(reversed(target.parts))
        else:
            resolved.append(part)
    return root.joinpath(*resolved)


def image_entry(root, relative):
    name = PurePosixPath(relative)
    require(not any(part == ".." for part in name.parts), "Escaping package-owned path")
    name = PurePosixPath(str(name).lstrip("/"))
    return image_target(root, Path(*name.parts[:-1])) / name.name


def image_files(root):
    root = Path(root).resolve()
    pending = [image_target(root, Path(name)) for name in SCAN_ROOTS]
    seen_directories, files = set(), {}
    while pending:
        directory = pending.pop()
        if not directory.is_dir() or directory in seen_directories:
            continue
        seen_directories.add(directory)
        for entry in sorted(directory.iterdir()):
            target = image_target(root, entry)
            if target.is_dir():
                pending.append(target)
            elif target.exists() and stat.S_ISREG(target.stat().st_mode):
                files[str(target)] = target
    return [files[name] for name in sorted(files)]


def elf_info(path):
    path = Path(path)
    with path.open("rb") as stream:
        header = stream.read(64)
        if header[:4] != b"\x7fELF":
            return None
        require(len(header) == 64 and header[4] == 2 and header[5] in {1, 2}, "Unsupported ELF metadata")
        order = "<" if header[5] == 1 else ">"
        offset = struct.unpack_from(order + "Q", header, 40)[0]
        width, number = struct.unpack_from(order + "HH", header, 58)
        require(offset and 0 < number < 8192 and width >= 64, "ELF section metadata unavailable")
        stream.seek(offset)
        table = stream.read(width * number)
        require(len(table) == width * number, "Truncated ELF sections")
        sections = [struct.unpack_from(order + "IIQQQQIIQQ", table, index * width) for index in range(number)]
        needed, defined, undefined, soname = set(), set(), set(), None
        for section in sections:
            if section[1] not in {2, 6, 11}:
                continue
            require(section[6] < number, "Invalid ELF string table")
            strings = sections[section[6]]
            require(strings[5] <= 32 * 1024 * 1024 and section[5] <= 32 * 1024 * 1024, "ELF table exceeds limit")
            stream.seek(strings[4]); names = stream.read(strings[5])
            stream.seek(section[4]); data = stream.read(section[5])
            require(len(names) == strings[5] and len(data) == section[5], "Truncated ELF data")
            def text(index):
                require(index < len(names), "Invalid ELF name offset")
                end = names.find(b"\0", index)
                require(end >= 0, "Unterminated ELF name")
                return names[index:end].decode("utf-8", errors="replace")
            if section[1] == 6:
                require(len(data) % 16 == 0, "Invalid ELF dynamic table")
                for index in range(0, len(data), 16):
                    tag, value = struct.unpack_from(order + "qQ", data, index)
                    if tag == 1:
                        needed.add(text(value))
                    elif tag == 14:
                        soname = text(value)
            else:
                width = section[9]
                require(width >= 24 and len(data) % width == 0, "Invalid ELF symbol table")
                for index in range(0, len(data), width):
                    name, _, _, defined_section, _, _ = struct.unpack_from(order + "IBBHQQ", data, index)
                    if name:
                        (defined if defined_section else undefined).add(text(name))
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return {"needed": sorted(needed), "soname": soname, "defined": sorted(defined), "undefined": sorted(undefined),
            "sha256": digest.hexdigest(), "bytes": path.stat().st_size}


def cpp_inventory(root):
    root = Path(root).resolve()
    rows, native, consumers, symbols, libgcc = [], [], [], [], []
    for path in image_files(root):
        relative = "/" + path.relative_to(root).as_posix()
        if CPP_FILE.fullmatch(path.name):
            native.append(relative)
        if path.name.startswith("libgcc_s.so"):
            libgcc.append(relative)
        info = elf_info(path)
        if info is None:
            continue
        matches = sorted(name for name in info["defined"] + info["undefined"] if CPP_SYMBOL.search(name))
        row = {"path": relative, "sha256": info["sha256"], "bytes": info["bytes"], "needed": info["needed"], "cppSymbols": matches}
        rows.append(row)
        if any("libstdc++" in name or "libsupc++" in name for name in info["needed"]):
            consumers.append(relative)
        if matches:
            symbols.append(relative)
    return {"rows": rows, "nativeCppFiles": native, "libstdcppConsumers": consumers,
            "cppSymbolFiles": symbols, "libgccFiles": libgcc}


def audit_cpp(root=Path("/")):
    inventory = cpp_inventory(root)
    require(not inventory["nativeCppFiles"], "Native C++ runtime bytes remain")
    require(not inventory["libstdcppConsumers"], "A native C++ runtime consumer remains")
    require(not inventory["cppSymbolFiles"], "Recognizable C++ standard/PBDS/parallel implementation symbols remain")
    encoded = json.dumps(inventory["rows"], sort_keys=True, separators=(",", ":")).encode()
    return {"schemaVersion": 1, "scope": "public-native-cpp-exclusion", "accepted": True,
            "elfFilesChecked": len(inventory["rows"]), "elfInventorySha256": hashlib.sha256(encoded).hexdigest(),
            "nativeCppFiles": [], "libstdcppConsumers": [], "cppSymbolFiles": [], "libgccFiles": inventory["libgccFiles"],
            "limits": "Merged runtime filesystem and ELF dependency/symbol inspection; not a claim that every GCC-source-group binary is vulnerable or that libgcc_s should be removed."}


def strip_cpp(root=Path("/")):
    root = Path(root).resolve()
    if root == Path("/"):
        require(os.geteuid() == 0 and os.environ.get("ANALYST_PUBLIC_NATIVE_STRIP") == "1", "Stripping requires an explicit public build-stage guard")
    metadata = image_target(root, Path("var/lib/dpkg/info"))
    require(metadata.is_dir(), "A Debian package inventory is required")
    owned = {}
    for listing in sorted(metadata.glob("*.list")):
        package = listing.name[:-5].split(":", 1)[0]
        if package not in {"apt", "libstdc++6"} and not package.startswith("libapt-pkg"):
            continue
        require(not listing.is_symlink() and listing.stat().st_size < 1024 * 1024, "Unsafe package file list")
        for value in listing.read_text().splitlines():
            if value and value not in {"/", "/."}:
                entry = image_entry(root, value)
                if entry.is_symlink():
                    target = image_target(root, entry)
                    if CPP_FILE.fullmatch(entry.name):
                        owned[entry] = package
                    elif target.is_file():
                        with target.open("rb") as stream:
                            if stream.read(4) == b"\x7fELF":
                                owned[entry] = package
                elif entry.is_file():
                    with entry.open("rb") as stream:
                        if stream.read(4) == b"\x7fELF" or CPP_FILE.fullmatch(entry.name):
                            owned[entry] = package
    before = cpp_inventory(root)
    owned_targets = {str(image_target(root, value)) for value in owned}
    for value in set(before["nativeCppFiles"] + before["libstdcppConsumers"] + before["cppSymbolFiles"]):
        require(str(image_target(root, Path(value.lstrip("/")))) in owned_targets,
                "An unrecognized C++ implementation consumer cannot be silently removed")
    removed = []
    for path, package in sorted(owned.items(), key=lambda item: str(item[0])):
        if not path.exists() and not path.is_symlink():
            continue
        value = {"path": "/" + path.relative_to(root).as_posix(), "package": package}
        if path.is_symlink():
            value["symlink"] = os.readlink(path)
        else:
            value["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
        path.unlink()
        removed.append(value)
    result = audit_cpp(root)
    result.update(removedNativeFiles=removed, packageMetadataPreserved=True, packageToolingAvailable=False)
    return result


resolve_image_path = image_target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("/"))
    parser.add_argument("--strip", action="store_true")
    parser.add_argument("--verify", action="store_true")
    arguments = parser.parse_args()
    print(json.dumps(strip_cpp(arguments.root) if arguments.strip else audit_cpp(arguments.root), sort_keys=True))
