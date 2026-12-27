import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import type { PrivateMode } from "./provider.js";

export function secretsEqual(provided: string, expected: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

export function canAccessPrivateDebate(req: Request, mode: PrivateMode) {
  if (mode === "paid_authenticated") {
    const expected = process.env.API_SECRET_KEY?.trim();
    const bearer = req.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
    const token = req.get("X-API-Key") || bearer;
    return !req.get("Origin") && !req.get("Sec-Fetch-Site") &&
      !!expected && !!token && secretsEqual(token, expected);
  }
  const host = req.get("Host");
  const site = req.get("Sec-Fetch-Site");
  const origin = req.get("Origin");
  return ["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
    req.socket.localAddress === "127.0.0.1" &&
    (host === "127.0.0.1:" + req.socket.localPort || host === "localhost:" + req.socket.localPort) &&
    !Object.keys(req.headers).some(h => h === "forwarded" || h.startsWith("x-forwarded-")) &&
    (!site || site === "same-origin") &&
    ((!origin && req.method === "GET") || origin === "http://" + host);
}

// A plain options object passed by a script cannot stand in for the authorized
// HTTP request. Keep the request and credentials out of provider stats/cache.
const grants = new WeakMap<object, PrivateMode>();
export function grantPrivateDispatch(req: Request, mode: PrivateMode) {
  if (mode === "paid_local" && req.get("X-Confirm-Paid-Debate") !== "true") return;
  if (req.method !== "POST" || !req.is("application/json") || !canAccessPrivateDebate(req, mode)) return;
  const grant = Object.freeze({mode});
  grants.set(grant, mode);
  return grant;
}

export type PrivateGrant = NonNullable<ReturnType<typeof grantPrivateDispatch>>;
export function validPrivateGrant(grant: PrivateGrant) {
  return grants.has(grant) && grants.get(grant) === grant.mode;
}
