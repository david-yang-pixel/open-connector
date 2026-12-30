# Custom MCP services

Administrators can add remote MCP servers from **Providers → Add MCP service**. Connect discovers the server's tools and exposes each tool as an ordinary action, including its description and input/output schemas. Custom actions appear in the provider catalog, `/v1/actions/search`, and the Connect MCP interface, and use the existing action execution API.

Choose a name that differs from existing provider names. Names are compared without surrounding whitespace or case differences. The service identifier defaults to a name-derived value and can be set explicitly when creating the service. Use 1–100 lowercase letters, digits, underscores or hyphens, distinct from all existing provider identifiers. Names without a usable Latin identifier require an explicit value. The identifier is fixed after creation; renaming the display name does not change service or action IDs.

## Connections

Each service has one fixed endpoint and supports multiple connections. Supported authentication methods are:

- **No authentication** discovers tools when the service is added. Find the service under **Providers → Configured connections → No-auth MCP**. Open it to inspect the tools, sync again, or disable and re-enable the service. A disabled service stays in the list.
- **API key / Headers**: define header names and optional prefixes, then enter each connection's values in the existing connection form. For example, `Authorization` with the prefix `Bearer `, or `X-API-Key` with an empty prefix.
- **OAuth**: Connect discovers authorization endpoints and registers a public PKCE client when supported. By default, the registered client is named `OOMOL Connect`. Set `OOMOL_CONNECT_CUSTOM_MCP_CLIENT_NAME`, `OOMOL_CONNECT_CUSTOM_MCP_CLIENT_LOGO_URI` and `OOMOL_CONNECT_CUSTOM_MCP_CLIENT_URI` to show your own name and links on consent screens. Services registered earlier keep their client. Supply a client ID and optional secret for a pre-registered application. Manual endpoint configuration is available when discovery is unavailable. Authorize an account after registering the service.

Client ID Metadata Documents, credentials embedded in URLs, query-parameter keys, stdio servers, and MCP resources/prompts are not supported by this feature. The HTTP transports are Streamable HTTP and legacy SSE. Use the final endpoint URL; redirects are not followed.

The endpoint uses the existing deployment network policy. Private instance addresses require `OOMOL_CONNECT_ALLOW_PRIVATE_NETWORK`; loopback and metadata addresses remain blocked. Workers cannot reach private networks.

Connection secrets and OAuth client configuration use the existing secret codec. Configure `OOMOL_CONNECT_ENCRYPTION_KEY` to encrypt stored credentials.

OpenConnector rejects tool definitions and results that echo a configured header credential or OAuth access token. A rejected discovery leaves the last successful tool list in place.

Before returning content or writing transit files, OpenConnector checks each page and the combined result. It checks consecutive text blocks, embedded resource text, JSON property names and string values. For numbers, booleans and null, it compares the entire serialized value to avoid matching part of an unrelated ID or count. It recognizes standard and URL-safe Base64 representations of credentials and decodes one layer of JSON or Base64 in text blocks and embedded resource text. It also checks decoded resource links and embedded resource URIs, including query parameters, file names and inline data, without opening the links.

For images, audio and embedded files, OpenConnector checks the decoded bytes. If the attachment has a UTF-16 byte order mark or declares a character set supported by the runtime, OpenConnector also checks the decoded text. It preserves the original file bytes. These checks can also detect credentials split across attachments, structured results and metadata.

Only connect to MCP servers you trust with the configured credentials. These checks help prevent accidental echoes. They cannot prevent a server that receives a credential from deliberately disclosing it.

## Tool discovery

The first saved connection automatically discovers tools. Subsequent connections do not replace a successfully published tool set. Select a connection in the service settings and choose **Sync tools** to refresh it. Different accounts may expose different tools; Connect publishes only the selected connection's tool set.

A failed sync preserves the last successful tool set and records an error. Successful synchronization with an empty tool list removes the previous actions. Definitions are stored in the runtime database and survive restarts; no provider source files or catalog JSON files are generated. The tool snapshot is limited to 512 KiB.

Calls use the selected, authorized connection, never the discovery connection as a fallback. Existing action and connection policies apply. An action wildcard such as `team_inventory.*` also covers tools added by later synchronization.

Disable a service to remove its tools from discovery and execution while retaining its configuration and connections. Remove its connections before deleting the service. The endpoint and authentication layout are fixed after creation; add a new service to change them.

## Tool execution

Each synced tool keeps its own `service.tool` ID. Search for that ID and pass the tool's arguments directly to the action. The following safeguards apply automatically to new and existing services, including OAuth and anonymous services.

