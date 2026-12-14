import { evaluate, fieldsOf, isEmpty, listOf, property, text, truthy } from "./iml";
import type { Fields } from "./iml";
import { file } from "bun";

type App = Readonly<{ base: Fields; manifest: Fields; origin: string }>;

type Call = Readonly<{ connection: Fields; parameters: Fields; since?: string }>;

type Bundle = Readonly<{ output: unknown; scope: Fields }>;

type Fired = Readonly<{ date: number; id: string; output: unknown }>;

const firstFailure = 400;
const start = 0;
const noLimit = Number.POSITIVE_INFINITY;

async function readJson(path: string): Promise<unknown> {
  const value: unknown = await file(new URL(`../${path}`, import.meta.url)).json();
  return value;
}

async function loadApp(origin: string): Promise<App> {
  const manifest = fieldsOf(await readJson("makecomapp.json"));
  const basePath = text(property(manifest["generalCodeFiles"], "base"));
  return { base: fieldsOf(await readJson(basePath)), manifest, origin };
}

async function code(app: App, path: readonly [string, string, string]): Promise<Fields> {
  const [kind, id, codeType] = path;
  const component = property(property(app.manifest["components"], kind), id);
  const codeFile = property(property(component, "codeFiles"), codeType);
  if (typeof codeFile !== "string") {
    throw new TypeError(`makecomapp.json has no ${codeType} file for ${kind} ${id}`);
  }
  return fieldsOf(await readJson(codeFile));
}

async function moduleRequest(app: App, kind: string, id: string): Promise<Fields> {
  const request = await code(app, [kind, id, "communication"]);
  const url = text(request["url"]);
  return {
    ...request,
    headers: { ...fieldsOf(app.base["headers"]), ...fieldsOf(request["headers"]) },
    response: { ...fieldsOf(app.base["response"]), ...fieldsOf(request["response"]) },
    url: url.startsWith("/") ? `${text(app.base["baseUrl"])}${url}` : url,
  };
}

function strings(value: unknown): Readonly<Record<string, string>> {
  const fields = fieldsOf(value);
  return Object.fromEntries(Object.keys(fields).map((key) => [key, text(fields[key])]));
}

function target(app: App, request: Fields, scope: Fields): URL {
  const api = new URL(text(app.base["baseUrl"]));
  const url = new URL(text(evaluate(request["url"], scope)));
  if (url.origin !== api.origin || url.username !== "") {
    throw new Error(`${url.href} leaves ${api.origin}`);
  }
  const local = new URL(url.pathname.replaceAll(/\/{2,}/gu, "/"), app.origin);
  const query = strings(evaluate(request["qs"], scope));
  for (const key of Object.keys(query).filter((name) => !isEmpty(query[name]))) {
    local.searchParams.set(key, query[key] ?? "");
  }
  return local;
}

function encode(request: Fields, scope: Fields): string | undefined {
  const body = evaluate(request["body"], scope);
  if (body === undefined) {
    return undefined;
  }
  return request["type"] === "text" ? text(body) : JSON.stringify(body);
}

function parseJson(raw: string): unknown {
  const value: unknown = JSON.parse(raw);
  return value;
}

async function send(app: App, request: Fields, scope: Fields): Promise<Fields> {
  const response = await fetch(target(app, request, scope), {
    body: encode(request, scope),
    headers: strings(evaluate(request["headers"], scope)),
    method: text(evaluate(request["method"] ?? "GET", scope)),
  });
  const raw = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes("json") && raw !== "";
  const body = json ? parseJson(raw) : raw;
  return { ...scope, body, headers: Object.fromEntries(response.headers), statusCode: response.status };
}

function withItem(scope: Fields, item: unknown): Fields {
  return { ...scope, item };
}

function bundlesOf(response: Fields, scope: Fields): readonly Bundle[] {
  const { iterate } = response;
  if (iterate === undefined) {
    return [{ output: evaluate(response["output"] ?? "{{body}}", scope), scope }];
  }
  const container = typeof iterate === "string" ? iterate : property(iterate, "container");
  const condition = typeof iterate === "string" ? true : property(iterate, "condition");
  return listOf(evaluate(container, scope))
    .map((item) => withItem(scope, item))
    .filter((itemScope) => truthy(evaluate(condition, itemScope)))
    .map((itemScope) => ({ output: evaluate(response["output"] ?? "{{item}}", itemScope), scope: itemScope }));
}

