import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { publishPackage, readManifest } from "./publish.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { tmpdir } from "node:os";

/**
 * @import { IncomingMessage, ServerResponse } from "node:http"
 * @typedef {{ readonly body: unknown, readonly method: string, readonly pathname: string }} CapturedRequest
 * @typedef {{ readonly packageDir: string, readonly packageName: string, readonly readmeContent: string | undefined, readonly readmeFile?: string }} FixturePackage
 * @typedef {{ readonly close: () => void, readonly requests: readonly CapturedRequest[], readonly url: string }} RegistryStub
 * @typedef {{ readonly registry: RegistryStub, readonly scratchDir: string, readonly workspace: string }} TestHarness
 */

const EPHEMERAL_PORT = 0;
const FIRST_REQUEST = 0;
const HTTP_OK = 200;
const LOWER_README = "# @logbrew/readme-lowercase\n\nLowercase filename support.\n";
const NO_REQUESTS = 0;
const SECOND_REQUEST = 1;
const TWO_REQUESTS = 2;
const UPPER_README = "# @logbrew/readme-fixture\n\nFull package documentation.\n";

/**
 * @param {unknown} value
 * @returns {value is Readonly<Record<string, unknown>>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 * @param {(captured: CapturedRequest) => void} recordRequest
 * @returns {void}
 */
function handleRegistryRequest(request, response, recordRequest) {
  /** @type {Buffer[]} */
  const chunks = [];
  request.on("data", (chunk) => {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    }
  });
  request.on("end", () => {
    /** @type {unknown} */
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    recordRequest({
      body,
      method: request.method ?? "",
      pathname: request.url ?? ""
    });
    response.writeHead(HTTP_OK, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
}

/**
 * @returns {Promise<RegistryStub>}
 */
async function startRegistryStub() {
  /** @type {CapturedRequest[]} */
  const requests = [];
  const server = createServer((request, response) => {
    handleRegistryRequest(request, response, (captured) => {
      requests.push(captured);
    });
  });
  server.listen(EPHEMERAL_PORT, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new TypeError("Registry stub requires a TCP port");
  }
  return {
    close() {
      server.closeAllConnections();
      server.close();
    },
    requests,
    url: `http://127.0.0.1:${String(address.port)}/`
  };
}

/**
 * @param {string} prefix
 * @param {(harness: TestHarness) => Promise<void>} run
 * @returns {Promise<void>}
 */
async function withHarness(prefix, run) {
  const workspace = await mkdtemp(path.join(tmpdir(), prefix));
  const scratchDir = path.join(workspace, "scratch");
  const registry = await startRegistryStub();
  try {
    await mkdir(scratchDir, { recursive: true });
    await run({ registry, scratchDir, workspace });
  } finally {
    registry.close();
    await rm(workspace, { force: true, recursive: true });
  }
}

/**
 * @param {FixturePackage} fixture
 * @returns {Promise<void>}
 */
async function writeFixturePackage({ packageDir, packageName, readmeContent, readmeFile = "README.md" }) {
  await mkdir(path.join(packageDir, "examples"), { recursive: true });
  await writeFile(
    path.join(packageDir, "package.json"),
    `${JSON.stringify({ main: "index.js", name: packageName, version: "1.2.3" })}\n`
  );
  await writeFile(path.join(packageDir, "index.js"), "export const ok = true;\n");
  await writeFile(path.join(packageDir, "examples", "README.md"), "# Nested example README\n");
  if (readmeContent !== undefined) {
    await writeFile(path.join(packageDir, readmeFile), readmeContent);
  }
}

/**
 * @param {unknown} packument
 * @param {string} version
 * @returns {Readonly<Record<string, unknown>>}
 */
function readVersionEntry(packument, version) {
  if (!isRecord(packument)) {
    throw new TypeError("Registry request body must be a JSON object");
  }
  const { versions } = packument;
  if (!isRecord(versions)) {
    throw new TypeError("Registry packument must contain versions");
  }
  const entry = versions[version];
  if (!isRecord(entry)) {
    throw new TypeError(`Registry packument must contain version ${version}`);
  }
  return entry;
}

/**
 * @param {TestHarness} harness
 * @param {string} packageDir
 * @returns {Promise<string>}
 */
async function publishFixture({ registry, scratchDir }, packageDir) {
  const manifest = await readManifest(packageDir);
  return publishPackage(
    { grant: "test-publish-grant", manifest, packageDir },
    scratchDir,
    { provenance: false, registry: registry.url }
  );
}

/**
 * @param {CapturedRequest | undefined} request
 * @param {{ readonly pathname: string, readonly readme: string, readonly readmeFilename: string }} expected
 * @returns {void}
 */
function assertPublishedReadme(request, expected) {
  expect(request?.method).toBe("PUT");
  expect(request?.pathname).toBe(expected.pathname);
  const versionEntry = readVersionEntry(request?.body, "1.2.3");
  expect(versionEntry["readme"]).toBe(expected.readme);
  expect(versionEntry["readmeFilename"]).toBe(expected.readmeFilename);
}

test("publishes packed tarball README metadata to the npm registry", async () => {
  await withHarness("logbrew-npm-publish-test-", async (harness) => {
    const upperDir = path.join(harness.workspace, "upper");
    const lowerDir = path.join(harness.workspace, "lower");
    await writeFixturePackage({ packageDir: upperDir, packageName: "@logbrew/readme-fixture", readmeContent: UPPER_README });
    await writeFixturePackage({ packageDir: lowerDir, packageName: "@logbrew/readme-lowercase", readmeContent: LOWER_README, readmeFile: "readme.md" });
    await publishFixture(harness, upperDir);
    await publishFixture(harness, lowerDir);
    expect(harness.registry.requests).toHaveLength(TWO_REQUESTS);
    assertPublishedReadme(harness.registry.requests[FIRST_REQUEST], { pathname: "/@logbrew%2freadme-fixture", readme: UPPER_README, readmeFilename: "README.md" });
    assertPublishedReadme(harness.registry.requests[SECOND_REQUEST], { pathname: "/@logbrew%2freadme-lowercase", readme: LOWER_README, readmeFilename: "readme.md" });
  });
});

test("rejects packed tarballs without a non-empty top-level README before contacting the registry", async () => {
  await withHarness("logbrew-npm-publish-missing-readme-", async (harness) => {
    const missingDir = path.join(harness.workspace, "missing");
    const emptyDir = path.join(harness.workspace, "empty");
    await writeFixturePackage({ packageDir: missingDir, packageName: "@logbrew/no-readme", readmeContent: undefined });
    await writeFixturePackage({ packageDir: emptyDir, packageName: "@logbrew/empty-readme", readmeContent: "   \n\t  " });
    await assert.rejects(async () => publishFixture(harness, missingDir), /missing a README/u);
    await assert.rejects(async () => publishFixture(harness, emptyDir), /empty README\.md/u);
    expect(harness.registry.requests).toHaveLength(NO_REQUESTS);
  });
});
