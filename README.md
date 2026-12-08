# mcp-server-google-workspace

A [Model Context Protocol](https://modelcontextprotocol.io) server for Google Workspace: Google Calendar, Sheets, Docs, Contacts and Tasks for one Google account. It lets Claude, or any other MCP-capable assistant, find a free slot in the calendar, read and fill in a spreadsheet, draft a document, look up a contact or keep a task list, and, when changes are turned on, make those changes for the person.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Google.

- **Reads by default.** Changes run only when you turn them on.
- **No Gmail and no Drive.** Documents and spreadsheets are opened by their id or link, and nothing is shared or sent by mail.
- **Every change can be undone.** Each change answers with the values before it, and only what has no history is deleted.
- **Built to be run for others.** The OAuth secrets are kept out of errors, logs and results, and a host can embed the tools and act for the person asking.

## What you can ask

The answers below are shortened. The people, company and numbers are made up.

**"What does my week look like, and where do I have two free hours?"**
> 14 meetings, most of them Tuesday and Thursday. Wednesday 13.00-15.00 and Friday morning are free.

Uses `google_list_calendars` and `google_list_events`.

**"Book a meeting with Ida from Fjord Consulting on Wednesday at 13 about the budget."**
> The event is in your calendar on Wednesday 13.00-14.00 with Ida as attendee. No invitation has been sent.

Uses `google_search_contacts` and `google_create_event`.

**"Add these three expenses to the Travel 2026 sheet."**
> 3 rows added after row 41 in the sheet *Expenses*: train 640.00, hotel 1,850.00, dinner 412.00.

Uses `google_get_spreadsheet` and `google_append_rows`.

**"Summarise the project brief and add the open questions at the end."**
> The brief covers scope, timeline and budget for the new warehouse. 4 open questions have been added at the end of the document.

Uses `google_get_document` and `google_append_text`.

**"What is left on my to-do list for the board meeting?"**
> 3 tasks are open: finish the slides, send the agenda and book the room.

Uses `google_list_task_lists` and `google_list_tasks`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Calendar | Calendars and events; create, change and delete an event without sending invitations |
| Sheets | Read ranges; write values, add rows, delete rows, create a spreadsheet |
| Docs | Read a document; add text, create a document |
| Contacts | List and search; create, change and delete one's own contacts |
| Tasks | Task lists and tasks; create, change, mark done, delete an open task |

Every tool, with what it refuses, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later, an OAuth client in a Google Cloud project and a refresh token for the account; [docs/configuration.md](docs/configuration.md#scopes) lists the scopes and APIs. Build from source:

```bash
git clone https://github.com/borgels/mcp-server-google-workspace.git
cd mcp-server-google-workspace
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add google   --env GOOGLE_WORKSPACE_CLIENT_ID=<client id> --env GOOGLE_WORKSPACE_CLIENT_SECRET=<client secret>   --env GOOGLE_WORKSPACE_REFRESH_TOKEN=<refresh token>   -- node /path/to/mcp-server-google-workspace/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "google": {
      "command": "node",
      "args": ["/path/to/mcp-server-google-workspace/dist/transports/stdio.js"],
      "env": {
        "GOOGLE_WORKSPACE_CLIENT_ID": "<client id>",
        "GOOGLE_WORKSPACE_CLIENT_SECRET": "<client secret>",
        "GOOGLE_WORKSPACE_REFRESH_TOKEN": "<refresh token>"
      }
    }
  }
}
```

Add `GOOGLE_WORKSPACE_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Security in short

- Every caller acts as the one Google account whose refresh token is configured. Connect an account with no more access than the callers should have, and put per-user access control in a gateway in front of the server.
- Tokens are sent only to Google's own addresses, and are redacted from errors, logs, the audit log and every result.
- Text from Google (event descriptions, cells, documents) can be written by anyone with access to it, so treat it as untrusted input.
- Calendars, contacts and documents contain personal data, which reaches the language model your client uses.

The security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool and what it refuses.
- [docs/configuration.md](docs/configuration.md): scopes, all settings, Docker and HTTP.
- [docs/security.md](docs/security.md): security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`).
- [docs/development.md](docs/development.md): development, project layout and releasing.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.4.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
