import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { fileIdFrom } from './values.js';

/**
 * Google Sheets API v4 (https://developers.google.com/workspace/sheets/api/reference/rest). Values are always written
 * with valueInputOption=RAW: a text that starts with `=` is stored as text, never run as a formula, so a written
 * value cannot fetch data from elsewhere or send the sheet's contents anywhere.
 */

type Json = Record<string, unknown>;
type Cell = string | number | boolean | null;

const obj = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const MAX_CELLS = 10_000;

/** A cell as Google gives it: text, a number or a truth value. Anything else is not a cell and is left out (null). */
function cell(value: unknown): Cell {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null;
}

function rowsOf(value: unknown): Cell[][] {
  return arr(value).map(row => arr(row).map(cell));
}

function spreadsheetId(value: string): string {
  const id = fileIdFrom(value, 'spreadsheets');
  if (!id) throw new Error("Give the spreadsheet's id or its link on docs.google.com.");
  return encodePathParam(id, 'spreadsheet');
}

function rangePath(range: string): string {
  return encodePathParam(range, 'range');
}

function cellCount(rows: readonly (readonly Cell[])[]): number {
  return rows.reduce((total, row) => total + row.length, 0);
}

function checkCells(rows: readonly (readonly Cell[])[]): void {
  if (rows.length === 0 || rows.every(row => row.length === 0)) throw new Error('Give at least one value.');
  if (cellCount(rows) > MAX_CELLS) throw new Error(`At most ${MAX_CELLS} cells in one change.`);
}

export async function getSpreadsheet(client: UpstreamClient, input: { spreadsheet: string }): Promise<unknown> {
  const answer = obj(
    await client.get('sheets', `/spreadsheets/${spreadsheetId(input.spreadsheet)}`, {
      fields: 'spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets(properties(sheetId,title,index,gridProperties(rowCount,columnCount)))',
    }),
  );
  const properties = obj(answer.properties);
  return {
    spreadsheetId: answer.spreadsheetId,
    title: properties.title,
    locale: properties.locale,
    timeZone: properties.timeZone,
    url: answer.spreadsheetUrl,
    sheets: arr(answer.sheets).map(sheet => {
      const p = obj(obj(sheet).properties);
      const grid = obj(p.gridProperties);
      return { sheetId: p.sheetId, title: p.title, index: p.index, rowCount: grid.rowCount, columnCount: grid.columnCount };
    }),
  };
}

export async function readRange(
  client: UpstreamClient,
  input: { spreadsheet: string; range: string; maxRows?: number },
): Promise<unknown> {
  const answer = obj(
    await client.get('sheets', `/spreadsheets/${spreadsheetId(input.spreadsheet)}/values/${rangePath(input.range)}`, {
      majorDimension: 'ROWS',
      valueRenderOption: 'FORMATTED_VALUE',
    }),
  );
  const rows = rowsOf(answer.values);
  const maxRows = input.maxRows ?? 500;
  return {
    range: answer.range,
    values: rows.slice(0, maxRows),
    rowCount: rows.length,
    ...(rows.length > maxRows ? { truncated: true } : {}),
  };
}

export async function updateRange(
  client: UpstreamClient,
  input: { spreadsheet: string; range: string; values: Cell[][] },
): Promise<unknown> {
  checkCells(input.values);
  const path = `/spreadsheets/${spreadsheetId(input.spreadsheet)}/values/${rangePath(input.range)}`;
  // The values as they were, unformatted and with formulas as formulas, so the change can be undone. A range with a
  // formula in it is not written: values are written as RAW, so a formula could not be put back through this tool.
  const before = obj(await client.get('sheets', path, { majorDimension: 'ROWS', valueRenderOption: 'FORMULA' }));
  const previous = rowsOf(before.values);
  if (previous.some(row => row.some(value => typeof value === 'string' && value.startsWith('=')))) {
    throw new Error('The range holds formulas, and they are not overwritten. Choose a range without formulas.');
  }
  const answer = obj(
    await client.put('sheets', path, { range: input.range, majorDimension: 'ROWS', values: input.values }, { valueInputOption: 'RAW' }),
  );
  return {
    updatedRange: answer.updatedRange,
    updatedRows: answer.updatedRows,
    updatedCells: answer.updatedCells,
    before: { range: before.range, values: previous },
  };
}

