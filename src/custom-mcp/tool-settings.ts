import type { ActionDefinition, ActionOperationType, JsonSchema } from "../core/types.ts";
import type { CustomMcpRecord, McpExecutionOptions } from "./definition.ts";
import type { CustomMcpPaginationRule } from "./pagination.ts";

import { dereference, initialBaseURI } from "@cfworker/json-schema";
import { looseArray, optionalRecord, optionalString, optionalStringArray, recordOrEmpty } from "../core/cast.ts";
import { jsonSchema as s, readSchemaProperties, readSchemaRequired } from "../core/json-schema.ts";
import { paginationPositionField } from "./pagination.ts";

const paginationControl = s.object(
  {
    mode: {
      type: "string",
      enum: ["single", "all"],
      description: "Fetch one page or collect pages up to the configured limit.",
    },
    cursor: s.string("Resume with the opaque nextCursor returned by OpenConnector."),
    pageSize: s.integer({ minimum: 1, maximum: 1000 }),
    maxPages: s.integer({ minimum: 1, maximum: 1000 }),
  },
  { additionalProperties: false, description: "OpenConnector pagination for this read-only tool." },
);

/** Tool names can coincide with inherited object properties after a database round trip. */
function setting<T>(values: Record<string, T> | undefined, name: string): T | undefined {
  return values && Object.hasOwn(values, name) ? values[name] : undefined;
}

/**
 * Project the remote fields for discovery. Whole-object constraints (including closed
 * branches) apply to the stripped arguments in the executor, never to local controls.
 */
function controlSchema(remote: JsonSchema): JsonSchema {
  const properties = new Map<string, JsonSchema>();
  const required = new Set<string>();
  const conditionalNames = new Set<string>();
  let references: ReturnType<typeof dereference> | undefined;
  const alternatives = new Set<JsonSchema>();
  function visit(pending: Set<JsonSchema>, conditional: boolean): void {
    for (const schema of pending) {
      // Alternatives reserve names, but only the original schema can decide which
      // branch's types and required fields apply to the remote request.
      for (const [key, field] of Object.entries(readSchemaProperties(schema))) {
        if (conditional) conditionalNames.add(key);
        else if (!properties.has(key)) properties.set(key, field);
      }
      const requiredNames = conditional ? conditionalNames : required;
      for (const key of readSchemaRequired(schema)) requiredNames.add(key);

      // Reserve both sides of a dependency. The older dependencies keyword accepts
      // either a list of names or a schema applied to the same input object.
      for (const dependencies of [schema.dependentRequired, schema.dependentSchemas, schema.dependencies]) {
        for (const [trigger, dependency] of Object.entries(recordOrEmpty(dependencies))) {
          conditionalNames.add(trigger);
          const member = optionalRecord(dependency);
          if (member) {
            alternatives.add(member);
          } else {
            for (const key of optionalStringArray(dependency) ?? []) conditionalNames.add(key);
          }
        }
      }
      for (const branch of looseArray(schema.allOf)) {
        const member = optionalRecord(branch);
        if (member) pending.add(member);
      }
      for (const branch of [
        ...looseArray(schema.anyOf),
        ...looseArray(schema.oneOf),
        schema.if,
        schema.then,
        schema.else,
      ]) {
        const member = optionalRecord(branch);
        if (member) alternatives.add(member);
      }
      if (typeof schema.$ref === "string") {
        references ??= dereference(remote);
        const uri = optionalString(schema.__absolute_ref__);
        const target = uri && optionalRecord(references[uri]);
        if (target) pending.add(target);
      }
    }
  }
  visit(new Set([remote]), false);
  visit(alternatives, true);
  for (const key of conditionalNames) {
    if (!properties.has(key)) properties.set(key, {});
  }
  const schema: JsonSchema = { type: "object", properties: Object.fromEntries(properties) };
  if (required.size) schema.required = [...required];
  for (const key of ["$schema", "$id", "id", "$defs", "definitions", "title", "description"]) {
    if (Object.hasOwn(remote, key)) schema[key] = remote[key];
  }
  if (!remote.patternProperties && remote.additionalProperties !== undefined)
    schema.additionalProperties = remote.additionalProperties;
  return schema;
}

