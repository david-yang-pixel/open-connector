# Custom Remote MCP Bridge

OpenConnector's `custom_mcp` provider preserves the remote MCP contract instead of treating every tool result as an
opaque JSON provider response. This document is the maintained behavior contract for discovery, execution, safety,
pagination, large results, and operational fallback.

## Authentication

A connection authenticates in one of two ways:

- **Access token or API key**. Store the secret in `authorizationToken`. The default is `Authorization: Bearer <token>`.
  Leave the token empty for anonymous access.
- **OAuth**: for servers that implement MCP authorization. Choose OAuth in the console, enter the MCP server URL, and
  sign in. No OAuth app needs to be configured first.

### Token headers

The console exposes two optional, non-secret settings for token connections. Put the credential only in
**Authorization Token**. The header name defaults to `Authorization`. Its default prefix is `Bearer`, while other
headers default to the raw token. An explicit scheme adds one space before the token. Enter `none` to disable the
prefix even for `Authorization`. Clearing a setting restores its default.

| `authorizationHeaderName` | `authorizationHeaderPrefix` | Request header                  |
| ------------------------- | --------------------------- | ------------------------------- |
| omitted                   | omitted                     | `Authorization: Bearer <token>` |
| omitted                   | `Token`                     | `Authorization: Token <token>`  |
| `SIGNOZ-API-KEY`          | omitted                     | `SIGNOZ-API-KEY: <token>`       |
| `X-Auth`                  | `Key`                       | `X-Auth: Key <token>`           |

For an existing `dify-signoz` connection pointing at the native SigNoz `/mcp` endpoint with a raw key already saved,
set **Authorization Header Name** to `SIGNOZ-API-KEY` and leave **Authorization Header Prefix** blank. The equivalent
settings update keeps the saved key and revalidates the connection.

```http
PATCH /api/connections/custom_mcp
Content-Type: application/json

{
  "connectionName": "dify-signoz",
  "values": {
    "authorizationHeaderName": "SIGNOZ-API-KEY",
    "authorizationHeaderPrefix": null
  }
}
```

A raw header preserves a literal `Bearer ` in the saved value. If you originally included that prefix, replace the
saved token with the raw key in the console. With either new setting and a token, redirects and fallback endpoints
must have the same scheme, host and port as `serverUrl`. Existing connections with both settings omitted still send
Bearer credentials to every configured fallback, so use only trusted endpoints. Transport, routing, tracing and
MCP protocol headers are reserved.

### OAuth

The OAuth flow follows the MCP authorization specification:

1. An unauthenticated `initialize` request reads the `WWW-Authenticate` challenge, which may name the protected
   resource metadata URL and the scopes to request.
2. Protected resource metadata (RFC 9728) names the authorization server, whose metadata (RFC 8414 or OpenID Connect
   discovery) supplies the authorization, token, and registration endpoints. Servers without metadata fall back to the
   2025-03-26 default `/authorize`, `/token`, and `/register` paths.
3. Open Connector registers a client for this connection with dynamic client registration (RFC 7591), redirecting to
   `<public origin>/oauth/callback`.
4. The browser authorizes with PKCE `S256`. Authorization, code exchange, and refresh all send the RFC 8707 `resource`
   parameter for the MCP server, so tokens are minted for that server only. An advertised resource that does not cover
   the configured server URL is rejected.

The registered client and endpoints are stored with the connection, and the access token is refreshed automatically
when it expires. Reconnecting registers a new client.

Limits of the OAuth mode:

- The server URL must be public `https`; private-network MCP servers need an access token.
- The authorization server must support dynamic client registration. Client ID metadata documents and pre-registered
  clients are not supported yet; use an access token for those servers.
- OAuth connections use the default timeouts, risk levels, and pagination. The optional settings in the next sections
  apply to access-token connections.
- OAuth connections are created from the console. The programmatic connection-request API returns
  `unsupported_auth_type` because it cannot collect the server URL.

## Discovery And Freshness

## Discovery And Freshness

`custom_mcp.list_tools` reads the remote server on every call and follows the remote `tools/list` `nextCursor` until
the directory is complete. Each tool includes its live `inputSchema`, MCP
`annotations`, derived `operationType`, `confirmationRequired`, and a dynamic policy id:

```text
custom_mcp.remote.<percent-encoded-tool-name>
```

No stored tool snapshot is used for execution. `call_tool` lists tools again in the same MCP session before invoking
one, so a removed tool fails as `unknown_action` and a changed schema or annotation applies immediately.

MCP hosts may cache OpenConnector's own fixed tool declarations for the lifetime of a client session. After an
OpenConnector upgrade changes a dispatcher schema, such as adding `search_actions.cursor`, reconnect or reload the MCP
client (or start a new client task) to refresh `tools/list`. The server accepts the new field immediately, but it cannot
rewrite a declaration already cached inside an existing host session.

## Validation, Risk, And Confirmation

OpenConnector validates `arguments` against the remote tool's current JSON Schema before sending the call. It derives
risk conservatively:

- `destructiveHint: true` -> `destructive`
- otherwise `readOnlyHint: true` -> `read`
- missing or non-read annotations -> `write`

If a remote server omits or misstates annotations, the connection owner can set `toolOperationTypes` to a JSON map of
tool names to `read`, `write`, or `destructive`. This trusted local override takes precedence over remote hints; unknown
tools remain conservatively classified as `write`.

The static dispatcher action is followed by a second server-side policy evaluation of the dynamic tool action. This
makes `@operation:*` and exact dynamic action rules effective at execution time. A `write` or `destructive` call must
also include an exact `confirmOperation` value. This is a caller attestation and a defense-in-depth gate; it cannot
cryptographically prove that a human approved the request, so clients must still obtain explicit user intent.

