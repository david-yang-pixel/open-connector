import type { ConnectApp } from "../server/connect-app.ts";
import type { CustomMcpRecord, McpOAuthClientMetadata } from "./definition.ts";

import { Validator } from "@cfworker/json-schema";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { ProviderLoader } from "../providers/provider-loader.ts";
import { createConnectApp } from "../server/connect-app.ts";
import { TransitFileService } from "../server/files/transit-files.ts";
import { PlainTextSecretCodec } from "../server/secrets/secret-codec-core.ts";
import { RuntimeTokenService } from "../server/storage/runtime-token-service.ts";
import { SqliteRuntimeDatabase } from "../server/storage/sqlite/runtime-store.ts";

let database: SqliteRuntimeDatabase;
let secretCodec: PlainTextSecretCodec;
let apps: ConnectApp[];
let tools: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
}[];
let remoteInputs: Record<string, unknown>[];
let toolResult: (args: Record<string, unknown>) => unknown;
let unavailable: boolean;
let toolCalls: { name: string; authorization: string | null }[];

async function createApp(builtinName?: string, customMcpOAuthClient?: McpOAuthClientMetadata): Promise<ConnectApp> {
  const app = await createConnectApp({
    catalog: createCatalogStore(
      builtinName
        ? [
            {
              service: "builtin",
              displayName: builtinName,
              categories: [],
              authTypes: ["no_auth"],
              auth: [{ type: "no_auth" }],
              actions: [],
            },
          ]
        : [],
    ),
    providerLoader: new ProviderLoader({}),
    runtimeDatabase: database,
    transitFiles: new TransitFileService({
      rootDir: "/unused-custom-mcp-test",
      publicOrigin: "https://connector.example",
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
    secretCodec,
    publicOrigin: "https://connector.example",
    adminToken: "admin",
    runtimeToken: "runtime",
    serveDocumentation: false,
    customMcpOAuthClient,
  });
  apps.push(app);
  return app;
}

beforeEach(() => {
  secretCodec = new PlainTextSecretCodec();
  database = new SqliteRuntimeDatabase(":memory:", { secretCodec });
  apps = [];
  unavailable = false;
  toolCalls = [];
  remoteInputs = [];
  toolResult = (args) => ({ content: [{ type: "text", text: args.query }], structuredContent: { query: args.query } });
  tools = [
    {
      name: "find_items",
      description: "Find inventory items",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  ];
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe("https://mcp.example.com/mcp");
    if (unavailable) return new Response("upstream failure including secret", { status: 503 });
    if (!init?.body) return new Response(null, { status: 405 });
    const request = JSON.parse(String(init.body));
    if (request.id === undefined) return new Response(null, { status: 202 });
    let result;
    if (request.method === "initialize")
      result = {
        protocolVersion: request.params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} },
      };
    else if (request.method === "tools/list") result = { tools };
    else if (request.method === "tools/call") {
      toolCalls.push({ name: request.params.name, authorization: new Headers(init.headers).get("authorization") });
      remoteInputs.push(request.params.arguments);
      result = await toolResult(request.params.arguments);
    } else throw new Error(`Unexpected method ${request.method}`);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
});
afterEach(async () => {
  for (const app of apps) {
    await app.triggerMaintenance.close();
    await app.saasCleanup.close();
  }
  database.close();
  vi.unstubAllGlobals();
});

async function request(
  app: ConnectApp,
  path: string,
  method = "GET",
  body?: unknown,
  token = "admin",
  headers?: Record<string, string>,
): Promise<Response> {
  return app.app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function add(app: ConnectApp, auth: unknown = { type: "none" }): Promise<CustomMcpRecord> {
  const response = await request(app, "/api/custom-mcp", "POST", {
    displayName: "Inventory MCP",
    endpoint: "https://mcp.example.com/mcp",
    auth,
  });
  const record = await response.json();
  expect(response.status, JSON.stringify(record)).toBe(201);
  return record;
}

it("persists no-auth MCP tool selections without granting account discovery or future tools", async () => {
  const app = await createApp("Built-in");
  const record = await add(app);
  const service = record.service;
  const privateService = "private_inventory";
  const registered = await request(app, "/api/custom-mcp", "POST", {
    displayName: "Private Inventory",
    service: privateService,
    endpoint: "https://mcp.example.com/mcp",
    auth: { type: "headers", headers: [{ name: "Authorization", prefix: "Bearer " }] },
  });
  expect(registered.status).toBe(201);
  const connection = await (
    await request(app, `/api/connections/${privateService}`, "PUT", {
      authType: "custom_credential",
      connectionName: "default",
      values: { Authorization: "fixture" },
    })
  ).json();
  expect(connection.id).toBeTruthy();
  const providers = await (await request(app, "/api/providers?locale=zh-CN")).json();
  expect(providers).toContainEqual(expect.objectContaining({ service, customMcp: true, authTypes: ["no_auth"] }));
  expect(providers).toContainEqual(
    expect.objectContaining({ service: privateService, customMcp: true, authTypes: ["custom_credential"] }),
  );
  expect(providers.find((provider: { service: string }) => provider.service === "builtin")).not.toHaveProperty(
    "customMcp",
  );

  const allowed = `${service}.find_items`;
  const policy = {
    allowedActions: [allowed],
    blockedActions: [],
    allowedConnections: ["@none"],
    connectionPermissions: [],
    allowedProxies: [],
  };
  const { record: key, token } = await (
    await request(app, "/api/runtime-tokens", "POST", { name: "Tools", ...policy })
  ).json();
  expect(key).toMatchObject(policy);
  const accounts = await (await request(app, `/v1/apps/services/${privateService}`, "GET", undefined, token)).json();
  expect(accounts.data).toEqual([]);
  const call = (id: string) => request(app, `/v1/actions/${id}`, "POST", { input: { query: "books" } }, token);
  expect((await call(allowed)).status).toBe(200);
  tools.push({ ...tools[0], name: "find_images" });
  await request(app, `/api/custom-mcp/${service}/sync`, "POST", {});
  const added = `${service}.find_images`;
  expect(await (await call(added)).json()).toMatchObject({ errorCode: "action_not_allowed" });
  const updated = await request(app, `/api/runtime-tokens/${key.id}`, "PUT", {
    ...policy,
    allowedActions: [added],
    allowedConnections: [connection.id],
    connectionPermissions: [{ connectionId: connection.id, access: "read" }],
  });
  expect(updated.status).toBe(200);
  expect(await (await call(allowed)).json()).toMatchObject({ errorCode: "action_not_allowed" });
  expect((await call(added)).status).toBe(200);
  expect(toolCalls.map((call) => call.name)).toEqual(["find_items", "find_images"]);
});

it("discovers tools, refreshes another instance, searches and executes ordinary actions", async () => {
  const app = await createApp();
  const other = await createApp();
  for (const path of ["/api/actions", "/api/providers?locale=en"]) {
    expect((await request(app, path)).headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
  }
  const record = await add(app);
  expect(record.syncError).toBeUndefined();
  expect(record.actions).toHaveLength(1);
  const search = await request(other, "/v1/actions/search?q=inventory", "GET", undefined, "runtime");
  expect(await search.json()).toMatchObject({
    data: [{ id: `${record.service}.find_items`, inputSchema: { required: ["query"] } }],
  });
  const list = await request(other, "/api/providers");
  expect(list.headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
  const provider = (await list.json())[0];
  expect(provider.actions[0]).not.toHaveProperty("inputSchema");
  const result = await request(
    other,
    `/v1/actions/${record.service}.find_items`,
    "POST",
    { input: { query: "books" } },
    "runtime",
  );
  expect(result.status).toBe(200);
  expect(toolCalls).toEqual([{ name: "find_items", authorization: null }]);
  const invalid = await request(other, `/v1/actions/${record.service}.find_items`, "POST", { input: {} }, "runtime");
  expect(invalid.status).toBe(400);
  expect(toolCalls).toHaveLength(1);
  tools = [];
  await request(app, `/api/custom-mcp/${record.service}/sync`, "POST", {});
  expect(
    await (await request(other, "/v1/actions/search?q=inventory", "GET", undefined, "runtime")).json(),
  ).toMatchObject({ data: [] });
  expect(
    (await request(other, `/v1/actions/${record.service}.find_items`, "POST", { input: { query: "books" } }, "runtime"))
      .status,
  ).toBe(404);
  await request(app, `/api/custom-mcp/${record.service}`, "DELETE");
  expect((await request(other, "/api/actions")).headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
});

it("publishes pagination controls without changing the remote schema and resumes a bounded offset collection", async () => {
  const app = await createApp();
  const second = await createApp();
  tools[0].inputSchema = {
    type: "object",
    properties: { cursor: { type: "integer" }, limit: { type: "integer", maximum: 2 } },
    required: ["cursor", "limit"],
    additionalProperties: false,
  };
  toolResult = ({ cursor, limit }) => {
    const urls = ["a", "b", "c", "d", "e"].slice(Number(cursor), Number(cursor) + Number(limit));
    return { content: [], structuredContent: { data: { urls, total: 5, next_cursor: Number(cursor) + urls.length } } };
  };
  const record = await add(app);
  const path = `/api/custom-mcp/${record.service}`;
  const update = { displayName: record.displayName, enabled: true };
  const executionOptions = {
    requestTimeoutMs: 90000,
    paginationRules: {
      find_items: {
        mode: "offset",
        requestOffsetField: "cursor",
        requestLimitField: "limit",
        responseItemsPath: "data.urls",
        responseNextCursorPath: "data.next_cursor",
        responseTotalPath: "data.total",
        maxPages: 2,
      },
    },
  };
  const patched = await request(app, path, "PATCH", { ...update, executionOptions });
  expect(await patched.json()).toMatchObject({
    executionOptions,
    actions: [{ inputSchema: { properties: { pagination: { type: "object" } } } }],
  });
  expect(
    (await request(second, path, "PATCH", { ...update, executionOptions: null, revision: record.revision })).status,
  ).toBe(409);
  await request(second, path, "PATCH", update);
  await request(app, path + "/sync", "POST", {});
  const stored = (await database.customMcpStore.list())[0];
  expect(stored.executionOptions).toMatchObject(executionOptions);
  expect(stored.actions[0].inputSchema).toEqual(tools[0].inputSchema);
  const call = (pagination: unknown) =>
    request(second, `/v1/actions/${record.service}.find_items`, "POST", { input: { pagination } }, "runtime");
  expect((await call({})).status).toBe(400);
  const first = await (await call({ mode: "all", pageSize: 2, maxPages: 4 })).json();
  const key = "io.oomol.open-connector/pagination";
  expect(first).toMatchObject({
    success: true,
    data: { data: { urls: ["a", "b", "c", "d"] }, [key]: { pagesFetched: 2, hasMore: true, remainingRecords: 1 } },
  });
  const last = await (await call({ cursor: first.data[key].nextCursor, pageSize: 2 })).json();
  expect(last.data).toMatchObject({ data: { urls: ["e"] }, [key]: { hasMore: false } });
  expect((await call({ mode: "all", pageSize: 3 })).status).toBe(400);
  expect(remoteInputs).toEqual([
    { cursor: 0, limit: 2 },
    { cursor: 2, limit: 2 },
    { cursor: 4, limit: 2 },
  ]);
  const reset = await (await request(app, path, "PATCH", { ...update, executionOptions: null })).json();
  expect(reset.actions[0].inputSchema).toEqual(tools[0].inputSchema);
  expect(reset.executionOptions).toBeUndefined();
});

it("resumes a required remote cursor and validates subsequent cursors before dispatch", async () => {
  const app = await createApp();
  tools[0].inputSchema = {
    type: "object",
    properties: { after: { type: "string", enum: ["start", "second"] } },
    required: ["after"],
    additionalProperties: false,
  };
  toolResult = ({ after }) => ({
    content: [],
    structuredContent: { items: [after], next: after === "start" ? "second" : "invalid" },
  });
  const record = await add(app);
  const patch = await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions: {
      paginationRules: {
        find_items: {
          mode: "cursor",
          requestCursorField: "after",
          responseNextCursorPath: "next",
          responseItemsPath: "items",
        },
      },
    },
  });
  expect(patch.status).toBe(200);
  const call = (input: unknown) => request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
  expect((await call({})).status).toBe(400);
  const first = await (await call({ after: "start" })).json();
  const cursor = first.data["io.oomol.open-connector/pagination"].nextCursor;
  expect((await call({ pagination: { cursor } })).status).toBe(200);
  expect((await call({ pagination: { cursor, mode: "all" } })).status).toBe(400);
  expect(remoteInputs).toEqual([{ after: "start" }, { after: "second" }, { after: "second" }]);
});

it("requires explicit confirmation for unannotated and mutating tools and removes only local controls", async () => {
  const app = await createApp();
  tools[0].annotations = undefined;
  tools[0].inputSchema = {
    type: "object",
    properties: { query: { type: "string" }, confirmOperation: { type: "boolean" } },
    required: ["query", "confirmOperation"],
    additionalProperties: false,
  };
  const record = await add(app);
  const id = record.actions[0].id;
  const call = (input: unknown) => request(app, `/v1/actions/${id}`, "POST", { input }, "runtime");
  const remote = { query: "update", confirmOperation: true };
  expect(record.actions[0]).toMatchObject({
    operationType: "destructive",
    inputSchema: { properties: { _confirmOperation: { const: "destructive" } } },
  });
  expect((await call(remote)).status).toBe(400);
  expect((await call({ ...remote, _confirmOperation: "write" })).status).toBe(400);
  expect(toolCalls).toHaveLength(0);
  const url = `/api/custom-mcp/${record.service}`;
  const updates = { displayName: record.displayName, enabled: true };
  const config = { ...updates, executionOptions: { toolOperationTypes: { find_items: "write" } } };
  expect((await request(app, url, "PATCH", config, "runtime")).status).toBe(401);
  const saved = await (await request(app, url, "PATCH", config)).json();
  expect(saved.actions[0].operationType).toBe("write");
  expect((await call({ ...remote, _confirmOperation: "write" })).status).toBe(200);
  expect(remoteInputs).toEqual([remote]);
  toolResult = () => ({
    content: [],
    structuredContent: { success: true, diff: { title: { after: "expected" } }, after: { title: "different" } },
  });
  const mismatch = await call({ ...remote, _confirmOperation: "write" });
  expect(await mismatch.json()).toMatchObject({
    success: false,
    errorCode: "provider_error",
    data: { status: 502, details: { reason: "remote_result_inconsistent" } },
  });
  const cleared = await (await request(app, url, "PATCH", { ...updates, executionOptions: null })).json();
  expect(cleared.actions).toEqual(record.actions);
});

const closedQuery = {
  type: "object",
  properties: { query: { type: "string", minLength: 2 } },
  required: ["query"],
  additionalProperties: false,
};

it.each([
  { kind: "allOf", schema: { allOf: [closedQuery] } },
  { kind: "local reference", schema: { $defs: { request: closedQuery }, $ref: "#/$defs/request" } },
  { kind: "property names", schema: { properties: closedQuery.properties, propertyNames: { pattern: "^query$" } } },
  {
    kind: "pattern properties",
    schema: { properties: closedQuery.properties, patternProperties: { "^confirm": { type: "boolean" } } },
  },
])("validates local confirmation separately from remote $kind constraints", async ({ schema }) => {
  const app = await createApp();
  tools[0].annotations = { destructiveHint: false };
  tools[0].inputSchema = { type: "object", ...schema };
  const record = await add(app);
  const call = (input: unknown) => request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
  expect((await call({ query: "books" })).status).toBe(400);
  unavailable = true;
  expect((await call({ query: "x", confirmOperation: "write" })).status).toBe(400);
  expect((await call({ query: "books", confirmOperation: "write", confirmExtra: 1 })).status).toBe(400);
  unavailable = false;
  expect((await call({ query: "books", confirmOperation: "write" })).status).toBe(200);
  expect(remoteInputs).toEqual([{ query: "books" }]);
});

it("keeps a remote confirmation field inside a referenced object separate from local intent", async () => {
  const app = await createApp();
  tools[0].annotations = { destructiveHint: false };
  tools[0].inputSchema = {
    type: "object",
    $defs: {
      request: {
        ...closedQuery,
        properties: { ...closedQuery.properties, confirmOperation: { type: "boolean" } },
        required: ["query", "confirmOperation"],
      },
    },
    $ref: "#/$defs/request",
  };
  const record = await add(app);
  expect(record.actions[0].inputSchema.properties).toMatchObject({
    confirmOperation: { type: "boolean" },
    _confirmOperation: { const: "write" },
  });
  const remote = { query: "books", confirmOperation: true };
  const response = await request(
    app,
    `/v1/actions/${record.actions[0].id}`,
    "POST",
    { input: { ...remote, _confirmOperation: "write" } },
    "runtime",
  );
  expect(response.status).toBe(200);
  expect(remoteInputs).toEqual([remote]);
});

it.each([
  { kind: "root", child: { $ref: "#" } },
  { kind: "nested array", child: { type: "array", items: { $ref: "#" } } },
  { kind: "definition", child: { $ref: "#/$defs/node" } },
  { kind: "branch", child: { $ref: "#/allOf/0" } },
  {
    kind: "nested resource",
    child: { $id: "https://mcp.example.com/sub/child", $ref: "https://mcp.example.com/tree" },
  },
  { kind: "relative resource", child: { $id: "sub/child", $ref: "../tree" } },
])("keeps local confirmation out of recursive $kind references", async ({ kind, child }) => {
  const app = await createApp();
  tools[0].annotations = { destructiveHint: false };
  const tree = {
    ...closedQuery,
    properties: {
      ...closedQuery.properties,
      child,
      label: { $ref: "#/$defs/remote" },
      count: { $id: "https://mcp.example.com/count", type: "integer" },
    },
  };
  tools[0].inputSchema = {
    ...(kind === "branch" ? { type: "object", allOf: [tree] } : tree),
    $id: "https://mcp.example.com/tree",
    $defs: { node: { $ref: "#" }, remote: { type: "string" } },
  };
  const record = await add(app);
  const call = (input: unknown) => request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
  const nested = (item: unknown) => (kind === "nested array" ? [item] : item);
  const remote = {
    query: "books",
    child: nested({ query: "notes", child: nested({ query: "files", label: "folder", count: 1 }) }),
  };
  const validator = new Validator(record.actions[0].inputSchema, "2020-12");
  expect(validator.validate({ ...remote, confirmOperation: "write" }).valid).toBe(true);
  expect(
    validator.validate({
      query: "books",
      child: nested({ query: "notes", confirmOperation: "write" }),
      confirmOperation: "write",
    }).valid,
  ).toBe(false);
  expect((await call(remote)).status).toBe(400);
  expect((await call({ query: "books", child: nested({ query: "x" }), confirmOperation: "write" })).status).toBe(400);
  expect((await call({ ...remote, confirmOperation: "write" })).status).toBe(200);
  expect(remoteInputs).toEqual([remote]);
  expect((await database.customMcpStore.list())[0].actions[0].inputSchema).toEqual(tools[0].inputSchema);
});

it.each(["#/$defs/request", "https://mcp.example.com/request", "request"])(
  "resolves the projected fields of a nested resource addressed by %s",
  async (ref) => {
    const app = await createApp();
    tools[0].annotations = { destructiveHint: false };
    tools[0].inputSchema = {
      type: "object",
      $id: "https://mcp.example.com/tree",
      $ref: ref,
      $defs: {
        request: {
          ...closedQuery,
          $id: "https://mcp.example.com/request",
          $defs: { flag: { type: "boolean" } },
          properties: { ...closedQuery.properties, confirmOperation: { $ref: "#/$defs/flag" } },
          required: ["query", "confirmOperation"],
        },
      },
    };
    const record = await add(app);
    const remote = { query: "books", confirmOperation: true };
    const input = { ...remote, _confirmOperation: "write" };
    const validator = new Validator(record.actions[0].inputSchema, "2020-12");
    expect(validator.validate(input).valid).toBe(true);
    expect(validator.validate({ ...input, confirmOperation: "bad" }).valid).toBe(false);
    const result = await request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
    expect(result.status).toBe(200);
    expect(remoteInputs).toEqual([remote]);
  },
);

it("keeps references local to a nested resource when its parent gains pagination controls", async () => {
  const app = await createApp();
  tools[0].inputSchema = {
    type: "object",
    $id: "https://mcp.example.com/requests/list",
    properties: {
      query: { type: "string" },
      page: { type: "integer" },
      filter: {
        $id: "https://mcp.example.com/filter",
        type: "object",
        properties: { child: { $ref: "#" }, request: { $ref: "requests/list" } },
        additionalProperties: false,
      },
    },
    required: ["query", "page"],
    additionalProperties: false,
  };
  const record = await add(app);
  const patch = await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions: {
      paginationRules: { find_items: { mode: "page", requestPageField: "page", responseItemsPath: "items" } },
    },
  });
  const published = (await patch.json()).actions[0].inputSchema;
  const validator = new Validator(published, "2020-12");
  const query = { query: "books", page: 3 };
  const remote = { query: "items", filter: { child: { request: query } } };
  const input = { ...remote, pagination: { mode: "single" } };
  expect(validator.validate(input).valid).toBe(true);
  expect(validator.validate({ ...input, filter: { request: { query: "missing page" } } }).valid).toBe(false);
  toolResult = () => ({ content: [], structuredContent: { items: [] } });
  const result = await request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
  expect(result.status).toBe(200);
  expect(remoteInputs).toEqual([{ ...remote, page: 1 }]);
});

it.each(["anyOf", "oneOf"])(
  "reserves remote control names across %s alternatives without combining their requirements",
  async (keyword) => {
    const app = await createApp();
    tools[0].annotations = { destructiveHint: false };
    tools[0].inputSchema = {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      $defs: { intent: { properties: { confirmOperation: { type: "boolean" } }, required: ["confirmOperation"] } },
      [keyword]: [
        { allOf: [{ $ref: "#/$defs/intent" }] },
        { required: ["_confirmOperation"], properties: { confirmOperation: { type: "string" } } },
      ],
    };
    const record = await add(app);
    expect(record.actions[0].inputSchema.required).toEqual(["query", "__confirmOperation"]);
    const call = (input: unknown) => request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
    const first = { query: "books", confirmOperation: true };
    const second = { query: "notes", confirmOperation: "ready", _confirmOperation: true };
    expect((await call(first)).status).toBe(400);
    expect((await call({ query: "books", __confirmOperation: "write" })).status).toBe(400);
    expect((await call({ ...first, __confirmOperation: "write" })).status).toBe(200);
    expect((await call({ ...second, __confirmOperation: "write" })).status).toBe(200);
    expect(remoteInputs).toEqual([first, second]);
  },
);

it.each([
  { keyword: "dependentRequired", dependency: ["confirmOperation"] },
  { keyword: "dependentSchemas", dependency: { $ref: "#/$defs/approval" } },
  { keyword: "dependencies", dependency: ["confirmOperation"] },
  { keyword: "dependencies", dependency: { required: ["confirmOperation"] } },
])("reserves a remote confirmation field introduced by $keyword (case %#)", async ({ keyword, dependency }) => {
  const app = await createApp();
  tools[0].annotations = { destructiveHint: false };
  tools[0].inputSchema = {
    type: "object",
    allOf: [{ properties: { kind: { type: "string" } } }],
    required: ["query"],
    $defs: { approval: { properties: { confirmOperation: { type: "boolean" } }, required: ["confirmOperation"] } },
    [keyword]: { kind: dependency },
  };
  const record = await add(app);
  const action = record.actions[0];
  expect(action.inputSchema.required).toEqual(["query", "_confirmOperation"]);
  expect(action.inputSchema.properties).toMatchObject({
    kind: { type: "string" },
    confirmOperation: {},
    _confirmOperation: { const: "write" },
  });
  const call = (input: unknown) => request(app, `/v1/actions/${action.id}`, "POST", { input }, "runtime");
  const plain = { query: "books" };
  const remote = { ...plain, kind: "update", confirmOperation: true };
  expect((await call(remote)).status).toBe(400);
  expect((await call({ ...plain, kind: "update", _confirmOperation: "write" })).status).toBe(400);
  expect((await call({ ...plain, _confirmOperation: "write" })).status).toBe(200);
  expect((await call({ ...remote, _confirmOperation: "write" })).status).toBe(200);
  expect(remoteInputs).toEqual([plain, remote]);
});

it("reserves dependency triggers and nested dependency fields before naming pagination controls", async () => {
  const app = await createApp();
  tools[0].inputSchema = {
    type: "object",
    required: ["kind"],
    dependentSchemas: { kind: { dependentRequired: { pagination: ["_pagination"] } } },
  };
  toolResult = () => ({ content: [], structuredContent: { items: [] } });
  const record = await add(app);
  const patch = await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions: {
      paginationRules: { find_items: { mode: "page", requestPageField: "page", responseItemsPath: "items" } },
    },
  });
  const schema = (await patch.json()).actions[0].inputSchema;
  expect(schema.required).toEqual(["kind"]);
  expect(schema.properties).toHaveProperty("__pagination");
  const remote = { kind: "list", pagination: "upstream", _pagination: 2 };
  const input = { ...remote, __pagination: { mode: "single" } };
  const response = await request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime");
  expect(response.status).toBe(200);
  expect(remoteInputs).toEqual([{ ...remote, page: 1 }]);
});

