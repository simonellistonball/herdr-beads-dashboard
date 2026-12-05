// Beads Kanban: the bd (beads) issues of this space's repo as a board, one column per
// status. Drag a card to another column to change its status (bd update / close / reopen);
// click it for the detail beside the board. Finds the beads database the way
// beads-dashboard does: the repo's own .beads, else the shared hub (BEADS_DIR or
// ~/.beads-hub) scoped by the repo:<name> label.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView } from "gpui-base";
import { spaces, panes, focused, exec, theme, run, props, nextCommand, checking, appHome, readTextFile } from "herdr";
import { beadMarkdown, noteEntries, tagTone } from "./beadtext.js";

const MOD = "beads-kanban";
const DIR = `mods/${MOD}`;
const STALE = 15000;        // the board reloads when older than this while it shows
const TICK = 3000;
const ROOT_STALE = 60000;
const CLOSED_SHOWN = 30;    // the closed column shows the most recent ones
const DRAG_START = 5;       // px the pointer moves before a press becomes a drag
const DETAIL_W = 400;

// Columns in this order; any other status bd reports gets its own column after "in progress".
const BASE = ["open", "in_progress", "blocked", "deferred", "closed"];
const LABEL = { open: "Open", in_progress: "In progress", blocked: "Blocked", deferred: "Deferred", closed: "Closed",
  needs_me: "Needs me", hooked: "Hooked", pinned: "Pinned" };
const GLYPH = { open: "○", in_progress: "◐", blocked: "●", deferred: "❄", closed: "✓", needs_me: "◇", hooked: "◇", pinned: "📌" };
const TYPE = { bug: "bug", feature: "feat", task: "task", epic: "epic", chore: "chore", decision: "decision" };

const BD_FIND = [
  'command -v bd 2>/dev/null && exit 0',
  'for p in "$HOME/.local/bin/bd" "$HOME/go/bin/bd" /opt/homebrew/bin/bd /usr/local/bin/bd /home/linuxbrew/.linuxbrew/bin/bd; do [ -x "$p" ] && echo "$p" && exit 0; done',
  '"${SHELL:-sh}" -lc "command -v bd" 2>/dev/null </dev/null',
  'exit 0',
].join("\n");

// bd on this computer runs through the person's interactive shell, which exports the
// BEADS_* settings (Dolt server, password from the keychain) the app's own environment
// lacks when Herdr wasn't started from a terminal. zsh and bash only; anything else runs bd as is.
const VIA_SHELL = ["-c", 's=${SHELL:-/bin/zsh}; case "$s" in */zsh|*/bash) exec "$s" -ic \'exec "$0" "$@"\' "$0" "$@";; *) exec "$0" "$@";; esac'];

const QM_FIND = BD_FIND.replace(/\bbd\b/g, "quartermaster");

// What quartermaster can do for a bead in this status: start a worker on an open one, or
// bring back the exited worker of one already under way (its worktree and conversation).
const QM_ACTION = { open: "dispatch", blocked: "dispatch", deferred: "dispatch",
  in_progress: "resume", needs_me: "resume", hooked: "resume" };

// Same walk as beads-dashboard: B = beads workspace, G = git root, H/R = shared hub and repo label.
const RESOLVE = [
  'ok() { [ -f "$1/.beads/metadata.json" ] || [ -f "$1/.beads/config.yaml" ]; }',
  'd=$(pwd -P); g=$(git rev-parse --show-toplevel 2>/dev/null); echo "G $g"',
  'while :; do if ok "$d"; then echo "B $d"; exit 0; fi; [ "$d" = "${g:-/}" ] && break; [ "$d" = / ] && break; d=$(dirname "$d"); done',
  'c=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null | tail -n 1); case "$c" in /*) ;; *) c=;; esac; if [ -n "$c" ]; then m=$(dirname "$c"); if [ "$m" != "$g" ] && ok "$m"; then echo "B $m"; exit 0; fi; fi',
  'h=; case "${BEADS_DIR:-}" in */.beads) h=$(dirname "$BEADS_DIR");; esac; [ -n "$h" ] || h="$HOME/.beads-hub"',
  'if [ -n "$g" ] && ok "$h"; then u=$(git remote get-url origin 2>/dev/null); n=$(basename "${u:-$g}" .git); echo "B $h"; echo "H 1"; echo "R $n"; fi',
  // Outside any repo (a quartermaster coordinator's folder): the whole hub, scoped to the repos
  // this machine's quartermaster manages (its config.toml `repos` keys, R a,b,c), else unscoped (R *).
  'if [ -z "$g" ] && ok "$h"; then q="${XDG_CONFIG_HOME:-$HOME/.config}/quartermaster/config.toml"; r=; [ -f "$q" ] && r=$(sed -n "s/^repos *= *{\\(.*\\)}.*/\\1/p" "$q" | tr "," "\\n" | sed -n "s/^ *\\"\\{0,1\\}\\([A-Za-z0-9_.-]*\\)\\"\\{0,1\\} *=.*/\\1/p" | paste -sd, -); echo "B $h"; echo "H 1"; echo "R ${r:-*}"; fi',
  'exit 0',
].join("\n");

// A shared hub's scope (R): one repo name, several (a,b,c: a coordinator's repos), or * (all).
const hubArgs = (hub) => !hub || hub === "*" ? [] : hub.includes(",") ? ["--label-any", hub.split(",").map((n) => `repo:${n}`).join(",")] : ["--label", `repo:${hub}`];
const hubName = (hub) => hub === "*" ? "hub" : hub?.includes(",") ? `${hub.split(",").length} repos` : hub;

