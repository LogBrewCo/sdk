import { serve } from "bun";

type Recorded = Readonly<{ authorization: string; body: unknown; method: string; path: string; query: string }>;

type Fixture = Readonly<{ requests: Recorded[]; stop: () => Promise<void>; url: string }>;

const apiToken = "lbw_pat_fixture";
const ingestKey = "lbw_ingest_fixture";
const projectId = "11111111-1111-4111-8111-111111111111";
const issueBase = "22222222-2222-4222-8222-2222222222";
const minute = 60_000;
const day = 86_400_000;
const occurrences = 3;
const unresolvedCount = 500;
const step = 1;
const httpStatus = { notFound: 404, ok: 200, unauthorized: 401 } as const;

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function issue(suffix: string, title: string, firstSeenAt: string): Readonly<Record<string, unknown>> {
  return {
    environment: "production",
    first_seen_at: firstSeenAt,
    id: `${issueBase}${suffix}`,
    last_seen_at: ago(minute),
    message: `${title} message`,
    occurrence_count: occurrences,
    project_id: projectId,
    release: "api@1.2.3",
    service_name: "checkout-api",
    severity: "error",
    status: "unresolved",
    title,
    triage: null,
  };
}

const payment = {
  ...issue("01", "PaymentError: card authorization timed out", ago(minute + minute)),
  triage: { effective_severity: "critical" },
};

const cursorTime = ago(minute);

const firstPage = {
  issues: [payment, issue("02", "Old TimeoutError seen again", ago(occurrences * day))],
  next_cursor: { id: `${issueBase}02`, time: cursorTime },
};

const lastPage = { issues: [issue("03", "TypeError in checkout", ago(minute))], next_cursor: null };

const backlog: readonly Readonly<{ id: string; title: string }>[] = Array.from({ length: unresolvedCount }, (_entry, index) => ({
  id: `unresolved-${String(index)}`,
  title: `Unresolved issue ${String(index)}`,
}));

function issuesPage(search: string): unknown {
  const query = new URLSearchParams(search);
  if (query.get("status") !== "unresolved") {
    return query.has("cursor_id") ? lastPage : firstPage;
  }
  const from = backlog.findIndex((entry) => entry.id === query.get("cursor_id")) + step;
  const issues = backlog.slice(from, from + Number(query.get("limit")));
  const last = issues.at(-step);
  const more = last !== undefined && from + issues.length < backlog.length;
  return { issues, next_cursor: more ? { id: last.id, time: cursorTime } : null };
}

function rule(id: string, name: string, lastFiredAt: string | null): Readonly<Record<string, unknown>> {
  return { environment: null, id, kind: "event_count", last_fired_at: lastFiredAt, name, project_id: projectId, service: null };
}

const rules = [
  { ...rule("rule-new-issue", "New production issue", ago(minute)), environment: "production", kind: "new_issue" },
  rule("rule-quiet", "Never fired", null),
  { ...rule("rule-spike", "Error spike", ago(day)), service: "checkout-api" },
];

const projects = [
  { id: projectId, is_active: true, name: "Checkout" },
  { id: "project-archived", is_active: false, name: "Archived" },
  { id: "project-search", is_active: true, name: "Search" },
];

const routes: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["GET /api/projects", projects],
  [`GET /api/projects/${projectId}/alert-rules`, { project_id: projectId, rules }],
  [`PATCH /api/telemetry/issues/${issueBase}01`, { ...payment, status: "resolved" }],
  ["POST /api/telemetry/ingest", { actions: 0, already_accepted: 0, issues: 0, logs: 1, trace_spans: 0 }],
]);

function refuse(status: number, error: string, next: string): Response {
  return Response.json({ code: status === httpStatus.unauthorized ? "invalid_token" : "not_found", error, next }, { status });
}

function route(request: Recorded): Response {
  const key = `${request.method} ${request.path}`;
  const keys = key === "POST /api/telemetry/ingest" ? [apiToken, ingestKey] : [apiToken];
  if (!keys.some((known) => request.authorization === `Bearer ${known}`)) {
    return refuse(httpStatus.unauthorized, "Invalid or expired token", "send Authorization: Bearer <token>");
  }
  if (key === "GET /api/telemetry/issues") {
    return Response.json(issuesPage(request.query), { status: httpStatus.ok });
  }
  const body = routes.get(key);
  return body === undefined
    ? refuse(httpStatus.notFound, "Issue not found", "Check the issue ID")
    : Response.json(body, { status: httpStatus.ok });
}

function startFixture(): Fixture {
  const requests: Recorded[] = [];
  const server = serve({
    async fetch(request: Request) {
      const url = new URL(request.url);
      const raw = await request.text();
      const body: unknown = raw === "" ? undefined : JSON.parse(raw);
      const authorization = request.headers.get("authorization") ?? "";
      const recorded = { authorization, body, method: request.method, path: url.pathname, query: url.search };
      requests.push(recorded);
      return route(recorded);
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return { requests, stop: async () => server.stop(true), url: `http://127.0.0.1:${String(server.port)}` };
}

export { apiToken, cursorTime, ingestKey, issueBase, projectId, startFixture };
