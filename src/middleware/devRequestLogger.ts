import morgan from "morgan";
import type { Request, Response } from "express";

/** Log request paths, not query strings or public access tokens. */
export function requestLogPath(url: string): string {
  return url.split("?")[0]
    .replace(/(\/api\/v1\/quotes\/public\/)[^/]+/i, "$1[redacted]")
    .replace(/(\/api\/v1\/portal\/invitations\/)[^/]+/i, "$1[redacted]");
}

export function createDevRequestLogger(environment = process.env.NODE_ENV) {
  if (environment !== "development") return null;

  // Keep Morgan's compact, colour-coded dev format without logging secrets
  // that may appear in a URL (e.g. invitation/quote access tokens).
  morgan.token<Request, Response>("url", req => requestLogPath(req.originalUrl || req.url));
  return morgan<Request, Response>("dev");
}
