// TODO.md line model: the file is kept as an array of lines; edits change
// single lines so the server's line-based 3-way merge sees minimal diffs.
// Plain globals for the page (loaded before the app script); module.exports
// for node (tests/todo-model-test.js).

const HEADING = /^(#{1,6})\s+(.*)$/;
// Marker: ' ' open, 'x'/'X' done, '-' dropped (finished, not done: nothing
// more will be done on it). Done and dropped both count as finished.
const TASK = /^(\s*)[-*] \[([ xX-])\] ?(.*)$/;

// Date prefixes in a task's text, in parentheses before the title, ISO only:
// `(not before 2027-01-01)` hides the item until then, `(due 2027-02-10)`
// marks when it must be done; either may add a time, `(due 2027-02-10 14:30)`.
// Only leading groups count, in any order, and a done-date `(dd.mm.yyyy)`
// among them is skipped (left in the text). Anything else, or an impossible
// date/time, ends the prefix and stays plain text.
const DATE_PREFIX = /^\((not before|due) (\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?\) */;
const DONE_DATE_PREFIX = /^\(\d{2}\.\d{2}\.\d{4}\) */;

function validDateTime(y, mo, d, h, mi) {
    const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
    return date.getUTCFullYear() === Number(y) && date.getUTCMonth() === Number(mo) - 1 && date.getUTCDate() === Number(d)
        && (h === undefined || (Number(h) < 24 && Number(mi) < 60));
}

// {notBefore, due, title}: notBefore/due are null or {date: 'YYYY-MM-DD',
// time: 'HH:MM' | null}; title is the text without the not-before/due groups.
function taskDates(text) {
    const out = { notBefore: null, due: null };
    let rest = text;
    let kept = '';
    for (;;) {
        const done = rest.match(DONE_DATE_PREFIX);
        if (done) {
            kept += done[0];
            rest = rest.slice(done[0].length);
            continue;
        }
        const m = rest.match(DATE_PREFIX);
        const key = m && (m[1] === 'due' ? 'due' : 'notBefore');
        if (!m || out[key] !== null || !validDateTime(m[2], m[3], m[4], m[5], m[6])) {
            break;
        }
        out[key] = { date: m[2] + '-' + m[3] + '-' + m[4], time: m[5] === undefined ? null : m[5] + ':' + m[6] };
        rest = rest.slice(m[0].length);
    }
    out.title = kept + rest;
    return out;
}

// Local "YYYY-MM-DD HH:MM" for a Date; the comparisons below use these keys.
function nowKey(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// True while the task line has a not-before that is still ahead of `now`
// (a nowKey string). A date alone means from 00:00 that day.
function isLater(line, now) {
    const task = line.match(TASK);
    const nb = task && taskDates(task[3]).notBefore;
    return !!nb && now < nb.date + ' ' + (nb.time || '00:00');
}

// Due state of an open task: null (no due date, or finished), 'overdue'
// (past the date, or past the time when one is given), 'today' or 'later'.
function dueState(line, now) {
    const task = line.match(TASK);
    const due = task && task[2] === ' ' && taskDates(task[3]).due;
    if (!due) {
        return null;
    }
    const today = now.slice(0, 10);
    if (due.time ? now >= due.date + ' ' + due.time : today > due.date) {
        return 'overdue';
    }
    return today === due.date ? 'today' : 'later';
}

// Task text with its due set to `due` ({date, time | null}) or removed
// (null); like setNotBefore.
function setDue(text, due) {
    const d = taskDates(text);
    const group = (word, v) => '(' + word + ' ' + v.date + (v.time ? ' ' + v.time : '') + ') ';
    return (d.notBefore ? group('not before', d.notBefore) : '') + (due ? group('due', due) : '') + d.title;
}

// Quick due dates (dates only), from `now` (local Date): Today, Tomorrow,
// Friday (this week's; at the weekend the next one), Next Monday. A date
// already offered is not repeated (Thursday: Tomorrow = Friday). In date
// order. [{label, date}].
function dueOptions(now) {
    const pad = (n) => String(n).padStart(2, '0');
    const day = (label, offset) => {
        const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
        return { label: label, date: t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()) };
    };
    const seen = new Set();
    return [
        day('Today', 0),
        day('Tomorrow', 1),
        day('Friday', (5 - now.getDay() + 7) % 7),
        day('Next Monday', ((1 - now.getDay() + 7) % 7) || 7),
    ].filter((o) => !seen.has(o.date) && seen.add(o.date)).sort((x, y) => (x.date < y.date ? -1 : 1));
}

// Task text with its not-before set to `nb` ({date, time | null}) or removed
// (null). The date groups are rewritten in front, not before then due; the
// rest of the text (a done-date included) follows unchanged.
function setNotBefore(text, nb) {
    const d = taskDates(text);
    const group = (word, v) => '(' + word + ' ' + v.date + (v.time ? ' ' + v.time : '') + ') ';
    return (nb ? group('not before', nb) : '') + (d.due ? group('due', d.due) : '') + d.title;
}

// Quick snoozes in date order, as rows (weeks run Monday to Sunday):
// this weekend (Fri 16:00, Sat 07:00, Sun 07:00 of this week, only those
// still after `now`, so 0-3), next week (Monday 16:00), next weekend (Fri,
// Sat, Sun of next week). `now` is a local Date. Empty rows are left out.
// [{title, options: [{label, date, time}]}].
function snoozeOptions(now) {
    const pad = (n) => String(n).padStart(2, '0');
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
    // `offset` = days after this week's Monday.
    const at = (label, offset, hour) => {
        const t = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + offset, hour, 0);
        return { t: t, label: label, date: t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()), time: pad(hour) + ':00' };
    };
    const weekend = (week) => [at('Friday', week + 4, 16), at('Saturday', week + 5, 7), at('Sunday', week + 6, 7)];
    const strip = (list) => list.filter((o) => o.t > now).map((o) => ({ label: o.label, date: o.date, time: o.time }));
    return [
        { title: 'This weekend', options: strip(weekend(0)) },
        { title: 'Next week', options: strip([at('Monday', 7, 16)]) },
        { title: 'Next weekend', options: strip(weekend(7)) },
    ].filter((row) => row.options.length > 0);
}

