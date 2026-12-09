import { rmSync } from "node:fs";
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(import.meta.url);
const noop = () => Promise.resolve();

let packagePromise;

export function loadBrowserPackage() {
  if (!packagePromise) {
    packagePromise = installBrowserPackage();
  }
  return packagePromise;
}

export async function importBrowserPackage(entry = "index.js") {
  const packages = await loadBrowserPackage();
  return {
    imported: entry === "index.cjs" ? packages.commonJs : packages.esm,
    removeTempDir: noop
  };
}

async function installBrowserPackage() {
  const tempDir = await mkdtemp(join(tmpdir(), "logbrew-browser-test-"));
  process.once("exit", () => {
    rmSync(tempDir, { force: true, recursive: true });
  });
  const scopeDir = join(tempDir, "node_modules", "@logbrew");
  const browserDir = join(scopeDir, "browser");
  await mkdir(scopeDir, { recursive: true });
  await cp(resolve(repoRoot, "js/logbrew-js"), join(scopeDir, "sdk"), { recursive: true });
  await cp(resolve(repoRoot, "js/logbrew-browser"), browserDir, { recursive: true });
  const esm = await import(pathToFileURL(join(browserDir, "index.js")));
  const commonJs = require(join(browserDir, "index.cjs"));
  return { commonJs, esm };
}

export function createMemoryStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    removeItem(key) {
      values.delete(key);
    },
    setItem(key, value) {
      values.set(key, String(value));
    }
  };
}
