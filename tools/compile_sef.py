#!/usr/bin/env python3
"""Step 3 of the orchestrator — compile Schematron XSLT → Saxon-JS SEF.

phive-rules ships pre-compiled XSLT 2.0 (one self-contained stylesheet
per ruleset). Saxon-JS HE (`SaxonJS2.js`) in the browser only executes
SEF (Stylesheet Export File, JSON form) — its `transform()` rejects raw
XSL. saxonche HE cannot export SEF (Saxon-EE only), so we shell out to
Node + the `xslt3` CLI fetched by fetch_vendor.py into
work/vendor/node_modules/ (xslt3 + the saxon-js Node build + an axios stub).

Prerequisite: Node.js on PATH (any modern version), and step 1
(fetch_vendor.py) having run.

Walks every `*.xslt` under the cloned modules' external/schematron/ and
writes a sibling `*.sef.json` (in place, inside the gitignored
work/phive-rules/). Skips files whose SEF is already newer than the
source.

Usage:
    uv run python tools/compile_sef.py
"""
from __future__ import annotations

import os
import re
import shutil
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed

from _common import (CODEDB_STAGED, PHIVE_DIR, VENDOR_XSLT3, WORK, log,
                     module_dir, module_of, run, site_base_url)

# Rewritten stylesheet copies live OUTSIDE the schematron tree — the
# compile_sef/build_manifest globs pick up every *.xslt under it.
SEFBUILD_TMP = WORK / "sefbuild-tmp"

# document('...') / document("...") literals in the source XSLT.
DOC_REF = re.compile(r"""document\(\s*(['"])([^'\"]+)\1\s*\)""")


def stage_codedb_refs(xslt) -> tuple[object, list[str]]:
    """Make relative document('...') refs browser-fetchable.

    Some upstream rulesets (notably the Factur-X/ZUGFeRD family) call
    document('NAME_codedb.xml') against a codelist sidecar sitting next to
    the stylesheet. Compiled to a SEF, those relative refs resolve against
    the build machine's file:// base baked into the SEF — unfetchable in
    the browser, which makes Saxon-JS drop the whole Schematron layer.

    For every relative ref whose target exists beside the stylesheet we:
      • copy the target to work/codedb-staged/<module>/<rel> (build_manifest
        publishes it under site/validation-assets/codedb/…);
      • return a rewritten copy of the stylesheet where the ref is an
        absolute, same-origin URL (<site_base_url>validation-assets/codedb/…)."""
    base = site_base_url()
    if not base:
        return xslt, []
    try:
        text = xslt.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return xslt, []
    refs = {m.group(2) for m in DOC_REF.finditer(text)
            if not m.group(2).startswith(("http://", "https://", "file:", "/", "urn:"))}
    if not refs:
        return xslt, []

    module = module_of(xslt)
    root = module_dir(module)
    staged: list[str] = []
    out = text
    for ref in sorted(refs):
        target = (xslt.parent / ref)
        if not target.is_file():
            log(f"⚠ {xslt.name}: document('{ref}') has no sibling file — left as-is")
            continue
        try:
            rel = target.resolve().relative_to(root.resolve())
        except ValueError:
            rel = type(target)(*ref.split("/"))
        dst = CODEDB_STAGED / module / rel
        # Containment: a ref with ../ segments must not write outside the
        # staging subtree (defensive — no current upstream trigger).
        if not dst.resolve().is_relative_to(CODEDB_STAGED.resolve()):
            log(f"⚠ {xslt.name}: document('{ref}') escapes the staging "
                "tree — left as-is")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(target, dst)
        staged.append(f"{module}/{rel.as_posix()}")
        url = base + "validation-assets/codedb/" + module + "/" + rel.as_posix()
        pat = re.compile(r"""document\(\s*(['"])""" + re.escape(ref) + r"""\1\s*\)""")
        # Preserve the source quote char — normalising it could produce
        # malformed XML when a literal sits inside a same-quoted attribute.
        out = pat.sub(lambda m, url=url: f"document({m.group(1)}{url}{m.group(1)})", out)
    if out == text:
        return xslt, []
    rel_to_clone = xslt.relative_to(PHIVE_DIR)
    tmp = SEFBUILD_TMP / module / rel_to_clone
    tmp.parent.mkdir(parents=True, exist_ok=True)
    tmp.write_text(out, encoding="utf-8")
    return tmp, staged