it("reserves a pagination field declared by just one alternative", async () => {
  const app = await createApp();
  tools[0].inputSchema = {
    type: "object",
    oneOf: [{ properties: { pagination: { type: "string" } }, required: ["pagination"] }, { required: ["query"] }],
  };
  toolResult = () => ({ content: [], structuredContent: { items: [] } });
  const record = await add(app);
  const patch = await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions: {
      paginationRules: { find_items: { mode: "page", requestPageField: "page", responseItemsPath: "items" } },
    },
  });
  expect((await patch.json()).actions[0].inputSchema.properties).toHaveProperty("_pagination");
  const input = { pagination: "remote", _pagination: { mode: "all" } };
  expect((await request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime")).status).toBe(200);
  expect(remoteInputs).toEqual([{ pagination: "remote", page: 1 }]);
});

it("validates generated page arguments against a closed remote branch without forwarding the pagination control", async () => {
  const app = await createApp();
  tools[0].inputSchema = {
    type: "object",
    allOf: [
      {
        ...closedQuery,
        properties: { ...closedQuery.properties, page: { type: "integer" }, limit: { type: "integer", maximum: 2 } },
        required: ["query", "page", "limit"],
      },
    ],
  };
  toolResult = () => ({ content: [], structuredContent: { items: ["item"], total: 1 } });
  const record = await add(app);
  const executionOptions = {
    paginationRules: {
      find_items: {
        mode: "page",
        requestPageField: "page",
        requestLimitField: "limit",
        responseItemsPath: "items",
        responseTotalPath: "total",
      },
    },
  };
  const patch = await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions,
  });
  expect(patch.status).toBe(200);
  expect((await patch.json()).actions[0].inputSchema.required).toEqual(["query"]);
  const call = (pageSize: number) =>
    request(
      app,
      `/v1/actions/${record.actions[0].id}`,
      "POST",
      { input: { query: "books", pagination: { mode: "all", pageSize } } },
      "runtime",
    );
  expect((await call(3)).status).toBe(400);
  expect((await call(2)).status).toBe(200);
  expect(remoteInputs).toEqual([{ query: "books", page: 1, limit: 2 }]);
});

