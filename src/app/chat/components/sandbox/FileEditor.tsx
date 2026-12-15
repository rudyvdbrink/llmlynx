"use client";

import { useEffect, useImperativeHandle, useMemo, useState } from "react";
import hljs from "highlight.js/lib/common";
import styles from "./Sandbox.module.css";
import { fetchWholeText, languageOf } from "./FilePreview";
import { formatDelimited, parseDelimited } from "@/lib/delimited";
import { baseName, editModeOf, extensionOf } from "@/lib/files";

// Longer text is edited without colours: highlighting it on every key would be slow
const HIGHLIGHT_MAX_CHARS = 60_000;
// A CSV or TSV with more rows is edited as text: a grid of them all would be slow
const GRID_MAX_ROWS = 5_000;

type Cell = string | number | boolean | null;

/** What a save sends: the whole new text, or the cells to set of a workbook. */
export type EditBody = { content: string } | { cells: { cell: string; value: string | null }[] };

/** What the full screen view asks of the editor when it saves: the change, or null when there is none. */
export type EditorHandle = { body(): EditBody | null };

type EditorProps = {
  id: string; // the version being edited
  name: string;
  handle: React.Ref<EditorHandle>;
  onDirty: (dirty: boolean) => void;
};

const cellText = (cell: Cell | undefined) => (cell === null || cell === undefined ? "" : String(cell));

/** 0 -> "A", 25 -> "Z", 26 -> "AA": a spreadsheet's name of a column. */
function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** A file's whole text, with \n line breaks as a textarea has them (the server puts \r\n back where the file had it). */
function useWholeText(id: string) {
  const [loaded, setLoaded] = useState<{ id: string; text?: string; error?: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchWholeText(id).then((r) => {
      if (cancelled) return;
      setLoaded("text" in r ? { id, text: r.text.replace(/\r\n?/g, "\n") } : { id, error: r.error });
    });
    return () => {
      cancelled = true;
    };
  }, [id]);
  return loaded?.id === id ? loaded : null;
}

/** What Tab puts in: a tab where the file indents with tabs (or must), else spaces. */
function indentOf(name: string, text: string): string {
  const ext = extensionOf(name);
  if (ext === "go" || ext === "makefile" || /^\t/m.test(text)) return "\t";
  return ext === "py" ? "    " : "  ";
}

/**
 * Text and code to edit, with line numbers and syntax colours: a textarea
 * whose own text is see-through, over the same text highlighted. Both scroll
 * together, as one box. Tab indents.
 */