function parseLines(content) {
    return content.split('\n');
}

function indentOf(line) {
    return line.match(/^\s*/)[0].replace(/\t/g, '  ').length;
}

function isBlank(line) {
    return line.trim() === '';
}

// Index after the last line of the item at i (lines indented deeper).
function subtreeEnd(lines, i) {
    const base = indentOf(lines[i]);
    let end = i + 1;
    let lastContent = i + 1;
    while (end < lines.length && !HEADING.test(lines[end])) {
        if (!isBlank(lines[end])) {
            if (indentOf(lines[end]) <= base) {
                break;
            }
            lastContent = end + 1;
        }
        end++;
    }
    return lastContent;
}

// New open item at the same indent as the item at i: right above it, or below
// it after its sub-items.
function insertSibling(lines, i, text, below) {
    const line = lines[i].match(TASK)[1] + '- [ ] ' + text;
    lines.splice(below ? subtreeEnd(lines, i) : i, 0, line);
}

// Index after the last non-blank line of the section headed at h.
function sectionEnd(lines, h) {
    let insertAt = h + 1;
    for (let i = h + 1; i < lines.length && !HEADING.test(lines[i]); i++) {
        if (!isBlank(lines[i])) {
            insertAt = i + 1;
        }
    }
    return insertAt;
}