it("rejects pagination before dispatch if a resync changes a read tool into a write", async () => {
  const app = await createApp();
  const record = await add(app);
  const path = `/api/custom-mcp/${record.service}`;
  const executionOptions = {
    paginationRules: { find_items: { mode: "page", requestPageField: "page", responseItemsPath: "items" } },
  };
  expect(
    (await request(app, path, "PATCH", { displayName: record.displayName, enabled: true, executionOptions })).status,
  ).toBe(200);
  tools[0].annotations = { destructiveHint: false };
  const synced = await (await request(app, path + "/sync", "POST", {})).json();
  expect(synced.actions[0].inputSchema.properties).not.toHaveProperty("pagination");
  const input = { query: "item", confirmOperation: "write", pagination: { mode: "all" } };
  expect((await request(app, `/v1/actions/${record.actions[0].id}`, "POST", { input }, "runtime")).status).toBe(400);
  expect(remoteInputs).toEqual([]);
});

it("checks the configured operation against the actual connection grant before execution", async () => {
  const app = await createApp();
  tools[0].annotations = { destructiveHint: false };
  const record = await add(app, { type: "headers", headers: [{ name: "Authorization", prefix: "Bearer " }] });
  const connection = await (
    await request(app, `/api/connections/${record.service}`, "PUT", {
      authType: "custom_credential",
      connectionName: "default",
      values: { Authorization: "fixture" },
    })
  ).json();
  const id = record.service + ".find_items";
  const key = await new RuntimeTokenService(database.runtimeTokenStore).createToken("Limited", {
    allowedActions: [id],
    blockedActions: [],
    allowedProxies: [],
    allowedConnections: [connection.id],
    connectionPermissions: [{ connectionId: connection.id, access: "read" }],
  });
  const call = (input: unknown) => request(app, `/v1/actions/${id}`, "POST", { input }, key.token);
  expect((await call({ query: "item", confirmOperation: "write" })).status).toBe(403);
  expect(toolCalls).toHaveLength(0);
  const patch = await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions: { toolOperationTypes: { find_items: "read" } },
  });
  expect(patch.status).toBe(200);
  expect((await call({ query: "item" })).status).toBe(200);
  expect(remoteInputs).toEqual([{ query: "item" }]);
});

