"""Dependency evidence refuses ambiguous identities and never accepts unknown risk."""
import importlib.util
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location("public_images", Path(__file__).parents[3] / "scripts/qa/public-images.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class InventoryTests(unittest.TestCase):
    def test_only_exact_local_image_ids_are_accepted(self):
        accepted = "sha256:" + "a" * 64
        self.assertEqual(MODULE.image_id(accepted), accepted)
        for value in ["postgres:18.7", "sha256:" + "a" * 63, "sha256:" + "A" * 64, accepted + "\n", "registry://" + accepted, None]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                MODULE.image_id(value)

    def test_package_fingerprint_preserves_tabs_and_ignores_order(self):
        value = b"os-release\nPACKAGE_INVENTORY_BEGIN\nb\t2\tarm64\na\t1\tarm64\n\nPACKAGE_INVENTORY_END\nprobe\n"
        self.assertEqual(MODULE.canonical_package_inventory(value), b"a\t1\tarm64\nb\t2\tarm64\n")
        for broken in [b"", b"PACKAGE_INVENTORY_BEGIN\nPACKAGE_INVENTORY_END", b"PACKAGE_INVENTORY_END\na\nPACKAGE_INVENTORY_BEGIN"]:
            with self.subTest(broken=broken), self.assertRaises(ValueError):
                MODULE.canonical_package_inventory(broken)

    def test_sarif_keeps_every_finding_unknown(self):
        report = {"version": "2.1.0", "runs": [{"tool": {"driver": {"rules": [
            {"id": "ordinary-advisory", "properties": {"cvssV3_severity": "HIGH", "purls": ["pkg:deb/debian/example@1"], "fixed_version": "2"}},
            {"id": "new-advisory", "properties": {"cvssV3_severity": "unfamiliar"}}
        ]}}, "results": [{"ruleId": "ordinary-advisory", "ruleIndex": 0}, {"ruleId": "new-advisory", "ruleIndex": 1}]}]}
        value = MODULE.summarize_sarif(report)
        self.assertEqual(value["counts"], {"HIGH": 1, "UNSPECIFIED": 1})
        self.assertEqual([row["status"] for row in value["findings"]], ["UNKNOWN", "UNKNOWN"])
        self.assertEqual(value["findings"][0]["fixedVersion"], "2")

    def test_duplicate_sarif_locations_do_not_inflate_advisory_count(self):
        rule = {"id": "ordinary-advisory", "properties": {"cvssV3_severity": "HIGH", "purls": ["pkg:deb/debian/example@1"]}}
        item = {"ruleId": "ordinary-advisory", "ruleIndex": 0}
        report = {"version": "2.1.0", "runs": [{"tool": {"driver": {"rules": [rule]}}, "results": [item, item]}]}
        value = MODULE.summarize_sarif(report)
        self.assertEqual(value["counts"], {"HIGH": 1})
        self.assertEqual(value["occurrenceCounts"], {"HIGH": 2})
        self.assertEqual(value["findings"][0]["occurrences"], 2)

    def test_missing_and_mismatched_rule_identity_is_refused(self):
        for item in [{"ruleId": "one"}, {"ruleId": "two", "ruleIndex": 0}, {"ruleId": "one", "ruleIndex": -1}, {"ruleId": "one", "ruleIndex": True}]:
            report = {"version": "2.1.0", "runs": [{"tool": {"driver": {"rules": [{"id": "one"}]}}, "results": [item]}]}
            with self.subTest(item=item), self.assertRaises(ValueError):
                MODULE.summarize_sarif(report)

    def test_truncated_or_unsupported_report_is_not_zero_findings(self):
        for value in [{}, {"version": "2.1.0", "runs": []}, {"version": "2.0.0", "runs": [{}]}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                MODULE.summarize_sarif(value)


if __name__ == "__main__":
    unittest.main()