- **Timeouts.** Connection, discovery and each tool request default to 60 seconds. Caller cancellation still takes precedence.
- **Operation checks.** The catalog, connection grants and executor use the same operation type. Destructive hints take precedence over read-only hints. Tools without either a read-only hint or an explicit non-destructive hint default to `destructive`. After obtaining user intent, include `confirmOperation: "write"` or `confirmOperation: "destructive"` in the action input as required by its schema. This field never grants permissions. An upstream confirmation or dry run remains a separate requirement.
- **Results.** Ordinary JSON keeps the native action response shape. Media and results over 256 KiB use MCP content blocks and transit files. A client must handle `resource_link` results. A result that needs storage fails explicitly if the transit store cannot accept it. Each remote response and the accumulated pages of a call are limited to 16 MiB. Remote application failures and contradictory write snapshots are surfaced as errors.
- **Pagination.** A configured read-only tool accepts a local `pagination` object. Without this object the action fetches a single page. Use `{"mode":"all","pageSize":25,"maxPages":4}` to collect a bounded set of pages. Resume with the opaque `nextCursor` from `io.oomol.open-connector/pagination` in the result, passing it as `pagination.cursor`. Page numbers and offsets can drift as records change.

OpenConnector removes local controls and fills in configured pagination fields before validating each request against the original tool schema. When a tool requires a limit, supply the remote limit directly or set `pagination.pageSize`. When it requires a cursor, pass the tool's starting cursor on the first request and use `pagination.cursor` to resume. If a tool already declares a field with the same name, OpenConnector prefixes its control with underscores until the name is free. Use the published action schema to find the exact field name.

### Service parameters

Admins can set `executionOptions` during registration or when editing a service. These parameters apply to every connection of that service. In the console, paste just the inner object into **Tool overrides (JSON)**. Leave it empty for defaults. The following example is a PATCH body for a service that returns a list of items and a total count.

```json
{
  "displayName": "Team Inventory",
  "enabled": true,
  "executionOptions": {
    "requestTimeoutMs": 90000,
    "toolTimeouts": { "export_items": 300000 },
    "toolOperationTypes": { "list_items": "read", "update_item": "write" },
    "inlineResultMaxBytes": 262144,
    "paginationRules": {
      "list_items": {
        "mode": "offset",
        "requestOffsetField": "offset",
        "requestLimitField": "limit",
        "responseItemsPath": "data.items",
        "responseTotalPath": "data.total",
        "maxPages": 20
      }
    }
  }
}
```

Use remote tool names as keys. Timeouts accept 1,000–900,000 ms and the inline limit accepts 4 KiB–16 MiB. See [pagination rules](custom-mcp-bridge.md#remote-pagination-rules) for cursor, offset and page mappings. Review risk overrides carefully. Marking a tool as `read` makes it eligible for read-only grants and automatic collection.

PATCH preserves omitted `executionOptions`, replaces them when supplied, and resets them on `null`. Include the current `revision` to reject stale edits. Changes take effect without re-syncing and leave the original tool snapshot intact.

### Moving a bridge connection

1. Register a distinct service using the same final endpoint and authentication layout. For API key headers use the exact header and prefix. OAuth connections need their own authorization. Verify the first successful tool sync.
2. For a non-OAuth service, enter the existing Custom Remote MCP connection name and choose **Load parameters**. This prepares a replacement draft from the matching endpoint's timeouts, inline limit, operation types and pagination rules for currently synced tools. Review it before saving. The draft excludes credentials, backup endpoints and grants.
3. Grant the new action IDs and connection to the intended runtime keys. Start with explicit read actions. For anonymous services, restrict access through action rules. Review newly discovered tools before granting them.
4. Check search, read, pagination, media and permission denials. Update callers to use the new IDs. Keep the old connection available until the migration is verified. To roll back, restore the caller's original IDs and disable the native service.

## Management API

These routes require administrator access under the deployment's existing authentication settings:

| Method               | Route                            | Purpose                                        |
| -------------------- | -------------------------------- | ---------------------------------------------- |
| GET / POST           | `/api/custom-mcp`                | List or register services                      |
| GET / PATCH / DELETE | `/api/custom-mcp/{service}`      | Inspect, rename, enable, disable or delete     |
| POST                 | `/api/custom-mcp/{service}/sync` | Discover tools, optionally with `connectionId` |

A header-authenticated service can be registered with:

```json
{
  "service": "team_inventory",
  "displayName": "Team inventory",
  "endpoint": "https://inventory.example.com/mcp",
  "auth": {
    "type": "headers",
    "headers": [{ "name": "Authorization", "prefix": "Bearer " }]
  }
}
```

Create its credentials through the existing connection API using `authType: "custom_credential"` and `values: { "Authorization": "your-token" }`. Tool discovery failures are reported in `syncError` without discarding the saved connection. See `/openapi.json` for management request schemas.

For the single `custom_mcp` bridge provider (`custom_mcp.list_tools` / `custom_mcp.call_tool`), which forwards calls to a remote MCP server without registering it as a provider, see [Custom Remote MCP Bridge](custom-mcp-bridge.md).
