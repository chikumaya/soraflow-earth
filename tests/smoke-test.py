#!/usr/bin/env python3
"""
SoraFlow Earth v2/v3 Automated Smoke & Static ES Module Import Test.
Uses Python standard library only (zero Node/npm).
"""

from __future__ import annotations

from html.parser import HTMLParser
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request


ROOT_DIR = Path(__file__).resolve().parent.parent

EXPECTED_FILES = [
    "index.html",
    "styles/main.css",
    "src/main.js",
    "src/geo/projection.js",
    "src/geo/coastlines.js",
    "src/data/synopticModel.js",
    "src/data/liveWeatherGrid.js",
    "src/data/jmaWeatherMap.js",
    "src/data/jmaNowcast.js",
    "src/engine/windParticles.js",
    "src/engine/scalarOverlay.js",
    "src/engine/weatherMapLayer.js",
    "src/ui/controlPanel.js",
    "src/ui/timelineDock.js",
    "src/ui/jmaDrawer.js",
]

DELETED_V1_FILES = [
    "styles/tokens.css",
    "src/data/weatherSchema.js",
    "src/data/scenarios.js",
    "src/data/openMeteo.js",
    "src/visual/skyCanvas.js",
    "src/charts/chartUtils.js",
    "src/charts/weatherCharts.js",
    "src/ui/hudPanel.js",
    "src/ui/timelineBar.js",
]

DELETED_V1_TOKENS = [
    "tokens.css",
    "weatherSchema.js",
    "scenarios.js",
    "openMeteo.js",
    "skyCanvas.js",
    "chartUtils.js",
    "weatherCharts.js",
    "hudPanel.js",
    "timelineBar.js",
    "src/visual/",
    "src/charts/",
]

IMPORT_RE = re.compile(
    r"""(?mx)
    (?:^|[;\n])\s*
    (?:
        import\s+(?:[\s\S]*?\s+from\s+)? |
        export\s+(?:\*|\{[\s\S]*?\})\s+from\s+
    )
    (['"])([^'"]+)\1
    """
)

DYNAMIC_IMPORT_RE = re.compile(r"""\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)""")
CSS_URL_RE = re.compile(r"""url\(\s*(['"]?)([^'")]+)\1\s*\)""")
CSS_IMPORT_RE = re.compile(r"""@import\s+(?:url\(\s*)?(['"])([^'"]+)\1""")


EXPECTED_CANVAS_IDS = [
    "overlay-canvas",
    "geo-canvas",
    "wind-canvas",
    "pins-canvas",
]

EXPECTED_HUD_IDS = [
    "top-status-pill",
    "jma-drawer",
    "control-panel-root",
    "colorbar-legend",
    "timeline-dock",
]

class HtmlAssetParser(HTMLParser):
    """Extract relative <script src>, <link href>, and stage/HUD element IDs from HTML."""

    def __init__(self) -> None:
        super().__init__()
        self.assets: list[tuple[str, str]] = []
        self.canvas_ids: list[str] = []
        self.element_ids: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        elem_id = attr_map.get("id")
        if elem_id:
            self.element_ids.add(elem_id)
            if tag == "canvas":
                self.canvas_ids.append(elem_id)
        if tag == "script" and attr_map.get("src"):
            self.assets.append(("script", attr_map["src"] or ""))
        elif tag == "link" and attr_map.get("href"):
            self.assets.append(("link", attr_map["href"] or ""))


def strip_js_comments(source: str) -> str:
    """Remove // and /* */ comments while preserving string/template literals."""
    out: list[str] = []
    i = 0
    n = len(source)
    state = "code"
    quote = ""

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if state == "code":
            if ch == "/" and nxt == "/":
                state = "line_comment"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                state = "block_comment"
                i += 2
                continue
            if ch in ("'", '"', "`"):
                state = "string"
                quote = ch
                out.append(ch)
                i += 1
                continue
            out.append(ch)
            i += 1
        elif state == "line_comment":
            if ch == "\n":
                state = "code"
                out.append(ch)
            i += 1
        elif state == "block_comment":
            if ch == "*" and nxt == "/":
                state = "code"
                i += 2
            else:
                if ch == "\n":
                    out.append("\n")
                i += 1
        elif state == "string":
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(source[i + 1])
                i += 2
                continue
            if ch == quote:
                state = "code"
            i += 1

    return "".join(out)


