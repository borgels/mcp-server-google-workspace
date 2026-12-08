# Tools

Every tool the server offers. The write and destructive tools run only with `GOOGLE_WORKSPACE_ENABLE_WRITES=true` (or `policy.enableWrites` in the gateway); see [configuration.md](configuration.md#access-control).

- **No restricted scopes.** No Gmail and no Drive scope, so the OAuth app needs Google's sensitive-scope verification but no CASA security assessment. Documents and spreadsheets are opened by their id or link.
- **Nothing is shared or sent by mail, and only what has no history is deleted.** The client has a fixed list of writes; its only deletes are the four delete tools', each reading the record first and refusing one with history. Calendar changes are sent with `sendUpdates=none`, so Google sends attendees no invitation or update (Google notes that a few mails can still be sent, for example a reply to the organizer when attendees change their own status); values are written to Sheets as `RAW`, so text is never run as a formula. Every change answers with the values before it, so it can be undone.

| Tool | Purpose |
|---|---|
| `google_check_connection` | Which account the access is to, and which parts of Workspace the consent covers. |
| `google_list_calendars` | The calendars the account can see. |
| `google_list_events` | Events in a calendar, by time and search text, recurring events as single occurrences. |
| `google_get_event` | One event. |
| `google_create_event` *(write)* | Create an event (`sendUpdates=none`: no invitation to attendees). A time without an offset or `timeZone` is in the calendar's own time zone. |
| `google_update_event` *(write)* | Change title, description, place, time or attendees of an event (`sendUpdates=none`). |
| `google_get_spreadsheet` | A spreadsheet's title and sheets. |
| `google_read_range` | Values in a range (A1 notation), as shown. |
| `google_update_range` *(write)* | Write values into a range (`RAW`). |
| `google_append_rows` *(write)* | Add rows after a table (`RAW`). |
| `google_create_spreadsheet` *(write)* | Create an empty spreadsheet, shared with no one. The answer names its first sheet (`firstSheet`), which Google names in the account's language. |
| `google_get_document` | The text of a document, tables included. |
| `google_append_text` *(write)* | Add text at the end of a document. |
| `google_create_document` *(write)* | Create a document, shared with no one. |
| `google_list_contacts` | The account's contacts (names, e-mail, phone, company). |
| `google_search_contacts` | Find contacts. |
| `google_create_contact` *(write)* | Create a contact. |
| `google_update_contact` *(write)* | Change a contact's name, e-mail, phone or company. |
| `google_list_task_lists` | Task lists in Google Tasks. |
| `google_list_tasks` | Tasks in a list. |
| `google_create_task` *(write)* | Create a task. |
| `google_update_task` *(write)* | Change a task, or mark it done or open. |
| `google_delete_event` *(destructive)* | Delete an event the person made and organises, without attendees (`sendUpdates=none`). Refuses attendees (also `attendeesOmitted`), an event the person did not create and organise (`creator.self` and `organizer.self` must be given and true), a recurring event or an occurrence of it, an `eventType` other than `default` (it must be given), a meeting link (`hangoutLink` or `conferenceData`), an event that has begun or whose start is not given (an event that has begun is history; a whole-day start counts from its midnight at UTC+14), and a cancelled event. Google Calendar keeps it in the trash for 30 days. |
| `google_delete_task` *(destructive)* | Delete an open task (`status` must be given as `needsAction`). Refuses one with links or an assignment, a deleted or hidden one, and one with subtasks (every task of the list is read, up to 2,000; a longer list deletes nothing). Cannot be undone. |
| `google_delete_contact` *(destructive)* | Delete a contact of the person's own (`people/c...` with a `CONTACT` source). Refuses one with a label other than My contacts or Starred; `metadata.sources` and `memberships` must both be given. Google Contacts keeps deleted contacts in its trash for 30 days. |
| `google_delete_sheet_rows` *(destructive)* | Delete rows of a sheet (1-based, at most 500) with one `deleteDimension`; rows are chosen by number as they are when the call runs. The answer holds the values before (`valueRenderOption=FORMULA`, so formulas come back as formulas). The client refuses any spreadsheet `batchUpdate` other than exactly one row delete. |
