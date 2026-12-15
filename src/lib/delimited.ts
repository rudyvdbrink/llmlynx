// CSV and TSV as rows of cells, for the sandbox panel's preview of a table,
// and the text with some cells changed, for its editor.

import { extensionOf } from "./files";

/**
 * Rows of a CSV or TSV text, with quoted fields; at most `max` rows. `raw` has
 * the same cells as the text writes them, with their quotes.
 */
export function parseDelimited(text: string, delimiter: string, max: number): { rows: string[][]; raw: string[][]; more: boolean } {
  const rows: string[][] = [];
  const raw: string[][] = [];
  let row: string[] = [];
  let rawRow: string[] = [];
  let field = "";
  let quoted = false;
  let start = 0; // where the field starts in the text
  const endField = (end: number) => {
    row.push(field);
    rawRow.push(text.slice(start, end));
    field = "";
  };
  const endRow = () => {
    rows.push(row);
    raw.push(rawRow);
    row = [];
    rawRow = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) {
      endField(i);
      start = i + 1;
    } else if (c === "\n" || c === "\r") {
      endField(i);
      if (c === "\r" && text[i + 1] === "\n") i++;
      start = i + 1;
      endRow();
      if (rows.length > max) return { rows: rows.slice(0, max), raw: raw.slice(0, max), more: true };
    } else field += c;
  }
  if (start < text.length || row.length) {
    endField(text.length);
    endRow();
  }
  return { rows: rows.slice(0, max), raw: raw.slice(0, max), more: rows.length > max };
}

// What a .csv file may have between its cells. A spreadsheet writes semicolons where the decimal mark is
// a comma, so those are looked for before commas, which then are in the numbers
const DELIMITERS = [";", "\t", "|", ","];
const SAMPLE_ROWS = 50;

// A field as a CSV file writes it: without quotes, or in quotes as a whole
const WELL_FORMED = /^(?:[^"]*|"(?:[^"]|"")*")$/;

/**
 * What is between the cells of the file `name` with the text `text`: a tab
 * for TSV, and for CSV what gives the most of its first rows as many cells as
 * the first one has. A comma when nothing does.
 */
export function delimiterOf(name: string, text: string): string {
  if (extensionOf(name) === "tsv") return "\t";
  let best = ",";
  let most = 0;
  for (const delimiter of DELIMITERS) {
    const { raw } = parseDelimited(text, delimiter, SAMPLE_ROWS);
    const width = raw[0]?.length ?? 0;
    if (width < 2) continue;
    const fits = raw.filter((row) => row.length === width && row.every((field) => WELL_FORMED.test(field))).length;
    if (fits / raw.length > most) {
      best = delimiter;
      most = fits / raw.length;
    }
  }
  return best;
}

/** A cell to change, by its row and column from 0. */
export type CellChange = { row: number; column: number; value: string };

/**
 * A CSV or TSV text with `changes` made to its cells; rows and cells that are
 * not there yet are added. Every other cell stays as the text has it, quotes
 * included. A changed cell with the delimiter, a quote or a line break in it
 * is quoted, with its quotes doubled.
 */
export function withCells(text: string, delimiter: string, changes: CellChange[]): string {
  const { raw } = parseDelimited(text, delimiter, Infinity);
  for (const { row, column, value } of changes) {
    while (raw.length <= row) raw.push([]);
    while (raw[row].length <= column) raw[row].push("");
    raw[row][column] = value.includes(delimiter) || /["\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  }
  return raw.map((row) => row.join(delimiter)).join("\n") + (text.endsWith("\n") ? "\n" : "");
}
