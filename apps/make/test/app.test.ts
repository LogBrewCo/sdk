import { Glob, file } from "bun";
import { expect, test } from "bun:test";

type Fields = Readonly<Record<string, unknown>>;

const appDir = new URL("../", import.meta.url).pathname;
const tooling = new Set(["bun.lock", "logo.png", "package.json", "tsconfig.json"]);
const apiUrl = "https://api.logbrew.co";
const hiddenHeader = "request.headers.authorization";
const triggerCount = 2;

const appFiles = [...new Glob("**/*").scanSync({ cwd: appDir })].filter(
  (path) => !path.startsWith("node_modules/") && !path.startsWith("test/") && !tooling.has(path),
);
const parsed = new Map(
  await Promise.all(
    appFiles
      .filter((path) => path.endsWith(".json"))
      .map(async (path): Promise<readonly [string, unknown]> => {
        const value: unknown = await file(`${appDir}${path}`).json();
        return [path, value];
      }),
  ),
);

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown): Fields {
  if (!isFields(value)) {
    throw new TypeError(`expected an object, got ${JSON.stringify(value)}`);
  }
  return value;
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`expected an array, got ${JSON.stringify(value)}`);
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(`expected a string, got ${JSON.stringify(value)}`);
  }
  return value;
}

function read(path: unknown): unknown {
  const name = text(path);
  if (!parsed.has(name)) {
    throw new TypeError(`no JSON file ${name}`);
  }
  return parsed.get(name);
}

const manifest = fields(read("makecomapp.json"));
const general = fields(manifest["generalCodeFiles"]);
const components = fields(manifest["components"]);
const modules = fields(components["module"]);
const rpcs = fields(components["rpc"]);
const connection = fields(fields(components["connection"])["logbrew"]);

function codeFiles(component: unknown): Fields {
  return fields(fields(component)["codeFiles"]);
}

function code(component: unknown, kind: string): unknown {
  return read(codeFiles(component)[kind]);
}

function kindOf(module: unknown): unknown {
  return fields(module)["moduleType"];
}

function names(parameters: unknown): readonly string[] {
  return list(parameters).map((parameter) => text(fields(parameter)["name"]));
}

function hidesToken(communication: unknown): boolean {
  return list(fields(fields(communication)["log"])["sanitize"]).includes(hiddenHeader);
}

function responseOf(component: unknown): Fields {
  return fields(fields(code(component, "communication"))["response"]);
}

test("the manifest names every app file once", () => {
  const named = [
    "makecomapp.json",
    ...Object.values(general),
    ...[connection, ...Object.values(rpcs), ...Object.values(modules)].flatMap((component) =>
      Object.values(codeFiles(component)),
    ),
  ]
    .filter((path) => path !== null)
    .map((path) => text(path));

  expect(named.toSorted()).toEqual(appFiles.toSorted());
  expect(new Set(named).size).toBe(named.length);
});

test("the app offers the 4 LogBrew steps and one API call module", () => {
  const labels = Object.values(modules).map((module) => fields(module)["label"]);

  expect(labels).toEqual(["Watch New Issues", "Watch New Alerts", "Send a Log", "Resolve an Issue", "Make an API Call"]);
  expect(Object.values(modules).filter((module) => kindOf(module) === "universal")).toHaveLength(1);
});

test("every request goes to the LogBrew API and keeps the token out of logs", () => {
  const base = fields(read(general["base"]));
  const check = fields(code(connection, "communication"));
  const urls = [...Object.values(rpcs), ...Object.values(modules)].map((component) =>
    text(fields(code(component, "communication"))["url"]),
  );

  expect(base["baseUrl"]).toBe(apiUrl);
  expect(hidesToken(base)).toBe(true);
  expect(text(check["url"]).startsWith(`${apiUrl}/`)).toBe(true);
  expect(hidesToken(check)).toBe(true);
  expect(urls.filter((url) => !url.startsWith("/"))).toEqual(["{{parameters.url}}"]);
});

test("each module fills every field it shows, and its sample has the same fields", () => {
  for (const [name, module] of Object.entries(modules)) {
    const shown = names(code(module, "interface")).toSorted();
    const output = Object.keys(fields(responseOf(module)["output"])).toSorted();
    const sample = Object.keys(fields(code(module, "samples"))).toSorted();

    expect({ name, output }).toEqual({ name, output: shown });
    expect({ name, sample }).toEqual({ name, sample: shown });
  }
});

test("each list of choices loads from an RPC of the app", () => {
  const sources = Object.values(modules)
    .flatMap((module) => list(code(module, kindOf(module) === "trigger" ? "staticParams" : "mappableParams")))
    .map((parameter) => fields(parameter)["options"])
    .filter((options) => typeof options === "string");

  expect(sources.length).toBeGreaterThan(0);
  for (const source of sources) {
    expect(Object.keys(rpcs)).toContain(source.replace("rpc://", ""));
  }
});

test("each trigger has a limit and starts from a date the user picks", () => {
  const triggers = Object.values(modules).filter((module) => kindOf(module) === "trigger");

  expect(triggers).toHaveLength(triggerCount);
  for (const trigger of triggers) {
    const response = responseOf(trigger);

    expect(names(code(trigger, "staticParams"))).toContain("limit");
    expect(response["limit"]).toBe("{{parameters.limit}}");
    expect(fields(response["trigger"])["type"]).toBe("date");
    expect(fields(fields(code(trigger, "epoch"))["response"])["output"]).toHaveProperty("date");
  }
});

test("the module groups list every module once", () => {
  const grouped = list(read(general["groups"])).flatMap((group) => list(fields(group)["modules"]).map((name) => text(name)));

  expect(grouped.toSorted()).toEqual(Object.keys(modules).toSorted());
});