// Front page picks, as line indexes: the first open top-level item under the
// heading containing "big ticket", and the first 4 open top-level items from
// all other sections (file order, items above the first heading included),
// skipping the section whose heading contains "recurring". With `now`
// (nowKey), items whose not-before is still ahead are skipped.
function pickTopTodo(lines, now) {
    const bigTicket = [];
    const nextUp = [];
    let section = 'other';
    lines.forEach((line, i) => {
        const heading = line.match(HEADING);
        if (heading) {
            const title = heading[2].toLowerCase();
            section = title.includes('big ticket') ? 'big' : (title.includes('recurring') ? 'recurring' : 'other');
            return;
        }
        const task = line.match(TASK);
        if (!task || task[1] !== '' || task[2] !== ' ' || (now && isLater(line, now))) {
            return;
        }
        if (section === 'big' && bigTicket.length < 1) {
            bigTicket.push(i);
        } else if (section === 'other' && nextUp.length < 4) {
            nextUp.push(i);
        }
    });
    return { bigTicket: bigTicket, nextUp: nextUp };
}

// Task lines (direct and nested) in the subtree of the item at i. With `now`
// (nowKey), items whose not-before is still ahead are skipped with their
// subtrees.
function subtaskCount(lines, i, now) {
    let open = 0;
    let total = 0;
    const end = subtreeEnd(lines, i);
    for (let j = i + 1; j < end; j++) {
        if (now && isLater(lines[j], now)) {
            j = subtreeEnd(lines, j) - 1;
            continue;
        }
        const task = lines[j].match(TASK);
        if (task) {
            total++;
            if (task[2] === ' ') {
                open++;
            }
        }
    }
    return { open: open, total: total };
}

// Rearranging: the item at `from` moves with its subtree (sub-items, notes).

// Indents the item at `from` may take when moved to line index `to`: at
// least the next line's (0 at a section end), at most one level deeper than
// the task above (a note's own indent). The moved lines themselves are
// skipped.
function moveIndentRange(lines, from, to) {
    const end = subtreeEnd(lines, from);
    const near = (k, step) => {
        for (; k >= 0 && k < lines.length && !HEADING.test(lines[k]); k += step) {
            if ((k < from || k >= end) && !isBlank(lines[k])) {
                return lines[k];
            }
        }
        return null;
    };
    const next = near(to, 1);
    const prev = near(to - 1, -1);
    const min = next === null ? 0 : indentOf(next);
    const max = prev === null ? 0 : indentOf(prev) + (TASK.test(prev) ? 2 : 0);
    return { min: min, max: Math.max(min, max) };
}

// New lines with the item at `from` (and its subtree) inserted before line
// index `to` of the old lines, re-indented to `indent`. `to` may not be
// inside the subtree. Lines keep their exact text when the indent is
// unchanged.
function moveItem(lines, from, to, indent) {
    const end = subtreeEnd(lines, from);
    if (to > from && to < end) {
        throw new Error('Cannot move an item into itself');
    }
    const delta = indent - indentOf(lines[from]);
    const block = lines.slice(from, end).map((line) => {
        if (delta === 0 || isBlank(line)) {
            return line;
        }
        return ' '.repeat(Math.max(0, indentOf(line) + delta)) + line.trimStart();
    });
    const rest = lines.slice(0, from).concat(lines.slice(end));
    rest.splice(to >= end ? to - (end - from) : to, 0, ...block);
    return rest;
}

