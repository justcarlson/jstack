#!/usr/bin/env python3
"""Measure source LOC, branches, file count, and AI-slop signals for `distill`.

Stdlib only. Compares the whole target scope before and after a simplification
pass so splitting branches into many tiny helper files cannot disguise zero real
branch reduction.

Commands:
  baseline   snapshot current metrics and hotspots to .distill/baseline.json
  report     print current metrics and top branch/LOC hotspots
  compare    compare current tree against baseline; flags shell-game splits
  self-test  run black-box checks in a temporary repository

Exit codes: 0 ok, 1 check failed (--fail-on-shell-game), 2 usage or config error.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

SCHEMA = "jstack.distill/1"
DEFAULT_BASELINE = Path(".distill/baseline.json")
TINY_FILE_LOC = 25

TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|spec)/|(^|/)test_[^/]*$|[._-](test|spec)\.[A-Za-z0-9]+$"
)
SKIP_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        "vendor",
        ".proof",
        ".distill",
        ".climb",
        "dist",
        "build",
        "__pycache__",
        ".venv",
        "target",
        "coverage",
        ".next",
        "patches",
    }
)

TS_JS_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
PY_EXTS = frozenset({".py"})
GO_EXTS = frozenset({".go"})
RS_EXTS = frozenset({".rs"})
SH_EXTS = frozenset({".sh", ".bash"})
C_LIKE_EXTS = frozenset({".java", ".kt", ".swift", ".c", ".cc", ".cpp", ".h", ".cs"})
HASH_COMMENT_EXTS = PY_EXTS | SH_EXTS | frozenset({".rb"})
SOURCE_SUFFIXES = TS_JS_EXTS | PY_EXTS | GO_EXTS | RS_EXTS | SH_EXTS | C_LIKE_EXTS | frozenset({".rb", ".lua"})

# Branch tokens counted on comment/string-stripped code.
BRANCH_PATTERNS: dict[str, re.Pattern[str]] = {
    "ts": re.compile(r"\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?|(?<=\s)\?(?=\s)"),
    "py": re.compile(r"\b(?:if|elif|for|while|except|case|and|or)\b"),
    "go": re.compile(r"\b(?:if|for|case)\b|&&|\|\|"),
    "rs": re.compile(r"\b(?:if|for|while|loop)\b|&&|\|\||=>"),
    "sh": re.compile(r"\b(?:if|elif|for|while)\b|&&|\|\|"),
    "clike": re.compile(r"\b(?:if|for|while|case|catch)\b|&&|\|\|"),
}

# AI-slop / type-escape signals checked on raw lines (suppression comments live in comments).
SUPPRESSION_RE = re.compile(
    r"@ts-(?:ignore|expect-error|nocheck)\b|"
    r"(?:eslint|oxlint)-disable(?:-next-line|-line)?\b|"
    r"biome-ignore\b|"
    r"#\s*(?:type:\s*ignore|noqa)\b|"
    r"#!?\s*\[\s*allow\(\s*clippy::"
)
# Type-escape and silent-catch patterns checked on comment/string-stripped code.
CODE_SLOP_PATTERNS: dict[str, re.Pattern[str]] = {
    "ts": re.compile(
        r"\bas\s+unknown\s+as\b|"
        r"\bas\s+any\b|"
        r":\s*any\b|"
        r"\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}"
    ),
    "py": re.compile(r"(?m)^\s*except\s*:|:\s*Any\b"),
    "rs": re.compile(r"\.unwrap\(\)"),
    "go": re.compile(r"\binterface\{\s*\}"),
    "sh": re.compile(r"(?!x)x"),
    "clike": re.compile(r"\bcatch\s*\([^)]*\)\s*\{\s*\}"),
}


def language_family(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in TS_JS_EXTS:
        return "ts"
    if ext in PY_EXTS:
        return "py"
    if ext in GO_EXTS:
        return "go"
    if ext in RS_EXTS:
        return "rs"
    if ext in SH_EXTS:
        return "sh"
    if ext in C_LIKE_EXTS:
        return "clike"
    try:
        first = path.read_text(encoding="utf-8", errors="replace").splitlines()[:1]
    except OSError:
        return "clike"
    if first and "python" in first[0]:
        return "py"
    if first and ("sh" in first[0] or "bash" in first[0]):
        return "sh"
    return "clike"


REGEX_PREV_CHARS = frozenset("(,=:![&|?{};~+-*%^<>")
REGEX_PREV_WORDS = frozenset(
    {"return", "case", "throw", "in", "of", "typeof", "void", "delete", "yield", "await", "new", "else", "do"}
)


def _can_start_regex(out: list[str]) -> bool:
    """True when a '/' at the current position can start a JS/TS regex literal."""
    j = len(out) - 1
    while j >= 0 and out[j] in " \t\r\n":
        j -= 1
    if j < 0:
        return True
    ch = out[j]
    if ch in REGEX_PREV_CHARS:
        return True
    if ch.isalnum() or ch in "_$":
        end = j + 1
        while j >= 0 and (out[j].isalnum() or out[j] in "_$"):
            j -= 1
        return "".join(out[j + 1 : end]) in REGEX_PREV_WORDS
    return False


def strip_c_like(text: str, allow_regex: bool = False) -> str:
    """Replace C-style comments, strings, and JS/TS regex bodies with spaces, preserving newlines."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "*":
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    i += 2
                    break
                if text[i] == "\n":
                    out.append("\n")
                i += 1
            continue
        if allow_regex and ch == "/" and nxt not in ("/", "*", "\n", "") and _can_start_regex(out):
            out.append("/")
            i += 1
            in_class = False
            while i < n:
                c = text[i]
                if c == "\n":
                    out.append("\n")
                    i += 1
                    break
                if c == "\\" and i + 1 < n and text[i + 1] != "\n":
                    out.append("  ")
                    i += 2
                    continue
                if c == "[":
                    in_class = True
                elif c == "]":
                    in_class = False
                elif c == "/" and not in_class:
                    out.append("/")
                    i += 1
                    break
                out.append(" ")
                i += 1
            continue
        if ch in ('"', "'", "`"):
            quote = ch
            out.append(quote)
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    if text[i + 1] == "\n":
                        out.append("\n")
                    i += 2
                    continue
                if c == quote:
                    out.append(quote)
                    i += 1
                    break
                if c == "\n" and quote != "`":
                    out.append("\n")
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def strip_hash_lang(text: str, is_python: bool) -> str:
    """Replace hash comments and string contents with spaces, preserving newlines."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "#":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if is_python and text[i : i + 3] in ('"""', "'''"):
            quote = text[i : i + 3]
            out.append("   ")
            i += 3
            while i < n:
                if text[i : i + 3] == quote:
                    out.append("   ")
                    i += 3
                    break
                if text[i] == "\\" and i + 1 < n:
                    if text[i + 1] == "\n":
                        out.append("\n")
                    i += 2
                    continue
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            out.append(quote)
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    if text[i + 1] == "\n":
                        out.append("\n")
                    i += 2
                    continue
                if c == quote:
                    out.append(quote)
                    i += 1
                    break
                if c == "\n":
                    out.append("\n")
                    i += 1
                    break
                out.append(" ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


@dataclass(frozen=True)
class FileMetrics:
    path: str
    lang: str
    loc: int
    branches: int
    slop_signals: int

    def to_dict(self) -> dict[str, object]:
        return {
            "path": self.path,
            "lang": self.lang,
            "loc": self.loc,
            "branches": self.branches,
            "slop_signals": self.slop_signals,
        }


def analyze_file(repo: Path, rel: str) -> FileMetrics:
    full = repo / rel
    raw = full.read_text(encoding="utf-8", errors="replace")
    lang = language_family(full)
    if lang in ("py", "sh") or full.suffix.lower() in HASH_COMMENT_EXTS:
        cleaned = strip_hash_lang(raw, is_python=(lang == "py"))
    else:
        cleaned = strip_c_like(raw, allow_regex=(lang == "ts"))

    loc = sum(1 for line in cleaned.splitlines() if line.strip())
    branches = len(BRANCH_PATTERNS[lang].findall(cleaned))
    slop = len(SUPPRESSION_RE.findall(raw)) + len(CODE_SLOP_PATTERNS[lang].findall(cleaned))
    return FileMetrics(path=rel, lang=lang, loc=loc, branches=branches, slop_signals=slop)


def is_code_file(repo: Path, rel: str) -> bool:
    full = repo / rel
    if not full.is_file():
        return False
    ext = full.suffix.lower()
    if ext:
        return ext in SOURCE_SUFFIXES
    try:
        with full.open("rb") as fh:
            return fh.read(2) == b"#!"
    except OSError:
        return False


def list_repo_files(repo: Path) -> list[str]:
    proc = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        cwd=repo,
        capture_output=True,
        check=False,
    )
    if proc.returncode == 0:
        names = [n for n in proc.stdout.decode("utf-8", "replace").split("\0") if n]
    else:
        names = [str(p.relative_to(repo)) for p in repo.rglob("*") if p.is_file()]
    return sorted(
        n
        for n in set(names)
        if not SKIP_DIRS.intersection(Path(n).parts) and (repo / n).is_file()
    )


