import { access, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { readField } from "./fields.js";
import { rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

/**
 * @typedef {(method: string, params: Readonly<Record<string, unknown>>, sessionId?: string) => Promise<unknown>} Send
 * @typedef {(method: string, sessionId: string) => Promise<unknown>} WaitFor
 * @typedef {{ readonly close: () => Promise<void>, readonly send: Send, readonly waitFor: WaitFor }} Chrome
 * @typedef {(message: unknown) => void} Listener
 * @typedef {{ readonly reject: (error: Readonly<Error>) => void, readonly resolve: (result: unknown) => void }} Waiter
 * @typedef {{ readonly code: number | undefined, readonly signal: NodeJS.Signals | undefined }} ExitStatus
 * @typedef {{ readonly exitDrainMs?: number, readonly exited?: Readonly<Promise<ExitStatus>>, readonly timeoutMs?: number }} ReadDebuggerUrlOptions
 * @typedef {{
 *   readonly off: ((event: "data", listener: (chunk: unknown) => void) => unknown) & ((event: "end", listener: () => void) => unknown) & ((event: "error", listener: (error: unknown) => void) => unknown),
 *   readonly on: ((event: "data", listener: (chunk: unknown) => void) => unknown) & ((event: "end", listener: () => void) => unknown) & ((event: "error", listener: (error: unknown) => void) => unknown),
 *   readonly readableEnded?: boolean
 * }} StderrStream
 * @typedef {{ readonly onData: (chunk: unknown) => void, readonly onEnd: () => void, readonly onError: (error: unknown) => void }} StderrHandlers
 */

const EMPTY = 0;
const EXIT_DRAIN_MS = 200;
const LAUNCH_TIMEOUT_MS = 60_000;
const MAX_STDERR_LINES = 40;
const LINE_BREAK = /\r?\n/u;
const LISTENING = /DevTools listening on (?<url>ws:\/\/\S+)/u;
const ID_STEP = 1;
/** @type {readonly NodeJS.Signals[]} */
const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"];
const PROFILE_REMOVAL = { force: true, maxRetries: 10, recursive: true, retryDelay: 100 };
const candidates = [
  process.env["CHROME_PATH"] ?? "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
].filter((candidate) => candidate !== "");

/**
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {Promise<string>}
 */
async function findChrome() {
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return candidate;
    }
  }
  throw new Error("Chrome not found. Set CHROME_PATH.");
}

/**
 * @param {string} headline
 * @param {readonly string[]} lines
 * @returns {Error}
 */
function formatFailure(headline, lines) {
  return new Error(lines.length === EMPTY ? headline : `${headline}\nChrome stderr:\n${lines.join("\n")}`);
}

/**
 * @param {ExitStatus | undefined} status
 * @returns {string}
 */
function formatExitHeadline(status) {
  if (status?.code !== undefined) {
    return `Chrome exited with code ${String(status.code)} before it opened DevTools.`;
  }
  if (status?.signal !== undefined) {
    return `Chrome exited with signal ${status.signal} before it opened DevTools.`;
  }
  return "Chrome exited before it opened DevTools.";
}

/**
 * @returns {{ readonly flush: () => string | undefined, readonly push: (chunk: unknown) => string | undefined, readonly tail: () => readonly string[] }}
 */
function createLineBuffer() {
  /** @type {string[]} */
  const recent = [];
  let pending = "";
  /** @param {string} line */
  function consume(line) {
    const url = LISTENING.exec(line)?.groups?.["url"];
    if (url !== undefined) {
      return url;
    }
    const trimmed = line.trim();
    if (trimmed !== "") {
      if (recent.length >= MAX_STDERR_LINES) {
        recent.shift();
      }
      recent.push(trimmed);
    }
    return undefined;
  }
  return {
    flush() {
      const line = pending;
      pending = "";
      return line === "" ? undefined : consume(line);
    },
    push(chunk) {
      pending += String(chunk);
      const parts = pending.split(LINE_BREAK);
      pending = parts.pop() ?? "";
      for (const line of parts) {
        const url = consume(line);
        if (url !== undefined) {
          return url;
        }
      }
      return undefined;
    },
    tail() {
      const trimmed = pending.trim();
      return trimmed === "" ? recent : [...recent, trimmed].slice(-MAX_STDERR_LINES);
    }
  };
}

