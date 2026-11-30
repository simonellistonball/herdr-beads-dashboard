// Beads Kanban: the bd (beads) issues of this space's repo as a board, one column per
// status. Drag a card to another column to change its status (bd update / close / reopen);
// click it for the detail beside the board. Finds the beads database the way
// beads-dashboard does: the repo's own .beads, else the shared hub (BEADS_DIR or
// ~/.beads-hub) scoped by the repo:<name> label.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { spaces, panes, focused, exec, theme, run, props, nextCommand, checking } from "herdr";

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

const firstLine = (text) => (text || "").split("\n").map((l) => l.trim()).find(Boolean)?.replace(/^Error:\s*/, "") ?? "";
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

export default class BeadsKanban extends View {
  init(_props, cx) {
    const p = props() ?? {};
    // The board belongs to the space it was opened in (or a folder given in props).
    this.fixed = p.cwd ? { cwd: p.cwd, on: p.on ?? null } : null;
    this.space = focused()?.space ?? spaces().find((s) => s.active)?.id ?? null;
    this.root = null; this.rootAt = 0; this.rootKey = null;
    this.issues = null; this.at = 0; this.error = null; this.loading = false;
    this.bdBin = undefined; this.queue = null;
    this.open = null; this.detail = new Map(); this.note = null;
    this.press = null; this.drag = null; this.hoverCol = null;
    this.boardW = 0; this.cols = [];
    this.filter = "";
    this.input = InputState.new({ placeholder: "Filter cards…", value: "" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value().trim().toLowerCase(); cx.notify(); });
    if (checking()) return;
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
    return this.serial(() => exec(this.bdBin, args, { cwd: this.root.beads, on, timeout: 60000 }));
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

  reload(cx) { this.at = 0; this.rootAt = 0; this.detail.clear(); this.bdBin = undefined; this.load(cx); }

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
    const d = this.detail.get(id);
    if (d && (d.busy || Date.now() - d.at < STALE)) return;
    this.detail.set(id, { ...(d ?? {}), busy: true, at: Date.now() });
    cx.spawn(async (cx) => {
      try {
        const r = await this.bd(["--readonly", "show", id, "--json"], this.root.on);
        if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout));
        const j = parseJson(r.stdout);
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

  detailPanel(t, cx) {
    const issue = this.issues?.find((i) => i.id === this.open);
    if (!issue) return div();
    const d = this.detail.get(issue.id), full = d?.data ?? issue;
    const md = (key, title, text) => text ? v_flex().gap(4)
      .child(div().text_size(11).font_medium().text_color(t.muted).child(title))
      .child(div().text_size(12.5).child(TextView.markdown(`bk-md-${key}-${issue.id}`, text.length > 20000 ? `${text.slice(0, 20000)} …` : text))) : null;
    const deps = (full.dependencies ?? []).filter((x) => (x.dependency_type ?? x.type) === "blocks");
    const moves = this.cols.filter((s) => s !== issue.status);
    return v_flex().id("bk-detail").w(DETAIL_W).flex_none().h_full().border_l_1().border_color(t.border).bg(t.surface)
      .child(h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b_1().border_color(t.border)
        .child(div().font_family("JetBrains Mono").text_size(12).text_color(t.muted).child(issue.id))
        .child(div().flex_1())
        .child(div().id("bk-copy").cursor_pointer().text_size(12).text_color(t.muted).hover((s) => s.text_color(t.foreground))
          .tooltip("Copy id").on_click((_e, cx) => { cx.write_to_clipboard(issue.id); this.note = { text: `Copied ${issue.id}`, at: Date.now() }; cx.notify(); })
          .child("copy"))
        .child(div().id("bk-close").cursor_pointer().text_color(t.muted).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.open = null; cx.notify(); }).child("✕")))
      .child(v_flex().id("bk-detail-body").flex_1().min_h(0).p(14).gap(14).overflow_y_scrollbar()
        .child(div().text_size(15).font_semibold().whitespace_normal().child(issue.title ?? ""))
        .child(h_flex().gap(8).flex_wrap().text_size(12).text_color(t.muted)
          .child(div().text_color(statusColor(issue.status, t)).child(`${GLYPH[issue.status] ?? "◇"} ${LABEL[issue.status] ?? issue.status}`))
          .child(div().text_color(prioColor(issue.priority, t)).child(`P${issue.priority ?? "?"}`))
          .child(div().child(issue.issue_type ?? ""))
          .when(Boolean(full.assignee), (el) => el.child(div().child(`@${full.assignee}`)))
          .child(div().child(`updated ${age(issue.updated_at)} ago`)))
        .child(v_flex().gap(6)
          .child(div().text_size(11).font_medium().text_color(t.muted).child("Move to"))
          .child(h_flex().gap(6).flex_wrap().children(moves.map((s) =>
            this.button(t, `bk-mv-${s}`, LABEL[s] ?? s, (cx) => this.move(issue, s, cx), s === "closed" || (issue.status === "open" && s === "in_progress"))))))
        .when(Boolean(d?.busy && !d?.data), (el) => el.child(div().text_size(12).text_color(t.muted).child("Loading details…")))
        .when(Boolean(d?.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(d.error)))
        .child(md("desc", "Description", full.description) ?? div())
        .child(md("design", "Design", full.design) ?? div())
        .child(md("acc", "Acceptance", full.acceptance_criteria) ?? div())
        .child(md("notes", "Notes", full.notes) ?? div())
        .when(issue.status === "closed" && Boolean(full.close_reason), (el) => el.child(md("reason", "Close reason", full.close_reason)))
        .when(deps.length > 0, (el) => el.child(v_flex().gap(4)
          .child(div().text_size(11).font_medium().text_color(t.muted).child("Blocked by"))
          .children(deps.map((x) => {
            const other = this.issues.find((i) => i.id === (x.depends_on_id ?? x.id)) ?? x;
            return h_flex().id(`bk-dep-${other.id}`).gap(6).text_size(12).cursor_pointer().hover((s) => s.text_color(t.accent))
              .on_click((_e, cx) => { this.open = other.id; this.loadDetail(other.id, cx); cx.notify(); })
              .child(div().text_color(statusColor(other.status, t)).child(GLYPH[other.status] ?? "◇"))
              .child(div().font_family("JetBrains Mono").text_color(t.muted).flex_none().child(other.id))
              .child(div().truncate().child(other.title ?? ""));
          })))));
  }
}
