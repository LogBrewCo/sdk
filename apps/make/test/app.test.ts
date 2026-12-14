import { Glob, file } from "bun";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { apiToken, cursorTime, ingestKey, issueBase, projectId, startFixture } from "./fixture";
import { connect, epoch, loadApp, poll, readJson, rpc, run } from "./runner";
import { fieldsOf, listOf, property } from "./iml";
import { schemaErrors } from "./schemas";

const fixture = startFixture();
const app = await loadApp(fixture.url);
const connection = { apiToken };
const hour = 3_600_000;
const twoDays = 172_800_000;
const watch = { limit: 10, projectId };
const paymentUrl = `https://logbrew.co/dashboard/issues/${issueBase}01`;
const start = 0;
const dropdownIssues = Array.from({ length: 300 }, (_entry, index) => index);
const png = { colorTypeAt: 25, heightAt: 20, rgba: 6, signature: 0x89_50_4E_47_0D_0A_1A_0An, widthAt: 16 } as const;
const makeLogo = { maxBytes: 500_000, maxSide: 2048, minSide: 512 } as const;

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function listedFiles(manifest: unknown): readonly string[] {
  const general = Object.values(fieldsOf(property(manifest, "generalCodeFiles")));
  const components = Object.values(fieldsOf(property(manifest, "components")))
    .flatMap((kind) => Object.values(fieldsOf(kind)))
    .flatMap((component) => Object.values(fieldsOf(property(component, "codeFiles"))));
  return [...general, ...components].filter((path): path is string => typeof path === "string");
}

async function failure(attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "no error";
}

beforeEach(() => {
  fixture.requests.length = 0;
});

afterAll(async () => {
  await fixture.stop();
});

test("every app file passes the Make Apps SDK schemas, and makecomapp.json lists each one", async () => {
  const cwd = new URL("..", import.meta.url).pathname;
  const pattern = ["{general,connections,modules,rpcs}", "**", "*.json"].join("/");
  const found = await Array.fromAsync(new Glob(pattern).scan({ cwd }));
  const onDisk = found.toSorted();
  const listed = listedFiles(await readJson("makecomapp.json"));
  expect(listed.filter((path) => path.endsWith(".json")).toSorted()).toEqual(onDisk);
  expect(listed).toContain("README.md");
  expect(await schemaErrors(["makecomapp.json", ...onDisk])).toEqual([]);
});

test("the connection reads GET /api/projects with the API token and names itself after the projects", async () => {
  expect(await connect(app, connection)).toEqual({ type: "text", value: "Checkout, Archived, Search" });
  expect(fixture.requests).toEqual([
    { authorization: `Bearer ${apiToken}`, body: undefined, method: "GET", path: "/api/projects", query: "" },
  ]);
  const message = await failure(async () => connect(app, { apiToken: "wrong" }));
  expect(message).toBe("[401] Invalid or expired token. send Authorization: Bearer <token>");
});

test("the project dropdown lists active projects, and the issue dropdown pages through the first 300 unresolved issues", async () => {
  const call = { connection, parameters: {} };
  expect(await rpc(app, "listProjects", call)).toEqual([
    { label: "Checkout", value: projectId },
    { label: "Search", value: "project-search" },
  ]);
  const issues = await rpc(app, "listIssues", call);
  expect(issues.map((option) => property(option, "value"))).toEqual(dropdownIssues.map((index) => `unresolved-${String(index)}`));
  expect(issues.at(start)).toEqual({ label: "Unresolved issue 0", value: "unresolved-0" });
  const [, ...pages] = fixture.requests.map((request) => Object.fromEntries(new URLSearchParams(request.query)));
  const filter = { limit: "100", pagination: "cursor", response_version: "7", status: "unresolved" };
  expect(pages).toEqual([
    filter,
    { ...filter, cursor_id: "unresolved-99", cursor_time: cursorTime },
    { ...filter, cursor_id: "unresolved-199", cursor_time: cursorTime },
  ]);
});

test("watch new issues pages through the project and returns issues first seen since the last run, oldest first", async () => {
  const issues = await poll(app, "watchNewIssues", { connection, parameters: watch, since: ago(hour) });
  expect(issues).toMatchObject([
    { id: `${issueBase}01`, occurrence_count: 3, project_id: projectId, severity: "critical", url: paymentUrl },
    { id: `${issueBase}03`, severity: "error", title: "TypeError in checkout" },
  ]);
  const [first, next] = fixture.requests.map((request) => Object.fromEntries(new URLSearchParams(request.query)));
  const filter = { limit: "500", pagination: "cursor", project_id: projectId, response_version: "7", since: "168h" };
  expect(first).toEqual(filter);
  expect(next).toEqual({ ...filter, cursor_id: `${issueBase}02`, cursor_time: cursorTime });
  const limited = await poll(app, "watchNewIssues", { connection, parameters: { ...watch, limit: 1 }, since: ago(hour) });
  expect(limited).toMatchObject([{ id: `${issueBase}01` }]);
  const starts = await epoch(app, "watchNewIssues", { connection, parameters: watch });
  expect(starts).toMatchObject([{ label: "PaymentError: card authorization timed out" }, {}, { label: "TypeError in checkout" }]);
});