def in_paths(rel: str, prefixes: list[str]) -> bool:
    if not prefixes:
        return True
    norm_rel = rel.replace("\\", "/")
    for raw in prefixes:
        p = raw.replace("\\", "/").strip("/")
        if not p or p == ".":
            return True
        if norm_rel == p or norm_rel.startswith(p + "/"):
            return True
    return False


def git_head(repo: Path) -> str | None:
    proc = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 and proc.stdout.strip() else None


def measure(repo: Path, paths: list[str], include_tests: bool = False, top: int = 10) -> dict[str, object]:
    files_metrics: list[FileMetrics] = []
    for rel in list_repo_files(repo):
        if not in_paths(rel, paths):
            continue
        if not include_tests and TEST_PATH.search(rel):
            continue
        if not is_code_file(repo, rel):
            continue
        files_metrics.append(analyze_file(repo, rel))

    hotspots = sorted(files_metrics, key=lambda m: (m.branches, m.loc, m.path), reverse=True)[:top]
    return {
        "schema": SCHEMA,
        "head": git_head(repo),
        "paths": list(paths),
        "include_tests": include_tests,
        "files": len(files_metrics),
        "tiny_files": sum(1 for m in files_metrics if 0 < m.loc <= TINY_FILE_LOC),
        "source_loc": sum(m.loc for m in files_metrics),
        "branches": sum(m.branches for m in files_metrics),
        "slop_signals": sum(m.slop_signals for m in files_metrics),
        "hotspots": [m.to_dict() for m in hotspots],
    }