def is_external_or_data_uri(ref: str) -> bool:
    lower = ref.strip().lower()
    return lower.startswith(("http://", "https://", "//", "data:", "blob:", "mailto:", "#"))


def verify_expected_files() -> list[str]:
    errors: list[str] = []
    for rel in EXPECTED_FILES:
        path = ROOT_DIR / rel
        if not path.is_file():
            errors.append(f"Missing expected v2 file: {rel}")
        elif path.stat().st_size == 0:
            errors.append(f"Empty expected v2 file: {rel}")

    for rel in DELETED_V1_FILES:
        if (ROOT_DIR / rel).exists():
            errors.append(f"Deleted v1 file still exists on disk: {rel}")

    return errors


def verify_static_references() -> tuple[list[str], list[Path], list[Path]]:
    errors: list[str] = []
    discovered_css: list[Path] = []
    discovered_js: list[Path] = []

    index_path = ROOT_DIR / "index.html"
    if not index_path.is_file():
        return [f"Missing {index_path}"], discovered_css, discovered_js

    index_text = index_path.read_text(encoding="utf-8")
    parser = HtmlAssetParser()
    parser.feed(index_text)

    for canvas_id in EXPECTED_CANVAS_IDS:
        if canvas_id not in parser.canvas_ids:
            errors.append(f"index.html missing <canvas id='{canvas_id}'>")
    if all(cid in parser.canvas_ids for cid in EXPECTED_CANVAS_IDS):
        actual_order = [cid for cid in parser.canvas_ids if cid in EXPECTED_CANVAS_IDS]
        if actual_order != EXPECTED_CANVAS_IDS:
            errors.append(
                f"index.html canvas stack order mismatch: expected {EXPECTED_CANVAS_IDS}, got {actual_order}"
            )

    for hud_id in EXPECTED_HUD_IDS:
        if hud_id not in parser.element_ids:
            errors.append(f"index.html missing required HUD element id='{hud_id}'")

    for tag, ref in parser.assets:
        if is_external_or_data_uri(ref):
            continue
        clean_ref = ref.split("?", 1)[0].split("#", 1)[0]
        target = (index_path.parent / clean_ref).resolve()
        try:
            target.relative_to(ROOT_DIR.resolve())
        except ValueError:
            errors.append(f"index.html <{tag}> escapes workspace: {ref}")
            continue
        if not target.is_file():
            errors.append(f"index.html <{tag}> missing target: {ref}")
            continue
        if target.suffix == ".css" and target not in discovered_css:
            discovered_css.append(target)
        elif target.suffix == ".js" and target not in discovered_js:
            discovered_js.append(target)

    # Check all CSS files and their local imports/urls
    for css_file in sorted((ROOT_DIR / "styles").rglob("*.css")):
        if css_file not in discovered_css:
            discovered_css.append(css_file)
        css_text = css_file.read_text(encoding="utf-8")
        for regex in (CSS_IMPORT_RE, CSS_URL_RE):
            for match in regex.finditer(css_text):
                ref = match.group(2).strip()
                if not ref or is_external_or_data_uri(ref):
                    continue
                clean_ref = ref.split("?", 1)[0].split("#", 1)[0]
                target = (css_file.parent / clean_ref).resolve()
                if not target.is_file():
                    errors.append(f"{css_file.relative_to(ROOT_DIR)}: broken CSS asset '{ref}'")

    # Check all ES modules and imports
    src_js_files = sorted((ROOT_DIR / "src").rglob("*.js"))
    for js_file in src_js_files:
        if js_file not in discovered_js:
            discovered_js.append(js_file)

        raw = js_file.read_text(encoding="utf-8")
        cleaned = strip_js_comments(raw)
        specifiers = [m.group(2) for m in IMPORT_RE.finditer(cleaned)]
        specifiers.extend(m.group(2) for m in DYNAMIC_IMPORT_RE.finditer(cleaned))

        for spec in specifiers:
            if is_external_or_data_uri(spec):
                continue
            if not (spec.startswith("./") or spec.startswith("../")):
                errors.append(
                    f"{js_file.relative_to(ROOT_DIR)}: non-relative module specifier '{spec}' requires a bundler"
                )
                continue
            target = (js_file.parent / spec).resolve()
            try:
                target.relative_to(ROOT_DIR.resolve())
            except ValueError:
                errors.append(f"{js_file.relative_to(ROOT_DIR)}: import escapes workspace: {spec}")
                continue
            if not target.is_file():
                errors.append(f"{js_file.relative_to(ROOT_DIR)}: broken import '{spec}'")

    # Verify zero dangling references to deleted v1 files across HTML, CSS, JS
    code_files = [index_path] + discovered_css + discovered_js
    for file_path in code_files:
        content = file_path.read_text(encoding="utf-8")
        rel = file_path.relative_to(ROOT_DIR).as_posix()
        for token in DELETED_V1_TOKENS:
            if token in content:
                errors.append(f"{rel}: dangling reference to deleted v1 asset '{token}'")

    return errors, discovered_css, discovered_js


