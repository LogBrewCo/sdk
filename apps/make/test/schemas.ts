import { file, write } from "bun";
import { Ajv } from "ajv";
import { readJson } from "./runner";

const makeAppsSdk = "c8290d1342bbde2384914313e2a604c636832025";
const source = `https://raw.githubusercontent.com/integromat/vscode-apps-sdk/${makeAppsSdk}/syntaxes`;
const appSchema = "makecomapp.schema.json";
const schemas: readonly (readonly [string, string])[] = [
  ...[
    "api.json",
    "base.json",
    "enums.json",
    "epoch.json",
    "groups.json",
    "parameters.json",
    "response.json",
    "samples.json",
    "sources.json",
  ].map((name) => [name, `imljson/schemas/${name}`] as const),
  [appSchema, `local-development/schemas/${appSchema}`],
];
const schemaFor: readonly (readonly [RegExp, string])[] = [
  [/\.(?:params|static-params|mappable-params|interface)\.iml\.json$/u, "parameters.json"],
  [/\.communication\.iml\.json$/u, "api.json"],
  [/\.epoch\.iml\.json$/u, "epoch.json"],
  [/\.samples\.iml\.json$/u, "samples.json"],
  [/^general\/base\.iml\.json$/u, "base.json"],
  [/^modules\/groups\.json$/u, "groups.json"],
  [/^makecomapp\.json$/u, appSchema],
];

async function fetchSchema(path: string): Promise<string> {
  const response = await fetch(`${source}/${path}`);
  if (!response.ok) {
    throw new Error(`Make Apps SDK schema ${path} returned HTTP ${String(response.status)}`);
  }
  return response.text();
}

async function download(path: string): Promise<unknown> {
  const cached = file(new URL(`../node_modules/.cache/make-apps-sdk/${makeAppsSdk}/${path}`, import.meta.url));
  const body = (await cached.exists()) ? await cached.text() : await fetchSchema(path);
  await write(cached, body);
  const schema: unknown = JSON.parse(body);
  return schema;
}

async function validator(): Promise<Ajv> {
  const ajv = new Ajv({ allErrors: true, logger: false, strict: false, unicodeRegExp: false });
  const loaded = await Promise.all(schemas.map(async ([name, path]) => [name, await download(path)] as const));
  for (const [name, schema] of loaded) {
    if (typeof schema === "object" && schema !== null) {
      ajv.addSchema(schema, name);
    }
  }
  return ajv;
}

async function schemaErrors(files: readonly string[]): Promise<readonly string[]> {
  const ajv = await validator();
  const results = await Promise.all(
    files.map(async (path) => {
      const [, name] = schemaFor.find(([pattern]) => pattern.test(path)) ?? [];
      const validate = name === undefined ? undefined : ajv.getSchema(name);
      if (validate === undefined) {
        return `${path}: no Make Apps SDK schema`;
      }
      return validate(await readJson(path)) ? "" : ajv.errorsText(validate.errors, { dataVar: path });
    }),
  );
  return results.filter((result) => result !== "");
}

export { schemaErrors };
