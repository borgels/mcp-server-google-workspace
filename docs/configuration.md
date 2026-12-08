# Configuration

## Scopes

The server needs these OAuth scopes. None is restricted ([Google's list](https://support.google.com/cloud/answer/13464325)); with granular consent an account may leave some out, and `check_connection` says which parts are covered.

`openid`, `email`, `https://www.googleapis.com/auth/calendar.calendarlist.readonly`, `https://www.googleapis.com/auth/calendar.events`, `https://www.googleapis.com/auth/spreadsheets`, `https://www.googleapis.com/auth/documents`, `https://www.googleapis.com/auth/contacts`, `https://www.googleapis.com/auth/tasks`.

The OAuth client is a web application in a Google Cloud project with the APIs above enabled; the refresh token for the account comes from the authorization code flow with `access_type=offline` and the scopes above.

## Environment variables

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Google

| Variable | Default | Description |
|---|---|---|
| `GOOGLE_WORKSPACE_CLIENT_ID` | – | **Required.** The OAuth client id. |
| `GOOGLE_WORKSPACE_CLIENT_SECRET` | – | **Required.** The OAuth client secret. |
| `GOOGLE_WORKSPACE_REFRESH_TOKEN` | – | **Required.** The account's refresh token. |
| `GOOGLE_WORKSPACE_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `GOOGLE_WORKSPACE_MAX_CONCURRENCY` | `4` | Maximum concurrent requests to Google. |
| `GOOGLE_WORKSPACE_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

Tokens are sent only to Google's own addresses (`oauth2.googleapis.com` and the API hosts in `src/google/client.ts`); there is no setting that changes them.

### Access control

| Variable | Default | Description |
|---|---|---|
| `GOOGLE_WORKSPACE_ENABLE_WRITES` | `false` | Enable the write tools. |
| `GOOGLE_WORKSPACE_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `google_` prefix. |
| `GOOGLE_WORKSPACE_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-google-workspace`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name google-mcp -p 127.0.0.1:3000:3000 \
  -e GOOGLE_WORKSPACE_CLIENT_ID=<client id> \
  -e GOOGLE_WORKSPACE_CLIENT_SECRET=<client secret> \
  -e GOOGLE_WORKSPACE_REFRESH_TOKEN=<refresh token> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-google-workspace:latest

claude mcp add --transport http google http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `GOOGLE_WORKSPACE_AUDIT_LOG` into it (e.g. `-v google-audit:/audit -e GOOGLE_WORKSPACE_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.
