"""Portable CI artifact review is offline, bounded and architecture-specific."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

SPEC = importlib.util.spec_from_file_location("public_sbom_review", Path(__file__).parents[3] / "scripts/qa/public-sbom-review.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class PortableReviewTests(unittest.TestCase):
    def fixture(self, root, architecture="amd64"):
        (root / "images").mkdir()
        digest = lambda raw: hashlib.sha256(raw).hexdigest()
        proof = {"scope": "public-profile-native-ci", "sourceRevision": "a" * 40,
                 "architecture": architecture, "passed": True, "cleaned": True, "images": {},
                 "packageInventories": {"linux/" + architecture: {}}}
        for role in MODULE.ROLES:
            sbom = json.dumps({"spdxVersion": "SPDX-2.3", "packages": [{"externalRefs": [
                {"referenceType": "purl", "referenceLocator": "pkg:deb/debian/example@1"}]}]}).encode()
            packages = ("example:" + architecture + "\t1\t" + architecture + "\n").encode() if role in {"api", "postgres"} else b"example-1-r0\n"
            (root / "images" / (role + "-sbom.spdx.json")).write_bytes(sbom)
            (root / "images" / (role + "-packages.txt")).write_bytes(packages)
            proof["images"][role] = {"imageId": "sha256:" + "b" * 64, "architecture": architecture,
                "sbomSHA256": digest(sbom), "packageInventorySha256": digest(packages)}
            proof["packageInventories"]["linux/" + architecture][role] = digest(packages)
        elf = bytearray(64); elf[:6] = b"\x7fELF\x02\x01"
        elf[18:20] = MODULE.ELF_MACHINE[architecture].to_bytes(2, "little")
        license_raw = b"Public test license metadata\n"
        (root / "images" / ("postgres-gosu-" + architecture)).write_bytes(elf)
        (root / "images" / "postgres-gosu-LICENSE.txt").write_bytes(license_raw)
        proof["gosu"] = {"imageId": proof["images"]["postgres"]["imageId"],
            "binarySHA256": digest(elf), "licenseSHA256": digest(license_raw)}
        (root / "public-ci.json").write_text(json.dumps(proof))
        return proof

    def test_exact_native_artifact_validates_without_accepting_release(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name); self.fixture(root)
            result = MODULE.validate_artifact(root, "a" * 40, "amd64")
            self.assertTrue(result["validated"])
            self.assertFalse(result["releaseAccepted"])
            self.assertFalse(result["gosu"]["targetExecuted"])
            self.assertTrue(all(not row["architectureReviewAccepted"] for row in result["images"].values()))

    def test_wrong_revision_architecture_and_partial_ci_are_refused(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name); proof = self.fixture(root)
            for revision, arch in [("c" * 40, "amd64"), ("a" * 40, "arm64")]:
                with self.assertRaises(ValueError): MODULE.validate_artifact(root, revision, arch)
            proof["passed"] = False; (root / "public-ci.json").write_text(json.dumps(proof))
            with self.assertRaises(ValueError): MODULE.validate_artifact(root, "a" * 40, "amd64")

    def test_changed_sbom_or_packages_are_refused(self):
        for target in ["api-sbom.spdx.json", "nginx-packages.txt"]:
            with tempfile.TemporaryDirectory() as name:
                root = Path(name); self.fixture(root)
                (root / "images" / target).write_text("changed")
                with self.assertRaises(ValueError): MODULE.validate_artifact(root, "a" * 40, "amd64")

    def test_elf_architecture_is_checked_independently_of_manifest(self):
        elf = bytearray(64); elf[:6] = b"\x7fELF\x02\x01"; elf[18:20] = (183).to_bytes(2, "little")
        MODULE.validate_elf(elf, "arm64")
        with self.assertRaises(ValueError): MODULE.validate_elf(elf, "amd64")

    def test_cross_arch_component_comparison_is_not_a_release_decision(self):
        a = b"libc6:amd64\t1\tamd64\ncommon\t2\tall\n"
        b = b"common\t2\tall\nlibc6:arm64\t1\tarm64\n"
        self.assertEqual(MODULE.logical_packages(a, "api"), MODULE.logical_packages(b, "api"))
        self.assertNotEqual(MODULE.sha256(MODULE.canonical_packages(a)), MODULE.sha256(MODULE.canonical_packages(b)))

    def test_symlink_and_parent_escape_are_refused(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name); (root / "one").write_text("data"); (root / "link").symlink_to(root / "one")
            for path in ["../one", "link", "/etc/passwd"]:
                with self.assertRaises(ValueError): MODULE.read_file(root, path, 1024)

    def test_go_database_archive_accepts_only_safe_required_records(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name); source = root / "db.zip"
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("index/db.json", '{"modified":"2026-12-10T00:00:00Z"}')
                archive.writestr("index/modules.json", "[]")
                archive.writestr("ID/GO-2026-1.json", '{}')
            result = MODULE.extract_go_database(source, root / "out")
            self.assertEqual(result["files"], 3)
            self.assertTrue((root / "out/ID/GO-2026-1.json").is_file())

    def test_go_database_zip_traversal_is_refused_before_writing(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name); source = root / "db.zip"
            with zipfile.ZipFile(source, "w") as archive: archive.writestr("../escape", "data")
            with self.assertRaises(ValueError): MODULE.extract_go_database(source, root / "out")
            self.assertFalse((root / "out").exists())


if __name__ == "__main__":
    unittest.main()
