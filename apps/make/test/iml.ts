type Fields = Readonly<Record<string, unknown>>;

type Lexeme = Readonly<{ kind: "literal" | "name" | "op"; text: string; value?: unknown }>;

type Cursor = Readonly<{ at: number; lexemes: readonly Lexeme[]; scope: Fields }>;

type Parsed = Readonly<{ at: number; value: unknown }>;

type Arguments = Readonly<{ at: number; values: readonly unknown[] }>;

const lexemePattern = /\s*(?:'(?<literal>[^']*)'|(?<name>[A-Za-z_$][\w$]*)|(?<op>!=|[(),.+]))/guy;
const whole = /^\{\{(?<source>[^{}]*)\}\}$/u;
const part = /\{\{(?<source>[^{}]*)\}\}/gu;
const spread = "{{...}}";
const levels: readonly (readonly string[])[] = [["!="], ["+"]];
const firstLevel = 0;
const here = 0;
const step = 1;
const keywords: ReadonlyMap<string, unknown> = new Map<string, unknown>([["false", false]]);

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function fieldsOf(value: unknown): Fields {
  return isFields(value) ? value : {};
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

const truthy: (value: unknown) => boolean = Boolean;

function text(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return isEmpty(value) ? "" : JSON.stringify(value);
}

function property(value: unknown, key: string): unknown {
  return fieldsOf(value)[key];
}

const functions: Readonly<Record<string, (values: readonly unknown[]) => unknown>> = {
  encodeURL: ([value]) => encodeURIComponent(text(value)),
  if: ([condition, yes, no]) => (truthy(condition) ? yes : no),
  ifempty: ([value, fallback]) => (isEmpty(value) ? fallback : value),
  join: ([list, separator]) => listOf(list).map((entry) => text(entry)).join(text(separator)),
  map: ([list, key]) => listOf(list).map((entry) => property(entry, text(key))),
  toCollection: ([list, key, value]) =>
    Object.fromEntries(listOf(list).map((entry) => [text(property(entry, text(key))), property(entry, text(value))])),
};

function toLexeme(groups: Readonly<Partial<Record<string, string>>>): Lexeme {
  const { literal, name, op } = groups;
  if (literal !== undefined) {
    return { kind: "literal", text: literal, value: literal };
  }
  return op === undefined ? { kind: "name", text: name ?? "" } : { kind: "op", text: op };
}

function lex(source: string): readonly Lexeme[] {
  const lexemes: Lexeme[] = [];
  const pieces: string[] = [];
  for (const match of source.matchAll(lexemePattern)) {
    const [matched] = match;
    pieces.push(matched);
    lexemes.push(toLexeme(match.groups ?? {}));
  }
  if (pieces.join("").length !== source.trimEnd().length) {
    throw new Error(`Unsupported IML expression: ${source}`);
  }
  return lexemes;
}

function at(cursor: Cursor, offset = here): Lexeme | undefined {
  return cursor.lexemes[cursor.at + offset];
}

function isOp(lexeme: Lexeme | undefined, op: string): boolean {
  return lexeme?.kind === "op" && lexeme.text === op;
}

function apply(op: string, left: unknown, right: unknown): unknown {
  if (op === "!=") {
    return left !== right;
  }
  return typeof left === "number" && typeof right === "number" ? left + right : text(left) + text(right);
}

const grammar = {
  argumentsOf(cursor: Cursor, values: readonly unknown[]): Arguments {
    if (isOp(at(cursor), ")")) {
      return { at: cursor.at + step, values };
    }
    const value = grammar.binary(cursor, firstLevel);
    const after = { ...cursor, at: value.at };
    const next = isOp(at(after), ",") ? { ...after, at: after.at + step } : after;
    return grammar.argumentsOf(next, [...values, value.value]);
  },

  binary(cursor: Cursor, level: number): Parsed {
    if (levels[level] === undefined) {
      return grammar.members(grammar.primary(cursor), cursor);
    }
    const left = grammar.binary(cursor, level + step);
    return grammar.binaryRest({ ...cursor, at: left.at }, level, left.value);
  },

  binaryRest(cursor: Cursor, level: number, left: unknown): Parsed {
    const lexeme = at(cursor);
    if (lexeme?.kind !== "op" || !(levels[level] ?? []).includes(lexeme.text)) {
      return { at: cursor.at, value: left };
    }
    const right = grammar.binary({ ...cursor, at: cursor.at + step }, level + step);
    return grammar.binaryRest({ ...cursor, at: right.at }, level, apply(lexeme.text, left, right.value));
  },

  members(parsed: Parsed, cursor: Cursor): Parsed {
    const after = { ...cursor, at: parsed.at };
    const name = at(after, step);
    if (!isOp(at(after), ".") || name?.kind !== "name") {
      return parsed;
    }
    return grammar.members({ at: parsed.at + step + step, value: property(parsed.value, name.text) }, cursor);
  },

  name(cursor: Cursor, name: string): Parsed {
    const next = { ...cursor, at: cursor.at + step };
    const call = functions[name];
    if (call !== undefined && isOp(at(next), "(")) {
      const values = grammar.argumentsOf({ ...next, at: next.at + step }, []);
      return { at: values.at, value: call(values.values) };
    }
    return { at: next.at, value: keywords.has(name) ? keywords.get(name) : cursor.scope[name] };
  },

  primary(cursor: Cursor): Parsed {
    const lexeme = at(cursor);
    if (lexeme?.kind === "literal") {
      return { at: cursor.at + step, value: lexeme.value };
    }
    if (lexeme?.kind !== "name") {
      throw new Error("Unsupported IML expression");
    }
    return grammar.name(cursor, lexeme.text);
  },
};

function expression(source: string, scope: Fields): unknown {
  const lexemes = lex(source);
  const parsed = grammar.binary({ at: here, lexemes, scope }, firstLevel);
  if (parsed.at !== lexemes.length) {
    throw new Error(`Unsupported IML expression: ${source}`);
  }
  return parsed.value;
}

function evaluate(template: unknown, scope: Fields): unknown {
  if (typeof template === "string") {
    const source = whole.exec(template)?.groups?.["source"];
    return source === undefined
      ? template.replaceAll(part, (_match, inner: string) => text(expression(inner, scope)))
      : expression(source, scope);
  }
  if (Array.isArray(template)) {
    return template.map((entry: unknown) => evaluate(entry, scope));
  }
  if (!isFields(template)) {
    return template;
  }
  return Object.fromEntries(
    Object.keys(template).flatMap((key) => {
      const resolved = evaluate(template[key], scope);
      if (key === spread) {
        return Object.entries(fieldsOf(resolved));
      }
      return resolved === undefined ? [] : [[key, resolved]];
    }),
  );
}

export { type Fields, evaluate, fieldsOf, isEmpty, listOf, property, text, truthy };
