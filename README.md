# Beads Dashboard

A [Herdr](https://herdr.dev) mod for the [beads](https://github.com/steveyegge/beads)
issue tracker: a docked issue tree and list for the repo of the focused terminal,
and a full-tab dashboard. English or German (follows the system).

![Beads Dashboard](preview.png)

## Install

Copy `mods/beads-dashboard/` to `~/.config/herdr-app/mods/` (or ask your Herdr
agent to add `github.com/janlink/herdr-beads-dashboard`). `bd` must be installed
on each machine whose repos you open (Windows and WSL count separately).

It docks on the right of the layout shown when Herdr first sees it. Herdr's own
layouts (`main` and the others it ships) are read-only, so there it does not
appear by itself; for a tab-bar button next to Files and Changes, clone the
layout and the `tabs` mod as described under "Watch out" in [RECIPE.md](RECIPE.md).

Optional keys (`keys.json`), e.g.:

```json
{ "mod:beads-dashboard": { "ctrl-r": "beads-dashboard.refresh" } }
```

Commands: `focus`, `refresh`, `wide`, `view:overview|tree|ready|open|all`,
`filter:<text>`, `show:<id>`, `quick:<chip>`, `next`, `prev`, `fold`, `start`, `close`, `reopen`,
`copy`, `insert`, `lang:de|en|auto`.

See [RECIPE.md](RECIPE.md) for the full description.

## Shared beads hub (fork)

This fork also finds a shared beads hub: when a repo has no `.beads` of its own, the
panel uses the hub `bd` itself would use (`$BEADS_DIR`, else `~/.beads-hub/.beads`) and
shows only that repo's issues, the ones labelled `repo:<origin repo name>`
(`git remote get-url origin`, without `.git`). The header reads `<repo> · <hub folder>`.
Starting, closing and reopening work on the hub as usual.

Outside any git repo (a quartermaster coordinator's folder, say) the panel shows the
hub scoped to every repo that machine's quartermaster manages: the keys of `repos` in
`~/.config/quartermaster/config.toml`, as `bd list --label-any repo:a,repo:b,…`; with no
quartermaster config, the whole hub. The header then reads `<n> repos` (or `hub`).

## Beads board (fork)

`mods/beads-kanban` is the same issues as a board, one column per status, opened as a
tab from the command palette ("Beads board"). It finds its beads the same way, including
the hub scopes above, and runs `bd` on the space's machine, so a space on a remote
`hc` machine shows that machine's hub with its `BEADS_*` environment. Drag a card to
another column to change its status. On a multi-repo board each card keeps its
`repo:` label.

## License

MIT, see [LICENSE](LICENSE).