// bd's first real message: a "Warning: …" and its indented lines (a deprecated setting, say)
// come before the error itself, and would otherwise be all that shows.
function firstLine(text) {
  const lines = (text || "").split("\n"), keep = [];
  let warn = false;
  for (const l of lines) {
    if (/^\s*Warning:/i.test(l)) { warn = true; continue; }
    if (warn && /^\s+\S/.test(l)) continue;
    warn = false; keep.push(l);
  }
  const pick = (ls) => ls.map((l) => l.trim()).find(Boolean)?.replace(/^Error:\s*/, "") ?? "";
  return pick(keep) || pick(lines);
}
function parseJson(stdout) {
  const i = stdout.search(/[[{]/);
  if (i < 0) throw new Error(firstLine(stdout) || "bd returned no JSON");
  return JSON.parse(stdout.slice(i));
}
const base = (path) => (path || "").replace(/\/+$/, "").split("/").pop() || path;
function age(iso) {
  const ms = Date.parse(iso ?? "");
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 60) return `${Math.floor(s / 604800)}w`;
  return `${Math.floor(s / 2592000)}mo`;
}
function commonPrefix(ids) {
  if (!ids.length) return "";
  let p = ids[0];
  for (const id of ids) { let i = 0; while (i < p.length && p[i] === id[i]) i++; p = p.slice(0, i); if (!p) break; }
  return p.slice(0, p.lastIndexOf("-") + 1);
}
const prioColor = (p, t) => [t.ansi1, t.ansi3, t.ansi4, t.dim, t.border][p] ?? t.border;
const statusColor = (s, t) => ({ open: t.foreground, in_progress: t.working, blocked: t.blocked, deferred: t.dim, closed: t.done, needs_me: t.blocked })[s] ?? t.accent;
const byPriority = (a, b) => (a.priority ?? 9) - (b.priority ?? 9) || (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
const byClosed = (a, b) => (b.closed_at ?? b.updated_at ?? "").localeCompare(a.closed_at ?? a.updated_at ?? "");
const depType = (x) => x.dependency_type ?? x.type ?? "";
const depId = (x) => x.depends_on_id ?? x.id;
const when = (iso) => { const ms = Date.parse(iso ?? ""); return ms && ms > 86400000 ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : ""; };
const minutes = (m) => m >= 1440 ? `${+(m / 1440).toFixed(1)}d` : m >= 60 ? `${+(m / 60).toFixed(1)}h` : `${m}m`;
const toneColor = (tone, t) => ({ ask: t.blocked, answer: t.accent, done: t.done, run: t.working, auto: t.dim })[tone] ?? t.muted;

export default class BeadsKanban extends View {
  init(_props, cx) {
    const p = props() ?? {};
    // The board belongs to the space it was opened in (or a folder given in props).
    this.fixed = p.cwd ? { cwd: p.cwd, on: p.on ?? null } : null;
    this.space = focused()?.space ?? spaces().find((s) => s.active)?.id ?? null;
    this.root = null; this.rootAt = 0; this.rootKey = null;
    this.issues = null; this.at = 0; this.error = null; this.loading = false;
    this.bdBin = undefined; this.queue = null;
    this.qmBin = new Map(); this.qmBusy = null; // quartermaster per machine (null: none there)
    this.open = null; this.detail = new Map(); this.note = null;
    this.press = null; this.drag = null; this.hoverCol = null;
    this.boardW = 0; this.cols = [];
    this.filter = "";
    this.issueUrl = null; // from <app home>/beads.json {"issueUrl": "https://…/{id}"}: a web page per bead
    this.input = InputState.new({ placeholder: "Filter cards…", value: "" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value().trim().toLowerCase(); cx.notify(); });
    // The composer under the detail: a comment (bd comments add) or a line appended to the
    // bead's notes (bd update --append-notes), on the bead the detail shows.
    this.composeMode = "comment"; this.posting = null;
    this.composer = TextareaState.new({ placeholder: "Add a comment…", rows: 3 });
    this.composer.set_auto_grow(3, 10);
    this.composer.on("submit", (_e, cx) => { const id = this.open; if (id) this.post(id, cx); });
    if (checking()) return;
    readTextFile(`${appHome()}/beads.json`).then((text) => {
      try { const u = JSON.parse(text ?? "{}").issueUrl; if (typeof u === "string" && /^https?:\/\/[^/]+/.test(u)) { this.issueUrl = u; cx.notify(); } } catch {}
    }, () => {});
    cx.timer.every(TICK, (cx) => this.tick(cx));
    this.tick(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "refresh") this.reload(cx);
        cx.notify();
      }
    });
  }

  // This space's repo: its focused terminal pane's folder, else any terminal pane in it, else the space's folder.
  location() {
    if (this.fixed) return this.fixed;
    const space = spaces().find((s) => s.id === this.space) ?? spaces().find((s) => s.active);
    if (!space) return { cwd: null, on: null };
    const tabs = new Set((space.tabs ?? []).map((t) => t.id));
    const mine = panes().filter((p) => tabs.has(p.tab) && p.terminal && p.cwd);
    const pane = mine.find((p) => p.focused) ?? mine[0];
    // A pane that has wandered out of the space's folder (an agent cd'ing into another repo,
    // as a quartermaster coordinator does) doesn't change what the space is about.
    let cwd = pane?.cwd ?? space.folder ?? null;
    const home = space.folder?.replace(/\/+$/, "");
    if (home && cwd && cwd !== home && !cwd.startsWith(home + "/")) cwd = home;
    return { cwd, on: space.machine ?? null };
  }

  async serial(fn) {
    while (this.queue) await this.queue;
    const p = fn();
    this.queue = p.then(() => {}, () => {}).then(() => { this.queue = null; });
    return p;
  }

  async bd(args, on) {
    if (this.bdBin === undefined) {
      try {
        const out = (await exec("sh", ["-c", BD_FIND], { on })).stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"));
        this.bdBin = out.length ? out[out.length - 1] : null;
      } catch { this.bdBin = null; }
    }
    if (!this.bdBin) throw new Error("bd isn't installed (or not on PATH) on this machine.");
    const [cmd, argv] = on ? [this.bdBin, args] : ["/bin/sh", [...VIA_SHELL, this.bdBin, ...args]];
    return this.serial(() => exec(cmd, argv, { cwd: this.root.beads, on, timeout: 60000 }));
  }

  shownNow() {
    const tab = spaces().find((s) => s.active)?.tabs.find((t) => t.active);
    return !tab || panes().some((p) => p.tab === tab.id && p.mod === MOD);
  }

  tick(cx) {
    if (this.note && Date.now() - this.note.at > 6000) { this.note = null; cx.notify(); }
    if (this.loading || this.drag || !this.shownNow()) return;
    const loc = this.location(), key = `${loc.on}|${loc.cwd}`;
    if (key !== this.rootKey || Date.now() - this.rootAt > ROOT_STALE || Date.now() - this.at > STALE) this.load(cx);
  }

  reload(cx) { this.at = 0; this.rootAt = 0; this.detail.clear(); this.bdBin = undefined; this.qmBin.clear(); this.load(cx); }

  // Finds quartermaster on the board's machine once; the button only shows where it exists.
  findQm(on, cx) {
    const key = on ?? "";
    if (this.qmBin.has(key)) return this.qmBin.get(key);
    this.qmBin.set(key, undefined);
    cx.spawn(async (cx) => {
      try {
        const out = (await exec("sh", ["-c", QM_FIND], { on })).stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"));
        this.qmBin.set(key, out.length ? out[out.length - 1] : null);
      } catch { this.qmBin.set(key, null); }
      cx.notify();
    });
    return undefined;
  }

  // Start (dispatch) or resume the bead's worker in quartermaster, as the operator's go-ahead
  // ("human" is always an operator alias). resume continues the last conversation in the
  // bead's worktree; when there is nothing to resume (no worktree yet, a bare claim) it
  // dispatches instead, and dispatch only reports a worker that is already running.
  quartermaster(issue, verb, cx) {
    const on = this.root?.on ?? null, bin = this.qmBin.get(on ?? "");
    if (!bin || this.qmBusy) return;
    this.qmBusy = issue.id;
    this.note = { text: `quartermaster ${verb} ${issue.id}…`, at: Date.now() };
    cx.notify();
    cx.spawn(async (cx) => {
      const run = (v) => exec(bin, [v, issue.id, "--by", "human"], { cwd: this.root?.beads ?? undefined, on, timeout: 180000 });
      try {
        let r = await run(verb), out = `${r.stdout}\n${r.stderr}`;
        if (verb === "resume" && /nothing to resume/.test(out)) { r = await run("dispatch"); out = `${r.stdout}\n${r.stderr}`; }
        if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout) || `quartermaster exited ${r.code}`);
        this.note = { text: firstLine(r.stdout) || `${issue.id}: done`, at: Date.now() };
      } catch (e) {
        this.note = { text: `quartermaster: ${firstLine(String(e?.message ?? e))}`, error: true, at: Date.now() };
      } finally {
        this.qmBusy = null; this.detail.delete(issue.id); this.at = 0; this.load(cx);
        if (this.open === issue.id) this.loadDetail(issue.id, cx);
        cx.notify();
      }
    });
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const loc = this.location(), key = `${loc.on}|${loc.cwd}`;
        if (!loc.cwd) throw new Error("This space has no folder yet.");
        if (key !== this.rootKey || Date.now() - this.rootAt > ROOT_STALE) {
          const r = await exec("sh", ["-c", RESOLVE], { cwd: loc.cwd, on: loc.on });
          const out = r.stdout.split("\n"), line = (p) => out.find((l) => l.startsWith(p))?.slice(2).trim() || null;
          const root = { beads: line("B "), git: line("G "), hub: line("H ") === "1" ? line("R ") : null, on: loc.on };
          if (key !== this.rootKey) { this.issues = null; this.open = null; this.detail.clear(); }
          this.root = root; this.rootKey = key; this.rootAt = Date.now();
        }
        if (!this.root.beads) { this.issues = null; this.error = null; this.at = Date.now(); return; }
        const started = Date.now();
        // Everything not closed, and only the closed ones the closed column shows: a shared
        // hub's full list (closed reasons, descriptions) outgrows exec's 8 MiB. Cards need no
        // free text (--brief); the detail beside the board reads it with bd show.
        const scope = hubArgs(this.root.hub);
        const r = await this.bd(["--readonly", "list", "--brief", "--json", "--flat", "-n", "0", ...scope], this.root.on);
        if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout) || `bd exited ${r.code}`);
        const c = await this.bd(["--readonly", "list", "--brief", "--json", "--flat", "--status", "closed", "--sort", "closed", "-n", String(CLOSED_SHOWN), ...scope], this.root.on);
        if (c.code !== 0) throw new Error(firstLine(c.stderr) || firstLine(c.stdout) || `bd exited ${c.code}`);
        const list = parseJson(r.stdout), closed = parseJson(c.stdout);
        this.issues = [...(Array.isArray(list) ? list : []), ...(Array.isArray(closed) ? closed : [])];
        this.error = null; this.at = started;
      } catch (e) {
        this.error = firstLine(String(e?.message ?? e)); this.at = Date.now();
      } finally {
        this.loading = false; cx.notify();
      }
    });
  }

  loadDetail(id, cx) {
    if (this.root) this.findQm(this.root.on, cx);
    const d = this.detail.get(id);
    if (d && (d.busy || Date.now() - d.at < STALE)) return;
    this.detail.set(id, { ...(d ?? {}), busy: true, at: Date.now() });
    cx.spawn(async (cx) => {
      try {
        // Dependencies and dependents as id/title/status only, plus comments: everything the
        // detail shows in one call, small even for an epic with dozens of children.
        const r = await this.bd(["--readonly", "show", id, "--json", "--brief-deps", "--include-dependents", "--include-comments"], this.root.on);
        // A bd too old for those flags: the plain show still has the text and dependencies.
        const ok = r.code === 0 ? r : await this.bd(["--readonly", "show", id, "--json"], this.root.on);
        if (ok.code !== 0) throw new Error(firstLine(ok.stderr) || firstLine(ok.stdout));
        const j = parseJson(ok.stdout);
        this.detail.set(id, { data: Array.isArray(j) ? j[0] : j, at: Date.now() });
      } catch (e) {
        this.detail.set(id, { error: firstLine(String(e?.message ?? e)), at: Date.now() });
      } finally { cx.notify(); }
    });
  }

  // Moves an issue to a column: close, reopen, or set the status.
  move(issue, to, cx) {
    const from = issue.status;
    if (!this.root?.beads || from === to) return;
    const steps = to === "closed" ? [["close", issue.id]]
      : from === "closed" ? [["reopen", issue.id], ...(to === "open" ? [] : [["update", issue.id, "--status", to]])]
      : [["update", issue.id, "--status", to]];
    issue.status = to; // optimistic; the reload after confirms or puts it back
    if (to === "closed") issue.closed_at = new Date().toISOString();
    this.detail.delete(issue.id);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        for (const args of steps) {
          const r = await this.bd([...args, "--json"], this.root.on);
          if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout) || `bd exited ${r.code}`);
        }
        this.note = { text: `${issue.id} → ${LABEL[to] ?? to}`, at: Date.now() };
      } catch (e) {
        issue.status = from;
        this.note = { text: `Couldn't move ${issue.id}: ${firstLine(String(e?.message ?? e))}`, error: true, at: Date.now() };
      } finally {
        this.at = 0; this.load(cx); cx.notify();
      }
    });
  }

  // Adds a comment, or appends to the notes, then rereads the detail. The draft stays on error.
  post(id, cx) {
    const text = this.composer.value().trim();
    if (!text || this.posting || !this.root?.beads) return;
    const mode = this.composeMode;
    // "--" / "--flag=value": a draft starting with "-" is text, not an option.
    const args = mode === "note" ? ["update", id, `--append-notes=${text}`] : ["comments", "add", id, "--", text];
    this.posting = id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.bd(args, this.root.on);
        if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout) || `bd exited ${r.code}`);
        this.composer.set_value("");
        this.note = { text: mode === "note" ? `Note added to ${id}` : `Commented on ${id}`, at: Date.now() };
      } catch (e) {
        this.note = { text: `Couldn't ${mode === "note" ? "add the note" : "comment"} on ${id}: ${firstLine(String(e?.message ?? e))}`, error: true, at: Date.now() };
      } finally {
        this.posting = null;
        this.detail.delete(id);
        if (this.open === id) this.loadDetail(id, cx);
        this.at = 0; this.load(cx);
        cx.notify();
      }
    });
  }

  composerBar(t, issue) {
    const mode = this.composeMode, busy = this.posting === issue.id;
    const tab = (m, label, tip) => div().id(`bk-mode-${m}`).px(8).py(2).rounded(5).cursor_pointer().text_size(11.5)
      .when(mode === m, (el) => el.bg(t.raised).text_color(t.foreground))
      .when(mode !== m, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
      .tooltip(tip)
      .on_click((_e, cx) => {
        this.composeMode = m; // the draft stays; only where it goes changes
        cx.notify();
      })
      .child(label);
    return v_flex().flex_none().p(10).gap(6).border_t_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(4).items_center()
        .child(tab("comment", "Comment", "bd comments add: a dated comment with your name"))
        .child(tab("note", "Note", "bd update --append-notes: a line added to the bead's notes"))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(mode === "note" ? "appends to Notes" : "adds to Comments")))
      .child(div().w_full().px(8).py(6).rounded(6).border_1().border_color(t.input).bg(t.background)
        .child(Textarea.new(this.composer).w_full().text_size(12.5).text_color(t.foreground)))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).text_color(t.dim).child("markdown"))
        .child(this.button(t, "bk-post", busy ? "Posting…" : mode === "note" ? "Add note" : "Comment",
          (cx) => this.post(issue.id, cx), true)));
  }

  columns(issues) {
    const extra = [...new Set(issues.map((i) => i.status))].filter((s) => !BASE.includes(s)).sort();
    return [BASE[0], BASE[1], ...extra, ...BASE.slice(2)];
  }

  matches(i) {
    const q = this.filter;
    if (!q) return true;
    return `${i.id} ${i.title ?? ""} ${(i.labels ?? []).join(" ")} ${i.assignee ?? ""} ${i.issue_type ?? ""}`.toLowerCase().includes(q);
  }

  // Which column the pointer is over, from its x across the board.
  colAt(x) {
    if (!this.cols.length || this.boardW <= 0) return null;
    const i = Math.floor((x / this.boardW) * this.cols.length);
    return this.cols[Math.max(0, Math.min(this.cols.length - 1, i))];
  }

  render(cx) {
    const t = theme();
    const loc = this.location();
    const repo = hubName(this.root?.hub) ?? (this.root?.beads ? base(this.root.git ?? this.root.beads) : base(loc.cwd ?? ""));
    const header = h_flex().h(44).flex_none().px(14).gap(10).items_center().border_b_1().border_color(t.border).bg(t.chrome)
      .child(svg(`${DIR}/board.svg`).size(15).flex_none().text_color(t.accent))
      .child(div().font_semibold().flex_none().child("Beads board"))
      .child(div().text_color(t.muted).truncate().child(repo ? `· ${repo}` : ""))
      .child(div().flex_1())
      .when(Boolean(this.note), (el) => el.child(div().text_size(12).truncate().text_color(this.note.error ? t.blocked : t.muted).child(this.note.text)))
      .child(h_flex().w(220).h(28).px(8).flex_none().items_center().rounded(6).border_1().border_color(t.input).bg(t.background)
        .child(Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(div().id("bk-refresh").flex_none().px(8).py(4).rounded(6).cursor_pointer().text_size(13).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Reload from bd")
        .on_click((_e, cx) => this.reload(cx))
        .child(this.loading ? div().child("⠋").frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90) : div().child("↻")));

    let body;
    if (!this.root && !this.error) body = this.message(t, "Looking for this repo's beads…");
    else if (this.error && !this.issues) body = this.message(t, this.error, true);
    else if (!this.root?.beads) body = this.message(t, `No beads database for ${loc.cwd ?? "this space"}. Run bd init in the repo, or label hub issues repo:<name>.`);
    else if (!this.issues) body = this.message(t, "Loading issues…");
    else body = h_flex().flex_1().min_h(0).child(this.board(t)).when(Boolean(this.open), (el) => el.child(this.detailPanel(t, cx)));

    return v_flex().id("bk-root").size_full().bg(t.canvas).text_color(t.foreground).text_size(13)
      .child(header).child(body);
  }

  message(t, text, error = false) {
    return div().flex_1().p(24).text_color(error ? t.blocked : t.muted).child(text);
  }

  board(t) {
    const all = this.issues;
    const prefix = commonPrefix(all.map((i) => i.id));
    const openIds = new Set(all.filter((i) => i.status !== "closed").map((i) => i.id));
    const shown = all.filter((i) => this.matches(i));
    this.cols = this.columns(all);
    const target = this.drag ? this.hoverCol : null;

    const cols = this.cols.map((status) => {
      let items = shown.filter((i) => i.status === status);
      const total = items.length;
      items = status === "closed" ? items.sort(byClosed).slice(0, CLOSED_SHOWN) : items.sort(byPriority);
      const isTarget = target === status && this.drag?.from !== status;
      return v_flex().id(`bk-col-${status}`).flex_1().min_w(0).h_full().rounded(8)
        .bg(isTarget ? t.selected : t.surface).border_1().border_color(isTarget ? t.accent : t.border)
        .child(h_flex().h(34).flex_none().px(10).gap(6).items_center().border_b_1().border_color(t.border)
          .child(div().text_color(statusColor(status, t)).child(GLYPH[status] ?? "◇"))
          .child(div().font_medium().truncate().child(LABEL[status] ?? status.replace(/_/g, " ")))
          .child(div().text_size(12).text_color(t.muted).child(String(total))))
        .child(v_flex().id(`bk-list-${status}`).flex_1().min_h(0).p(6).gap(6).overflow_y_scrollbar()
          .children(items.map((i) => this.card(i, t, prefix, openIds)))
          .when(status === "closed" && total > CLOSED_SHOWN, (el) => el.child(div().px(4).py(2).text_size(11.5).text_color(t.dim).child(`${total - CLOSED_SHOWN} older closed not shown`)))
          .when(!items.length, (el) => el.child(div().px(4).py(6).text_size(12).text_color(t.dim).child(this.filter ? "No match" : "Empty"))));
    });

    return h_flex().id("bk-board").flex_1().min_w(0).h_full().p(10).gap(10)
      .on_size_change((size, cx) => { this.boardW = size.width; })
      .on_window_mouse_move((e, cx) => this.pointerMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.pointerUp(e, cx))
      .children(cols);
  }

  card(i, t, prefix, openIds) {
    const id = prefix && i.id.startsWith(prefix) ? i.id.slice(prefix.length) : i.id;
    const waiting = i.status === "open" && (i.dependencies ?? []).some((d) => d.type === "blocks" && openIds.has(d.depends_on_id));
    const labels = (i.labels ?? []).filter((l) => !l.startsWith("repo:") || hubArgs(this.root?.hub)[0] !== "--label");
    const dragging = this.drag?.id === i.id;
    const selected = this.open === i.id;
    return h_flex().id(`bk-card-${i.id}`).flex_none().rounded(6).overflow_hidden().cursor_grab()
      .bg(selected ? t.selected : t.background).border_1().border_color(selected ? t.accent : t.border)
      .when(dragging, (el) => el.opacity(0.35))
      .hover((s) => s.border_color(t.input))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.press = { id: i.id, x: e.position.x, y: e.position.y };
      })
      .child(div().w(3).h_full().flex_none().bg(prioColor(i.priority, t)))
      .child(v_flex().flex_1().min_w(0).px(9).py(7).gap(5)
        .child(div().text_size(12.5).whitespace_normal().text_color(i.status === "closed" ? t.muted : t.foreground).child(i.title ?? "(untitled)"))
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.muted)
          .child(div().flex_none().font_family("JetBrains Mono").child(id))
          .child(div().flex_none().text_color(prioColor(i.priority, t)).child(`P${i.priority ?? "?"}`))
          .when(Boolean(i.issue_type), (el) => el.child(div().flex_none().child(TYPE[i.issue_type] ?? i.issue_type)))
          .when(waiting, (el) => el.child(div().flex_none().px(5).rounded(3).bg(t.raised).text_color(t.working).child("waiting")))
          .child(div().flex_1())
          .when(Boolean(i.assignee), (el) => el.child(div().flex_none().truncate().max_w(90).child(i.assignee)))
          .child(div().flex_none().text_color(t.dim).child(age(i.status === "closed" ? i.closed_at : i.updated_at))))
        .when(labels.length > 0, (el) => el.child(h_flex().gap(4).flex_wrap()
          .children(labels.slice(0, 4).map((l) => div().px(5).rounded(3).text_size(10.5).bg(t.raised).text_color(t.muted).child(l))))));
  }

  pointerMove(e, cx) {
    if (!this.press) return;
    if (e.pressed_button !== "left") { this.press = null; this.drag = null; this.hoverCol = null; cx.notify(); return; }
    if (!this.drag) {
      if (Math.hypot(e.position.x - this.press.x, e.position.y - this.press.y) < DRAG_START) return;
      const issue = this.issues?.find((x) => x.id === this.press.id);
      if (!issue) return;
      this.drag = { id: issue.id, from: issue.status };
    }
    const col = this.colAt(e.local_position.x);
    if (col !== this.hoverCol) { this.hoverCol = col; cx.notify(); }
  }

  pointerUp(e, cx) {
    const press = this.press, drag = this.drag;
    this.press = null; this.drag = null;
    if (drag) {
      const to = this.colAt(e.local_position.x);
      this.hoverCol = null;
      const issue = this.issues?.find((x) => x.id === drag.id);
      if (issue && to && to !== issue.status) this.move(issue, to, cx);
      cx.notify();
      return;
    }
    if (press) {
      this.open = this.open === press.id ? null : press.id;
      if (this.open) this.loadDetail(this.open, cx);
      cx.notify();
    }
  }

  button(t, id, label, onClick, primary = false) {
    return div().id(id).px(10).py(4).rounded(6).flex_none().cursor_pointer().text_size(12)
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (el) => el.bg(t.raised).border_1().border_color(t.input))
      .hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => onClick(cx))
      .child(label);
  }

  // Opens another bead in the detail (a parent, child, blocker): it needn't be on the board.
  openBead(id, cx) { this.open = id; this.loadDetail(id, cx); cx.notify(); }

  // A heading over a detail section, with an optional count or note after it.
  heading(t, title, note = null) {
    return h_flex().gap(6).items_center()
      .child(div().text_size(11).font_semibold().text_color(t.dim).child(title.toUpperCase()))
      .when(note != null && note !== "", (el) => el.child(div().text_size(11).text_color(t.dim).child(String(note))));
  }

  // Bead text as markdown, one paragraph per line (see beadtext.js). Raw HTML off: a
  // "<approver email>" placeholder in a note is text.
  mdView(id, text, size = 12.5) {
    const body = beadMarkdown(text.length > 20000 ? `${text.slice(0, 20000)} …` : text);
    return div().text_size(size).min_w(0).child(TextView.markdown(id, body).raw_html(false).selectable(true));
  }

  mdSection(t, key, title, text, issueId) {
    if (!(text ?? "").trim()) return null;
    return v_flex().gap(6).child(this.heading(t, title)).child(this.mdView(`bk-md-${key}-${issueId}`, text));
  }

  // Notes as entries, one per appended line: the tag ("AUTO", "RAN", "QUESTION") as a
  // coloured lead-in with the actor after it, the rest as its own paragraph(s), and a rule
  // down the side in the tag's colour so a question or an answer stands out of the log.
  notesSection(t, issueId, text) {
    if (!(text ?? "").trim()) return null;
    const entries = noteEntries(text);
    return v_flex().gap(8)
      .child(this.heading(t, "Notes", entries.length > 1 ? `${entries.length} entries` : null))
      .children(entries.map((e, k) => {
        const tone = tagTone(e.tag), color = toneColor(tone, t);
        return v_flex().gap(2).pl(9).min_w(0).border_l_2().border_color(e.tag ? color : t.border)
          .when(Boolean(e.tag), (el) => el.child(h_flex().gap(6).items_center().text_size(10.5)
            .child(div().flex_none().font_semibold().text_color(color).child(e.tag))
            .when(Boolean(e.actor), (r) => r.child(div().truncate().font_family("JetBrains Mono").text_color(t.dim).child(e.actor)))))
          .when(Boolean(e.body), (el) => el.child(this.mdView(`bk-note-${issueId}-${k}`, e.body, 12.5)));
      }));
  }

  // A bead in a list (parent, child, blocker): status glyph, id, title; click opens it here.
  beadRow(t, key, x, note = null) {
    const id = depId(x), onBoard = this.issues?.find((i) => i.id === id), status = onBoard?.status ?? x.status;
    return h_flex().id(`bk-${key}-${id}`).gap(6).min_w(0).h(22).px(4).rounded(4).items_center().text_size(12).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`${id}\n${onBoard?.title ?? x.title ?? ""}`)
      .on_click((_e, cx) => this.openBead(id, cx))
      .child(div().flex_none().text_color(statusColor(status, t)).child(GLYPH[status] ?? "◇"))
      .child(div().flex_none().font_family("JetBrains Mono").text_size(11).text_color(t.muted).child(id))
      .child(div().flex_1().min_w(0).truncate().text_color(status === "closed" ? t.muted : t.foreground).child(onBoard?.title ?? x.title ?? ""))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(note)));
  }

  beadList(t, key, title, rows, note = null, rowNote = null) {
    if (!rows.length) return null;
    return v_flex().gap(2).child(this.heading(t, title, note ?? rows.length))
      .children(rows.map((x) => this.beadRow(t, key, x, rowNote?.(x))));
  }

  // Closed / in progress / the rest, as one bar.
  progress(t, rows) {
    const total = rows.length, done = rows.filter((x) => x.status === "closed").length;
    const going = rows.filter((x) => x.status === "in_progress").length, W = 160;
    return h_flex().gap(8).items_center()
      .child(h_flex().w(W).h(6).flex_none().rounded(3).overflow_hidden().bg(t.raised)
        .child(div().h_full().w(Math.round((W * done) / total)).bg(t.done))
        .child(div().h_full().w(Math.round((W * going) / total)).bg(t.working)))
      .child(div().text_size(11.5).text_color(t.muted).child(`${done}/${total} closed${going ? ` · ${going} in progress` : ""}`));
  }

  detailPanel(t, cx) {
    const d = this.detail.get(this.open), onBoard = this.issues?.find((i) => i.id === this.open);
    const issue = onBoard ?? d?.data;
    if (!issue) {
      return v_flex().id("bk-detail").w(DETAIL_W).flex_none().h_full().p(14).gap(8).border_l_1().border_color(t.border).bg(t.surface)
        .child(div().font_family("JetBrains Mono").text_size(12).text_color(t.muted).child(this.open))
        .child(div().text_size(12).text_color(d?.error ? t.blocked : t.muted).child(d?.error ?? "Loading…"));
    }
    const full = d?.data ?? issue;
    const deps = full.dependencies ?? [], dependents = full.dependents ?? [];
    const parent = deps.find((x) => depType(x) === "parent-child") ?? (full.parent ? { id: full.parent } : null);
    const children = dependents.filter((x) => depType(x) === "parent-child")
      .sort((a, b) => Number(a.status === "closed") - Number(b.status === "closed") || byPriority(a, b));
    const blockedBy = deps.filter((x) => depType(x) === "blocks");
    const unblocks = dependents.filter((x) => depType(x) === "blocks");
    const related = [...deps.filter((x) => !["blocks", "parent-child"].includes(depType(x))).map((x) => ({ ...x, dir: "→" })),
      ...dependents.filter((x) => !["blocks", "parent-child"].includes(depType(x))).map((x) => ({ ...x, dir: "←" }))];
    const comments = full.comments ?? [];
    const labels = (full.labels ?? []).filter((l) => !l.startsWith("repo:") || hubArgs(this.root?.hub)[0] !== "--label");
    const moves = onBoard ? this.cols.filter((s) => s !== issue.status) : [];
    const qmVerb = QM_ACTION[issue.status] && this.root?.beads && this.qmBin.get(this.root.on ?? "") ? QM_ACTION[issue.status] : null;
    const url = this.issueUrl ? this.issueUrl.replace("{id}", encodeURIComponent(issue.id)) : null;
    const fact = (k, v) => v ? h_flex().gap(10).min_h(20).items_center().min_w(0)
      .child(div().w(84).flex_none().text_size(11.5).text_color(t.dim).child(k))
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(v)) : null;
    const facts = [
      fact("Owner", full.owner),
      fact("Created", full.created_at && `${when(full.created_at)}${full.created_by ? ` · ${full.created_by}` : ""}`),
      fact("Started", when(full.started_at)),
      fact("Closed", when(full.closed_at)),
      fact("Due", when(full.due_at)),
      fact("Deferred to", when(full.defer_until)),
      fact("Estimate", full.estimated_minutes ? minutes(full.estimated_minutes) : null),
      fact("External", full.external_ref),
    ].filter(Boolean);

    return v_flex().id("bk-detail").w(DETAIL_W).flex_none().h_full().border_l_1().border_color(t.border).bg(t.surface)
      .child(h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b_1().border_color(t.border)
        .child(div().font_family("JetBrains Mono").text_size(12).text_color(t.muted).child(issue.id))
        .child(div().flex_1())
        .when(Boolean(url), (el) => el.child(div().id("bk-web").cursor_pointer().text_size(12).text_color(t.muted).hover((s) => s.text_color(t.foreground))
          .tooltip(url).on_click((_e, cx) => cx.open_url(url)).child(`${url.replace(/^https?:\/\/([^/.:]+).*$/, "$1")} ↗`)))
        .child(div().id("bk-copy").cursor_pointer().text_size(12).text_color(t.muted).hover((s) => s.text_color(t.foreground))
          .tooltip("Copy id").on_click((_e, cx) => { cx.write_to_clipboard(issue.id); this.note = { text: `Copied ${issue.id}`, at: Date.now() }; cx.notify(); })
          .child("copy"))
        .child(div().id("bk-close").cursor_pointer().text_color(t.muted).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.open = null; cx.notify(); }).child("✕")))
      .child(v_flex().id("bk-detail-body").flex_1().min_h(0).p(14).gap(16).overflow_y_scrollbar()
        .when(Boolean(parent), (el) => el.child(this.beadRow(t, "parent", parent, "parent")))
        .child(div().text_size(15).font_semibold().whitespace_normal().child(issue.title ?? ""))
        .child(h_flex().gap(8).flex_wrap().text_size(12).text_color(t.muted)
          .child(div().text_color(statusColor(issue.status, t)).child(`${GLYPH[issue.status] ?? "◇"} ${LABEL[issue.status] ?? issue.status}`))
          .child(div().text_color(prioColor(issue.priority, t)).child(`P${issue.priority ?? "?"}`))
          .child(div().child(issue.issue_type ?? ""))
          .when(Boolean(full.assignee), (el) => el.child(div().child(`@${full.assignee}`)))
          .child(div().child(`updated ${age(full.updated_at ?? issue.updated_at)} ago`)))
        .when(Boolean(qmVerb), (el) => el.child(h_flex().gap(8).items_center()
          .child(this.button(t, "bk-qm", this.qmBusy === issue.id ? "Working…" : qmVerb === "resume" ? "Resume in quartermaster" : "Start in quartermaster",
            (cx) => this.quartermaster(issue, qmVerb, cx), true))
          .child(div().text_size(11).text_color(t.dim).truncate()
            .child(qmVerb === "resume" ? "continues its worker, or starts one" : "a worker in its own worktree"))))
        .when(labels.length > 0, (el) => el.child(h_flex().gap(4).flex_wrap()
          .children(labels.map((l) => div().px(5).rounded(3).text_size(10.5).bg(t.raised).text_color(t.muted).child(l)))))
        .when(moves.length > 0, (el) => el.child(v_flex().gap(6)
          .child(this.heading(t, "Move to"))
          .child(h_flex().gap(6).flex_wrap().children(moves.map((s) =>
            this.button(t, `bk-mv-${s}`, LABEL[s] ?? s, (cx) => this.move(issue, s, cx), s === "closed" || (issue.status === "open" && s === "in_progress")))))))
        .when(Boolean(d?.busy && !d?.data), (el) => el.child(div().text_size(12).text_color(t.muted).child("Loading details…")))
        .when(Boolean(d?.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(d.error)))
        .when(facts.length > 0, (el) => el.child(v_flex().gap(0).children(facts)))
        .when(issue.status === "closed" && Boolean(full.close_reason), (el) => el.child(this.mdSection(t, "reason", "Close reason", full.close_reason, issue.id)))
        .when(children.length > 0, (el) => el.child(v_flex().gap(4)
          .child(this.heading(t, "Children", children.length)).child(this.progress(t, children))
          .children(children.slice(0, 60).map((x) => this.beadRow(t, "kid", x)))
          .when(children.length > 60, (c) => c.child(div().text_size(11.5).text_color(t.dim).child(`… ${children.length - 60} more`)))))
        .child(this.beadList(t, "dep", "Blocked by", blockedBy, blockedBy.filter((x) => x.status !== "closed").length ? `${blockedBy.filter((x) => x.status !== "closed").length} open of ${blockedBy.length}` : blockedBy.length) ?? div())
        .child(this.beadList(t, "unb", "Unblocks", unblocks) ?? div())
        .child(this.mdSection(t, "desc", "Description", full.description, issue.id) ?? div())
        .child(this.mdSection(t, "design", "Design", full.design, issue.id) ?? div())
        .child(this.mdSection(t, "acc", "Acceptance", full.acceptance_criteria, issue.id) ?? div())
        .child(this.notesSection(t, issue.id, full.notes) ?? div())
        .when(comments.length > 0, (el) => el.child(v_flex().gap(8).child(this.heading(t, "Comments", comments.length))
          .children(comments.map((c, k) => v_flex().gap(2).pl(9).border_l_2().border_color(t.border)
            .child(div().text_size(10.5).text_color(t.dim).child(`${c.author ?? "?"} · ${when(c.created_at)}`))
            .child(this.mdView(`bk-cm-${issue.id}-${k}`, c.text ?? "", 12.5))))))
        .child(this.beadList(t, "rel", "Related", related, null, (x) => `${x.dir} ${depType(x).replace(/-/g, " ")}`) ?? div()))
      .when(Boolean(this.root?.beads), (el) => el.child(this.composerBar(t, issue)));
  }
}
