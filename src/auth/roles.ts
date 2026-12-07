/**
 * What each principal may call. Template-only intake (a host must not post a raw
 * Jobfile either) is a later change; the host keeps the routes it has today.
 */
import { SubmitError } from "../server/errors";

export type Role = "admin" | "submitter" | "host";

/** Routes only an admin key may call. */
const ADMIN_ONLY = new Set([
  "POST /v1/templates",
  "DELETE /v1/template",
  "POST /v1/job/abandon",
  "POST /v1/host/approve",
  "POST /v1/host/drain",
  "GET /v1/subscriptions",
  "POST /v1/subscriptions",
  "DELETE /v1/subscriptions",
]);

/**
 * Routes a submitter may not call. A host may: submit, cancel, requeue, priority.
 * Reads and `POST /v1/template/run` are open to every authenticated role.
 */
const NOT_SUBMITTER = new Set([
  "POST /v1/jobs",
  "POST /v1/job/cancel",
  "POST /v1/job/requeue",
  "POST /v1/job/priority",
]);

export function refuse(role: Role, route: string): void {
  if (ADMIN_ONLY.has(route) && role !== "admin") throw new SubmitError("admin key required", 403);
  if (NOT_SUBMITTER.has(route) && role === "submitter") throw new SubmitError("submitter cannot do that", 403);
}
