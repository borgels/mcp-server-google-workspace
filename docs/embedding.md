# Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createGoogleGateway, googleToolCatalog } from '@borgels/mcp-server-google-workspace/gateway';

const gateway = createGoogleGateway({
  clientId: app.clientId,
  clientSecret: app.clientSecret,
  refreshToken: connection.refreshToken,
  onRefreshToken: token => store(connection, token),
  policy: { enableWrites: true, audit: record => log(record) },
});
const result = await gateway.callTool('list_events', { timeMin: '2026-11-24T00:00:00+01:00' }, { caller: 'person-1' });
```

- **Explicit credentials.** `clientId`, `clientSecret` and `refreshToken` are required; a missing value throws when the gateway is created, and both secrets pass the key admission below. A gateway never reads them from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment. Google normally keeps a refresh token; if a token answer holds a new one, the client uses it and gives it to `onRefreshToken`.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createGoogleGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `GOOGLE_WORKSPACE_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `GOOGLE_WORKSPACE_ENABLE_WRITES`, `GOOGLE_WORKSPACE_DISABLED_TOOLS` or `GOOGLE_WORKSPACE_AUDIT_LOG`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`GOOGLE_WORKSPACE_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text, and, when the upstream API answered with an HTTP error or a redirect (never followed), `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Tool catalog.** `googleToolCatalog` is a frozen list of every tool: `name` (without the `google_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `service`, `method` and path template relative to the API's root). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `googleGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
