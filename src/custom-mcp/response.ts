import type { ActionOperationType } from "../core/types.ts";
import type { CallToolResult } from "@modelcontextprotocol/client";

import { optionalInteger, optionalRecord, optionalString } from "../core/cast.ts";
import { ProviderRequestError, providerResponseError } from "../providers/provider-runtime.ts";

/** Check parsed strings and object keys before any remote content is forwarded, logged or stored. */
export function containsMcpCredential(value: unknown, tokens: readonly string[]): boolean {
  if (!tokens.length) return false;
  if (typeof value === "string") return tokens.some((token) => token && value.includes(token));
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((entry) => containsMcpCredential(entry, tokens));
  return Object.entries(value).some(
    ([key, entry]) => containsMcpCredential(key, tokens) || containsMcpCredential(entry, tokens),
  );
}

export function assertNoMcpCredentialEcho(value: unknown, tokens: readonly string[]): void {
  if (containsMcpCredential(value, tokens)) {
    throw providerResponseError("Remote MCP response contained the configured credential.");
  }
}

/** Detect application failures even when the MCP transport reports a successful call. */
export function assertCustomMcpResult(result: CallToolResult, toolName: string, operation: ActionOperationType): void {
  assertCustomMcpToolSucceeded(result, toolName);
  if (operation !== "read") assertCustomMcpWriteResultConsistent(result, toolName);
}

function assertCustomMcpToolSucceeded(result: CallToolResult, toolName: string): void {
  const payload = readCustomMcpToolPayload(result);
  if (!result.isError && payload?.success !== false) return;

  const remoteCode = optionalString(payload?.code);
  const remoteStatus = optionalInteger(payload?.status_code) ?? optionalInteger(payload?.status);
  const status = remoteCode === "STALE_TICKET_SNAPSHOT" ? 409 : normalizeRemoteErrorStatus(remoteStatus);
  const message =
    optionalString(payload?.error) ??
    optionalString(payload?.message) ??
    optionalString(payload?.detail) ??
    `Custom MCP tool ${toolName} returned an error`;
  throw new ProviderRequestError(status, message, {
    remoteCode,
    remoteStatus,
    result,
  });
}

function assertCustomMcpWriteResultConsistent(result: CallToolResult, toolName: string): void {
  const payload = readCustomMcpToolPayload(result);
  if (payload?.success !== true) return;
  const diff = optionalRecord(payload.diff);
  const after = optionalRecord(payload.after);
  if (!diff || !after) return;

  const mismatches: Record<string, { expected: unknown; actual: unknown }> = {};
  for (const [field, value] of Object.entries(diff)) {
    const change = optionalRecord(value);
    if (!change || !Object.hasOwn(change, "after") || !Object.hasOwn(after, field)) continue;
    if (!jsonValuesEqual(change.after, after[field])) {
      mismatches[field] = { expected: change.after, actual: after[field] };
    }
  }
  const fields = Object.keys(mismatches);
  if (fields.length === 0) return;
  throw new ProviderRequestError(
    502,
    `Custom MCP tool ${toolName} reported success but returned an inconsistent after snapshot.`,
    {
      reason: "remote_result_inconsistent",
      fields,
      mismatches,
    },
  );
}

function readCustomMcpToolPayload(result: CallToolResult): Record<string, unknown> | undefined {
  let payload = optionalRecord(result.structuredContent);
  if (!payload) {
    for (const block of result.content ?? []) {
      if (block.type !== "text") continue;
      try {
        payload = optionalRecord(JSON.parse(block.text));
      } catch {
        continue;
      }
      if (payload) break;
    }
  }
  for (let depth = 0; payload && depth < 3; depth += 1) {
    if (Object.hasOwn(payload, "success") || Object.hasOwn(payload, "diff") || Object.hasOwn(payload, "code")) {
      return payload;
    }
    payload = optionalRecord(payload.result) ?? optionalRecord(payload.data);
  }
  return payload;
}

function normalizeRemoteErrorStatus(status: number | undefined): number {
  return status !== undefined && status >= 400 && status < 500 ? status : 502;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonValuesEqual(value, right[index]))
    );
  }
  const leftRecord = optionalRecord(left);
  const rightRecord = optionalRecord(right);
  if (!leftRecord || !rightRecord) return false;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && jsonValuesEqual(leftRecord[key], rightRecord[key]))
  );
}