/** Keep remote references bound to the original input, including recursive and composed schemas. */
function preserveRemoteReferences(remote: JsonSchema, published: JsonSchema): JsonSchema {
  const lookup = dereference(remote);
  const definitions = recordOrEmpty(published.$defs);
  let name = "remote";
  while (Object.hasOwn(definitions, name)) name = "_" + name;

  // Definitions keep their original paths. The remote root and its other branches
  // move under a definition so a nested object never requires local controls.
  const root = `#/$defs/${name}`;
  const relocated = new Map<JsonSchema, string>([[remote, root]]);
  const retained = new Map<JsonSchema, string>();
  const base = new URL(optionalString(remote.$id) ?? optionalString(remote.id) ?? "", initialBaseURI);
  base.hash = "";
  let hasNestedResource = false;
  for (const [uri, node] of Object.entries(lookup)) {
    if (typeof node !== "object" || !uri.startsWith(base.href + "#/")) continue;
    const pointer = uri.slice(base.href.length);
    // A second URI for the same node identifies a separate resource scope.
    const nested = node.__absolute_uri__ !== uri;
    if (pointer.startsWith("#/$defs/") || pointer.startsWith("#/definitions/")) {
      if (nested) retained.set(node, pointer);
    } else {
      relocated.set(node, root + pointer.slice(1));
      if (nested) hasNestedResource = true;
    }
  }

  const redirects = new Map<JsonSchema, string>();
  for (const node of Object.values(lookup)) {
    if (typeof node !== "object" || typeof node.$ref !== "string" || typeof node.__absolute_ref__ !== "string")
      continue;
    // Nested resources keep their own IDs. Only pointers into the root document
    // move, and a reference from another resource still needs its original URI.
    if (node.__absolute_ref__.split("#", 1)[0] !== base.href) continue;
    const target = lookup[node.__absolute_ref__];
    const path = typeof target === "object" && relocated.get(target);
    if (path) redirects.set(node, node.$ref.split("#", 1)[0] + path);
  }

  // A field projected out of a nested resource must resolve in its original scope.
  const properties = readSchemaProperties(published);
  const keepRemote = hasNestedResource || redirects.size > 0;
  for (const [key, field] of Object.entries(properties)) {
    const path = retained.get(field) ?? (keepRemote ? relocated.get(field) : undefined);
    if (path) properties[key] = { $ref: path };
  }
  if (!keepRemote) return published;
  if (typeof published.additionalProperties === "object") {
    published.additionalProperties = { $ref: `${root}/additionalProperties` };
  }

  // Clone together so reference nodes retain their identity across the two views
  // without changing the stored schema or copying the validator's URI cache.
  const copy = structuredClone({ remote, published, redirects });
  for (const [node, ref] of copy.redirects) node.$ref = ref;
  for (const key of ["$id", "id", "$schema", "$defs", "definitions"]) delete copy.remote[key];
  copy.published.$defs = { ...recordOrEmpty(copy.published.$defs), [name]: copy.remote };
  return copy.published;
}

function controlName(schema: JsonSchema, name: string): string {
  const properties = readSchemaProperties(schema);
  const required = readSchemaRequired(schema);
  while (Object.hasOwn(properties, name) || required.includes(name)) name = "_" + name;
  return name;
}

interface McpToolSettings {
  operation: ActionOperationType;
  inputSchema: JsonSchema;
  timeout?: number;
  rule?: CustomMcpPaginationRule;
  pagination?: string;
  confirmation?: string;
}

/** The public action and the executor must use the same operation and local control names. */
export function mcpToolSettings(action: ActionDefinition, options?: McpExecutionOptions): McpToolSettings {
  const operation = setting(options?.toolOperationTypes, action.name) ?? action.operationType;
  const rule = setting(options?.paginationRules, action.name);
  const inputSchema = rule || operation !== "read" ? controlSchema(action.inputSchema) : action.inputSchema;
  return {
    operation,
    inputSchema,
    timeout: setting(options?.toolTimeouts, action.name) ?? options?.requestTimeoutMs,
    rule: operation === "read" ? rule : undefined,
    pagination: rule ? controlName(inputSchema, "pagination") : undefined,
    confirmation: operation !== "read" ? controlName(inputSchema, "confirmOperation") : undefined,
  };
}

/** Keep the synced remote schema intact for validation and reversible risk overrides. */
export function publishedMcpRecord(record: CustomMcpRecord): CustomMcpRecord {
  const actions = record.actions.map((action) => {
    const { operation, confirmation, pagination, rule, inputSchema } = mcpToolSettings(action, record.executionOptions);
    if (!confirmation && !pagination)
      return operation === action.operationType ? action : { ...action, operationType: operation };
    const properties = readSchemaProperties(inputSchema);
    if (confirmation) {
      properties[confirmation] = s.literal(operation, {
        description: `Set to "${operation}" only after explicit user intent. OpenConnector consumes this field locally.`,
      });
      inputSchema.required = [...readSchemaRequired(inputSchema), confirmation];
    }
    if (pagination && rule) {
      properties[pagination] = paginationControl;
      // The adapter can supply these fields. The original remote schema still requires
      // them on the generated request, including when a cursor or page size is missing.
      const position = paginationPositionField(rule);
      const required = readSchemaRequired(inputSchema).filter(
        (key) => key !== position && key !== rule.requestLimitField,
      );
      if (required.length) inputSchema.required = required;
      else delete inputSchema.required;
    }
    return {
      ...action,
      operationType: operation,
      inputSchema: preserveRemoteReferences(action.inputSchema, inputSchema),
    };
  });
  return { ...record, actions };
}
