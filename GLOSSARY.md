# AgentBoard

AgentBoard is a repository-backed Kanban for humans and AI agents, storing work items, features, issues, and board configuration as versioned JSON files in Git.

## Language

**Board Column**:
A workflow stage for work cards in a board's ordered column list. A card's `status` must match the ID of a configured board column.
_Avoid_: Lane, list, bucket

**Feature Column**:
A lifecycle stage for features in a board's ordered feature-column list. A feature's `status` must match the ID of a configured feature column.
_Avoid_: Milestone status, epic lane

**Terminal Column**:
The last column in `columns` or `featureColumns`, representing completed work. A card in the terminal board column satisfies dependencies, is excluded from `ready`, counts toward feature progress, and closes linked issues following work.
_Avoid_: Final state, closed column

**Collapsible Column**:
A board or feature column configured with `collapsible: true`, allowing desktop users to toggle it into a narrow vertical strip in memory without changing board files.
_Avoid_: Minimized column, hidden column

**WIP Limit**:
An optional soft cap (`wipLimit`, positive integer or `null`) on active non-archived cards or features in a column. Exceeding a WIP limit never blocks writes; it surfaces advisory warnings in the CLI, validation, and UI.
_Avoid_: Hard cap, column quota, max cards
