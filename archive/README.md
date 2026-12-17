# TODO archive

Finished items are moved out of `../TODO.md` from time to time: the
**Archive** button on the app's TODO list, the `todo_archive` MCP tool, or
`POST /api/todo/archive` (all the same code, `app/src/common/archive.php`).
By hand, follow the same rules.

## Rules

- One file per month: `archive/YYYY-MM.md`, starting with `# Archive YYYY-MM`.
- Only finished **top-level** items are archived, together with their
  whole subtree. Finished means done (`- [x]`) or dropped (`- [-]`: not
  done, but nothing more will be done on it).
- A finished sub-item under an open parent stays in `TODO.md` until the
  parent is done.
- The month is the month the item was checked off, found from git history:
  the newest commit that added that exact `- [x] <text>` (or `- [-] <text>`)
  line (`git log -S"- [x] <text>" -- TODO.md`, checking each hit really added
  the line). Newest, because the same text may have been checked off and
  archived before. If no commit did, this month. It is not the month the
  archiving is done.
- Lines are copied exactly as they are. No dates or other text is added.
- In the archive file, items go under the same `## Section` heading they had
  in `TODO.md`, in their original order. If the month file already
  exists, new items are added at the end of the matching section, and the
  section is created if it is missing. Only `## ` headings are sections;
  items above the first one go under `## Other`.
- Empty headings are archived too: after the items are moved, a `## `
  heading with nothing under it (only blank lines up to the next `# ` or
  `## ` heading; a `### ` heading counts as content) is removed from
  `TODO.md`. If items of that section were archived in the same run, the
  heading is already in their month file. Otherwise it is added, with no
  items, to this month's file (unless that file already has it).
- `git pull --rebase` first (the app pushes TODO commits to `main`), then
  commit both files together in one commit on `main` and push. No deploy
  is needed.