it.each([
  { timeout: undefined, toolTimeout: undefined, duration: 45000, ok: true },
  { timeout: undefined, toolTimeout: undefined, duration: 61000, ok: false },
  { timeout: 90000, toolTimeout: undefined, duration: 80000, ok: true },
  { timeout: 60000, toolTimeout: 120000, duration: 110000, ok: true },
  { timeout: 60000, toolTimeout: 300000, duration: 290000, ok: true },
  { timeout: 120000, toolTimeout: 1000, duration: 2000, ok: false },
])(
  "applies service timeout $timeout and tool timeout $toolTimeout to a $duration ms request",
  async ({ timeout, toolTimeout, duration, ok }) => {
    const app = await createApp();
    const response = await request(app, "/api/custom-mcp", "POST", {
      displayName: "Inventory",
      endpoint: "https://mcp.example.com/mcp",
      auth: { type: "none" },
      executionOptions: {
        requestTimeoutMs: timeout,
        toolTimeouts: toolTimeout ? { find_items: toolTimeout } : undefined,
      },
    });
    expect(response.status).toBe(201);
    const started = Promise.withResolvers<void>();
    toolResult = async () => {
      started.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, duration));
      return { content: [], structuredContent: { finished: true } };
    };
    vi.useFakeTimers();
    try {
      const pending = request(app, "/v1/actions/inventory.find_items", "POST", { input: { query: "slow" } }, "runtime");
      await started.promise;
      await vi.advanceTimersByTimeAsync(duration);
      const result = await (await pending).json();
      expect(result).toMatchObject(
        ok ? { success: true, data: { finished: true } } : { success: false, data: { status: 504 } },
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps native JSON for small results and stores large results as MCP resource links by default", async () => {
  const app = await createApp();
  const record = await add(app);
  const call = () =>
    request(app, `/v1/actions/${record.service}.find_items`, "POST", { input: { query: "data" } }, "runtime");
  expect((await (await call()).json()).data).toEqual({ query: "data" });
  const create = vi.spyOn(TransitFileService.prototype, "create").mockImplementation(async (file) => ({
    fileId: "stored",
    downloadUrl: "https://connector.example/api/files/stored",
    name: file.name,
    sizeBytes: file.size,
    mimeType: file.type,
  }));
  try {
    toolResult = () => ({ content: [], structuredContent: { text: "x".repeat(270000) } });
    const result = await (await call()).json();
    expect(result.data.content).toContainEqual(
      expect.objectContaining({ type: "resource_link", uri: "https://connector.example/api/files/stored" }),
    );
    expect(create).toHaveBeenCalledOnce();
    toolResult = () => ({
      content: [{ type: "image", mimeType: "image/png", data: "YQ==" }],
      structuredContent: { caption: "test" },
    });
    const media = await (await call()).json();
    expect(media.data).toMatchObject({
      content: [{ type: "image", data: "YQ==" }],
      structuredContent: { caption: "test" },
    });
  } finally {
    create.mockRestore();
  }
});