/**
 * @param {StderrStream} stderr
 * @param {StderrHandlers} handlers
 * @returns {() => void}
 */
function bindStderr(stderr, { onData, onEnd, onError }) {
  stderr.on("data", onData);
  stderr.on("end", onEnd);
  stderr.on("error", onError);
  return () => {
    stderr.off("data", onData);
    stderr.off("end", onEnd);
    stderr.off("error", onError);
  };
}

/**
 * @param {StderrStream} stderr
 * @param {ReadDebuggerUrlOptions} [options]
 * @returns {Promise<string>}
 */
async function readDebuggerUrl(stderr, options = {}) {
  const { exitDrainMs = EXIT_DRAIN_MS, exited, timeoutMs = LAUNCH_TIMEOUT_MS } = options;
  const buffer = createLineBuffer();
  /** @type {PromiseWithResolvers<string>} */
  const result = Promise.withResolvers();
  /** @type {{ detach: (() => void) | undefined, drain: ReturnType<typeof setTimeout> | undefined, ended: boolean, exit: ExitStatus | undefined, launch: ReturnType<typeof setTimeout> | undefined, settled: boolean }} */
  const state = { detach: undefined, drain: undefined, ended: false, exit: undefined, launch: undefined, settled: false };
  /** @param {() => void} action */
  function finish(action) {
    if (!state.settled) {
      state.settled = true;
      clearTimeout(state.launch);
      clearTimeout(state.drain);
      state.detach?.();
      action();
    }
  }
  /** @returns {void} */
  function rejectExit() {
    finish(() => {
      result.reject(formatFailure(formatExitHeadline(state.exit), buffer.tail()));
    });
  }
  /** @param {unknown} error */
  function onError(error) {
    finish(() => {
      result.reject(error instanceof Error ? error : new Error(String(error)));
    });
  }
  /** @returns {void} */
  function onEnd() {
    const url = buffer.flush();
    if (url !== undefined) {
      finish(() => {
        result.resolve(url);
      });
      return;
    }
    state.ended = true;
    if (state.exit !== undefined || exited === undefined) {
      rejectExit();
    } else {
      state.drain = setTimeout(rejectExit, exitDrainMs);
    }
  }
  state.detach = bindStderr(stderr, {
    onData(chunk) {
      const url = buffer.push(chunk);
      if (url !== undefined) {
        finish(() => {
          result.resolve(url);
        });
      }
    },
    onEnd,
    onError
  });
  state.launch = setTimeout(() => {
    if (state.exit !== undefined) {
      rejectExit();
      return;
    }
    finish(() => {
      result.reject(formatFailure(`Chrome did not open DevTools within ${String(timeoutMs)} ms.`, buffer.tail()));
    });
  }, timeoutMs);
  /** @returns {Promise<void>} */
  async function watchExit() {
    if (exited === undefined) {
      return;
    }
    try {
      const status = await exited;
      if (!state.settled) {
        state.exit = status;
        if (state.ended) {
          rejectExit();
        } else {
          state.drain = setTimeout(rejectExit, exitDrainMs);
        }
      }
    } catch (error) {
      onError(error);
    }
  }
  if (exited !== undefined) {
    void watchExit();
  }
  if (stderr.readableEnded === true) {
    onEnd();
  }
  return result.promise;
}

/**
 * @param {Waiter | undefined} waiter
 * @param {unknown} message
 * @returns {void}
 */
function settle(waiter, message) {
  const error = readField(message, "error");
  if (error === undefined) {
    waiter?.resolve(readField(message, "result"));
    return;
  }
  const reason = String(readField(error, "message"));
  waiter?.reject(new Error(reason));
}

/**
 * @returns {{ readonly dispatch: Listener, readonly request: () => { readonly id: number, readonly reply: Promise<unknown> }, readonly waitFor: WaitFor }}
 */