function refuse(response: Fields, scope: Fields): void {
  const status = scope["statusCode"];
  const message = property(response["error"], "message");
  if (typeof status === "number" && status >= firstFailure) {
    throw new Error(text(evaluate(message, scope)));
  }
}

function pagingLimit(response: Fields, scope: Fields): number {
  const limit = evaluate(response["limit"], scope);
  return response["trigger"] === undefined && typeof limit === "number" ? limit : noLimit;
}

async function execute(app: App, request: Fields, scope: Fields): Promise<readonly Bundle[]> {
  const replyScope = await send(app, request, scope);
  const response = fieldsOf(request["response"]);
  refuse(response, replyScope);
  const bundles = bundlesOf(response, replyScope);
  const limit = pagingLimit(response, scope);
  if (bundles.length >= limit || !truthy(evaluate(property(request["pagination"], "condition"), replyScope))) {
    return bundles;
  }
  const cursor = fieldsOf(evaluate(property(request["pagination"], "qs"), replyScope));
  const next = { ...request, qs: { ...fieldsOf(request["qs"]), ...cursor }, response: { ...response, limit: limit - bundles.length } };
  return [...bundles, ...(await execute(app, next, scope))];
}

function scopeOf(call: Call): Fields {
  return { connection: call.connection, now: new Date(), parameters: call.parameters };
}

function outputs(request: Fields, bundles: readonly Bundle[], call: Call): readonly unknown[] {
  const limit = evaluate(property(request["response"], "limit"), scopeOf(call));
  return bundles.slice(start, typeof limit === "number" ? limit : noLimit).map((bundle) => bundle.output);
}

async function connect(app: App, parameters: Fields): Promise<unknown> {
  const request = await code(app, ["connection", "logbrew", "communication"]);
  const [bundle] = await execute(app, request, { now: new Date(), parameters });
  return evaluate(property(request["response"], "metadata"), bundle?.scope ?? {});
}

async function rpc(app: App, id: string, call: Call): Promise<readonly unknown[]> {
  const request = await moduleRequest(app, "rpc", id);
  return outputs(request, await execute(app, request, scopeOf(call)), call);
}

async function run(app: App, id: string, call: Call): Promise<unknown> {
  const request = await moduleRequest(app, "module", id);
  const [bundle] = await execute(app, request, scopeOf(call));
  return bundle?.output;
}

async function epoch(app: App, id: string, call: Call): Promise<readonly unknown[]> {
  const request = await moduleRequest(app, "module", id);
  const epochCode = await code(app, ["module", id, "epoch"]);
  const merged = { ...request, response: { ...fieldsOf(request["response"]), ...fieldsOf(epochCode["response"]) } };
  return outputs(merged, await execute(app, merged, scopeOf(call)), call);
}

function fire(trigger: unknown, bundle: Bundle): Fired {
  const date = text(evaluate(property(trigger, "date"), bundle.scope));
  return { date: Date.parse(date), id: text(evaluate(property(trigger, "id"), bundle.scope)), output: bundle.output };
}

async function poll(app: App, id: string, call: Call): Promise<readonly unknown[]> {
  const request = await moduleRequest(app, "module", id);
  const trigger = property(request["response"], "trigger");
  const since = Date.parse(call.since ?? "");
  const bundles = await execute(app, request, scopeOf(call));
  const fired = bundles.map((bundle) => fire(trigger, bundle));
  const fresh = [...new Map(fired.map((entry) => [entry.id, entry])).values()]
    .filter((entry) => entry.date > since)
    .toSorted((left, right) => left.date - right.date)
    .map((entry) => ({ output: entry.output, scope: {} }));
  return outputs(request, fresh, call);
}

export { type App, type Call, connect, epoch, loadApp, poll, readJson, rpc, run };
