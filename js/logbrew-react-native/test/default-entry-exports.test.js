import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sdkRoot = path.resolve(packageRoot, "../logbrew-js");

function readmeRootImports() {
  const readme = fs.readFileSync(path.join(packageRoot, "README.md"), "utf8");
  const imports = new Set();
  const pattern = /import\s*\{([^}]+)\}\s*from\s*["']@logbrew\/react-native["']/gu;
  for (const match of readme.matchAll(pattern)) {
    for (const part of match[1].split(",")) {
      const symbol = part.trim().replace(/^type\s+/u, "").split(/\s+as\s+/u)[0]?.trim();
      if (symbol) {
        imports.add(symbol);
      }
    }
  }
  return [...imports].sort();
}

async function withInstalledPackage(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "logbrew-rn-default-entry-"));
  const nodeModules = path.join(root, "node_modules");
  const packageDir = path.join(nodeModules, "@logbrew", "react-native");
  try {
    fs.mkdirSync(path.dirname(packageDir), { recursive: true });
    fs.cpSync(packageRoot, packageDir, {
      recursive: true,
      filter: (source) => !source.includes(`${path.sep}node_modules${path.sep}`)
    });
    fs.symlinkSync(sdkRoot, path.join(nodeModules, "@logbrew", "sdk"), "dir");
    const reactDir = path.join(nodeModules, "react");
    fs.mkdirSync(reactDir, { recursive: true });
    fs.writeFileSync(
      path.join(reactDir, "package.json"),
      JSON.stringify({ name: "react", version: "18.0.0", main: "index.cjs", types: "index.d.ts" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(reactDir, "index.cjs"),
      "module.exports={createContext(value){return {_currentValue:value,Provider:function Provider(){},Consumer:function Consumer(){}}},createElement(type,props,...children){return {type,props:{...(props||{}),children}}},useContext(context){return context._currentValue},useMemo(factory){return factory()}};\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(reactDir, "index.d.ts"),
      "export type ReactNode = unknown;\nexport type ReactElement<P = unknown> = { props: P };\nexport type FC<P = Record<string, never>> = (props: P) => ReactNode;\n",
      "utf8"
    );
    return await callback({ packageDir, root });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("default Node ESM and CommonJS entries resolve every README root import without loading react-native", async () => {
  const symbols = readmeRootImports();
  for (const requiredSymbol of [
    "purgeLogBrewReactNativePersistentQueue",
    "installLogBrewAndroidNativeDiagnostics",
    "installLogBrewReactNativePromiseRejectionTracker"
  ]) {
    assert.equal(symbols.includes(requiredSymbol), true, `expected README to import ${requiredSymbol}`);
  }

  await withInstalledPackage(async ({ packageDir }) => {
    const esm = await import(pathToFileURL(path.join(packageDir, "index.js")));
    const cjs = createRequire(import.meta.url)(path.join(packageDir, "index.cjs"));

    for (const symbol of symbols) {
      assert.equal(typeof esm[symbol], "function", `ESM default entry missing ${symbol}`);
      assert.equal(typeof cjs[symbol], "function", `CJS default entry missing ${symbol}`);
      assert.equal(typeof esm.default[symbol], "function", `default export missing ${symbol}`);
    }

    assert.throws(
      () => esm.purgeLogBrewReactNativePersistentQueue({}),
      (error) => error.code === "configuration_error"
    );
    assert.throws(
      () => esm.purgeLogBrewReactNativePersistentQueue({ clientKey: "LOGBREW_CLIENT_KEY" }),
      (error) => error.code === "configuration_error" && /linked LogBrew native module/u.test(error.message)
    );
    assert.throws(
      () => esm.installLogBrewAndroidNativeDiagnostics({}),
      (error) => error.code === "unsupported_platform"
    );
  });
});

test("default TypeScript entry typechecks README root imports without customConditions", async () => {
  const symbols = readmeRootImports();
  await withInstalledPackage(({ root }) => {
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "consumer", private: true, type: "module" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          lib: ["ES2022"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          strict: true,
          target: "ES2022"
        },
        include: ["consumer.ts"]
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(root, "consumer.ts"),
      [
        "import type { EventStore } from \"@logbrew/sdk\";",
        `import LogBrewReactNative, { ${symbols.join(", ")} } from "@logbrew/react-native";`,
        "",
        `const imported = [${symbols.join(", ")}];`,
        "void imported;",
        "const client = createLogBrewReactNativeClient({",
        "  clientKey: \"LOGBREW_CLIENT_KEY\",",
        "  persistentQueue: \"required\"",
        "});",
        "purgeLogBrewReactNativePersistentQueue({ clientKey: \"LOGBREW_CLIENT_KEY\" });",
        "installLogBrewAndroidNativeDiagnostics({",
        "  clientKey: \"LOGBREW_CLIENT_KEY\",",
        "  environment: \"production\",",
        "  fatalHandlerOwnership: \"logbrew\",",
        "  projectId: \"550e8400-e29b-41d4-a716-446655440000\",",
        "  release: \"com.example.app@1.2.3+45\",",
        "  service: \"android-app\"",
        "});",
        "installLogBrewReactNativePromiseRejectionTracker({ client, takeOwnership: true });",
        "type AcceptsBothStores<Config> = {",
        "  clientKey: string;",
        "  eventStore: EventStore;",
        "  persistentQueue: \"auto\";",
        "} extends Config ? true : false;",
        "const namedRejectsBoth: AcceptsBothStores<Parameters<typeof createLogBrewReactNativeClient>[0]> = false;",
        "const defaultRejectsBoth: AcceptsBothStores<Parameters<typeof LogBrewReactNative.createLogBrewReactNativeClient>[0]> = false;",
        "void namedRejectsBoth;",
        "void defaultRejectsBoth;"
      ].join("\n"),
      "utf8"
    );

    execFileSync("bun", ["check", "--project", path.join(root, "tsconfig.json")], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe"
    });
  });
});