test("watch new alerts returns 1 bundle per firing, oldest first up to the limit, and skips rules that never fired", async () => {
  const alerts = await poll(app, "watchNewAlerts", { connection, parameters: watch, since: ago(twoDays) });
  expect(alerts).toMatchObject([
    { name: "Error spike", rule_id: "rule-spike", service: "checkout-api" },
    { environment: "production", kind: "new_issue", name: "New production issue", rule_id: "rule-new-issue" },
  ]);
  const [, latest] = alerts;
  expect(property(latest, "id")).toBe(`rule-new-issue@${String(property(latest, "fired_at"))}`);
  expect(fixture.requests.map((request) => request.path)).toEqual([`/api/projects/${projectId}/alert-rules`]);
  const limited = await poll(app, "watchNewAlerts", { connection, parameters: { ...watch, limit: 1 }, since: ago(twoDays) });
  expect(limited).toMatchObject([{ rule_id: "rule-spike" }]);
  const starts = await epoch(app, "watchNewAlerts", { connection, parameters: watch });
  expect(starts).toMatchObject([{ label: "New production issue" }, { label: "Error spike" }]);
});

test("the Make app logo is a transparent square PNG of 512 to 2048 px and at most 500 kB", async () => {
  const logo = file(new URL("../assets/icon.png", import.meta.url));
  const header = new DataView(await logo.arrayBuffer());
  const width = header.getUint32(png.widthAt);
  expect(header.getBigUint64(start)).toBe(png.signature);
  expect(header.getUint32(png.heightAt)).toBe(width);
  expect(width).toBeGreaterThanOrEqual(makeLogo.minSide);
  expect(width).toBeLessThanOrEqual(makeLogo.maxSide);
  expect(header.getUint8(png.colorTypeAt)).toBe(png.rgba);
  expect(logo.size).toBeLessThanOrEqual(makeLogo.maxBytes);
});

test("send a log posts 1 log line with the ingest key, or with the API token when the connection has none", async () => {
  const parameters = {
    attributes: [{ key: "order_id", value: "A-1001" }],
    environment: "staging",
    level: "error",
    message: "Payment failed",
    projectId,
    release: "scenario-7",
    serviceName: "billing",
  };
  expect(await run(app, "sendLog", { connection: { apiToken, ingestKey }, parameters })).toEqual({ already_accepted: 0, logs: 1 });
  await run(app, "sendLog", { connection, parameters: { message: "Deploy finished", projectId } });
  const version = property(await readJson("package.json"), "version");
  expect(fixture.requests).toMatchObject([
    {
      authorization: `Bearer ${ingestKey}`,
      body: {
        environment: "staging",
        items: [{ data: { attributes: { order_id: "A-1001" }, level: "error", message: "Payment failed", source: "make" }, type: "log" }],
        project_id: projectId,
        release: "scenario-7",
      },
      method: "POST",
      path: "/api/telemetry/ingest",
    },
    {
      authorization: `Bearer ${apiToken}`,
      body: { environment: "production", items: [{ data: { attributes: {}, level: "info" } }], release: "make" },
    },
  ]);
  const [sent] = fixture.requests;
  expect(sent?.body).toMatchObject({ sdk_name: "logbrew-make", sdk_version: version, service_name: "billing" });
  const [item] = listOf(property(sent?.body, "items"));
  const occurredAt = String(property(property(item, "data"), "occurred_at"));
  expect(Date.parse(occurredAt)).toBeGreaterThan(Date.now() - hour);
});

test("resolve an issue marks it resolved and shows the LogBrew error for an unknown issue", async () => {
  const issue = await run(app, "resolveIssue", { connection, parameters: { issueId: `${issueBase}01` } });
  expect(issue).toMatchObject({ id: `${issueBase}01`, severity: "critical", status: "resolved", url: paymentUrl });
  expect(fixture.requests).toEqual([
    {
      authorization: `Bearer ${apiToken}`,
      body: { status: "resolved" },
      method: "PATCH",
      path: `/api/telemetry/issues/${issueBase}01`,
      query: "?response_version=5",
    },
  ]);
  const message = await failure(async () => run(app, "resolveIssue", { connection, parameters: { issueId: "missing" } }));
  expect(message).toBe("[404] Issue not found. Check the issue ID");
});

test("make an API call keeps every path on api.logbrew.co and sends the connection's API token", async () => {
  const reply = await run(app, "makeApiCall", { connection, parameters: { method: "GET", url: "/api/projects" } });
  expect(reply).toMatchObject({ body: [{ name: "Checkout" }, { name: "Archived" }, { name: "Search" }], statusCode: 200 });
  const outside = { method: "GET", url: "https://example.com/api/projects" };
  await failure(async () => run(app, "makeApiCall", { connection, parameters: outside }));
  expect(fixture.requests.map((request) => [request.authorization, request.path])).toEqual([
    [`Bearer ${apiToken}`, "/api/projects"],
    [`Bearer ${apiToken}`, "/https:/example.com/api/projects"],
  ]);
});
