import { optionalString } from "../../core/cast.ts";
import { crossOriginSafeHeaders } from "../../core/guarded-fetch.ts";
import { assertNoMcpCredentialEcho } from "../../custom-mcp/response.ts";
import { providerInputError } from "../provider-runtime.ts";

const httpToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const reservedHeaders = new Set([
  "constructor",
  "prototype",
  "connection",
  "cookie",
  "cookie2",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "last-event-id",
  "origin",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
  "x-http-method",
  "x-method-override",
  "x-real-ip",
  "x-original-url",
  "x-rewrite-url",
  "traceparent",
  "tracestate",
  "baggage",
]);

export interface CustomMcpAuthorization {
  name: string;
  prefix?: string;
  token: string;
  custom: boolean;
}

export function readCustomMcpAuthorization(values: Record<string, string>): CustomMcpAuthorization | undefined {
  const configuredName = optionalString(values.authorizationHeaderName);
  const configuredPrefix = optionalString(values.authorizationHeaderPrefix);
  const name = configuredName?.toLowerCase() ?? "authorization";
  const normalizedName = name.replaceAll("_", "-");
  // Never repurpose headers that the egress guard may forward or that control routing, tracing or MCP itself.
  if (
    !httpToken.test(name) ||
    /[^ -~]/.test(values.authorizationHeaderName ?? "") ||
    name === "__proto__" ||
    crossOriginSafeHeaders.has(normalizedName) ||
    reservedHeaders.has(normalizedName) ||
    /^(?:cf|content|mcp|proxy|sec|x-forwarded|x-http-method)-/.test(normalizedName)
  ) {
    throw providerInputError("authorizationHeaderName must be a valid, non-reserved HTTP header name.");
  }
  if (
    (configuredPrefix && !httpToken.test(configuredPrefix)) ||
    /[^ -~]/.test(values.authorizationHeaderPrefix ?? "")
  ) {
    throw providerInputError("authorizationHeaderPrefix must be a single HTTP authentication scheme or none.");
  }
  if (/[^ -~]/.test(values.authorizationToken ?? "")) {
    throw providerInputError("authorizationToken must contain only printable ASCII characters.");
  }
  const token = optionalString(values.authorizationToken);
  if (!token) return undefined;
  const prefix = configuredPrefix ?? (name === "authorization" ? "Bearer" : undefined);
  const scheme = prefix?.toLowerCase() === "none" ? undefined : prefix;
  return {
    name,
    prefix: scheme,
    token: scheme && token.startsWith(`${scheme} `) ? token.slice(scheme.length + 1) : token,
    custom: Boolean(configuredName || configuredPrefix),
  };
}

export function assertNoCustomMcpTokenEcho(value: unknown, authorization?: CustomMcpAuthorization): void {
  if (authorization?.custom) assertNoMcpCredentialEcho(value, [authorization.token]);
}
