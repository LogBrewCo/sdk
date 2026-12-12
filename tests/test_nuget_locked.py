from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("nuget_locked", ROOT / "scripts" / "nuget_locked.py")
assert SPEC is not None
nuget_locked = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
sys.modules["nuget_locked"] = nuget_locked
SPEC.loader.exec_module(nuget_locked)


def nupkg(folder: Path, package_id: str, version: str, groups: dict[str, dict[str, str]]) -> Path:
    dependencies = "".join(
        f'<group targetFramework="{framework}">'
        + "".join(f'<dependency id="{name}" version="{value}" />' for name, value in items.items())
        + "</group>"
        for framework, items in groups.items()
    )
    nuspec = (
        '<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd"><metadata>'
        f"<id>{package_id}</id><version>{version}</version><dependencies>{dependencies}</dependencies>"
        "</metadata></package>"
    )
    path = folder / f"{package_id}.{version}.nupkg"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(f"{package_id}.nuspec", nuspec)
    return path


def sha512(path: Path) -> str:
    return base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()


class NuGetLockedTests(unittest.TestCase):
    def test_lock_pins_each_package_the_restore_graph_needs(self) -> None:
        with tempfile.TemporaryDirectory() as folder_name:
            folder = Path(folder_name)
            httpclient = nupkg(folder, "LogBrew.HttpClient", "0.1.9", {
                ".NETStandard2.0": {"LogBrew": "[0.1.14, 0.2.0)"},
                "net8.0": {"LogBrew": "[0.1.14, 0.2.0)", "Microsoft.Extensions.Http": "10.0.15"},
            })
            core = nupkg(folder, "LogBrew", "0.1.14", {"net8.0": {"Microsoft.Extensions.Logging": "10.0.15"}})
            local = {package.id: package for package in map(nuget_locked.read_nupkg, (httpclient, core))}
            compiler = nuget_locked.Package(
                "Microsoft.DotNet.ILCompiler", "10.0.16", "compiler-hash", {},
                {"linux-x64": {"runtime.linux-x64.Microsoft.DotNet.ILCompiler": "10.0.16"}},
            )
            fetched = {
                compiler.id: compiler,
                "runtime.linux-x64.Microsoft.DotNet.ILCompiler": nuget_locked.Package(
                    "runtime.linux-x64.Microsoft.DotNet.ILCompiler", "10.0.16", "runtime-hash", {}, {}),
            }
            template = {"version": 1, "dependencies": {"net10.0": {
                "Microsoft.Extensions.Http": {
                    "type": "Direct", "requested": "[10.0.15, )", "resolved": "10.0.15", "contentHash": "http-hash",
                    "dependencies": {"Microsoft.Extensions.Logging": "10.0.15"},
                },
                "Microsoft.Extensions.Logging": {"type": "Direct", "requested": "[10.0.15, )",
                                                 "resolved": "10.0.15", "contentHash": "logging-hash"},
            }}}
            graph = {"projects": {"/app/app.csproj": {
                "restore": {"projectName": "app", "frameworks": {"net10.0": {"projectReferences": {}}}},
                "frameworks": {"net10.0": {"framework": "net10.0", "dependencies": {
                    "LogBrew.HttpClient": {"target": "Package", "version": "[0.1.9, )"},
                    "Microsoft.DotNet.ILCompiler": {"target": "Package", "version": "[10.0.16, )",
                                                    "autoReferenced": True, "suppressParent": "All"},
                }}},
                "runtimes": {"linux-x64": {"#import": []}},
            }}}

            lock = nuget_locked.compose(graph, "/app/app.csproj", template, local=local, from_feed=set(),
                                        fetch=lambda package_id, version: fetched[package_id])
            httpclient_hash, core_hash = sha512(httpclient), sha512(core)

        self.assertEqual({
            "version": 1,
            "dependencies": {
                "net10.0": {
                    "LogBrew.HttpClient": {
                        "type": "Direct", "requested": "[0.1.9, )", "resolved": "0.1.9",
                        "contentHash": httpclient_hash,
                        "dependencies": {"LogBrew": "[0.1.14, 0.2.0)", "Microsoft.Extensions.Http": "10.0.15"},
                    },
                    "Microsoft.DotNet.ILCompiler": {
                        "type": "Direct", "requested": "[10.0.16, )", "resolved": "10.0.16",
                        "contentHash": "compiler-hash",
                    },
                    "LogBrew": {
                        "type": "Transitive", "resolved": "0.1.14", "contentHash": core_hash,
                        "dependencies": {"Microsoft.Extensions.Logging": "10.0.15"},
                    },
                    "Microsoft.Extensions.Http": {
                        "type": "Transitive", "resolved": "10.0.15", "contentHash": "http-hash",
                        "dependencies": {"Microsoft.Extensions.Logging": "10.0.15"},
                    },
                    "Microsoft.Extensions.Logging": {
                        "type": "Transitive", "resolved": "10.0.15", "contentHash": "logging-hash",
                    },
                },
                "net10.0/linux-x64": {
                    "Microsoft.DotNet.ILCompiler": {
                        "type": "Direct", "requested": "[10.0.16, )", "resolved": "10.0.16",
                        "contentHash": "compiler-hash",
                        "dependencies": {"runtime.linux-x64.Microsoft.DotNet.ILCompiler": "10.0.16"},
                    },
                    "runtime.linux-x64.Microsoft.DotNet.ILCompiler": {
                        "type": "Transitive", "resolved": "10.0.16", "contentHash": "runtime-hash",
                    },
                },
            },
        }, lock)
        self.assertEqual(
            ["LogBrew.HttpClient", "Microsoft.DotNet.ILCompiler", "LogBrew",
             "Microsoft.Extensions.Http", "Microsoft.Extensions.Logging"],
            list(lock["dependencies"]["net10.0"]),
        )

    def test_lock_refuses_a_third_party_package_missing_from_the_lock_file(self) -> None:
        graph = {"projects": {"/app/app.csproj": {
            "restore": {"projectName": "app", "frameworks": {"net8.0": {"projectReferences": {}}}},
            "frameworks": {"net8.0": {"framework": "net8.0", "dependencies": {
                "Unlisted.Package": {"target": "Package", "version": "[1.0.0, )"},
            }}},
        }}}

        def fetch(package_id: str, version: str) -> nuget_locked.Package:
            raise AssertionError(f"fetched {package_id} {version} from the feed")

        with self.assertRaisesRegex(SystemExit, "Unlisted.Package is not in .*packages.lock.json"):
            nuget_locked.compose(graph, "/app/app.csproj", {"dependencies": {}}, local={}, from_feed=set(), fetch=fetch)

    def test_content_hash_ignores_the_signature_that_a_feed_adds(self) -> None:
        unsigned = io.BytesIO()
        with zipfile.ZipFile(unsigned, "w") as archive:
            for name in ("Example.nuspec", "lib/net8.0/Example.dll"):
                archive.writestr(zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0)), name * 20)
        signed = io.BytesIO(unsigned.getvalue())
        with zipfile.ZipFile(signed, "a") as archive:
            archive.writestr(zipfile.ZipInfo(".signature.p7s", (2026, 1, 1, 0, 0, 0)), b"signature")

        self.assertNotEqual(unsigned.getvalue(), signed.getvalue())
        self.assertEqual(
            base64.b64encode(hashlib.sha512(unsigned.getvalue()).digest()).decode(),
            nuget_locked.content_hash(signed.getvalue()),
        )


if __name__ == "__main__":
    unittest.main()
