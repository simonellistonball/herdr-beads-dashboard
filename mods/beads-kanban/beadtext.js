// Bead text (descriptions, notes) laid out for TextView.markdown.
//
// Workers write bead text one line at a time: `bd update --append-notes` adds a line per
// entry ("AUTO: …", "RAN: …", "QUESTION: …", "OPTIONS:" + a numbered list), and
// descriptions are prose lines with the odd "## Acceptance" heading. Markdown joins
// consecutive lines into one paragraph, so a bead's notes came out as one wall of text.
// Here every prose line is its own paragraph, lists / tables / code stay as written,
// a line that is only a label ("Acceptance:") becomes a bold lead-in, and an inline run
// like "(1) … (2) …" or "Options: 1) … 2) …" becomes a list, one item per line (the same
// rules as quartermaster's richtext.go for its TUI board).
//
// Shared by beads-kanban and beads-dashboard: keep the two copies identical.

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const ITEM = /^\s*([-*+•]|\d{1,3}[.)]|\(\d{1,3}\)|\([a-z]\))\s+/;
const TABLE = /^\s*\|/;
const LABEL = /^[A-Z][A-Za-z0-9 /&()-]{0,40}:$/;
const QUOTE = /^\s*>/;
// Inline enumeration markers: "(1)", "(a)", "1)", "1." after the start or a space, before a space.
const ENUM = /(^|\s)(\((\d{1,2})\)|\(([a-z])\)|(\d{1,2})\)|(\d{1,2})\.)\s/g;

// Splits "lead (1) one (2) two" at the first run of 2+ markers of one style counting up
// from 1 (or a). Returns null when there is no such run.
export function splitEnum(s) {
  const marks = [];
  for (const m of s.matchAll(ENUM)) {
    const style = m[3] ? 1 : m[4] ? 2 : m[5] ? 3 : 4;
    const v = m[3] ?? m[4] ?? m[5] ?? m[6];
    const ord = /\d/.test(v) ? Number(v) : v.charCodeAt(0) - 96;
    const start = m.index + m[1].length;
    marks.push({ style, ord, start, end: m.index + m[0].length });
  }
  let best = null;
  for (let i = 0; i < marks.length; i++) {
    if (marks[i].ord !== 1) continue;
    const run = [marks[i]];
    for (let j = i + 1; j < marks.length; j++) {
      const m = marks[j];
      if (m.style === run[0].style && m.ord === run[run.length - 1].ord + 1) run.push(m);
    }
    if (run.length >= 2) { best = run; break; }
  }
  if (!best) return null;
  const lead = s.slice(0, best[0].start).trim();
  const items = best.map((m, k) => s.slice(m.end, k + 1 < best.length ? best[k + 1].start : s.length).trim().replace(/(?:[;,]\s*|\s+)(?:and|or)$|[;,]$/i, "").trim());
  if (items.some((x) => !x)) return null;
  return { lead, items };
}