// Line diff of two texts for humans (sync error details): hunks headed
// "@@ line N" (N = line in the new text), lines prefixed "  ", "- ", "+ ",
// with `context` unchanged lines around changes. '' when equal. Plain LCS:
// TODO.md is small.
function diffText(oldText, newText, context = 2) {
    const a = parseLines(oldText);
    const b = parseLines(newText);
    // lcs[i][j] = LCS length of a[i..] and b[j..].
    const lcs = [];
    for (let i = a.length; i >= 0; i--) {
        lcs[i] = new Array(b.length + 1).fill(0);
        for (let j = b.length - 1; i < a.length && j >= 0; j--) {
            lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }
    const ops = []; // {type: ' ' | '-' | '+', text, line (in new text, 1-based)}
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
            ops.push({ type: ' ', text: a[i++], line: ++j });
        } else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
            ops.push({ type: '-', text: a[i++], line: j + 1 });
        } else {
            ops.push({ type: '+', text: b[j++], line: j });
        }
    }
    const out = [];
    let shownTo = -1; // last op index already printed
    ops.forEach((op, k) => {
        if (op.type === ' ' || k <= shownTo) {
            return;
        }
        // Extend the hunk while the next change is within 2 * context.
        let end = k;
        for (let n = k + 1; n < ops.length && n - end <= 2 * context + 1; n++) {
            if (ops[n].type !== ' ') {
                end = n;
            }
        }
        out.push('@@ line ' + op.line);
        for (let n = Math.max(k - context, shownTo + 1); n <= Math.min(end + context, ops.length - 1); n++) {
            out.push(ops[n].type + ' ' + ops[n].text);
        }
        shownTo = Math.min(end + context, ops.length - 1);
    });
    return out.join('\n');
}

// ---- shared by the full list (index.html) and the todo_items /
// todo_item_update MCP tools (src/bin/todo-model-cli.js, run by
// src/common/todo-items.php), so both show and change items the same way ----

// Which lines the full list shows, per line index: headings and blank lines
// always; a finished item ("[x]", "[-]") with its subtree only without
// `hideDone`; an item whose not-before is still ahead of `now` (nowKey), with
// its subtree, only with `showLater`. `later[i]` marks the snoozed items the
// "Later (N)" button counts (not those already hidden by an item above).
function listVisibility(lines, now, hideDone, showLater) {
    const shown = [];
    const later = [];
    let hiddenBelowIndent = null;
    lines.forEach((line, i) => {
        later[i] = false;
        shown[i] = true;
        if (HEADING.test(line)) {
            hiddenBelowIndent = null;
            return;
        }
        if (isBlank(line)) {
            return;
        }
        const indent = indentOf(line);
        if (hiddenBelowIndent !== null) {
            if (indent > hiddenBelowIndent) {
                shown[i] = false;
                return;
            }
            hiddenBelowIndent = null;
        }
        const task = line.match(TASK);
        if (!task) {
            return;
        }
        if (task[2] !== ' ' && hideDone) {
            hiddenBelowIndent = indent;
            shown[i] = false;
            return;
        }
        if (isLater(line, now)) {
            later[i] = true;
            if (!showLater) {
                hiddenBelowIndent = indent;
                shown[i] = false;
            }
        }
    });
    return { shown: shown, later: later, laterCount: later.filter(Boolean).length };
}

// Index of the line `test` accepts: `i` itself if it still does, else the
// first such line (lines above it may have been added or removed); -1 if none.
function locateLine(lines, i, test) {
    if (i >= 0 && i < lines.length && test(lines[i])) {
        return i;
    }
    return lines.findIndex(test);
}

