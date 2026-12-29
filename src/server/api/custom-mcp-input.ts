import type { CustomMcpRegistration, McpExecutionOptions, UpdateCustomMcpInput } from "../../custom-mcp/definition.ts";

import { z } from "zod";
import {
  minRequestTimeoutMs,
  maxRequestTimeoutMs,
  minInlineResultMaxBytes,
  maxInlineResultMaxBytes,
} from "../../providers/custom_mcp/limits.ts";
import { parseCustomMcpPaginationRules } from "../../providers/custom_mcp/pagination.ts";

const toolName = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const timeout = z.int().min(minRequestTimeoutMs).max(maxRequestTimeoutMs);
const field = z.string().trim().min(1).max(512);
const paginationRule = z.strictObject({
  mode: z.enum(["cursor", "offset", "page"]),
  responseItemsPath: field,
  requestCursorField: field.optional(),
  responseNextCursorPath: field.optional(),
  requestOffsetField: field.optional(),
  requestPageField: field.optional(),
  responseNextPagePath: field.optional(),
  requestLimitField: field.optional(),
  responseHasMorePath: field.optional(),
  responseTotalPath: field.optional(),
  maxPages: z.int().min(1).max(1000).optional(),
  stable: z.boolean().optional(),
});

export const mcpExecutionOptionsInput: z.ZodType<McpExecutionOptions> = z.strictObject({
  requestTimeoutMs: timeout.optional(),
  toolTimeouts: z.record(toolName, timeout).optional(),
  toolOperationTypes: z.record(toolName, z.enum(["read", "write", "destructive"])).optional(),
  inlineResultMaxBytes: z.int().min(minInlineResultMaxBytes).max(maxInlineResultMaxBytes).optional(),
  paginationRules: z
    .record(toolName, paginationRule)
    .transform((rules, ctx) => {
      try {
        return parseCustomMcpPaginationRules(rules);
      } catch (error) {
        ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid pagination rules." });
        return z.NEVER;
      }
    })
    .optional(),
});

interface SyncCustomMcpInput {
  connectionId?: string;
}

const header = z.object({
  name: z
    .string()
    .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
    .max(128),
  prefix: z.string().max(128).default(""),
});
const client = z.object({ clientId: z.string().trim().min(1), clientSecret: z.string().optional() });
const manualOAuth = z.object({
  authorizationUrl: z.string().url(),
  tokenUrl: z.string().url(),
  issuer: z.string().url(),
  scopes: z.array(z.string()).default([]),
  tokenEndpointAuthMethod: z.enum(["none", "client_secret_post", "client_secret_basic"]).default("none"),
});
export const customMcpCreateInput: z.ZodType<CustomMcpRegistration> = z.object({
  service: z.string().trim().min(1).max(100).optional(),
  executionOptions: mcpExecutionOptionsInput.optional(),
  displayName: z.string().trim().min(1).max(100),
  endpoint: z.string().url().max(2048),
  transport: z.enum(["streamable_http", "sse"]).default("streamable_http"),
  auth: z.discriminatedUnion("type", [
    z.object({ type: z.literal("none") }),
    z.object({ type: z.literal("headers"), headers: z.array(header).min(1).max(20) }),
    z.object({ type: z.literal("oauth2"), client: client.optional(), manual: manualOAuth.optional() }),
  ]),
});
export const customMcpUpdateInput: z.ZodType<UpdateCustomMcpInput> = z.object({
  displayName: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  executionOptions: mcpExecutionOptionsInput.nullish(),
  revision: z.string().min(1).optional(),
});
export const customMcpSyncInput: z.ZodType<SyncCustomMcpInput> = z.object({ connectionId: z.string().optional() });