function CodeEditor({ name, original, handle, onDirty }: Omit<EditorProps, "id"> & { original: string }) {
  const [draft, setDraft] = useState(original);
  const dirty = draft !== original;
  const language = languageOf(name);
  const indent = useMemo(() => indentOf(name, original), [name, original]);
  const html = useMemo(() => {
    if (!language || draft.length > HIGHLIGHT_MAX_CHARS) return null;
    try {
      return hljs.highlight(draft, { language, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [draft, language]);
  const lines = useMemo(() => {
    let count = 1;
    for (let i = draft.indexOf("\n"); i >= 0; i = draft.indexOf("\n", i + 1)) count++;
    return Array.from({ length: count }, (_, i) => i + 1).join("\n");
  }, [draft]);

  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useImperativeHandle(handle, () => ({ body: () => (dirty ? { content: draft } : null) }), [dirty, draft]);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    const area = e.currentTarget;
    // execCommand keeps the browser's undo; where it is gone, the text changes without it
    if (!document.execCommand("insertText", false, indent)) {
      area.setRangeText(indent, area.selectionStart, area.selectionEnd, "end");
      setDraft(area.value);
    }
  }

  // A last empty line has no height in a <pre>: a space gives it one, as the textarea has
  const tail = draft.endsWith("\n") || !draft ? " " : "";
  return (
    <div className={styles.codeScroll}>
      <div className={styles.code}>
        <pre className={styles.gutter} aria-hidden="true">
          {lines}
        </pre>
        <div className={styles.editorStack}>
          {html === null ? (
            <pre className={styles.codeText} aria-hidden="true">
              {draft + tail}
            </pre>
          ) : (
            // highlight.js escapes the text; its output only adds its own spans
            <pre className={`${styles.codeText} hljs`} aria-hidden="true" dangerouslySetInnerHTML={{ __html: html + tail }} />
          )}
          <textarea
            className={styles.editorInput}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            aria-label={`Contents of ${baseName(name)}`}
            wrap="off"
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            autoFocus
          />
        </div>
      </div>
    </div>
  );
}

function TextEditor({ id, name, handle, onDirty }: EditorProps) {
  const loaded = useWholeText(id);
  if (!loaded) return <p className={styles.note}>Loading…</p>;
  if (loaded.text === undefined) return <p className={styles.note}>{loaded.error}</p>;
  return <CodeEditor name={name} original={loaded.text} handle={handle} onDirty={onDirty} />;
}

/**
 * Cells to edit, as a spreadsheet shows them: columns by letter, rows by
 * number, and one empty row and column more, to add to. A click on a cell
 * edits it; Enter and the up and down arrows go to the cell below or above,
 * Tab to the next one (Shift the other way), Escape takes the cell's change
 * back. Changed cells are marked.
 */
function Grid({
  rows,
  columns,
  valueAt,
  changed,
  onEdit,
}: {
  rows: number;
  columns: number;
  valueAt: (r: number, c: number) => string;
  changed: (r: number, c: number) => boolean;
  onEdit: (r: number, c: number, value: string) => void;
}) {
  const [active, setActive] = useState<{ r: number; c: number; before: string } | null>(null);
  const height = rows + 1;
  const width = columns + 1;

  const go = (r: number, c: number) => {
    const row = Math.max(0, Math.min(height - 1, r));
    const column = Math.max(0, Math.min(width - 1, c));
    setActive({ r: row, c: column, before: valueAt(row, column) });
  };

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!active) return;
    const { r, c } = active;
    const moves: Record<string, [number, number]> = {
      Enter: e.shiftKey ? [-1, 0] : [1, 0],
      ArrowDown: [1, 0],
      ArrowUp: [-1, 0],
      Tab: e.shiftKey ? [0, -1] : [0, 1],
    };
    if (e.key === "Escape") {
      // The full screen view stays open
      e.preventDefault();
      e.stopPropagation();
      onEdit(r, c, active.before);
      setActive(null);
      return;
    }
    const move = moves[e.key];
    if (!move) return;
    e.preventDefault();
    go(r + move[0], c + move[1]);
  }

  return (
    <div className={styles.scroll}>
      <table className={`${styles.table} ${styles.grid}`}>
        <thead>
          <tr>
            <th className={styles.gridCorner} />
            {Array.from({ length: width }, (_, c) => (
              <th key={c} className={styles.gridHead}>
                {columnName(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: height }, (_, r) => (
            <tr key={r}>
              <th className={styles.gridRowHead}>{r + 1}</th>
              {Array.from({ length: width }, (_, c) => {
                const editing = active?.r === r && active.c === c;
                const value = valueAt(r, c);
                return (
                  <td
                    key={c}
                    className={`${changed(r, c) ? styles.gridChanged : ""} ${editing ? styles.gridActive : ""}`}
                    onClick={() => !editing && go(r, c)}
                  >
                    {editing ? (
                      <input
                        className={styles.gridInput}
                        value={value}
                        size={Math.max(6, value.length + 1)}
                        onChange={(e) => onEdit(r, c, e.target.value)}
                        onKeyDown={onKeyDown}
                        onBlur={() => setActive((now) => (now?.r === r && now.c === c ? null : now))}
                        aria-label={`Cell ${columnName(c)}${r + 1}`}
                        autoFocus
                      />
                    ) : (
                      <span className={styles.gridValue}>{value}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The changes of a grid, by "row:column", and how far they reach. */
function useCellEdits(original: (r: number, c: number) => string) {
  const [edits, setEdits] = useState<Map<string, string>>(new Map());
  const edit = (r: number, c: number, value: string) =>
    setEdits((prev) => {
      const next = new Map(prev);
      if (value === original(r, c)) next.delete(`${r}:${c}`);
      else next.set(`${r}:${c}`, value);
      return next;
    });
  const reach = useMemo(() => {
    let rows = 0;
    let columns = 0;
    for (const key of edits.keys()) {
      const [r, c] = key.split(":").map(Number);
      rows = Math.max(rows, r + 1);
      columns = Math.max(columns, c + 1);
    }
    return { rows, columns };
  }, [edits]);
  return { edits, edit, reach };
}

/** A CSV or TSV file as a grid of its cells; one with very many rows as text. */
function TableEditor({ id, name, handle, onDirty }: EditorProps) {
  const loaded = useWholeText(id);
  const delimiter = extensionOf(name) === "tsv" ? "\t" : ",";
  const rows = useMemo(
    () => (loaded?.text === undefined ? null : parseDelimited(loaded.text, delimiter, GRID_MAX_ROWS)),
    [loaded, delimiter]
  );
  if (!loaded || (loaded.text !== undefined && !rows)) return <p className={styles.note}>Loading…</p>;
  if (loaded.text === undefined || !rows) return <p className={styles.note}>{loaded.error}</p>;
  if (rows.more) return <CodeEditor name={name} original={loaded.text} handle={handle} onDirty={onDirty} />;
  return (
    <TableGrid
      rows={rows.rows}
      delimiter={delimiter}
      finalNewline={loaded.text.endsWith("\n")}
      handle={handle}
      onDirty={onDirty}
    />
  );
}

function TableGrid({
  rows,
  delimiter,
  finalNewline,
  handle,
  onDirty,
}: {
  rows: string[][];
  delimiter: string;
  finalNewline: boolean;
  handle: React.Ref<EditorHandle>;
  onDirty: (dirty: boolean) => void;
}) {
  const original = (r: number, c: number) => rows[r]?.[c] ?? "";
  const { edits, edit, reach } = useCellEdits(original);
  const dirty = edits.size > 0;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useImperativeHandle(
    handle,
    () => ({
      body() {
        if (!edits.size) return null;
        const out = rows.map((row) => [...row]);
        for (const [key, value] of edits) {
          const [r, c] = key.split(":").map(Number);
          while (out.length <= r) out.push([]);
          while (out[r].length <= c) out[r].push("");
          out[r][c] = value;
        }
        // Rows added below the table that ended up empty are left out
        while (out.length > rows.length && out[out.length - 1].every((cell) => cell === "")) out.pop();
        return { content: formatDelimited(out, delimiter, finalNewline) };
      },
    }),
    [edits, rows, delimiter, finalNewline]
  );
  const columns = Math.max(1, reach.columns, ...rows.map((row) => row.length));
  return (
    <Grid
      rows={Math.max(rows.length, reach.rows)}
      columns={columns}
      valueAt={(r, c) => edits.get(`${r}:${c}`) ?? original(r, c)}
      changed={(r, c) => edits.has(`${r}:${c}`)}
      onEdit={edit}
    />
  );
}

type Sheet = { name: string; rows: Cell[][]; more: boolean };

/** An Excel workbook: a grid per sheet. Only the cells that changed are sent, so the rest of the workbook stays as it is. */
function SheetEditor({ id, handle, onDirty }: EditorProps) {
  const [data, setData] = useState<{ id: string; sheets?: Sheet[]; error?: string } | null>(null);
  const [sheet, setSheet] = useState(0);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/attachments/${id}/sheets`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body?.message || "The workbook could not be read");
        return body as { sheets: Sheet[] };
      })
      .then(
        (body) => !cancelled && setData({ id, sheets: body.sheets }),
        (err) => !cancelled && setData({ id, error: (err as Error).message })
      );
    return () => {
      cancelled = true;
    };
  }, [id]);
  const sheets = data?.id === id ? data.sheets : undefined;
  // One set of changes for the whole workbook: "sheet:row:column"
  const [edits, setEdits] = useState<Map<string, string>>(new Map());
  const original = (s: number, r: number, c: number) => cellText(sheets?.[s]?.rows[r]?.[c]);
  const dirty = edits.size > 0;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useImperativeHandle(
    handle,
    () => ({
      body() {
        if (!edits.size || !sheets) return null;
        const cells = [...edits].map(([key, value]) => {
          const [s, r, c] = key.split(":").map(Number);
          return { cell: `${sheets[s].name}!${columnName(c)}${r + 1}`, value: value === "" ? null : value };
        });
        return { cells };
      },
    }),
    [edits, sheets]
  );

  if (data?.id === id && data.error) return <p className={styles.note}>{data.error}</p>;
  if (!sheets) return <p className={styles.note}>Loading…</p>;
  if (!sheets.length) return <p className={styles.note}>The workbook has no sheets.</p>;
  const s = Math.min(sheet, sheets.length - 1);
  const shown = sheets[s];
  let rows = shown.rows.length;
  let columns = Math.max(1, ...shown.rows.map((row) => row.length));
  for (const key of edits.keys()) {
    const [es, r, c] = key.split(":").map(Number);
    if (es !== s) continue;
    rows = Math.max(rows, r + 1);
    columns = Math.max(columns, c + 1);
  }
  const edit = (r: number, c: number, value: string) =>
    setEdits((prev) => {
      const next = new Map(prev);
      if (value === original(s, r, c)) next.delete(`${s}:${r}:${c}`);
      else next.set(`${s}:${r}:${c}`, value);
      return next;
    });
  return (
    <div className={styles.sheets}>
      {sheets.length > 1 && (
        <div className={styles.sheetTabs} role="tablist" aria-label="Sheets">
          {sheets.map((one, i) => (
            <button
              key={one.name}
              type="button"
              role="tab"
              aria-selected={i === s}
              className={`${styles.sheetTab} ${i === s ? styles.sheetTabActive : ""}`}
              onClick={() => setSheet(i)}
            >
              {one.name}
            </button>
          ))}
        </div>
      )}
      <Grid
        key={s}
        rows={rows}
        columns={columns}
        valueAt={(r, c) => edits.get(`${s}:${r}:${c}`) ?? original(s, r, c)}
        changed={(r, c) => edits.has(`${s}:${r}:${c}`)}
        onEdit={edit}
      />
      {shown.more && <p className={styles.note}>Only the first 1,000 rows can be edited here.</p>}
    </div>
  );
}

/**
 * The editor of a version of a file, by its type (see editModeOf): text and
 * code in a code editor, CSV, TSV and Excel files as grids of cells. What it
 * changed is saved by the full screen view, through `handle`; `onDirty` says
 * whether there is anything to save.
 */
export default function FileEditor(props: EditorProps) {
  const mode = editModeOf(props.name);
  if (mode === "sheet") return <SheetEditor {...props} />;
  if (mode === "table") return <TableEditor {...props} />;
  if (mode === "text") return <TextEditor {...props} />;
  return <p className={styles.note}>This file cannot be edited here.</p>;
}
