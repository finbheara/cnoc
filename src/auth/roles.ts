/**
 * What each principal may call. Every route is listed with the roles allowed to call it,
 * and a route that is not listed does not exist for anyone, an admin included: a new
 * route is closed until it is added here.
 *
 * Template-only intake (a host must not post a raw Jobfile either) is a later change;
 * the host keeps the routes it has today.
 */
import { SubmitError } from "../server/errors";

export type Role = "admin" | "submitter" | "host";

const ANYONE: readonly Role[] = ["admin", "submitter", "host"];
/** Raw submit and changes to a job: not a submitter, which may only run a saved template. */
const ADMIN_OR_HOST: readonly Role[] = ["admin", "host"];
const ADMIN: readonly Role[] = ["admin"];

const ROUTES: ReadonlyMap<string, readonly Role[]> = new Map([
  ["POST /v1/jobs", ADMIN_OR_HOST],
  ["GET /v1/jobs", ANYONE],
  ["GET /v1/job", ANYONE],
  ["POST /v1/job/cancel", ADMIN_OR_HOST],
  ["POST /v1/job/requeue", ADMIN_OR_HOST],
  ["POST /v1/job/priority", ADMIN_OR_HOST],
  ["POST /v1/job/abandon", ADMIN],
  ["GET /v1/templates", ANYONE],
  ["POST /v1/templates", ADMIN],
  ["GET /v1/template", ANYONE],
  ["DELETE /v1/template", ADMIN],
  ["POST /v1/template/run", ANYONE],
  ["GET /v1/hosts", ANYONE],
  ["POST /v1/host/approve", ADMIN],
  ["POST /v1/host/drain", ADMIN],
  ["GET /v1/state", ANYONE],
  ["GET /v1/events", ANYONE],
  ["GET /v1/events/stream", ANYONE],
  ["GET /v1/subscriptions", ADMIN],
  ["POST /v1/subscriptions", ADMIN],
  ["DELETE /v1/subscriptions", ADMIN],
]);

/** Every signed route, as `METHOD /path`. */
export function knownRoutes(): string[] {
  return [...ROUTES.keys()];
}

export function refuse(role: Role, route: string): void {
  const allowed = ROUTES.get(route);
  if (!allowed) throw new SubmitError(`no route: ${route}`, 404);
  if (allowed.includes(role)) return;
  throw new SubmitError(allowed === ADMIN ? "admin key required" : `a ${role} key cannot do that`, 403);
}
