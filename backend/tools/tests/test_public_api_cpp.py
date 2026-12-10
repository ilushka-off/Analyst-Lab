"""Ordinary ELF metadata fixtures for the public-only native C++ exclusion."""
import importlib.util
import json
from pathlib import Path
import struct
import sys

import pytest

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location("public_native_cpp_test", ROOT / "configs/dependencies/public-runtime/native_cpp.py")
cpp = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(cpp)


def elf(needed=(), defined=(), undefined=(), soname=None):
    # Data-only ELF64 section fixtures: no executable instructions or CVE input.
    names = bytearray(b"\0")
    def name(value):
        offset = len(names); names.extend(value.encode() + b"\0"); return offset
    dynamic = b"".join(struct.pack("<qQ", 1, name(value)) for value in needed)
    if soname: dynamic += struct.pack("<qQ", 14, name(soname))
    dynamic += struct.pack("<qQ", 0, 0)
    symbols = bytes(24)
    for value, section in [(v, 1) for v in defined] + [(v, 0) for v in undefined]:
        symbols += struct.pack("<IBBHQQ", name(value), 0x12, 0, section, 0, 0)
    offset = 64 + 4 * 64
    header = bytearray(64); header[:7] = b"\x7fELF\x02\x01\x01"
    struct.pack_into("<Q", header, 40, 64); struct.pack_into("<HH", header, 58, 64, 4)
    sections = bytes(64)
    sections += struct.pack("<IIQQQQIIQQ", 0, 3, 0, 0, offset, len(names), 0, 0, 1, 0)
    sections += struct.pack("<IIQQQQIIQQ", 0, 6, 0, 0, offset + len(names), len(dynamic), 1, 0, 8, 16)
    sections += struct.pack("<IIQQQQIIQQ", 0, 11, 0, 0, offset + len(names) + len(dynamic), len(symbols), 1, 0, 8, 24)
    return bytes(header) + sections + bytes(names) + dynamic + symbols


def put(root, relative, data):
    path = root / relative; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data); return path


def package(root, name, paths):
    path = root / "var/lib/dpkg/info" / (name + ".list"); path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join("/" + p for p in paths) + "\n"); return path


def test_elf_reader_reports_dependencies_soname_and_symbol_direction_without_execution(tmp_path):
    path = put(tmp_path, "usr/lib/a.so", elf(["libgcc_s.so.1"], ["ordinary_export"], ["ordinary_import"], "a.so"))
    result = cpp.elf_info(path)
    assert result["needed"] == ["libgcc_s.so.1"] and result["soname"] == "a.so"
    assert result["defined"] == ["ordinary_export"] and result["undefined"] == ["ordinary_import"]
    assert len(result["sha256"]) == 64


def test_staged_root_absolute_symlinks_are_resolved_inside_image_not_host(tmp_path):
    target = put(tmp_path, "usr/lib/data.so", elf())
    (tmp_path / "lib").symlink_to("/usr/lib", target_is_directory=True)
    assert cpp.resolve_image_path(tmp_path, Path("lib/data.so")) == target
    assert cpp.resolve_image_path(tmp_path, Path("/lib/data.so")) == target
    assert cpp.image_files(tmp_path) == [target]


def test_symlink_cycles_fail_closed(tmp_path):
    (tmp_path / "a").symlink_to("/b"); (tmp_path / "b").symlink_to("/a")
    with pytest.raises(RuntimeError, match="symlink depth"): cpp.resolve_image_path(tmp_path, Path("a"))


def test_strip_removes_only_known_package_native_components_and_preserves_metadata_and_libgcc(tmp_path):
    apt = put(tmp_path, "usr/bin/apt-get", elf(["libstdc++.so.6"]))
    library = put(tmp_path, "usr/lib/libstdc++.so.6.0", elf(["libgcc_s.so.1"], ["_ZSt4cout"]))
    alias = tmp_path / "usr/lib/libstdc++.so.6"; alias.symlink_to("/usr/lib/libstdc++.so.6.0")
    gcc = put(tmp_path, "usr/lib/libgcc_s.so.1", elf(["libc.so.6"], ["_Unwind_Backtrace"]))
    rust = put(tmp_path, "app/backend/.venv/ordinary.so", elf(["libgcc_s.so.1"], ["PyInit_ordinary"]))
    metadata = package(tmp_path, "apt", ["usr/bin/apt-get"])
    standard = package(tmp_path, "libstdc++6:arm64", ["usr/lib/libstdc++.so.6.0", "usr/lib/libstdc++.so.6"])
    before = [metadata.read_bytes(), standard.read_bytes()]
    result = cpp.strip_cpp(tmp_path)
    assert result["accepted"] and result["packageMetadataPreserved"]
    assert not apt.exists() and not library.exists() and not alias.is_symlink()
    assert gcc.exists() and rust.exists()
    assert [metadata.read_bytes(), standard.read_bytes()] == before
    assert result["libgccFiles"] == ["/usr/lib/libgcc_s.so.1"]


def test_unknown_native_consumer_is_refused_before_any_known_byte_is_removed(tmp_path):
    library = put(tmp_path, "usr/lib/libstdc++.so.6", elf())
    package(tmp_path, "libstdc++6:arm64", ["usr/lib/libstdc++.so.6"])
    put(tmp_path, "app/new-consumer.so", elf(["libstdc++.so.6"]))
    with pytest.raises(RuntimeError, match="unrecognized"): cpp.strip_cpp(tmp_path)
    assert library.exists()


@pytest.mark.parametrize("symbol", ["_ZNSt6vectorIbSaIbEEC2Em", "_ZNKSs6lengthEv", "_ZN10__gnu_pbds4heapEv", "_ZN14__gnu_parallel6searchEv", "_ZnwmSt11align_val_t"])
def test_static_or_instantiated_cpp_symbols_cannot_be_ignored_when_dependency_is_absent(tmp_path, symbol):
    put(tmp_path, "usr/lib/consumer.so", elf(defined=[symbol]))
    with pytest.raises(RuntimeError, match="implementation symbols"): cpp.audit_cpp(tmp_path)


def test_plain_rust_std_names_do_not_count_as_cpp_standard_abi_symbols(tmp_path):
    put(tmp_path, "usr/lib/rust.so", elf(["libgcc_s.so.1"], defined=["_ZN3std2rt8ordinary17habcE"]))
    assert cpp.audit_cpp(tmp_path)["accepted"]


def test_the_public_target_is_the_only_recipe_stage_selecting_python_protobuf_and_cpp_exclusion():
    recipe = (ROOT / "configs/docker/backend-reduced.Dockerfile").read_text()
    reduced, public = recipe.split("FROM reduced AS public", 1)
    assert "PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION" not in reduced
    assert "native_cpp.py" not in reduced and "verify_api.py" not in reduced
    assert "PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION=python" in public
    assert "ANALYST_PUBLIC_NATIVE_STRIP=1" in public
    assert "--allow-remove-essential" not in recipe and "--force-depends" not in recipe