function createProtocol() {
  /** @type {Map<number, Waiter>} */
  const pending = new Map();
  /** @type {Set<Listener>} */
  const listeners = new Set();
  const ids = { next: 0 };
  return {
    dispatch(message) {
      const id = readField(message, "id");
      if (typeof id === "number") {
        settle(pending.get(id), message);
        pending.delete(id);
        return;
      }
      for (const listener of listeners) {
        listener(message);
      }
    },
    request() {
      ids.next += ID_STEP;
      /** @type {PromiseWithResolvers<unknown>} */
      const reply = Promise.withResolvers();
      pending.set(ids.next, reply);
      return { id: ids.next, reply: reply.promise };
    },
    async waitFor(method, sessionId) {
      /** @type {PromiseWithResolvers<unknown>} */
      const event = Promise.withResolvers();
      /** @type {Listener} */
      function listener(message) {
        if (readField(message, "method") === method && readField(message, "sessionId") === sessionId) {
          listeners.delete(listener);
          event.resolve(readField(message, "params"));
        }
      }
      listeners.add(listener);
      return event.promise;
    }
  };
}

/**
 * @param {string} url
 * @returns {Promise<{ readonly close: () => void, readonly send: Send, readonly waitFor: WaitFor }>}
 */
async function connect(url) {
  const socket = new WebSocket(url);
  const { dispatch, request, waitFor } = createProtocol();
  socket.addEventListener("message", (event) => {
    /** @type {unknown} */
    const message = JSON.parse(String(event.data));
    dispatch(message);
  });
  /** @type {PromiseWithResolvers<void>} */
  const open = Promise.withResolvers();
  socket.addEventListener("open", () => {
    open.resolve();
  });
  socket.addEventListener("error", () => {
    open.reject(new Error("Chrome DevTools connection failed"));
  });
  await open.promise;
  return {
    close() {
      socket.close();
    },
    async send(method, params, sessionId) {
      const { id, reply } = request();
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      return reply;
    },
    waitFor
  };
}

/**
 * @param {{ readonly exitCode: number | null, readonly pid?: number | undefined, readonly signalCode: NodeJS.Signals | null }} child
 * @param {string} profile
 * @returns {() => void}
 */
function registerTeardown(child, profile) {
  /** @returns {void} */
  function stopNow() {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      process.kill(-child.pid, "SIGKILL");
    }
    rmSync(profile, PROFILE_REMOVAL);
  }
  /** @type {readonly [NodeJS.Signals, () => void][]} */
  const signalHandlers = SIGNALS.map((signal) => {
    /** @returns {void} */
    function onSignal() {
      stopNow();
      process.kill(process.pid, signal);
    }
    process.once(signal, onSignal);
    return [signal, onSignal];
  });
  process.once("exit", stopNow);
  return () => {
    process.off("exit", stopNow);
    for (const [signal, onSignal] of signalHandlers) {
      process.off(signal, onSignal);
    }
  };
}

/**
 * @returns {Promise<{ readonly exited: Promise<ExitStatus>, readonly stderr: import("node:stream").Readable, readonly stop: () => Promise<void> }>}
 */
async function startChrome() {
  const executable = await findChrome();
  const profile = await mkdtemp(path.join(tmpdir(), "logbrew-bench-chrome-"));
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "about:blank"
    ],
    { detached: true, stdio: ["ignore", "ignore", "pipe"] }
  );
  /** @type {PromiseWithResolvers<ExitStatus>} */
  const exited = Promise.withResolvers();
  child.once("exit", (code, signal) => {
    exited.resolve({ code: code ?? undefined, signal: signal ?? undefined });
  });
  child.once("error", (error) => {
    exited.reject(error);
  });
  const removeTeardown = registerTeardown(child, profile);
  return {
    exited: exited.promise,
    stderr: child.stderr,
    async stop() {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited.promise;
      }
      await rm(profile, PROFILE_REMOVAL);
      removeTeardown();
    }
  };
}

/**
 * @returns {Promise<Chrome>}
 */
async function launchChrome() {
  const { exited, stderr, stop } = await startChrome();
  try {
    const { close, send, waitFor } = await connect(await readDebuggerUrl(stderr, { exited }));
    return {
      async close() {
        close();
        await stop();
      },
      send,
      waitFor
    };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    stderr.resume();
  }
}

export { launchChrome, readDebuggerUrl };
