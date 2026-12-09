import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsDir = path.resolve(packageDir, "..");

const inertReact = [
  "class Component { constructor(props) { this.props = props; } setState() {} }",
  "module.exports = { Component, createContext() { return {}; }, createElement() { return null; }, useContext() {}, useEffect() {}, useRef() { return {}; } };",
  ""
].join("\n");

// Runs each effect at once, as React does after a commit, and provides the client from globalThis.
export const effectReact = [
  "class Component { constructor(props) { this.props = props; } setState() {} }",
  "module.exports = { Component, createContext() { return {}; }, createElement() { return null; },",
  "  useContext() { return globalThis.logbrewClient; }, useEffect(effect) { effect(); }, useRef(current) { return { current }; } };",
  ""
].join("\n");

// Runs a consumer against the package with a minimal React stand-in, from both module formats.
export function runConsumer(source, extension, reactSource = inertReact) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "logbrew-react-root-"));
  try {
    const scope = path.join(root, "node_modules", "@logbrew");
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(path.join(jsDir, "logbrew-js"), path.join(scope, "sdk"), "dir");
    fs.symlinkSync(packageDir, path.join(scope, "react"), "dir");
    fs.symlinkSync(path.join(jsDir, "logbrew-browser"), path.join(scope, "browser"), "dir");
    const react = path.join(root, "node_modules", "react");
    fs.mkdirSync(react, { recursive: true });
    fs.writeFileSync(path.join(react, "package.json"), JSON.stringify({ name: "react", main: "index.js" }));
    fs.writeFileSync(path.join(react, "index.js"), reactSource);
    fs.writeFileSync(path.join(root, `consumer.${extension}`), source);
    return spawnSync(process.execPath, ["--preserve-symlinks", path.join(root, `consumer.${extension}`)], {
      cwd: root,
      encoding: "utf8"
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