// `<thing>` in bead text is a placeholder, not HTML; the views also turn raw HTML off,
// this keeps a stray `<` from opening an autolink.
const escapeAngles = (s) => s.split(/(`[^`]*`)/).map((part, k) => k % 2 ? part : part.replace(/</g, "\\<")).join("");

// One prose line as markdown: an inline enumeration becomes a lead paragraph and a list.
function prose(line) {
  const e = splitEnum(line);
  if (!e) return [escapeAngles(line)];
  const out = [];
  if (e.lead) out.push(escapeAngles(e.lead), "");
  e.items.forEach((x, k) => out.push(`${k + 1}. ${escapeAngles(x)}`));
  return out;
}

export function beadMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const out = [];
  let code = false, prev = "blank"; // what the last line emitted was: blank, prose, block (list/table/quote), heading
  const gap = () => { if (prev !== "blank") out.push(""); };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (FENCE.test(line)) {
      if (!code) gap();
      out.push(line); code = !code; prev = code ? "code" : "block";
      continue;
    }
    if (code) { out.push(raw); continue; }
    const trimmed = line.trim();
    if (!trimmed) { if (prev !== "blank") out.push(""); prev = "blank"; continue; }
    if (HEADING.test(line)) { gap(); out.push(trimmed); prev = "heading"; continue; }
    if (ITEM.test(line) || TABLE.test(line)) {
      // A list straight after prose needs a blank line or markdown folds it in.
      if (prev === "prose" || prev === "heading") out.push("");
      const m = line.match(/^(\s*)\((\d{1,3}|[a-z])\)\s+(.*)$/); // "(1) x" isn't markdown
      if (m) out.push(`${m[1]}${/\d/.test(m[2]) ? m[2] : m[2].charCodeAt(0) - 96}. ${escapeAngles(m[3])}`);
      else out.push(escapeAngles(line));
      prev = "block"; continue;
    }
    if (QUOTE.test(line)) { if (prev !== "block") gap(); out.push(escapeAngles(line)); prev = "block"; continue; }
    // An indented line under a list item continues it.
    if (prev === "block" && line !== trimmed) { out.push(escapeAngles(line)); continue; }
    gap();
    if (LABEL.test(trimmed)) out.push(`**${trimmed.slice(0, -1)}**`);
    else out.push(...prose(trimmed));
    prev = "prose";
  }
  return out.join("\n").trim();
}

// A notes entry's lead-in: "AUTO:", "RAN:", "NEEDS_ME ANSWERED (SEB):", "TJ 2026-11-28:",
// "CI #473:", or a bare "OPTIONS:" heading the list under it. A capitalised word and up to
// two more, an optional "(who)", then a colon.
const TAG = /^((?:[A-Z][A-Za-z_]*|auto)(?: [A-Za-z0-9_#.-]+){0,2}(?: \([^)]{1,48}\))?):(?:\s+|$)/;
// The actor quartermaster puts after AUTO: "[worker L7 C6]".
const ACTOR = /^\[([^\]]{1,40})\]\s*/;

// Notes as entries, one per appended line, each with the lines that belong to it
// (an OPTIONS: line and its numbered list, a fenced block). tag/actor may be null.
export function noteEntries(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const entries = [];
  let cur = null, code = false;
  for (const line of lines) {
    if (FENCE.test(line)) code = !code;
    const starts = !code && !FENCE.test(line) && line.trim() && !/^\s/.test(line) && !ITEM.test(line) && !TABLE.test(line) && !QUOTE.test(line);
    if (starts || !cur) { cur = { lines: [] }; entries.push(cur); }
    cur.lines.push(line);
  }
  return entries.map(({ lines }) => {
    let first = lines[0] ?? "", tag = null, actor = null;
    const m = first.match(TAG);
    if (m && m[1].length <= 64) {
      tag = m[1]; first = first.slice(m[0].length);
      const a = first.match(ACTOR);
      if (a) { actor = a[1]; first = first.slice(a[0].length); }
    }
    const body = beadMarkdown([first, ...lines.slice(1)].join("\n"));
    return { tag, actor, body };
  }).filter((e) => e.tag || e.body);
}

// How an entry's tag reads: someone's attention needed, done/verified, an action to run,
// automatic bookkeeping, or anything else.
export function tagTone(tag) {
  const t = (tag ?? "").toUpperCase();
  if (/^(QUESTION|NEEDS_ME(?! ANSWERED)|BLOCKED|CLASS)/.test(t)) return "ask";
  if (/^(NEEDS_ME ANSWERED|ANSWER|DECISION|SEB|TJ)/.test(t)) return "answer";
  if (/^(RAN|VERIFIED|DONE|FIXED|MERGED)/.test(t)) return "done";
  if (/^(RUN|OPTIONS|NEXT|TODO)/.test(t)) return "run";
  if (/^AUTO/.test(t)) return "auto";
  return "plain";
}
