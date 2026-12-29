import type { CustomMcpRecord } from "../../src/custom-mcp/definition";

import { expect, it } from "vitest";
import { bridgeExecutionOptions } from "./mcp-execution-options";

const record: CustomMcpRecord = {
  service: "docs_mcp",
  endpoint: "https://docs.example/mcp",
  displayName: "Docs",
  enabled: true,
  auth: { type: "none" },
  transport: "streamable_http",
  revision: "1",
  actions: [
    {
      id: "docs_mcp.list",
      service: "docs_mcp",
      name: "list",
      description: "List docs",
      operationType: "read",
      requiredScopes: [],
      providerPermissions: [],
      inputSchema: {},
      outputSchema: {},
    },
  ],
};

it("copies only reviewed execution fields and currently synced tool names from the same server", () => {
  const values = {
    serverUrl: record.endpoint,
    authorizationToken: "secret",
    fallbackServerUrls: '["https://other.example/mcp"]',
    requestTimeoutMs: "90000",
    inlineResultMaxBytes: "4096",
    toolTimeouts: '{"list":120000,"old":300000}',
    toolOperationTypes: '{"list":"read","old":"read"}',
    paginationRules: '{"list":{"mode":"offset","requestOffsetField":"cursor","responseItemsPath":"data.urls"}}',
  };
  expect(bridgeExecutionOptions(record, values)).toEqual({
    requestTimeoutMs: 90000,
    inlineResultMaxBytes: 4096,
    toolTimeouts: { list: 120000 },
    toolOperationTypes: { list: "read" },
    paginationRules: { list: { mode: "offset", requestOffsetField: "cursor", responseItemsPath: "data.urls" } },
  });
  expect(bridgeExecutionOptions(record, { ...values, serverUrl: "https://docs.example/another-mcp" })).toBeUndefined();
});
