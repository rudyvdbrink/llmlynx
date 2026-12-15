// CSV and TSV as rows of cells, for the sandbox panel's preview of a table,
// and back to text, for its editor.

/** Rows of a CSV or TSV text, with quoted fields; at most `max` rows. */
export function parseDelimited(text: string, delimiter: string, max: number): { rows: string[][]; more: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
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
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length > max) return { rows: rows.slice(0, max), more: true };
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return { rows: rows.slice(0, max), more: rows.length > max };
}

/**
 * Rows of cells as CSV or TSV text, a line each: a field with the delimiter,
 * a quote or a line break in it is quoted, with its quotes doubled. With
 * `finalNewline`, the text ends with a line break.
 */
export function formatDelimited(rows: string[][], delimiter: string, finalNewline = true): string {
  const field = (value: string) =>
    value.includes(delimiter) || /["\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  const text = rows.map((row) => row.map(field).join(delimiter)).join("\n");
  return finalNewline && rows.length ? `${text}\n` : text;
}