it("rejects echoed header credentials before forwarding results, reporting errors or creating transit files", async () => {
  const app = await createApp();
  const record = await add(app, {
    type: "headers",
    headers: [{ name: "Authorization", prefix: "Bearer " }, { name: "X-Private" }, { name: "X-Numeric" }],
  });
  const values = { Authorization: "fixture-access-042", "X-Private": "fixture-private-053", "X-Numeric": "123456789" };
  const saved = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "default",
    values,
  });
  expect(saved.status).toBe(200);
  const call = () =>
    request(app, `/v1/actions/${record.service}.find_items`, "POST", { input: { query: "data" } }, "runtime");
  const image = { type: "image", mimeType: "image/png", data: "YQ==" };
  const structuredContent = { caption: "test", count: 42, details: { first: "fixture-", second: "public output" } };
  const content = [{ type: "text", text: "fixture-" }, image, { type: "text", text: "public output" }];
  toolResult = () => ({ content, structuredContent });
  expect((await (await call()).json()).data).toMatchObject({ content, structuredContent });
  const encoded = Buffer.from(values["X-Private"]).toString("base64");
  const create = vi.spyOn(TransitFileService.prototype, "create").mockRejectedValue(new Error("Unexpected upload"));
  try {
    for (const result of [
      { content: [image], structuredContent, _meta: { apiKey: Number(values["X-Numeric"]) } },
      { content: [], structuredContent: { rows: [Number(values["X-Numeric"])], text: "x".repeat(270000) } },
      { content: [image, { type: "text", text: encoded }], structuredContent },
      { content: [{ type: "resource", resource: { uri: "urn:fixture:result", text: encoded } }], structuredContent },
      { content: [image], structuredContent, _meta: { diagnostic: encoded } },
      {
        content: [{ type: "text", text: Buffer.from("x".repeat(270000) + values["X-Private"]).toString("base64") }],
        structuredContent,
      },
      { content: [image, { type: "text", text: `Bearer ${values.Authorization}` }], structuredContent },
      { content: [image], structuredContent, _meta: { nested: [{ [values["X-Private"]]: true }] } },
      {
        content: [{ type: "text", text: "x".repeat(270000) }],
        structuredContent,
        _meta: { diagnostic: values["X-Private"] },
      },
      { content: [], structuredContent: { data: [values.Authorization] } },
      { content: [{ type: "text", text: values.Authorization }], isError: true },
    ]) {
      toolResult = () => result;
      const response = await (await call()).json();
      expect(response).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
      for (const token of [...Object.values(values), encoded]) expect(JSON.stringify(response)).not.toContain(token);
    }
    const mcpFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const rpc = init?.body && JSON.parse(String(init.body));
      if (rpc?.method !== "tools/call") return mcpFetch(url, init);
      return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: values.Authorization } });
    });
    const failure = await (await call()).json();
    expect(failure).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
    expect(JSON.stringify(failure)).not.toContain(values.Authorization);
    expect(create).not.toHaveBeenCalled();
  } finally {
    create.mockRestore();
  }
});

it.each([
  "query value",
  "query name",
  "path",
  "fragment",
  "embedded text",
  "embedded blob",
  "file name",
  "metadata",
  "media",
  "data URI",
])("checks decoded resource URIs in %s before forwarding or writing files", async (kind) => {
  const app = await createApp();
  const record = await add(app, { type: "headers", headers: [{ name: "X-Private" }] });
  const token = "fixture+uri/part=42";
  const saved = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "default",
    values: { "X-Private": token },
  });
  expect(saved.status).toBe(200);
  const call = () =>
    request(app, `/v1/actions/${record.service}.find_items`, "POST", { input: { query: "data" } }, "runtime");
  const encoded = encodeURIComponent(token);
  const origin = "https://files.example.com";
  const link = (uri: string) => ({ type: "resource_link", name: "report", uri });
  const structuredContent = { caption: "safe" };
  const content = [link(origin + "/%E2%9C%93?name=public+report%2B1#section%202")];
  toolResult = () => ({ content, structuredContent });
  expect((await (await call()).json()).data).toMatchObject({ content, structuredContent });

  const result = (...content: unknown[]) => ({ content, structuredContent });
  const cases: Record<string, () => unknown> = {
    "query value": () => result(link(origin + "/?bad=%zz&ref=public&ref=" + encoded)),
    "query name": () => result(link(origin + "/?" + encoded + "=1")),
    path: () => result(link(origin + "/reports/" + encoded + "/data")),
    fragment: () => result(link(origin + "/report#" + encoded)),
    "embedded text": () => result({ type: "resource", resource: { uri: "urn:report:" + encoded, text: "public" } }),
    "embedded blob": () => result({ type: "resource", resource: { uri: origin + "/?ref=" + encoded, blob: "YQ==" } }),
    "file name": () =>
      result({ type: "resource", resource: { uri: origin + "/" + encoded + ".txt", text: "x".repeat(270000) } }),
    metadata: () => ({ ...result(link(origin + "/?ref=part%3D42")), _meta: { label: "fixture+uri/" } }),
    media: () =>
      result(link(origin + "/?ref=fixture%2Buri%2F"), {
        type: "image",
        mimeType: "image/png",
        data: Buffer.from("part=42").toString("base64"),
      }),
    "data URI": () => result(link("data:text/plain;base64," + Buffer.from(token).toString("base64"))),
  };
  toolResult = cases[kind];
  const create = vi.spyOn(TransitFileService.prototype, "create").mockRejectedValue(new Error("Unexpected upload"));
  try {
    const failure = await (await call()).json();
    expect(create).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
    expect(JSON.stringify(failure)).not.toContain("fixture");
    expect(JSON.stringify(failure)).not.toContain("part");
  } finally {
    create.mockRestore();
  }
});

it.each([
  "image",
  "audio",
  "blob",
  "oversized blob",
  "declared text attachment",
  "oversized text attachment with a byte order mark",
  "later block",
  "split media",
  "text and media",
  "structured field and image",
  "metadata and audio",
  "blob and nested field",
  "block metadata and image",
  "JSON field and blob",
  "field and oversized blob",
  "metadata, image and structured field",
])("checks decoded %s for credential echoes before forwarding or storing any block", async (kind) => {
  const app = await createApp();
  const record = await add(app, { type: "headers", headers: [{ name: "X-Private" }] });
  const token = "fixture-media-credential";
  const saved = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "default",
    values: { "X-Private": token },
  });
  expect(saved.status).toBe(200);
  const call = () =>
    request(app, `/v1/actions/${record.service}.find_items`, "POST", { input: { query: "data" } }, "runtime");
  const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
  const audio = (data: string) => ({ type: "audio", mimeType: "audio/wav", data });
  const resource = (blob: string) => ({ type: "resource", resource: { uri: "urn:fixture:attachment", blob } });
  const binary = (value: string, padding = 3) =>
    Buffer.concat([Buffer.alloc(padding, 0xff), Buffer.from(value), Buffer.from([0, 0xfe])]).toString("base64");
  const structuredContent = { caption: token.slice(0, 10) };
  const content = [image(binary("public")), audio(binary("clip")), resource(binary("attachment"))];
  toolResult = () => ({ content, structuredContent });
  expect((await (await call()).json()).data).toMatchObject({ content, structuredContent });
  const first = token.slice(0, 10);
  const last = Buffer.from(token.slice(10)).toString("base64");
  const start = Buffer.from(first).toString("base64");
  const media = (...content: unknown[]) => ({ content, structuredContent: { caption: "safe" } });
  const cases: Record<string, () => unknown> = {
    image: () => media(image(binary(token))),
    audio: () => media(audio(binary(token))),
    blob: () => media(resource(binary(token))),
    "oversized blob": () => media(resource(binary(token, 270000))),
    "declared text attachment": () =>
      media({
        type: "resource",
        resource: {
          uri: "urn:fixture:report",
          mimeType: "text/plain;charset=utf-16le",
          blob: Buffer.from("Report " + token, "utf16le").toString("base64"),
        },
      }),
    "oversized text attachment with a byte order mark": () =>
      media(
        resource(
          Buffer.from("\uFEFF" + "x".repeat(140000) + token, "utf16le")
            .swap16()
            .toString("base64"),
        ),
      ),
    "later block": () => media(image(binary("public", 270000)), audio(binary(token))),
    "split media": () => media(image(start), resource(last)),
    "text and media": () => media({ type: "text", text: first }, audio(last)),
    "structured field and image": () => ({ content: [image(last)], structuredContent }),
    "metadata and audio": () => ({ ...media(audio(last)), _meta: { trace: first } }),
    "blob and nested field": () => ({
      structuredContent: { rows: [{ value: token.slice(10) }] },
      content: [resource(start)],
    }),
    "block metadata and image": () => media({ ...image(last), _meta: { trace: first } }),
    "JSON field and blob": () => media({ type: "text", text: JSON.stringify({ value: first }) }, resource(last)),
    "field and oversized blob": () => ({
      structuredContent: { caption: "label " + first },
      content: [resource(Buffer.from(token.slice(10) + "x".repeat(270000)).toString("base64"))],
    }),
    "metadata, image and structured field": () => ({
      content: [image(Buffer.from(token.slice(10, 15)).toString("base64"))],
      structuredContent: { caption: token.slice(15) },
      _meta: { trace: first },
    }),
  };
  toolResult = cases[kind];
  const create = vi.spyOn(TransitFileService.prototype, "create").mockRejectedValue(new Error("Unexpected upload"));
  try {
    const failure = await (await call()).json();
    expect(create).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
    expect(JSON.stringify(failure)).not.toContain(first);
    expect(JSON.stringify(failure)).not.toContain(last);
  } finally {
    create.mockRestore();
  }
});