def ratio_str(before: int, after: int) -> str:
    if before == 0 and after == 0:
        return "0%"
    if before == 0:
        return f"+{after}"
    pct = ((after - before) / before) * 100.0
    if after > 0 and before > after:
        factor = before / after
        return f"{pct:+.1f}% ({factor:.2f}x smaller)"
    return f"{pct:+.1f}%"


def evaluate_diff(before: dict[str, object], after: dict[str, object]) -> dict[str, object]:
    b_loc = int(before["source_loc"])  # type: ignore[arg-type]
    a_loc = int(after["source_loc"])  # type: ignore[arg-type]
    b_br = int(before["branches"])  # type: ignore[arg-type]
    a_br = int(after["branches"])  # type: ignore[arg-type]
    b_files = int(before["files"])  # type: ignore[arg-type]
    a_files = int(after["files"])  # type: ignore[arg-type]
    b_tiny = int(before["tiny_files"])  # type: ignore[arg-type]
    a_tiny = int(after["tiny_files"])  # type: ignore[arg-type]
    b_slop = int(before["slop_signals"])  # type: ignore[arg-type]
    a_slop = int(after["slop_signals"])  # type: ignore[arg-type]

    warnings: list[str] = []
    branch_drop = (b_br - a_br) / b_br if b_br > 0 else 0.0
    file_delta = a_files - b_files
    tiny_delta = a_tiny - b_tiny

    if a_br > b_br:
        warnings.append(
            f"branches grew ({b_br} -> {a_br}, files {b_files} -> {a_files}); "
            "cut branches instead of adding indirection"
        )
    elif (file_delta > 0 or tiny_delta >= 3) and branch_drop < 0.15:
        warnings.append(
            f"shell-game risk: files {b_files} -> {a_files} (tiny files {b_tiny} -> {a_tiny}) "
            f"while branches fell only {branch_drop * 100:.1f}% ({b_br} -> {a_br})"
        )

    return {
        "schema": SCHEMA,
        "before_head": before.get("head"),
        "after_head": after.get("head"),
        "paths": after.get("paths", []),
        "metrics": {
            "source_loc": {"before": b_loc, "after": a_loc, "delta": a_loc - b_loc, "change": ratio_str(b_loc, a_loc)},
            "branches": {"before": b_br, "after": a_br, "delta": a_br - b_br, "change": ratio_str(b_br, a_br)},
            "files": {"before": b_files, "after": a_files, "delta": file_delta, "change": ratio_str(b_files, a_files)},
            "tiny_files": {"before": b_tiny, "after": a_tiny, "delta": tiny_delta, "change": ratio_str(b_tiny, a_tiny)},
            "slop_signals": {"before": b_slop, "after": a_slop, "delta": a_slop - b_slop, "change": ratio_str(b_slop, a_slop)},
        },
        "warnings": warnings,
        "shell_game_detected": bool(warnings),
    }


