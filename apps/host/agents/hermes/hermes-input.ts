import { HERMES_RULE_RE, HERMES_SPINNER_RULE_RE, HERMES_STATUS_BAR, hermesInputLine } from "../../dialogs/hermes.ts";
import { ANSI_RE } from "../../dialogs/shared.ts";

const plainRow = (row: string): string => row.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(ANSI_RE, "");

const IDLE_RULE = /^(?:─{8,}|─+ .+ ─)$/u;
const IDLE_PROMPT = /^ *(?:[a-z0-9][a-z0-9_-]{0,63} )?❯ /u;

// The modern footer sits below the input. In classic mode it sits above the upper rule.
// During resize Hermes hides both. Draft text can contain every glyph in the missing frame.
function frame(screen: string) {
  const rows = screen.split(/\r?\n/);
  const lines = rows.map(row => plainRow(row).trimEnd());
  // A paint may be taller than the rows the TUI drew: herdr keeps the pty's height, so the rows
  // under the last one carry nothing and must not count as part of the composer's frame.
  while (lines.length > 0 && lines.at(-1) === "") { lines.pop(); rows.pop(); }
  const at = hermesInputLine(lines);
  const prompt = lines[at] ?? "";
  const top = lines[at - 1] ?? "";
  const bottom = lines[at + 1] ?? "";
  const wide = HERMES_RULE_RE.test(bottom);
  const below = at + (wide ? 2 : 1);
  const modern = lines[below]?.startsWith(HERMES_STATUS_BAR) === true;
  const status = modern ? below : at - 2;
  const bar = lines[status] ?? "";
  const working = prompt.startsWith("☤ ");
  if (!working && !IDLE_PROMPT.test(prompt)) return null;
  if (working && wide && !prompt.startsWith("☤ ❯ ")) return null;
  const marker = working && !wide ? 0 : prompt.indexOf("❯");
  if (!prompt.slice(marker + 1).trim()) return null;

  const width = Bun.stringWidth(top);
  const tui = !bar.startsWith(HERMES_STATUS_BAR);
  if (tui) {
    if (working || !wide || top !== bottom || !prompt.startsWith(" ")) return null;
  } else {
    if (wide !== (width >= 64)) return null;
    if (modern) {
      if (working !== HERMES_SPINNER_RULE_RE.test(top) || (!working && !IDLE_RULE.test(top))) return null;
    } else if (!HERMES_RULE_RE.test(top)) return null;
    if (wide && HERMES_RULE_RE.test(top) && top !== bottom) return null;
  }
  const model = tui ? null : bar.split(/ [·│] /u, 1)[0];
  const key = JSON.stringify([rows.length - at, modern, width, working ? null : top, bottom, model, prompt]);
  const history = lines.slice(0, at - (modern || tui ? 1 : 2));
  return { key, width, history, row: rows[at]!, marker, tui, top: rows[at - 1]!, bar: rows[status] ?? "", bottom: wide ? rows[at + 1]! : null };
}

type InputFrame = NonNullable<ReturnType<typeof frame>>;

/**
 * Whether the pane's own composer says a turn is running, for the status the hub shows: Hermes paints a
 * `☤` where its `❯` stands, and a spinner rule over it, while it works. null where no composer shows.
 */
export function hermesComposerBusy(screen: string): boolean | null {
  const lines = screen.split(/\r?\n/).map((row) => plainRow(row).trimEnd());
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  const at = hermesInputLine(lines);
  if (at < 0 || at >= lines.length) return null;
  const prompt = lines[at] ?? "";
  if (prompt.startsWith("☤ ")) return true;
  // no composer on the screen says nothing: the reading before it stands. An empty composer is trimmed to
  // its `❯` alone, which frame() never reads as one.
  if (!/^ *(?:[a-z0-9][a-z0-9_-]{0,63} )?❯(?: |$)/u.test(prompt)) return null;
  return HERMES_SPINNER_RULE_RE.test(lines[at - 1] ?? "");
}

// The plain read and the paint can carry a different amount of history above the composer: one may
// return more rows of it than the other. What has to agree is the text right above the frame.
const TAIL_ROWS = 3;

const tail = (input: InputFrame): string => input.history.slice(-TAIL_ROWS).join(" ").replace(/\s+/gu, " ").trim();

function sameTail(text: InputFrame, paint: InputFrame): boolean {
  const left = tail(text);
  const right = tail(paint);
  return left === right || left.endsWith(right) || right.endsWith(left);
}

function painted(row: string) {
  const runs = [];
  let italic = false;
  let foreground = false;
  let background = false;
  let offset = 0;
  let column = 0;
  for (const match of row.matchAll(ANSI_RE)) {
    const text = row.slice(offset, match.index);
    if (text.trim()) runs.push({ text, column, italic, foreground, background });
    column += text.length;
    offset = match.index + match[0].length;
    if (!match[0].endsWith("m")) return null;
    const codes = match[0].slice(2, -1).split(";").map(Number);
    if (!codes.every(Number.isInteger)) return null;
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      if (code === 0) { italic = false; foreground = false; background = false; }
      else if (code === 3) italic = true;
      else if (code === 23) italic = false;
      else if (code === 39) foreground = false;
      else if (code === 49) background = false;
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) foreground = true;
      else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = true;
      else if (code === 38 || code === 48 || code === 58) {
        const size = codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
        if (!size || i + size >= codes.length) return null;
        if (code === 38) foreground = true;
        if (code === 48) background = true;
        i += size;
      }
    }
  }
  const text = row.slice(offset);
  if (text.trim()) runs.push({ text, column, italic, foreground, background });
  return runs;
}

function coloredStart(row: string): boolean {
  return painted(row)?.[0]?.foreground === true;
}

function styledHint(input: InputFrame): boolean {
  if (!coloredStart(input.top) || (input.bottom !== null && !coloredStart(input.bottom))) return false;
  if (!input.tui && !coloredStart(input.bar)) return false;
  let ownMark = false;
  let hint = false;
  const runs = painted(input.row);
  if (!runs) return false;
  for (const run of runs) {
    const at = input.marker - run.column;
    if (at >= 0 && at < run.text.length) ownMark = run.foreground || run.italic;
    const after = run.text.slice(Math.max(0, at + 1)).trimStart();
    if (!after) continue;
    // The separate TUI paints a cursor chip on the first placeholder cell. The CLI paints the entire hint italic.
    if (input.tui) return ownMark && run.background && Bun.stringWidth(after) === 1;
    if (!run.italic) return false;
    hint = true;
  }
  return ownMark && hint;
}

/** The same composer must bracket two colored views of an empty input. Only activity and timers may redraw. */
export function hermesInputDraft(before: string, colors: string | null, confirmed: string | null, live: string): boolean {
  if (colors === null || confirmed === null) return true;
  const first = frame(colors);
  const last = frame(confirmed);
  const start = frame(before);
  const end = frame(live);
  return !first || !last || !start || !end || first.key !== last.key || first.row !== last.row
    || start.key !== first.key || end.key !== first.key
    || !sameTail(start, first) || !sameTail(end, last)
    || !styledHint(first) || !styledHint(last);
}