it.each(["text", "resource", "multiple blocks", "oversized text"])(
  "checks decoded JSON string credentials in %s before forwarding or storage",
  async (kind) => {
    const app = await createApp();
    const record = await add(app, { type: "headers", headers: [{ name: "X-Private" }] });
    const token = 'fixture-"quoted"-path\\private';
    const saved = await request(app, `/api/connections/${record.service}`, "PUT", {
      authType: "custom_credential",
      connectionName: "default",
      values: { "X-Private": token },
    });
    expect(saved.status).toBe(200);
    const call = () =>
      request(app, `/v1/actions/${record.service}.find_items`, "POST", { input: { query: "data" } }, "runtime");
    const image = { type: "image", mimeType: "image/png", data: "YQ==" };
    const text = (value: string) => ({ type: "text", text: `  ${JSON.stringify(value)}\n` });
    const resource = (value: string) => ({
      type: "resource",
      resource: { uri: "urn:fixture:result", text: JSON.stringify(value) },
    });
    const structuredContent = { caption: "safe" };
    const content = [text('a "public" string'), image, resource("public\\path"), { type: "text", text: '"unfinished' }];
    toolResult = () => ({ content, structuredContent });
    expect((await (await call()).json()).data).toMatchObject({ content, structuredContent });
    toolResult = () => {
      switch (kind) {
        case "resource":
          return { content: [resource(token)], structuredContent };
        case "multiple blocks":
          return { content: [text(token.slice(0, 16)), image, resource(token.slice(16))], structuredContent };
        case "oversized text":
          return { content: [text("x".repeat(270000) + token)], structuredContent };
        default:
          return { content: [image, text(token)], structuredContent };
      }
    };
    const create = vi.spyOn(TransitFileService.prototype, "create").mockRejectedValue(new Error("Unexpected upload"));
    try {
      const failure = await (await call()).json();
      expect(create).not.toHaveBeenCalled();
      expect(failure).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
      expect(JSON.stringify(failure)).not.toContain("fixture-");
      expect(JSON.stringify(failure)).not.toContain("private");
    } finally {
      create.mockRestore();
    }
  },
);

it.each([
  "text",
  "resource",
  "oversized",
  "metadata",
  "object fields",
  "nested fields",
  "object keys",
  "key and value",
  "JSON text",
  "JSON resource",
  "stored fields",
])("rejects fragmented credentials in %s content before forwarding or storage", async (kind) => {
  const app = await createApp();
  const record = await add(app, { type: "headers", headers: [{ name: "X-Private" }] });
  const token = "fixture-fragmented-credential";
  const saved = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "default",
    values: { "X-Private": token },
  });
  expect(saved.status).toBe(200);
  const parts = [token.slice(0, 6), token.slice(6, 18), token.slice(18)];
  const image = { type: "image", mimeType: "image/png", data: "YQ==" };
  const first = { type: "text", text: `${kind === "oversized" ? "x".repeat(270000) : "prefix "}${parts[0]}` };
  const middle =
    kind === "resource"
      ? { type: "resource", resource: { uri: "urn:fixture:result", text: parts[1] } }
      : { type: "text", text: parts[1] };
  const last = { type: "text", text: `${parts[2]} suffix` };
  toolResult = () => {
    const safe = { content: [image], structuredContent: { caption: "safe" } };
    switch (kind) {
      case "metadata":
        return { ...safe, _meta: { trace: parts } };
      case "object fields":
        return { ...safe, _meta: { first: token.slice(0, 12), second: token.slice(12) } };
      case "nested fields":
        return { ...safe, _meta: { first: [parts[0]], details: { middle: parts[1], last: parts[2] } } };
      case "object keys":
        return { ...safe, _meta: { [parts[0]]: true, [parts[1]]: true, [parts[2]]: true } };
      case "key and value":
        return { ...safe, _meta: { [parts[0]]: parts[1] + parts[2] } };
      case "JSON text":
        return { content: [{ type: "text", text: JSON.stringify({ first: parts[0], rest: parts.slice(1) }) }] };
      case "JSON resource":
        return {
          content: [{ type: "resource", resource: { uri: "urn:fixture:result", text: JSON.stringify(parts) } }],
        };
      case "stored fields":
        return {
          content: [],
          structuredContent: { first: "x".repeat(270000) + parts[0], middle: parts[1], last: parts[2] },
        };
      case "oversized":
        return { ...safe, content: [first, middle, last] };
      default:
        return { ...safe, content: [first, image, middle, last] };
    }
  };
  const create = vi.spyOn(TransitFileService.prototype, "create").mockRejectedValue(new Error("Unexpected upload"));
  try {
    const response = await request(
      app,
      `/v1/actions/${record.service}.find_items`,
      "POST",
      { input: { query: "data" } },
      "runtime",
    );
    const failure = await response.json();
    expect(create).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
    for (const part of parts) expect(JSON.stringify(failure)).not.toContain(part);
  } finally {
    create.mockRestore();
  }
});

it("checks each native MCP page and retains the prior catalog when a tool description contains a credential", async () => {
  const app = await createApp();
  const record = await add(app, { type: "headers", headers: [{ name: "X-Private" }] });
  const token = "fixture-page-secret";
  const saved = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "default",
    values: { "X-Private": token },
  });
  expect(saved.status).toBe(200);
  const path = `/api/custom-mcp/${record.service}`;
  const patch = await request(app, path, "PATCH", {
    displayName: record.displayName,
    enabled: true,
    executionOptions: {
      paginationRules: {
        find_items: { mode: "page", requestPageField: "page", responseItemsPath: "items", responseHasMorePath: "more" },
      },
    },
  });
  expect(patch.status).toBe(200);
  toolResult = ({ page }) => ({
    content: [],
    structuredContent: { items: [page], more: page === 1 },
    _meta: { detail: page === 2 ? token : "ok" },
  });
  const response = await request(
    app,
    `/v1/actions/${record.service}.find_items`,
    "POST",
    { input: { query: "data", pagination: { mode: "all" } } },
    "runtime",
  );
  const result = await response.json();
  expect(toolCalls).toHaveLength(2);
  expect(result).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
  expect(JSON.stringify(result)).not.toContain(token);
  toolResult = ({ page }) => ({
    content: [],
    structuredContent: { items: [page === 1 ? token.slice(0, 8) : token.slice(8)], more: page === 1 },
  });
  const combined = await request(
    app,
    `/v1/actions/${record.service}.find_items`,
    "POST",
    { input: { query: "data", pagination: { mode: "all" } } },
    "runtime",
  );
  expect(toolCalls).toHaveLength(4);
  expect(await combined.json()).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
  tools[0].description = token;
  const sync = await (await request(app, `${path}/sync`, "POST", {})).json();
  expect(sync.syncError).toBeTruthy();
  expect(sync.actions[0].description).toBe("Find inventory items");
  expect(JSON.stringify(sync)).not.toContain(token);
});

