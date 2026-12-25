import io
import json
import runpy
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[2] / "scripts/audit-python-dependencies.py"
check = runpy.run_path(str(SCRIPT))["check"]
TODAY = date(2026, 12, 25)
PILLOW = {"id": "CVE-2026-137940", "fix_versions": []}


def report(*vulns, name="pillow", version="13.0.0", status=None):
    dep = {"name": name, "version": version, "vulns": vulns}
    return subprocess.CompletedProcess(
        [], int(bool(vulns)) if status is None else status,
        json.dumps({"dependencies": [dep]}).encode(),
    )


class DependencyAuditTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "python").mkdir()

    def test_clean_audits_pass_after_expiry(self):
        check(report(), report(), self.root, date(2027, 1, 15))

    def test_only_identical_unfixed_findings_can_be_deferred(self):
        known = report(PILLOW)
        with redirect_stdout(io.StringIO()) as output:
            check(known, known, self.root, TODAY)
        self.assertIn("::warning::Pillow 13.0.0 CVE-2026-137940", output.getvalue())
        for changed in (
            report(), report(PILLOW, name="other"), report(PILLOW, version="13.0.1"),
            report({**PILLOW, "fix_versions": ["13.1.0"]}),
            report({**PILLOW, "id": "another-advisory"}),
            report(PILLOW, {**PILLOW, "id": "another-advisory"}),
            report(PILLOW, status=2), report(PILLOW, status=0), report(status=1),
        ):
            with self.subTest(result=changed), self.assertRaises(SystemExit):
                check(changed, known, self.root, TODAY)
        with self.assertRaises(SystemExit):
            check(known, known, self.root, date(2027, 1, 15))

    def test_invalid_report_fails_closed(self):
        for raw in (b"", b'{"dependencies":[]}', b'{"dependencies":[{"skip_reason":"unresolved"}]}',
                    b'{"dependencies":[{"vulns":[]}]}'):
            with self.subTest(raw=raw), self.assertRaises((ValueError, SystemExit)):
                check(report(), subprocess.CompletedProcess([], 0, raw), self.root, TODAY)

    def test_new_imagemath_references_block_deferral(self):
        for module in ("ImageMath", "_imagingmath"):
            (self.root / "python/transform.py").write_text(f"from PIL import {module} as math")
            with self.subTest(module=module), self.assertRaisesRegex(SystemExit, "references ImageMath"):
                check(report(PILLOW), report(PILLOW), self.root, TODAY)