def format_report(data: dict[str, object]) -> str:
    lines = [
        f"scope: {', '.join(data['paths']) if data['paths'] else '.'} (head {data['head'] or 'none'})",  # type: ignore[arg-type]
        f"files: {data['files']} (tiny <= {TINY_FILE_LOC} LOC: {data['tiny_files']})",
        f"source_loc: {data['source_loc']}  branches: {data['branches']}  slop_signals: {data['slop_signals']}",
    ]
    hotspots = data.get("hotspots") or []
    if hotspots:
        lines.append("")
        lines.append("top hotspots (branches, loc, slop):")
        for h in hotspots:  # type: ignore[attr-defined]
            lines.append(f"  {h['branches']:>4} br | {h['loc']:>5} loc | {h['slop_signals']:>2} slop | {h['path']}")
    return "\n".join(lines)


def format_compare_markdown(diff: dict[str, object]) -> str:
    metrics: dict[str, dict[str, object]] = diff["metrics"]  # type: ignore[assignment]
    scope = ", ".join(diff["paths"]) if diff["paths"] else "."  # type: ignore[arg-type]
    rows = [
        f"### Distill metrics (`{scope}`)",
        "",
        "| Metric | Before | After | Delta | Change |",
        "| --- | ---: | ---: | ---: | --- |",
    ]
    labels = (
        ("source_loc", "Source LOC"),
        ("branches", "Branches"),
        ("files", "Source files"),
        ("tiny_files", f"Tiny files (<= {TINY_FILE_LOC} LOC)"),
        ("slop_signals", "Type-escape / slop signals"),
    )
    for key, label in labels:
        m = metrics[key]
        rows.append(f"| {label} | {m['before']} | {m['after']} | {int(m['delta']):+d} | {m['change']} |")  # type: ignore[arg-type]
    warnings: list[str] = diff["warnings"]  # type: ignore[assignment]
    if warnings:
        rows.append("")
        for w in warnings:
            rows.append(f"- **Warning:** {w}")
    return "\n".join(rows)


def cmd_baseline(args: argparse.Namespace) -> int:
    repo = args.repo.resolve()
    if not repo.is_dir():
        print(f"error: {args.repo} is not a folder", file=sys.stderr)
        return 2
    data = measure(repo, args.paths or [], include_tests=args.include_tests, top=args.top)
    out = args.out if args.out.is_absolute() else repo / args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"wrote {out}")
    print(format_report(data))
    return 0


def cmd_report(args: argparse.Namespace) -> int:
    repo = args.repo.resolve()
    if not repo.is_dir():
        print(f"error: {args.repo} is not a folder", file=sys.stderr)
        return 2
    data = measure(repo, args.paths or [], include_tests=args.include_tests, top=args.top)
    print(json.dumps(data, indent=2, sort_keys=True) if args.json else format_report(data))
    return 0


def cmd_compare(args: argparse.Namespace) -> int:
    repo = args.repo.resolve()
    if not repo.is_dir():
        print(f"error: {args.repo} is not a folder", file=sys.stderr)
        return 2
    base_path = args.baseline if args.baseline.is_absolute() else repo / args.baseline
    if not base_path.is_file():
        print(f"error: baseline {base_path} does not exist; run `baseline` first", file=sys.stderr)
        return 2
    try:
        before = json.loads(base_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"error: cannot read baseline: {exc}", file=sys.stderr)
        return 2
    if not isinstance(before, dict) or before.get("schema") != SCHEMA:
        print(f"error: baseline schema must be {SCHEMA}", file=sys.stderr)
        return 2

    paths = args.paths if args.paths is not None else list(before.get("paths", []))
    include_tests = args.include_tests if args.include_tests is not None else bool(before.get("include_tests", False))
    after = measure(repo, paths, include_tests=include_tests, top=10)
    diff = evaluate_diff(before, after)

    if args.json:
        print(json.dumps(diff, indent=2, sort_keys=True))
    elif args.markdown:
        print(format_compare_markdown(diff))
    else:
        print(format_compare_markdown(diff))

    if args.fail_on_shell_game and diff["shell_game_detected"]:
        return 1
    return 0


