"""Audit both runtime ranges and the CI snapshot, retaining pip-audit's raw reports."""

import json
import subprocess
import sys
from datetime import UTC, date, datetime
from pathlib import Path


SCRIPT = Path(__file__).resolve()
ROOT = SCRIPT.parents[1]
ADVISORY = "CVE-2026-137940"
EXPIRES = date(2027, 1, 15)


def audit(suffix: str) -> subprocess.CompletedProcess:
    result = subprocess.run(
        [sys.executable, "-m", "pip_audit", "--strict", "--format", "json",
         "-r", f"requirements{suffix}.txt", "-r", f"requirements-voice-generation{suffix}.txt"],
        cwd=ROOT, stdout=subprocess.PIPE,
    )
    (ROOT / f"pip-audit{suffix}.json").write_bytes(result.stdout)
    return result


def needs_deferral(result: subprocess.CompletedProcess) -> bool:
    dependencies = json.loads(result.stdout)["dependencies"]
    if not dependencies or any(
        "skip_reason" in dep or not dep.get("name") or not dep.get("version")
        or not isinstance(dep.get("vulns"), list) for dep in dependencies
    ):
        raise SystemExit("Incomplete pip-audit report")
    findings = [
        (dep["name"], dep["version"], vuln["id"], vuln["fix_versions"])
        for dep in dependencies for vuln in dep["vulns"]
    ]
    if result.returncode == 0 and not findings:
        return False
    if result.returncode == 1 and findings == [("pillow", "13.0.0", ADVISORY, [])]:
        return True
    raise SystemExit(f"pip-audit failed (exit {result.returncode}): {findings}")


def check(runtime: subprocess.CompletedProcess, snapshot: subprocess.CompletedProcess,
          root: Path, today: date) -> None:
    # A fixed release can reach the runtime range before the pinned CI snapshot.
    deferred = (needs_deferral(runtime), needs_deferral(snapshot))
    if not any(deferred):
        return
    if not all(deferred) or today >= EXPIRES:
        raise SystemExit(f"Review {ADVISORY} and update Pillow in both requirements files")

    # https://github.com/advisories/GHSA-rr9w-vmjp-9cg9 requires use of ImageMath.
    for directory in ("python", "scripts", "skills", "src"):
        for path in (root / directory).rglob("*"):
            if path.suffix not in {".py", ".ts", ".tsx", ".mjs"} or path.resolve() == SCRIPT:
                continue
            source = path.read_bytes()
            if b"ImageMath" in source or b"_imagingmath" in source:
                raise SystemExit(f"{path.relative_to(root)} references ImageMath. Review {ADVISORY}")
    print(f"::warning::Pillow 13.0.0 {ADVISORY} deferred until {EXPIRES} UTC. "
          "No ImageMath references found. See docs/en/dependency-audit.md.")


if __name__ == "__main__":
    check(audit(""), audit("-ci"), ROOT, datetime.now(UTC).date())