def compile_one(xslt) -> tuple[str, str]:
    """Compile one XSLT → sibling .sef.json. Returns (status, detail) where
    status is 'cached' | 'compiled' | 'failed'. Each call spawns its own
    Node process, so these are safe to run concurrently from threads — the
    GIL is released while `subprocess.run` waits on Node."""
    sef = xslt.with_suffix(".sef.json")
    source, staged = stage_codedb_refs(xslt)
    try:
        if sef.exists() and sef.stat().st_mtime >= xslt.stat().st_mtime:
            return "cached", ""
        p = run([
            "node", str(VENDOR_XSLT3),
            f"-xsl:{source}", f"-export:{sef}", "-nogo", "-t",
        ], check=False)
        if p.returncode != 0 or not sef.exists():
            return "failed", p.stderr.strip()[:400]
        return "compiled", ""
    finally:
        if source != xslt:
            source.unlink(missing_ok=True)


def _workers() -> int:
    """One worker per core (each Node compile is single-threaded + CPU-bound).
    Override with PHIVE_SEF_JOBS."""
    env = os.environ.get("PHIVE_SEF_JOBS")
    if env and env.isdigit() and int(env) > 0:
        return int(env)
    return max(1, (os.cpu_count() or 4))


def main() -> int:
    if not shutil.which("node"):
        log("node not available — install Node.js to enable the Schematron "
            "layer. The browser tool's XSD layer still works without it.")
        return 0
    if not VENDOR_XSLT3.exists():
        log(f"vendored xslt3 missing: {VENDOR_XSLT3}")
        return 1
    if not PHIVE_DIR.exists():
        log("no clone — run fetch_phive.py first")
        return 1

    # The mtime cache below doesn't know about site_base_url: if the base
    # changed since the last run, the baked-in URLs in the cached SEFs are
    # stale — drop them so everything recompiles against the new base.
    base_marker = WORK / ".sef-base-url"
    base = site_base_url()
    if base_marker.exists() and base_marker.read_text(encoding="utf-8") != base:
        log("site_base_url changed — invalidating cached SEFs")
        for sef in PHIVE_DIR.glob("phive-rules-*/**/*.sef.json"):
            sef.unlink(missing_ok=True)
    base_marker.write_text(base, encoding="utf-8")

    # Staging is a per-build product: start clean so sidecars orphaned by
    # upstream changes don't get republished forever.
    shutil.rmtree(CODEDB_STAGED, ignore_errors=True)

    xslts = sorted(PHIVE_DIR.glob(
        "phive-rules-*/src/main/resources/external/schematron/**/*.xslt"))
    if not xslts:
        log("no .xslt found under the clone")
        return 0

    n = len(xslts)
    jobs = min(_workers(), n)
    log(f"Compiling {n} XSLT → SEF (Saxon-JS HE target) on {jobs} parallel job(s)…")

    compiled = cached = 0
    failures: list[str] = []
    done = 0
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        futures = {pool.submit(compile_one, x): x for x in xslts}
        for fut in as_completed(futures):
            x = futures[fut]
            rel = x.relative_to(PHIVE_DIR)
            status, detail = fut.result()
            done += 1
            if status == "failed":
                failures.append(str(rel))
                print(f"    [{done}/{n}] ✗ {rel}")
                if detail:
                    print(f"            {detail}")
            elif status == "compiled":
                compiled += 1
                print(f"    [{done}/{n}] ✓ {rel}")
            else:  # cached — keep the log quiet, just count
                cached += 1

    ok = compiled + cached
    if failures:
        # Some upstream rulesets use XPath/patterns the older Java Saxon
        # tolerated but Saxon-JS rejects (XPST0008/XPST0017, …). These are
        # data-level, not toolchain, errors: report them, drop them, and
        # keep going — build_manifest.py excludes any ruleset with no SEF,
        # so a failed format simply doesn't appear in the drop-down.
        log(f"⚠ {len(failures)} ruleset(s) failed to compile — excluded from the build:")
        for f in failures[:25]:
            log(f"    {f}")
        if len(failures) > 25:
            log(f"    …and {len(failures) - 25} more")
    log(f"✓ {ok}/{n} ready ({compiled} compiled, {cached} cached, {len(failures)} failed)")
    # Non-fatal: only hard-fail if NOTHING compiled (a broken toolchain).
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