def pick_available_port(preferred: int = 8765) -> int:
    for candidate in (preferred, 0):
        if candidate != 0:
            try:
                with socket.create_connection(("127.0.0.1", candidate), timeout=0.2):
                    continue
            except OSError:
                pass
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind(("127.0.0.1", candidate))
                return int(sock.getsockname()[1])
            except OSError:
                continue
    raise RuntimeError("Unable to bind any local TCP port for smoke test HTTP server")


def wait_for_server(port: int, proc: subprocess.Popen[str], timeout_sec: float = 5.0) -> None:
    deadline = time.monotonic() + timeout_sec
    last_err: OSError | None = None
    while time.monotonic() < deadline:
        rc = proc.poll()
        if rc is not None:
            stderr_out = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(f"http.server exited early with code {rc}: {stderr_out.strip()}")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.3):
                return
        except OSError as exc:
            last_err = exc
            time.sleep(0.05)
    raise TimeoutError(
        f"HTTP server on 127.0.0.1:{port} did not become ready within {timeout_sec}s (last error: {last_err})"
    )


def check_http_assets(css_files: list[Path], js_files: list[Path]) -> list[str]:
    errors: list[str] = []
    port = pick_available_port(8765)
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "http.server",
            str(port),
            "--bind",
            "127.0.0.1",
            "--directory",
            str(ROOT_DIR),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )

    try:
        wait_for_server(port, proc)
        targets: list[tuple[str, tuple[str, ...]]] = [
            ("index.html", ("text/html",)),
        ]
        for path in sorted(set(css_files)):
            rel = path.relative_to(ROOT_DIR).as_posix()
            targets.append((rel, ("text/css",)))
        for path in sorted(set(js_files)):
            rel = path.relative_to(ROOT_DIR).as_posix()
            targets.append((rel, ("application/javascript", "text/javascript")))

        for rel, allowed_types in targets:
            url = f"http://127.0.0.1:{port}/{rel}"
            try:
                with urllib.request.urlopen(url, timeout=3.0) as resp:
                    status = resp.status
                    ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                    body = resp.read()
                    if status != 200:
                        errors.append(f"HTTP {status} for /{rel}")
                    elif ctype not in allowed_types:
                        errors.append(
                            f"Invalid Content-Type '{ctype}' for /{rel} (expected one of {allowed_types})"
                        )
                    elif len(body) == 0:
                        errors.append(f"Empty HTTP body for /{rel}")
                    else:
                        print(f"[HTTP 200] /{rel} ({ctype}, {len(body)} bytes)")
            except urllib.error.URLError as exc:
                errors.append(f"HTTP request failed for /{rel}: {exc}")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2.0)

    return errors


def main() -> int:
    print(f"Running SoraFlow Earth v2/v3 smoke test in {ROOT_DIR}")
    errors: list[str] = []

    file_errors = verify_expected_files()
    errors.extend(file_errors)
    if not file_errors:
        print(f"[OK] All {len(EXPECTED_FILES)} v2/v3 files exist and zero v1 files remain.")

    ref_errors, css_files, js_files = verify_static_references()
    errors.extend(ref_errors)
    if not ref_errors:
        print(
            f"[OK] Static HTML/CSS/ES module import graph & canvas stack verified "
            f"({len(EXPECTED_CANVAS_IDS)} canvases, {len(css_files)} CSS, {len(js_files)} JS modules, 0 dangling v1 refs)."
        )

    http_errors = check_http_assets(css_files, js_files)
    errors.extend(http_errors)

    if errors:
        print("\nSMOKE TEST FAILED:", file=sys.stderr)
        for err in errors:
            print(f" - {err}", file=sys.stderr)
        return 1

    print("\nALL SMOKE TESTS PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
