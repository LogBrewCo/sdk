import { withLogBrewRouteHandler } from "@logbrew/next";
import { routeOptions } from "../../route-options.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = withLogBrewRouteHandler(async (_request, _context, { setUser }) => {
  setUser("user_123");
  console.warn("checkout retried");
  return Response.json({ ok: true });
}, routeOptions("/api/checkout"));