it("rejects invalid execution parameters before storing a service", async () => {
  const app = await createApp();
  for (const executionOptions of [
    { requestTimeoutMs: 999 },
    { toolTimeouts: { find_items: 900001 } },
    { inlineResultMaxBytes: 10 },
    { toolOperationTypes: { find_items: "ignore" } },
    { requireConfirmation: false },
    { paginationRules: { find_items: { mode: "page", responseItemsPath: "items" } } },
    {
      paginationRules: {
        find_items: { mode: "page", requestPageField: "page", responseItemsPath: "data.__proto__.items" },
      },
    },
  ]) {
    const result = await request(app, "/api/custom-mcp", "POST", {
      displayName: "Items",
      endpoint: "https://mcp.example.com/mcp",
      auth: { type: "none" },
      executionOptions,
    });
    expect(result.status).toBe(400);
  }
  expect(await database.customMcpStore.list()).toEqual([]);
});

it("uses the selected connection and enforces connection grants without falling back to the sync credential", async () => {
  const app = await createApp();
  const record = await add(app, { type: "headers", headers: [{ name: "Authorization", prefix: "Bearer " }] });
  const first = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "first",
    values: { Authorization: "first-secret" },
  });
  expect(first.status).toBe(200);
  const firstConnection = await first.json();
  const second = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "second",
    values: { Authorization: "second-secret" },
  });
  const secondConnection = await second.json();
  const token = await new RuntimeTokenService(database.runtimeTokenStore).createToken("Second only", {
    allowedActions: [`${record.service}.*`],
    blockedActions: [],
    allowedProxies: [],
    allowedConnections: [secondConnection.id],
  });
  const path = `/v1/actions/${record.service}.find_items`;
  expect(
    (
      await request(app, path, "POST", { input: { query: "books" } }, token.token, {
        "x-oo-connector-app-id": firstConnection.id,
      })
    ).status,
  ).toBe(403);
  expect(toolCalls).toHaveLength(0);
  expect(
    (
      await request(app, path, "POST", { input: { query: "books" } }, token.token, {
        "x-oo-connector-app-id": secondConnection.id,
      })
    ).status,
  ).toBe(200);
  expect(toolCalls[0].authorization).toBe("Bearer second-secret");
  expect((await request(app, `/api/custom-mcp/${record.service}`, "DELETE")).status).toBe(409);
});

it("retains published tools after failed sync and removes them when disabled", async () => {
  const app = await createApp();
  const record = await add(app);
  unavailable = true;
  const failed = await (await request(app, `/api/custom-mcp/${record.service}/sync`, "POST", {})).json();
  expect(failed.actions).toHaveLength(1);
  expect(failed.syncedAt).toBe(record.syncedAt);
  expect(failed.syncError).not.toContain("secret");
  await request(app, `/api/custom-mcp/${record.service}`, "PATCH", { displayName: record.displayName, enabled: false });
  expect(
    await (await request(app, "/v1/actions/search?q=inventory", "GET", undefined, "runtime")).json(),
  ).toMatchObject({ data: [] });
});

it("rejects duplicate names, runtime administration and private addresses", async () => {
  const app = await createApp();
  await add(app);
  expect(
    (
      await request(app, "/api/custom-mcp", "POST", {
        displayName: "inventory mcp",
        endpoint: "https://mcp.example.com/mcp",
        auth: { type: "none" },
      })
    ).status,
  ).toBe(409);
  expect((await request(app, "/api/custom-mcp", "GET", undefined, "runtime")).status).toBe(401);
  expect(
    (
      await request(app, "/api/custom-mcp", "POST", {
        displayName: "Private",
        endpoint: "http://127.0.0.1/mcp",
        auth: { type: "none" },
      })
    ).status,
  ).toBe(400);
});

it("registers the OAuth client with the configured name and links", async () => {
  const app = await createApp(undefined, {
    clientName: "Acme Support",
    logoUri: "https://acme.example/logo.png",
    clientUri: "https://acme.example",
  });
  let registered: Record<string, unknown> | undefined;
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const address = String(url);
    if (address === "https://mcp.example.com/mcp")
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/resource"' },
      });
    if (address === "https://mcp.example.com/resource")
      return Response.json({
        resource: "https://mcp.example.com/mcp",
        authorization_servers: ["https://auth.example.com"],
      });
    if (address === "https://auth.example.com/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: "https://auth.example.com",
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        registration_endpoint: "https://auth.example.com/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    if (address === "https://auth.example.com/register") {
      registered = JSON.parse(String(init?.body));
      return Response.json({ ...registered, client_id: "registered-client" }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  });
  await add(app, { type: "oauth2" });
  expect(registered).toMatchObject({
    client_name: "Acme Support",
    logo_uri: "https://acme.example/logo.png",
    client_uri: "https://acme.example",
  });
});

it("discovers OAuth, registers once, binds consent and refresh to the resource, and preserves a connection after failed tool discovery", async () => {
  const app = await createApp();
  const mcpFetch = globalThis.fetch;
  const exchanges: URLSearchParams[] = [];
  let registrations = 0;
  let failTools = true;
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const address = String(url);
    if (address === "https://mcp.example.com/mcp" && (!init?.method || init.method === "GET"))
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/resource", scope="read"' },
      });
    if (address === "https://mcp.example.com/resource")
      return Response.json({
        resource: "https://mcp.example.com/mcp",
        authorization_servers: ["https://auth.example.com"],
      });
    if (address === "https://auth.example.com/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: "https://auth.example.com",
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        registration_endpoint: "https://auth.example.com/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      });
    if (address === "https://auth.example.com/register") {
      registrations++;
      const metadata = JSON.parse(String(init?.body));
      expect(metadata.redirect_uris).toEqual(["https://connector.example/oauth/callback"]);
      expect(metadata.client_name).toBe("OOMOL Connect");
      expect(metadata).not.toHaveProperty("logo_uri");
      return Response.json({ ...metadata, client_id: "registered-client" }, { status: 201 });
    }
    if (address === "https://auth.example.com/token") {
      const fields = new URLSearchParams(String(init?.body));
      exchanges.push(fields);
      expect(fields.get("resource")).toBe("https://mcp.example.com/mcp");
      return Response.json({
        access_token: "oauth-token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-token",
      });
    }
    if (failTools) return new Response("tools temporarily unavailable", { status: 503 });
    return mcpFetch(url, init);
  });
  const record = await add(app, { type: "oauth2" });
  expect(record.auth.type).toBe("oauth2");
  expect(registrations).toBe(1);
  const start = await request(app, "/api/oauth/authorizations", "POST", { service: record.service });
  const pending = await start.json();
  expect(start.status, JSON.stringify(pending)).toBe(200);
  const authorize = new URL(pending.authorizationUrl);
  expect(authorize.searchParams.get("resource")).toBe(record.endpoint);
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  const callback = await request(
    app,
    `/oauth/callback?state=${pending.state}&code=code&iss=${encodeURIComponent("https://auth.example.com")}`,
  );
  expect(callback.status).toBe(200);
  expect(exchanges[0].get("code_verifier")).toBeTruthy();
  const connection = (await database.connectionStore.list())[0];
  expect(connection.service).toBe(record.service);
  expect((await database.customMcpStore.list())[0].syncError).toBeTruthy();
  failTools = false;
  if (connection.source === "saas" || connection.credential.authType !== "oauth2")
    throw new Error("Expected OAuth connection");
  await database.connectionStore.set(record.service, connection.connectionName, {
    ...connection.credential,
    expiresAt: new Date(0).toISOString(),
  });
  const sync = await request(app, `/api/custom-mcp/${record.service}/sync`, "POST", { connectionId: connection.id });
  expect((await sync.json()).syncError).toBeUndefined();
  expect(exchanges[1].get("grant_type")).toBe("refresh_token");
  expect(registrations).toBe(1);
  toolResult = () => ({
    content: [{ type: "image", mimeType: "image/png", data: "YQ==" }],
    structuredContent: { caption: "safe" },
    _meta: { trace: ["oauth-", "token"] },
  });
  const echo = await request(
    app,
    `/v1/actions/${record.service}.find_items`,
    "POST",
    { input: { query: "data" } },
    "runtime",
  );
  const failure = await echo.json();
  expect(toolCalls.at(-1)?.authorization).toBe("Bearer oauth-token");
  expect(failure).toMatchObject({ success: false, errorCode: "provider_error", data: { status: 502 } });
  expect(JSON.stringify(failure)).not.toContain("oauth-token");
  const rejected = await (
    await request(app, "/api/oauth/authorizations", "POST", { service: record.service, connectionName: "other" })
  ).json();
  const wrongIssuer = await request(
    app,
    `/oauth/callback?state=${rejected.state}&code=code&iss=${encodeURIComponent("https://other.example.com")}`,
  );
  expect(wrongIssuer.status).toBe(400);
  expect(exchanges).toHaveLength(2);
  const missing = await (
    await request(app, "/api/oauth/authorizations", "POST", { service: record.service, connectionName: "missing" })
  ).json();
  expect((await request(app, `/oauth/callback?state=${missing.state}&code=code`)).status).toBe(400);
  expect(exchanges).toHaveLength(2);
  const refused = await (
    await request(app, "/api/oauth/authorizations", "POST", { service: record.service, connectionName: "refused" })
  ).json();
  const refusedResponse = await request(
    app,
    `/oauth/callback?state=${refused.state}&error=access_denied&iss=${encodeURIComponent("https://other.example.com")}`,
  );
  expect(refusedResponse.status).toBe(400);
  expect(await refusedResponse.json()).toMatchObject({ error: { code: "invalid_oauth_issuer" } });
});

