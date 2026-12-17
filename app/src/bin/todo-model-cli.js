// Runs the app's TODO model (src/frontend/todo-model.js, the code the GUI
// uses) for the PHP API: todo_items / todo_item_update over MCP. One JSON
// request on stdin, one JSON answer on stdout. Called by todoModel() in
// src/common/todo-items.php, with TZ=Europe/Oslo so "now" is local time as on
// the user's devices.
//   {cmd: 'lists'}                                -> {main: 'TODO.md', work: ...}
//   {cmd: 'actions'}                              -> TASK_ACTIONS (tests)
//   {cmd: 'items', content, includeSnoozed, section, now?}
//                                                 -> {now, items, later, overdue, dueToday}
//   {cmd: 'update', content, list, id, action, until?}
//                                                 -> {content, line, message} | {error, code}
'use strict';

const m = require('../frontend/todo-model.js');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    input += chunk;
});
process.stdin.on('end', () => {
    const req = JSON.parse(input);
    let out;
    if (req.cmd === 'lists') {
        out = m.todoListPaths();
    } else if (req.cmd === 'actions') {
        out = m.TASK_ACTIONS;
    } else if (req.cmd === 'items') {
        const now = req.now || m.nowKey(new Date());
        out = Object.assign({ now: now }, m.openItems(m.parseLines(req.content), now, !!req.includeSnoozed, req.section || null));
    } else if (req.cmd === 'update') {
        out = m.itemUpdate(req.content, req.list, req.id, req.action, req.until);
    } else {
        out = { error: 'Unknown cmd.', code: 500 };
    }
    process.stdout.write(JSON.stringify(out));
});
