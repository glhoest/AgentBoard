# Store configurable column settings inline in board.json 1.3.0

---
status: accepted
---

Extend `columns` and `featureColumns` entries inline in `.agentboard/board.json` (`1.3.0`) with `collapsible` and `wipLimit`, keeping positional and optional-ID special roles rather than introducing a separate config file or explicit column `role` enum.

## Considered Options

- **Separate sidecar file (keeping `board.json` at `1.2.0`):** Older AgentBoard copies would ignore the sidecar, but column ordering/names would live in `board.json` while collapsibility and WIP limits lived elsewhere, making hand-editing by agents split across two files and prone to drift when columns are renamed or removed.
- **Explicit `role` field on columns:** Would decouple terminal/grilling/in-progress semantics from position and ID, but adds schema complexity, cross-column uniqueness invariants (e.g. exactly one terminal column), and breaks the simple proportional index mapping used for automatic feature status.
- **Requiring all four keys on hand-edited `1.3.0` columns:** Matches `Item`'s exact-key rule, but creates friction when agents hand-add a column like `{"id": "review", "name": "Review"}`.

## Consequences

- `board.json` bumps from `1.2.0` to `1.3.0` with standard upgrade-on-read in CLI, bridge, and `board.html` direct mode (defaulting `backlog` and `done` board columns to `collapsible: true`, all other columns and all default feature columns to `collapsible: false`, and all `wipLimit` values to `null`). Older AgentBoard copies reject `1.3.0` loudly until updated via `setup`.
- `init` and upgrade-on-read write canonical four-key column objects (`id`, `name`, `collapsible`, `wipLimit`). Hand-edited `1.3.0` files may omit `collapsible` (defaults to `false`) or `wipLimit` (defaults to `null`), while unknown keys and invalid types are strictly rejected to catch typos.
- Special column roles stay positional and optional-ID based (first = default for new items, last = terminal/done, optional `needs-grilling` for `grill`, optional `in-progress`/`active` heuristic for auto feature status), and read-only `validate` warns on risky layouts and candidate `--file` changes.