// 8 hex chars of the line's FNV-1a hash (not crypto: tells lines apart).
function lineHash(line) {
    let h = 0x811c9dc5;
    for (let k = 0; k < line.length; k++) {
        h = Math.imul(h ^ line.charCodeAt(k), 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

// Item id for MCP: "<line number>-<lineHash>". findItem() takes the named
// line if it is still that task, else the first task line with that hash.
function itemId(i, line) {
    return (i + 1) + '-' + lineHash(line);
}

function findItem(lines, id) {
    const m = /^([1-9][0-9]*)-([0-9a-f]{8})$/.exec(id);
    if (!m) {
        return -1;
    }
    return locateLine(lines, Number(m[1]) - 1, (l) => TASK.test(l) && lineHash(l) === m[2]);
}

// A task line with its marker set: ' ' open, 'x' done, '-' dropped.
function setMarker(line, marker) {
    return line.replace(/\[([ xX-])\]/, '[' + marker + ']');
}

// {date, time | null} from "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" (the date
// prefix rules of taskDates), else null.
function parseWhen(text) {
    if (typeof text !== 'string') {
        return null;
    }
    const d = taskDates('(due ' + text.trim() + ')');
    return d.title === '' ? d.due : null;
}

const TASK_ACTIONS = ['check', 'uncheck', 'drop', 'reopen', 'snooze', 'unsnooze', 'due', 'undue'];

// One change to a task line, as the app makes it: {line, message} with the
// app's commit wording. check/uncheck = the box (unchecking a dropped item
// says Reopen), drop/reopen = the Drop button, snooze/unsnooze and due/undue
// = the edit dialog (`when` = {date, time | null}; only that date group
// changes, setNotBefore/setDue). null if the line is not a task.
function taskAction(line, action, when) {
    const m = line.match(TASK);
    if (!m) {
        return null;
    }
    const text = m[3];
    const head = line.slice(0, line.length - text.length);
    const dated = (newText, verb, w, word) => ({
        line: head + newText,
        message: verb + taskDates(text).title + (w ? ' (' + word + w.date + (w.time ? ' ' + w.time : '') + ')' : ''),
    });
    switch (action) {
    case 'check':
        return { line: setMarker(line, 'x'), message: 'Check: ' + text };
    case 'uncheck':
        return { line: setMarker(line, ' '), message: (m[2] === '-' ? 'Reopen: ' : 'Uncheck: ') + text };
    case 'drop':
        return { line: setMarker(line, '-'), message: 'Drop: ' + text };
    case 'reopen':
        return { line: setMarker(line, ' '), message: 'Reopen: ' + text };
    case 'snooze':
        return dated(setNotBefore(text, when), 'Snooze: ', when, 'until ');
    case 'unsnooze':
        return dated(setNotBefore(text, null), 'Unsnooze: ', null);
    case 'due':
        return dated(setDue(text, when), 'Due: ', when, 'due ');
    case 'undue':
        return dated(setDue(text, null), 'Remove due: ', null);
    }
    throw new Error('Unknown action ' + action);
}

// The open items as the full list shows them with Hide done on (and Later
// on with includeSnoozed), for todo_items: [{id, line, text, section,
// parent?, due?, dueState?, notBefore?, snoozed?}]; text without the date
// groups, section = the heading above (null before the first), parent = the
// title of the task it is nested under. Only items under a heading containing
// `section` (case-insensitive) when given. later = the "Later (N)" count
// with Later off (within the section): snoozed items hidden, not counting
// those under another hidden one. overdue / dueToday count the shown items.
function openItems(lines, now, includeSnoozed, section) {
    const vis = listVisibility(lines, now, true, includeSnoozed);
    const plain = includeSnoozed ? listVisibility(lines, now, true, false) : vis;
    const want = section ? section.toLowerCase() : null;
    const items = [];
    let later = 0;
    let heading = null;
    let parents = []; // [{indent, title}] of the tasks above
    const when = (d) => d.date + (d.time ? ' ' + d.time : '');
    lines.forEach((line, i) => {
        const h = line.match(HEADING);
        if (h) {
            heading = h[2].trim();
            parents = [];
            return;
        }
        const task = line.match(TASK);
        if (!task) {
            return;
        }
        const indent = indentOf(line);
        parents = parents.filter((p) => p.indent < indent);
        const dates = taskDates(task[3]);
        const parent = parents.length ? parents[parents.length - 1].title : null;
        parents.push({ indent: indent, title: dates.title });
        if (want !== null && (heading === null || !heading.toLowerCase().includes(want))) {
            return;
        }
        later += plain.later[i] ? 1 : 0;
        if (!vis.shown[i] || task[2] !== ' ') {
            return;
        }
        const item = { id: itemId(i, line), line: i + 1, text: dates.title, section: heading };
        if (parent !== null) {
            item.parent = parent;
        }
        if (dates.due) {
            item.due = when(dates.due);
            item.dueState = dueState(line, now);
        }
        if (dates.notBefore) {
            item.notBefore = when(dates.notBefore);
        }
        if (!plain.shown[i]) {
            item.snoozed = true;
        }
        items.push(item);
    });
    return {
        items: items,
        later: later,
        overdue: items.filter((it) => it.dueState === 'overdue').length,
        dueToday: items.filter((it) => it.dueState === 'today').length,
    };
}

// todo_item_update: the file `content` (as it was at the caller's baseSha)
// with the item `id` changed by `action` (`until` "YYYY-MM-DD[ HH:MM]" for
// snooze and due). {content, line, message} (message with the list's title
// for lists other than main, like the list view's saves), or {error, code}.
function itemUpdate(content, listId, id, action, until) {
    if (!TASK_ACTIONS.includes(action)) {
        return { error: 'action must be one of ' + TASK_ACTIONS.join(', ') + '.', code: 400 };
    }
    if (typeof id !== 'string' || !/^[1-9][0-9]*-[0-9a-f]{8}$/.test(id)) {
        return { error: 'id is not valid (expected "<line>-<hash>" from todo_items).', code: 400 };
    }
    const when = action === 'snooze' || action === 'due' ? parseWhen(until) : null;
    if ((action === 'snooze' || action === 'due') && when === null) {
        return { error: 'until must be "YYYY-MM-DD" or "YYYY-MM-DD HH:MM".', code: 400 };
    }
    const lines = parseLines(content);
    const i = findItem(lines, id);
    if (i === -1) {
        return { error: 'No item ' + id + ' at baseSha: re-read with todo_items and use the new id.', code: 409 };
    }
    const change = taskAction(lines[i], action, when);
    lines[i] = change.line;
    return {
        content: lines.join('\n'),
        line: change.line,
        message: listId === 'main' ? change.message : todoListMessage(listId, [change.message]),
    };
}

// The other TODO lists in the repo, each shown at #/todo/<id> with the full
// list's UI (index.html). Online only: read and saved through the .md file
// API, no pending slot, not cached by sw.js, no archive, not on the dashboard.
// todo_items over MCP gets them from todoListPaths(); the list enum in
// routes.php must match (tests/todo-items-test.php).
const TODO_LISTS = {
    work: { path: 'work/TODO.md', title: 'Work TODO', button: 'work' },
};

// The list id for a location hash ('#/todo/work' -> 'work'), or null.
function todoListForHash(hash) {
    const m = /^#\/todo\/([a-z0-9-]+)$/.exec(hash);
    return m && Object.prototype.hasOwnProperty.call(TODO_LISTS, m[1]) ? m[1] : null;
}

// Commit message for a save of that list: its edits' messages (same words as
// TODO.md's, e.g. 'Check: <title>'), joined like the pending slot's, after
// the list's title: 'Work TODO: Check: a; Edit: b → c'.
function todoListMessage(id, messages) {
    return TODO_LISTS[id].title + ': ' + messages.join('; ');
}

// Repo path of every list for todo_items: main (TODO.md) and TODO_LISTS.
function todoListPaths() {
    const out = { main: 'TODO.md' };
    Object.keys(TODO_LISTS).forEach((id) => {
        out[id] = TODO_LISTS[id].path;
    });
    return out;
}

if (typeof module !== 'undefined') {
    module.exports = { TODO_LISTS, todoListForHash, todoListMessage, todoListPaths, listVisibility, locateLine, lineHash, itemId, findItem, setMarker, parseWhen, TASK_ACTIONS, taskAction, openItems, itemUpdate, HEADING, TASK, taskDates, setNotBefore, setDue, dueOptions, snoozeOptions, nowKey, isLater, dueState, parseLines, indentOf, isBlank, subtreeEnd, insertSibling, sectionEnd, pickTopTodo, subtaskCount, moveIndentRange, moveItem, diffText };
}