export async function appendRows(
  client: UpstreamClient,
  input: { spreadsheet: string; range: string; rows: Cell[][] },
): Promise<unknown> {
  checkCells(input.rows);
  const answer = obj(
    await client.post(
      'sheets',
      `/spreadsheets/${spreadsheetId(input.spreadsheet)}/values/${rangePath(input.range)}:append`,
      { majorDimension: 'ROWS', values: input.rows },
      { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
    ),
  );
  const updates = obj(answer.updates);
  return { tableRange: answer.tableRange, updatedRange: updates.updatedRange, updatedRows: updates.updatedRows, updatedCells: updates.updatedCells };
}

export async function createSpreadsheet(
  client: UpstreamClient,
  input: { title: string; sheetTitles?: string[] },
): Promise<unknown> {
  const body: Json = { properties: { title: input.title } };
  if (input.sheetTitles && input.sheetTitles.length > 0) {
    body.sheets = input.sheetTitles.map(title => ({ properties: { title } }));
  }
  const answer = obj(await client.post('sheets', '/spreadsheets', body));
  // A sheet Google names itself is named in the account's language (Sheet1, Ark1, ...), so the first sheet's name is
  // given on its own for the next range.
  const sheets = arr(answer.sheets).map(sheet => obj(obj(sheet).properties).title);
  return {
    spreadsheetId: answer.spreadsheetId,
    title: obj(answer.properties).title,
    url: answer.spreadsheetUrl,
    firstSheet: sheets[0],
    sheets,
  };
}

/** At most this many rows are deleted in one call. */
export const MAX_DELETE_ROWS = 500;

/** A sheet's name in A1 notation: quoted, with a quote doubled. */
function quotedSheet(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

/**
 * Delete whole rows of a sheet (1-based, firstRow to lastRow, at most 500), chosen by their numbers as they are when
 * the call runs. Reads the sheet's id and the rows' values (formulas as formulas) first, and answers with those values
 * (before), so they can be put back. The spreadsheet's version history in
 * Google Sheets also keeps them. The request is one batchUpdate with a single deleteDimension the server builds;
 * nothing else in the spreadsheet changes. Refuses a sheet that is not found.
 */
export async function deleteSheetRows(
  client: UpstreamClient,
  input: { spreadsheet: string; sheet: string; firstRow: number; lastRow: number },
): Promise<unknown> {
  if (input.lastRow < input.firstRow) throw new Error('lastRow is before firstRow.');
  if (input.lastRow - input.firstRow + 1 > MAX_DELETE_ROWS) throw new Error(`At most ${MAX_DELETE_ROWS} rows in one call.`);
  const id = spreadsheetId(input.spreadsheet);
  const meta = obj(await client.get('sheets', `/spreadsheets/${id}`, { fields: 'sheets(properties(sheetId,title))' }));
  const sheet = arr(meta.sheets).map(entry => obj(obj(entry).properties)).find(props => props.title === input.sheet);
  if (!sheet || typeof sheet.sheetId !== 'number') throw new Error('The sheet was not found in the spreadsheet. Nothing was deleted.');
  const range = `${quotedSheet(input.sheet)}!${input.firstRow}:${input.lastRow}`;
  // FORMULA: a cell with a formula comes back as the formula, so putting the rows back restores it.
  const read = obj(
    await client.get('sheets', `/spreadsheets/${id}/values/${rangePath(range)}`, { majorDimension: 'ROWS', valueRenderOption: 'FORMULA' }),
  );
  const before = rowsOf(read.values);
  await client.post('sheets', `/spreadsheets/${id}:batchUpdate`, {
    requests: [
      { deleteDimension: { range: { sheetId: sheet.sheetId, dimension: 'ROWS', startIndex: input.firstRow - 1, endIndex: input.lastRow } } },
    ],
  });
  return { deleted: true, sheet: input.sheet, firstRow: input.firstRow, lastRow: input.lastRow, before };
}
