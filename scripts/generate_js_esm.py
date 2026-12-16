#!/usr/bin/env python3
"""Write the ES module files of a JavaScript package from its CommonJS files, or check them.

In each package below, the top-level .cjs files are the source. npm `require` loads them. npm
`import`, Deno, and JSR load the .js file this script writes next to each one, so the two module
formats run the same code. Edit the .cjs file, then run `write`.

  generate_js_esm.py write   rewrite each mirrored .js file
  generate_js_esm.py check   fail when a mirrored .js file differs from what `write` produces

A source file holds "use strict", then its require declarations, then code, and ends with one
module.exports object of identifiers and an optional default object. Any other CommonJS form
stops the script, because the ES module could then behave differently.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGES = ("js/logbrew-express", "js/logbrew-fastify")

STRICT = '"use strict";\n\n'
IDENTIFIER = re.compile(r"[A-Za-z_$][\w$]*")
REQUIRE = re.compile(r'const (?P<binding>\{[^}]*\}|[A-Za-z_$][\w$]*) = require\("(?P<source>[^"]+)"\);\n')
REQUIRES = re.compile(f"(?:{REQUIRE.pattern})+")
EXPORTS = re.compile(r"^module\.exports = \{(?P<body>.*)\};\n\Z", re.MULTILINE | re.DOTALL)
DEFAULT = re.compile(r"\n?[ \t]*default: \{(?P<body>[^{}]*)\}")
LOCAL_SOURCE = re.compile(r'"(\./[^"]+)\.cjs"')
COMMONJS = re.compile(r"\brequire\b|\bmodule\.|\bexports\.|__dirname|__filename|\.cjs\b")


@dataclass(frozen=True)
class Import:
    source: str
    default: str | None
    names: tuple[str, ...]
    multiline: bool

    def sort_key(self) -> tuple[int, str]:
        # ESLint sort-imports: declarations with several members come before single-member ones,
        # then the first local name orders them, case-sensitively.
        members = (self.default,) if self.default is not None else self.names
        return (0 if len(members) > 1 else 1, members[0])

    def render(self) -> str:
        if self.default is not None:
            return f'import {self.default} from "{self.source}";\n'
        if self.multiline:
            members = ",\n".join(f"  {name}" for name in self.names)
            return f'import {{\n{members}\n}} from "{self.source}";\n'
        return f'import {{ {", ".join(self.names)} }} from "{self.source}";\n'


class MirrorError(Exception):
    pass


def identifiers(text: str, where: str) -> tuple[str, ...]:
    names = tuple(part.strip() for part in text.split(",") if part.strip())
    for name in names:
        if IDENTIFIER.fullmatch(name) is None:
            raise MirrorError(f"{where}: {name!r} is not a plain identifier")
    return names


def esm_source(source: str) -> str:
    return f"{source[:-4]}.js" if source.startswith("./") and source.endswith(".cjs") else source


def parse_imports(block: str, where: str) -> list[Import]:
    imports = []
    for match in REQUIRE.finditer(block):
        binding = match["binding"]
        source = esm_source(match["source"])
        if binding.startswith("{"):
            names = tuple(sorted(identifiers(binding[1:-1], where)))
            imports.append(Import(source, None, names, "\n" in binding))
        else:
            imports.append(Import(source, binding, (), multiline=False))
    return sorted(imports, key=Import.sort_key)


def render_exports(body: str, imports: list[Import], where: str) -> str:
    default = DEFAULT.search(body)
    exported = set(identifiers(DEFAULT.sub("", body), where))
    # unicorn/prefer-export-from: an imported name is re-exported from its module, not from a local list.
    reexports = [(item.source, [name for name in item.names if name in exported]) for item in imports]
    reexports = [(source, names) for source, names in reexports if names]
    names = sorted(exported.difference(name for _, group in reexports for name in group))
    if not names:
        raise MirrorError(f"{where}: module.exports names no identifiers of its own")
    multiline = "\n" in body
    rendered = ""
    if default is not None:
        lines = default["body"].strip("\n").rstrip().split("\n")
        if any(line and not line.startswith("  ") for line in lines):
            raise MirrorError(f"{where}: the default export object is not indented")
        rendered += "const defaultExport = {\n" + "\n".join(line[2:] for line in lines) + "\n};\n\n"
    rendered += "".join(f'export {{ {", ".join(group)} }} from "{source}";\n' for source, group in reexports)
    if multiline:
        rendered += "export {\n" + ",\n".join(f"  {name}" for name in names) + "\n};\n"
    else:
        rendered += f"export {{ {', '.join(names)} }};\n"
    if default is not None:
        rendered += "export default defaultExport;\n"
    return rendered


def mirror(source: str, where: str, types: str | None) -> str:
    if not source.startswith(STRICT):
        raise MirrorError(f'{where}: the file must start with "use strict" and a blank line')
    rest = source[len(STRICT) :]
    requires = REQUIRES.match(rest)
    block = requires.group(0) if requires is not None else ""
    rest = rest[len(block) :]
    exports = EXPORTS.search(rest)
    if exports is None:
        raise MirrorError(f"{where}: the file must end with one module.exports object")
    code = LOCAL_SOURCE.sub(r'"\1.js"', rest[: exports.start()])
    leftover = COMMONJS.search(code)
    if leftover is not None:
        line = code.count("\n", 0, leftover.start()) + 1
        raise MirrorError(f"{where}: {leftover.group(0)!r} after the require declarations (code line {line})")
    header = f'/* @ts-self-types="./{types}" */\n' if types is not None else ""
    imports = parse_imports(block, where)
    rendered = "".join(item.render() for item in imports)
    return header + rendered + code + render_exports(exports["body"], imports, where)


def mirrors() -> list[tuple[Path, str]]:
    planned = []
    for package in PACKAGES:
        for commonjs in sorted((ROOT / package).glob("*.cjs")):
            types = commonjs.with_suffix(".d.ts")
            where = commonjs.relative_to(ROOT).as_posix()
            text = mirror(commonjs.read_text(encoding="utf-8"), where, types.name if types.exists() else None)
            planned.append((commonjs.with_suffix(".js"), text))
    return planned


def main(arguments: list[str]) -> int:
    if arguments not in (["write"], ["check"]):
        print("usage: generate_js_esm.py write | check", file=sys.stderr)
        return 2
    try:
        planned = mirrors()
    except MirrorError as error:
        print(error, file=sys.stderr)
        return 1
    stale = []
    for path, text in planned:
        current = path.read_text(encoding="utf-8") if path.exists() else None
        if current == text:
            continue
        if arguments == ["write"]:
            path.write_text(text, encoding="utf-8")
        else:
            stale.append(path.relative_to(ROOT).as_posix())
    for path in stale:
        print(f"{path} differs from its .cjs source; run python3 scripts/generate_js_esm.py write", file=sys.stderr)
    return 1 if stale else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
