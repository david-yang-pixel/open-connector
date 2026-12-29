import type { ActionOperationType } from "../core/types.ts";
import type { CallToolResult } from "@modelcontextprotocol/client";

import { Buffer } from "node:buffer";
import { optionalInteger, optionalRawString, optionalRecord, optionalString } from "../core/cast.ts";
import { ProviderRequestError, providerResponseError } from "../providers/provider-runtime.ts";
import { McpCredentialFragments } from "./credential-fragments.ts";

/** Check parsed strings and object keys before any remote content is forwarded, logged or stored. */
export function containsMcpCredential(value: unknown, tokens: readonly string[]): boolean {
  if (!tokens.length) return false;
  const content = optionalRecord(value)?.content;
  const blocks = Array.isArray(content) ? content : [];
  const envelopes = new Map<unknown, string | undefined>([[value, undefined]]);
  const fragments = tokens.filter(Boolean).map((token) => new McpCredentialFragments(token));

  for (const item of blocks) {
    const block = optionalRecord(item);
    if (!block) continue;
    const inline = block.type === "image" || block.type === "audio";
    const resource = block.type === "resource" ? optionalRecord(block.resource) : undefined;
    envelopes.set(block, inline ? "data" : undefined);
    if (resource) envelopes.set(resource, "blob");
    const encoded = optionalRawString(inline ? block.data : resource?.blob);
    if (!encoded) continue;
    const bytes = decodeMcpMedia(encoded, String(block.type));
    if (fragments.some((parts) => parts.scanMedia(bytes))) return true;
  }

  // The same result-wide matches span fields, JSON in text and decoded media.
  // Skip cross-field work entirely when no binary fragment matches a credential.
  const mixed = fragments.filter((parts) => parts.hasMedia);
  const scanRaw = createCredentialScanner(tokens, mixed, envelopes);
  if (scanRaw(value)) return true;

  const scanDecoded = createCredentialScanner(tokens, mixed);
  for (const item of blocks) {
    const block = optionalRecord(item);
    const text = optionalRawString(block?.type === "resource" ? optionalRecord(block.resource)?.text : block?.text);
    if (!text) continue;
    const payload = parseMcpJsonContent(text);
    if (scanDecoded(payload === undefined ? text : payload)) return true;
  }
  return mixed.some((parts) => parts.matches());
}

/** Use the same bytes for credential checks and transit file uploads. */
export function decodeMcpMedia(value: string, type: string): Buffer<ArrayBuffer> {
  try {
    return Buffer.from(value, "base64");
  } catch {
    throw providerResponseError(`Remote MCP returned invalid base64 ${type} content.`);
  }
}

function parseMcpJsonContent(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function createCredentialScanner(
  tokens: readonly string[],
  fragments: readonly McpCredentialFragments[],
  envelopes?: ReadonlyMap<unknown, string | undefined>,
): (entry: unknown) => boolean {
  const overlap = Math.max(...tokens.map((token) => token.length)) - 1;
  const matches = (text: string): boolean => tokens.some((token) => token.length > 0 && text.includes(token));

  // Each stream keeps at most one credential's worth of overlap. The full
  // fragment is checked separately, so large results never need to be joined.
  function boundaryScanner(): (fragment: string) => boolean {
    let tail = "";
    return (fragment) => {
      if (!fragment || overlap <= 0) return false;
      if (tail && matches(tail + fragment.slice(0, overlap))) return true;
      tail = fragment.length >= overlap ? fragment.slice(-overlap) : (tail + fragment).slice(-overlap);
      return false;
    };
  }

  // Preserve traversal order both with and without the intervening field names.
  const acrossFields = boundaryScanner();
  const acrossValues = boundaryScanner();
  const acrossKeys = boundaryScanner();
  function scanField(text: string, includeFragment: boolean): boolean {
    if (matches(text) || acrossFields(text)) return true;
    if (includeFragment && fragments.length) {
      const bytes = Buffer.from(text);
      for (const parts of fragments) parts.addField(bytes);
    }
    return false;
  }

  function scan(entry: unknown, includeFragment = true): boolean {
    if (typeof entry === "string") return scanField(entry, includeFragment) || acrossValues(entry);
    if (!entry || typeof entry !== "object") return false;
    if (!Array.isArray(entry)) {
      // Check wire names and base64 literally, but do not count framing or the
      // encoded copy of the same bytes as additional pieces of a credential.
      const envelope = envelopes?.has(entry);
      const binaryField = envelopes?.get(entry);
      for (const [key, child] of Object.entries(entry)) {
        if (scanField(key, !envelope) || acrossKeys(key)) return true;
        if (scan(child, key !== binaryField)) return true;
      }
      return false;
    }

    // Media and block metadata can separate adjacent pieces of visible text.
    const acrossText = boundaryScanner();
    for (const item of entry) {
      if (scan(item)) return true;
      const block = optionalRecord(item);
      const fragment =
        optionalRawString(item) ??
        optionalRawString(block?.text) ??
        optionalRawString(optionalRecord(block?.resource)?.text);
      if (fragment && acrossText(fragment)) return true;
    }
    return false;
  }
  return scan;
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
      payload = optionalRecord(parseMcpJsonContent(block.text));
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