def cmd_self_test(_args: argparse.Namespace) -> int:
    """Black-box check of baseline, report, compare, comment stripping, and shell-game detection."""
    checks = 0
    with tempfile.TemporaryDirectory(prefix="distill-test-") as tmp:
        repo = Path(tmp) / "repo"
        (repo / "src").mkdir(parents=True)
        (repo / "tests").mkdir(parents=True)

        # 1. Complex TS file with comments containing fake keywords + slop signals + excluded test file.
        (repo / "src" / "handler.ts").write_text(
            "// if for while && || inside comment must not count\n"
            "/* if (x) { catch {} } */\n"
            "// @ts-ignore\n"
            "export function handle(input: any, flagA?: boolean, flagB?: boolean) {\n"
            "  const msg = 'if for && || inside string';\n"
            "  const x = input as unknown as { ok?: boolean };\n"
            "  if (flagA && !flagB) {\n"
            "    if (x?.ok) {\n"
            "      return x.ok ? msg : 'no';\n"
            "    }\n"
            "  } else if (flagB) {\n"
            "    for (let i = 0; i < 3; i++) {\n"
            "      if (i > 1 || flagA) return 'loop';\n"
            "    }\n"
            "  }\n"
            "  try {\n"
            "    return x.ok ?? 'fallback';\n"
            "  } catch (e) {}\n"
            "}\n",
            encoding="utf-8",
        )
        (repo / "tests" / "handler.test.ts").write_text(
            "if (true) { if (false) {} }\n", encoding="utf-8"
        )

        # Baseline excludes tests by default and strips comments/strings.
        base_file = repo / ".distill" / "baseline.json"
        with contextlib.redirect_stdout(io.StringIO()):
            rc = main(["baseline", "--repo", str(repo), "--paths", "src"])
        assert rc == 0 and base_file.is_file()
        base = json.loads(base_file.read_text(encoding="utf-8"))
        assert base["files"] == 1
        assert base["source_loc"] == 16, base
        # Branches: if, &&, if, ternary ?, else if (if), for, if, ||, ??, catch = 10
        assert base["branches"] == 10, base
        # Slop: @ts-ignore, : any, as unknown as, empty catch = 4
        assert base["slop_signals"] == 4, base
        checks += 1

        # 2. Shell-game test: split the exact same branches across 4 tiny helper files.
        (repo / "src" / "handler.ts").write_text(
            "import { a } from './a';\nimport { b } from './b';\nimport { c } from './c';\n"
            "export function handle(x: unknown, flagA?: boolean, flagB?: boolean) {\n"
            "  return a(x, flagA, flagB) || b(flagA, flagB) || c(x);\n"
            "}\n",
            encoding="utf-8",
        )
        (repo / "src" / "a.ts").write_text(
            "export function a(x: any, flagA?: boolean, flagB?: boolean) {\n"
            "  if (flagA && !flagB) { if (x?.ok) return x.ok ? 'ok' : 'no'; }\n"
            "  return '';\n}\n",
            encoding="utf-8",
        )
        (repo / "src" / "b.ts").write_text(
            "export function b(flagA?: boolean, flagB?: boolean) {\n"
            "  if (flagB) { for (let i = 0; i < 3; i++) { if (i > 1 || flagA) return 'loop'; } }\n"
            "  return '';\n}\n",
            encoding="utf-8",
        )
        (repo / "src" / "c.ts").write_text(
            "export function c(x: any) {\n  try { return x.ok ?? 'fallback'; } catch (e) {}\n}\n",
            encoding="utf-8",
        )
        with contextlib.redirect_stdout(io.StringIO()):
            rc_shell = main(["compare", "--repo", str(repo), "--fail-on-shell-game", "--json"])
        assert rc_shell == 1, "expected shell-game split to fail"
        checks += 1

        # 3. Real distillation: collapse into 1 file with discriminated union, zero slop, >2x fewer branches.
        for name in ("a.ts", "b.ts", "c.ts"):
            (repo / "src" / name).unlink()
        (repo / "src" / "handler.ts").write_text(
            "type Mode = { _tag: 'A'; ok: boolean } | { _tag: 'B' } | { _tag: 'Fallback'; ok?: boolean };\n"
            "export function handle(mode: Mode): string {\n"
            "  switch (mode._tag) {\n"
            "    case 'A': return mode.ok ? 'ok' : 'no';\n"
            "    case 'B': return 'loop';\n"
            "    case 'Fallback': return mode.ok ? 'ok' : 'fallback';\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        with contextlib.redirect_stdout(io.StringIO()):
            rc_clean = main(["compare", "--repo", str(repo), "--fail-on-shell-game", "--markdown"])
        assert rc_clean == 0, "expected distilled code to pass"
        after = measure(repo, ["src"])
        assert after["files"] == 1
        assert after["source_loc"] < base["source_loc"]
        assert after["branches"] < base["branches"]
        assert after["slop_signals"] == 0
        checks += 1

        # 4. Python comment & docstring stripping + branch/slop detection.
        py_file = repo / "src" / "worker.py"
        py_file.write_text(
            '"""if elif for while and or in docstring"""\n'
            "# if x and y:\n"
            "def run(x: Any) -> int:\n"
            "    if x and True:\n"
            "        return 1\n"
            "    elif x or False:\n"
            "        return 2\n"
            "    try:\n"
            "        return 3\n"
            "    except:  # noqa\n"
            "        return 0\n",
            encoding="utf-8",
        )
        py_m = analyze_file(repo, "src/worker.py")
        # Branches: if, and, elif, or, except = 5
        assert py_m.branches == 5, py_m
        # Slop: : Any, bare except:, noqa suppression = 3
        assert py_m.slop_signals == 3, py_m
        checks += 1

        # 5. Apostrophe and backtick inside JS/TS regex literals do not swallow lines.
        rx_file = repo / "src" / "regex.ts"
        rx_file.write_text(
            "const re1 = /can't/;\n"
            "const re2 = /[`]/;\n"
            "const re3 = /(```|~~~)/;\n"
            "export function f(s: string) {\n"
            "  if (re1.test(s) && re2.test(s)) return 1;\n"
            "  if (re3.test(s)) return 2;\n"
            "  return 0;\n"
            "}\n",
            encoding="utf-8",
        )
        rx_m = analyze_file(repo, "src/regex.ts")
        assert rx_m.loc == 8 and rx_m.branches == 3, rx_m
        checks += 1

    print(f"ok: distill-metrics self-test passed ({checks} checks)")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="distill-metrics.py",
        description="Measure source LOC, branches, files, and AI-slop signals.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    b = sub.add_parser("baseline", help="snapshot baseline metrics to JSON")
    b.add_argument("--repo", type=Path, default=Path("."))
    b.add_argument("--paths", nargs="*", help="relative file or folder prefixes to scope")
    b.add_argument("--include-tests", action="store_true")
    b.add_argument("--top", type=int, default=10)
    b.add_argument("--out", type=Path, default=DEFAULT_BASELINE)
    b.set_defaults(func=cmd_baseline)

    r = sub.add_parser("report", help="print current metrics and top hotspots")
    r.add_argument("--repo", type=Path, default=Path("."))
    r.add_argument("--paths", nargs="*", help="relative file or folder prefixes to scope")
    r.add_argument("--include-tests", action="store_true")
    r.add_argument("--top", type=int, default=10)
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=cmd_report)

    c = sub.add_parser("compare", help="compare current tree against baseline")
    c.add_argument("--repo", type=Path, default=Path("."))
    c.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    c.add_argument("--paths", nargs="*", default=None)
    c.add_argument("--include-tests", action="store_true", default=None)
    c.add_argument("--markdown", action="store_true")
    c.add_argument("--json", action="store_true")
    c.add_argument("--fail-on-shell-game", action="store_true")
    c.set_defaults(func=cmd_compare)

    t = sub.add_parser("self-test", help="run black-box self-tests")
    t.set_defaults(func=cmd_self_test)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