## Timeouts And Endpoint Fallback

Custom credentials accept these optional fields:

- `requestTimeoutMs`: connection, discovery, and default tool timeout; 1,000 through 900,000 ms.
- `toolTimeouts`: JSON object mapping tool names to timeout milliseconds.
- `toolOperationTypes`: trusted local risk overrides described above.
- `fallbackServerUrls`: ordered JSON array of alternate MCP endpoints used when connection setup fails.

Operators can update these optional, non-secret fields without resubmitting `serverUrl` or an authorization token:

```http
PATCH /api/connections/custom_mcp
Content-Type: application/json

{
  "connectionName": "dify-signoz",
  "values": {
    "toolOperationTypes": "{\"signoz_search_logs\":\"read\"}",
    "paginationRules": "{\"signoz_search_logs\":{\"mode\":\"offset\",\"requestOffsetField\":\"offset\",\"requestLimitField\":\"limit\",\"responseItemsPath\":\"data\"}}"
  }
}
```

The patch keeps omitted fields, revalidates the merged credential, and fails if the connection changed concurrently.
Changing `serverUrl` while keeping a saved token requires admin authentication. Otherwise re-enter the token.

The settings view includes `serverUrl` and configured non-secret settings. It lists the names of stored secret fields
and omits their values.

```http
GET /api/connections/custom_mcp/settings?connectionName=dify-signoz
```

An omitted `fallbackServerUrls`, `requestTimeoutMs`, or `toolTimeouts` value means that setting was not explicitly
configured. This endpoint reports configuration; it does not claim that a fallback endpoint is healthy.

OpenConnector tries Streamable HTTP and then SSE where applicable. It never retries a tool callback on another
transport or endpoint after invocation begins, because retrying a write could duplicate an external effect. Errors
identify the remote-MCP transport layer and whether the failure is retryable.

## Native Content And Large Results

Remote `text`, `image`, `audio`, `resource`, and `resource_link` blocks remain MCP content blocks when the caller uses
OpenConnector's MCP endpoint. `structuredContent` remains structured and JSON text is not stringified a second time.

`inlineResultMaxBytes` defaults to 262,144 bytes and accepts 4 KiB through 16 MiB. A larger block or structured payload
is stored through the configured transit-file backend and replaced by an MCP `resource_link`. Result metadata always
includes `truncated`, inline byte counts, and stored-file descriptors. If the complete result cannot fit either inline
or in transit storage, execution fails explicitly with `result_too_large`; OpenConnector never silently clips it.

When a remote server repeats the same large JSON in both a text block and `structuredContent`, OpenConnector stores one
structured JSON file and removes the duplicate text copy. When an oversized image, audio block, or binary resource is
also repeated as Base64 inside `structuredContent`, the binary is stored once and the duplicate Base64 value is
replaced by the same download URL. Result metadata reports the number of removed copies as `deduplicatedCopies`.

## Remote Pagination Rules

Remote MCP pagination is provider-specific, so connections may declare `paginationRules` as JSON keyed by tool name.
Cursor, offset, and page-number contracts are supported:

```json
{
  "conversation_log": {
    "mode": "cursor",
    "requestCursorField": "conversation_after",
    "requestLimitField": "limit",
    "responseItemsPath": "messages",
    "responseNextCursorPath": "next_cursor",
    "responseHasMorePath": "has_more",
    "responseTotalPath": "total",
    "maxPages": 100,
    "stable": true
  },
  "query_range": {
    "mode": "offset",
    "requestOffsetField": "offset",
    "requestLimitField": "limit",
    "responseItemsPath": "data.rows",
    "responseHasMorePath": "data.has_more",
    "maxPages": 50
  },
  "list_tickets": {
    "mode": "page",
    "requestPageField": "page",
    "requestLimitField": "per_page",
    "responseItemsPath": "data.tickets",
    "responseNextPagePath": "data.next_page",
    "responseTotalPath": "data.count",
    "maxPages": 100,
    "stable": false
  }
}
```

`call_tool.pagination.mode` is `single` or `all`. A single page returns an opaque `nextCursor`; a bounded `all` call
follows pages, merges the configured item array, and reports `pagesFetched`, `recordCount`, `hasMore`, `truncated`,
`remainingRecords`, `nextCursor`, and `stable`. If the page budget is reached, callers can resume from `nextCursor`.
OpenConnector reports `stable: true` only when the connection owner declared that the remote cursor provides stable
snapshot semantics.

The pagination object is returned in both MCP `_meta` and
`structuredContent["io.oomol.open-connector/pagination"]`. Clients that hide MCP metadata can therefore still inspect
continuation and stability information. `stable: false` is an explicit best-effort result: page-number and offset
pagination cannot guarantee an immutable export while upstream records are inserted or reordered. OpenConnector does
not relabel those contracts as stable unless the remote API provides a real snapshot guarantee.

## Availability And Equivalence

The bridge adds a network hop; software cannot remove that dependency from inside the failed hop itself. Deployments
that require availability beyond one process must run redundant OpenConnector instances with shared PostgreSQL and
transit-file storage, place them behind a health-checked load balancer, and retain a separately tested direct-MCP
fallback in the agent host. Cloudflare Workers supplies platform-level instance redundancy, but remote MCP availability
still needs endpoint fallback or remote-side high availability.

Generic tests cover pagination, native media, large-result transfer, schema rejection, policy denial, confirmation,
and timeout selection. A specific remote MCP is considered equivalent only after read, write-approval, long-pagination,
large-result, and attachment fixtures pass against that server; successful `list_tools` alone is not equivalence.
