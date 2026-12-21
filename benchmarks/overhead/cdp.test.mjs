import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { readDebuggerUrl } from "./cdp.mjs";
import { spawn } from "node:child_process";
import test from "node:test";

/**
 * @typedef {{ readonly code: number | undefined, readonly signal: NodeJS.Signals | undefined }} ExitStatus
 * @typedef {{ readonly endStreamBeforeExit: boolean, readonly expectedHeadline: RegExp, readonly keepStreamOpen: boolean, readonly label: string, readonly status: ExitStatus }} ExitCase
 */

const STEP = 1;
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const SHORT_DELAY_MS = 15;
const EXIT_DRAIN_MS = 40;
const SHORT_TIMEOUT_MS = 60;
const LONG_TIMEOUT_MS = 5000;
const OVERFLOW_STDERR_LINES = 55;
const RETAINED_STDERR_LINES = 40;
const FIRST_RETAINED_LINE = OVERFLOW_STDERR_LINES - RETAINED_STDERR_LINES;
const LAST_STDERR_LINE = OVERFLOW_STDERR_LINES - STEP;
const EXPECTED_URL = "ws://127.0.0.1:9222/devtools/browser/test-id";

/**
 * @param {number} milliseconds
 * @returns {Promise<void>}
 */
async function delay(milliseconds) {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * @param {ExitCase} item
 * @returns {Promise<void>}
 */
async function runExitCase(item) {
  const stderr = new PassThrough();
  /** @type {PromiseWithResolvers<ExitStatus>} */
  const exited = Promise.withResolvers();
  const started = performance.now();
  const pending = readDebuggerUrl(stderr, {
    exitDrainMs: EXIT_DRAIN_MS,
    exited: exited.promise,
    timeoutMs: LONG_TIMEOUT_MS
  });

  for (let index = 0; index < OVERFLOW_STDERR_LINES; index += STEP) {
    stderr.write(`stderr-line-${String(index)}\n`);
  }
  if (item.endStreamBeforeExit) {
    stderr.end();
    await delay(SHORT_DELAY_MS);
    exited.resolve(item.status);
  } else {
    exited.resolve(item.status);
    if (!item.keepStreamOpen) {
      await delay(SHORT_DELAY_MS);
      stderr.end();
    }
  }

  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof Error, item.label);
    assert.match(error.message, item.expectedHeadline, item.label);
    assert.doesNotMatch(error.message, /stderr-line-0\b/u, item.label);
    assert.match(error.message, new RegExp(`stderr-line-${String(FIRST_RETAINED_LINE)}\\b`, "u"), item.label);
    assert.match(error.message, new RegExp(`stderr-line-${String(LAST_STDERR_LINE)}\\b`, "u"), item.label);
    return true;
  });
  assert.ok(performance.now() - started < LONG_TIMEOUT_MS, `${item.label} waited for launch timeout`);
}

await test("readDebuggerUrl waits for delayed chunked output and EOF without trailing newline", async () => {
  const chunked = new PassThrough();
  const pendingChunked = readDebuggerUrl(chunked, { timeoutMs: LONG_TIMEOUT_MS });
  chunked.write("[warn] starting headless shell\nDevTools listening ");
  await delay(SHORT_DELAY_MS);
  chunked.write(`on ${EXPECTED_URL}\n`);
  assert.equal(await pendingChunked, EXPECTED_URL);

  const withoutNewline = new PassThrough();
  withoutNewline.end(`DevTools listening on ${EXPECTED_URL}`);
  assert.equal(await readDebuggerUrl(withoutNewline, { timeoutMs: LONG_TIMEOUT_MS }), EXPECTED_URL);
});

await test("readDebuggerUrl aborts on early Chrome exit with status and bounded stderr", async () => {
  /** @type {readonly ExitCase[]} */
  const cases = [
    {
      endStreamBeforeExit: true,
      expectedHeadline: /Chrome exited with code 1 before it opened DevTools\./u,
      keepStreamOpen: false,
      label: "non-zero exit code after stderr EOF",
      status: { code: EXIT_ERROR, signal: undefined }
    },
    {
      endStreamBeforeExit: false,
      expectedHeadline: /Chrome exited with code 0 before it opened DevTools\./u,
      keepStreamOpen: false,
      label: "zero exit code",
      status: { code: EXIT_OK, signal: undefined }
    },
    {
      endStreamBeforeExit: false,
      expectedHeadline: /Chrome exited with signal SIGKILL before it opened DevTools\./u,
      keepStreamOpen: true,
      label: "signal exit while grandchild holds stderr open",
      status: { code: undefined, signal: "SIGKILL" }
    }
  ];

  for (const item of cases) {
    await runExitCase(item);
  }
});

await test("readDebuggerUrl reports timeout duration and Chrome stderr instead of an exit error", async () => {
  const stderr = new PassThrough();
  /** @type {PromiseWithResolvers<ExitStatus>} */
  const exited = Promise.withResolvers();
  stderr.write("GPU process slow to start\nwaiting for compositor");

  await assert.rejects(
    readDebuggerUrl(stderr, {
      exitDrainMs: EXIT_DRAIN_MS,
      exited: exited.promise,
      timeoutMs: SHORT_TIMEOUT_MS
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(`Chrome did not open DevTools within ${String(SHORT_TIMEOUT_MS)} ms\\.`, "u"));
      assert.doesNotMatch(error.message, /Chrome exited/u);
      assert.match(error.message, /GPU process slow to start/u);
      assert.match(error.message, /waiting for compositor/u);
      return true;
    }
  );
});

await test("readDebuggerUrl captures real child process exit code and stderr", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "process.stderr.write('missing shared library\\n'); process.exit(42);"],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  /** @type {PromiseWithResolvers<ExitStatus>} */
  const exited = Promise.withResolvers();
  child.once("exit", (code, signal) => {
    exited.resolve({ code: code ?? undefined, signal: signal ?? undefined });
  });

  await assert.rejects(
    readDebuggerUrl(child.stderr, {
      exitDrainMs: EXIT_DRAIN_MS,
      exited: exited.promise,
      timeoutMs: LONG_TIMEOUT_MS
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Chrome exited with code 42 before it opened DevTools\./u);
      assert.match(error.message, /missing shared library/u);
      return true;
    }
  );
});