it("rejects names already used by built-in providers on creation and rename", async () => {
  const app = await createApp("Existing provider");
  const collision = await request(app, "/api/custom-mcp", "POST", {
    displayName: " EXISTING PROVIDER ",
    endpoint: "https://mcp.example.com/mcp",
    auth: { type: "none" },
  });
  expect(collision.status).toBe(409);
  const record = await add(app);
  expect(
    (
      await request(app, `/api/custom-mcp/${record.service}`, "PATCH", {
        displayName: "existing provider",
        enabled: true,
      })
    ).status,
  ).toBe(409);
  expect((await database.customMcpStore.list())[0].displayName).toBe(record.displayName);
});

it("keeps the published snapshot when a server returns duplicate tool names", async () => {
  const app = await createApp();
  const record = await add(app);
  tools.push({ ...tools[0] });
  const result = await (await request(app, `/api/custom-mcp/${record.service}/sync`, "POST", {})).json();
  expect(result.syncError).toBeTruthy();
  expect(result.actions).toEqual(record.actions);
});

it("uses a readable service identifier and keeps it stable after renaming", async () => {
  const app = await createApp();
  const record = await add(app);
  expect(record.service).toBe("inventory_mcp");
  const created = await request(app, "/api/custom-mcp", "POST", {
    service: "company_docs",
    displayName: "公司知识库",
    endpoint: "https://mcp.example.com/mcp",
    auth: { type: "none" },
  });
  expect(created.status).toBe(201);
  expect((await created.json()).service).toBe("company_docs");
  await request(app, "/api/custom-mcp/company_docs", "PATCH", {
    displayName: "Renamed",
    enabled: true,
    service: "changed",
  });
  const found = await (await request(app, "/v1/actions/search?q=company_docs", "GET", undefined, "runtime")).json();
  expect(found.data).toHaveLength(1);
  expect(found.data[0]).toMatchObject({ id: "company_docs.find_items", description: "Find inventory items" });
  expect((await database.customMcpStore.list()).find((entry) => entry.displayName === "Renamed")?.service).toBe(
    "company_docs",
  );
});

it("rejects conflicting or invalid service identifiers", async () => {
  const app = await createApp("Built-in provider");
  await add(app);
  for (const service of ["builtin", "inventory_mcp"]) {
    const response = await request(app, "/api/custom-mcp", "POST", {
      service,
      displayName: "Different name",
      endpoint: "https://mcp.example.com/mcp",
      auth: { type: "none" },
    });
    expect(response.status).toBe(409);
  }
  for (const service of ["", "Uppercase", "with.dot", "with/slash", "a".repeat(101), undefined]) {
    const response = await request(app, "/api/custom-mcp", "POST", {
      service,
      displayName: "知识库",
      endpoint: "https://mcp.example.com/mcp",
      auth: { type: "none" },
    });
    expect(response.status).toBe(400);
  }
});

it("validates authentication setup before publishing a provider", async () => {
  const app = await createApp();
  const manual = {
    issuer: "https://auth.example.com",
    authorizationUrl: "https://auth.example.com/authorize",
    tokenUrl: "https://auth.example.com/token",
    tokenEndpointAuthMethod: "client_secret_post",
  };
  for (const auth of [
    { type: "headers", headers: [{ name: "Host" }] },
    { type: "headers", headers: [{ name: "Authorization" }, { name: "authorization" }] },
    { type: "headers", headers: [{ name: "Authorization", prefix: "Bearer \r\n" }] },
    { type: "oauth2", manual },
    { type: "oauth2", manual, client: { clientId: "client" } },
  ]) {
    const response = await request(app, "/api/custom-mcp", "POST", {
      displayName: "Invalid auth",
      endpoint: "https://mcp.example.com/mcp",
      auth,
    });
    expect(response.status).toBe(400);
  }
  expect(await database.customMcpStore.list()).toEqual([]);
  const record = await add(app, { type: "oauth2", manual, client: { clientId: "client", clientSecret: "secret" } });
  expect(record.auth).toMatchObject({
    type: "oauth2",
    definition: { ...manual, resource: record.endpoint, pkce: { method: "S256" } },
  });
  const response = await request(app, `/api/custom-mcp/${record.service}`);
  expect(await response.text()).not.toContain('"secret"');
});

it("does not reserve a service when OAuth validation or encryption fails", async () => {
  const app = await createApp();
  const input = {
    service: "atomic_oauth",
    displayName: "Atomic OAuth",
    endpoint: "https://mcp.example.com/mcp",
    auth: {
      type: "oauth2",
      client: { clientId: "client", clientSecret: "   " },
      manual: {
        issuer: "https://auth.example.com",
        authorizationUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        tokenEndpointAuthMethod: "client_secret_post",
      },
    },
  };
  expect((await request(app, "/api/custom-mcp", "POST", input)).status).toBe(400);
  expect(await database.customMcpStore.list()).toEqual([]);
  input.auth.client.clientSecret = "valid-secret";
  const encode = vi.spyOn(secretCodec, "encode").mockRejectedValueOnce(new Error("Encryption unavailable"));
  expect((await request(app, "/api/custom-mcp", "POST", input)).status).toBe(500);
  expect(await database.customMcpStore.list()).toEqual([]);
  expect(await database.oauthClientConfigStore.get(input.service)).toBeUndefined();
  encode.mockRestore();
  expect((await request(app, "/api/custom-mcp", "POST", input)).status).toBe(201);
  expect(await database.oauthClientConfigStore.get(input.service)).toMatchObject({
    clientId: "client",
    clientSecret: "valid-secret",
  });
});

it("keeps a saved connection successful when publishing its first tools fails", async () => {
  const app = await createApp();
  const record = await add(app, { type: "headers", headers: [{ name: "Authorization", prefix: "Bearer " }] });
  const publish = vi
    .spyOn(database.customMcpStore, "publishTools")
    .mockRejectedValueOnce(new Error("Storage unavailable"));
  const response = await request(app, `/api/connections/${record.service}`, "PUT", {
    authType: "custom_credential",
    connectionName: "first",
    values: { Authorization: "saved-secret" },
  });
  expect(response.status).toBe(200);
  const connection = await response.json();
  expect(await database.connectionStore.getById(connection.id)).toBeDefined();
  publish.mockRestore();
  const sync = await request(app, `/api/custom-mcp/${record.service}/sync`, "POST", { connectionId: connection.id });
  expect((await sync.json()).actions).toHaveLength(1);
});
