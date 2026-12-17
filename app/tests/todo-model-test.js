// Unit tests for src/frontend/todo-model.js. Run: node tests/todo-model-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const m = require('../src/frontend/todo-model.js');

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('ok   ' + name);
    } catch (error) {
        failures++;
        console.log('FAIL ' + name + '\n     ' + error.message.replace(/\n/g, '\n     '));
    }
}

function taskText(lines, i) {
    return lines[i].match(m.TASK)[3];
}

function top(content) {
    const lines = m.parseLines(content);
    const picked = m.pickTopTodo(lines);
    return {
        bigTicket: picked.bigTicket.map((i) => taskText(lines, i)),
        nextUp: picked.nextUp.map((i) => taskText(lines, i)),
    };
}

// An example TODO.md.
const example = fs.readFileSync(path.join(__dirname, 'fixtures/TODO-dashboard.md'), 'utf8');

test('parseLines splits on newlines', () => {
    assert.deepStrictEqual(m.parseLines('a\nb\n'), ['a', 'b', '']);
});

test('insertSibling above goes right before the item, same indent', () => {
    const lines = ['- [ ] A', '  - [x] B', '  - [ ] C'];
    m.insertSibling(lines, 1, 'New', false);
    assert.deepStrictEqual(lines, ['- [ ] A', '  - [ ] New', '  - [x] B', '  - [ ] C']);
});

test('insertSibling below goes after the item\'s sub-items', () => {
    const lines = ['- [ ] A', '  - [ ] A1', '  note', '', '- [ ] B'];
    m.insertSibling(lines, 0, 'New', true);
    assert.deepStrictEqual(lines, ['- [ ] A', '  - [ ] A1', '  note', '- [ ] New', '', '- [ ] B']);
});

test('insertSibling below stays inside the section and keeps a tab indent', () => {
    const lines = ['- [ ] A', '\t- [ ] A1', '## Next'];
    m.insertSibling(lines, 1, 'New', true);
    assert.deepStrictEqual(lines, ['- [ ] A', '\t- [ ] A1', '\t- [ ] New', '## Next']);
});

test('pickTopTodo on the example TODO', () => {
    const t = top(example);
    assert.deepStrictEqual(t.bigTicket, ['New kitchen']);
    assert.deepStrictEqual(t.nextUp, ['Clean gutters', 'Fix fence', 'Insure trailer', 'Home automation']);
});

test('pickTopTodo skips done items and sub-items', () => {
    const t = top([
        '## TODO',
        '- [x] Done one',
        '- [ ] First',
        '  - [ ] Child of first',
        '- [X] Done two',
        '- [ ] Second',
    ].join('\n'));
    assert.deepStrictEqual(t.nextUp, ['First', 'Second']);
});

test('pickTopTodo: big ticket section all done -> no big ticket, next up still 4', () => {
    const content = example.replace('- [ ] New kitchen', '- [x] New kitchen').replace('- [ ] Build a shed', '- [x] Build a shed');
    const t = top(content);
    assert.deepStrictEqual(t.bigTicket, []);
    assert.deepStrictEqual(t.nextUp, ['Clean gutters', 'Fix fence', 'Insure trailer', 'Home automation']);
});

test('pickTopTodo: item above any heading counts as next up', () => {
    const t = top([
        '- [ ] Loose item',
        '# TODO',
        '## Big Ticket items',
        '- [ ] Big one',
        '- [ ] Big two',
        '## RECURRING',
        '- [ ] Monthly thing',
        '## Other',
        '- [ ] Other item',
    ].join('\n'));
    assert.deepStrictEqual(t.bigTicket, ['Big one']);
    assert.deepStrictEqual(t.nextUp, ['Loose item', 'Other item']);
});

test('pickTopTodo: at most 4 next up, in file order across sections', () => {
    const t = top(['## A', '- [ ] 1', '- [ ] 2', '## B', '- [ ] 3', '- [ ] 4', '- [ ] 5'].join('\n'));
    assert.deepStrictEqual(t.nextUp, ['1', '2', '3', '4']);
});

test('TASK reads the dropped marker [-]', () => {
    const t = '  - [-] Not doing this'.match(m.TASK);
    assert.deepStrictEqual([t[1], t[2], t[3]], ['  ', '-', 'Not doing this']);
    assert.strictEqual('- [?] Nope'.match(m.TASK), null);
});

test('pickTopTodo skips dropped items', () => {
    assert.deepStrictEqual(top('## Work\n- [-] Dropped\n- [ ] Open\n'), { bigTicket: [], nextUp: ['Open'] });
});

test('subtaskCount: dropped sub-items count as finished', () => {
    const lines = ['- [ ] A', '  - [-] B', '  - [ ] C', '  - [x] D'];
    assert.deepStrictEqual(m.subtaskCount(lines, 0), { open: 1, total: 3 });
});

test('subtaskCount', () => {
    const lines = m.parseLines(example);
    assert.deepStrictEqual(m.subtaskCount(lines, lines.indexOf('- [ ] Fix fence')), { open: 3, total: 3 });
    assert.deepStrictEqual(m.subtaskCount(lines, lines.indexOf('- [ ] Home automation')), { open: 1, total: 3 });
    assert.deepStrictEqual(m.subtaskCount(lines, lines.indexOf('- [ ] Clean gutters')), { open: 0, total: 0 });
});

test('subtaskCount counts nested task lines', () => {
    const lines = ['- [ ] Parent', '  - [x] A', '    - [ ] A1', '  note', '  - [ ] B', '- [ ] Next'];
    assert.deepStrictEqual(m.subtaskCount(lines, 0), { open: 2, total: 3 });
});

test('subtreeEnd / sectionEnd / indentOf moved as-is', () => {
    const lines = ['## H', '- [ ] A', '  - [ ] A1', '', '- [ ] B', '', '## H2'];
    assert.strictEqual(m.subtreeEnd(lines, 1), 3);
    assert.strictEqual(m.sectionEnd(lines, 0), 5);
    assert.strictEqual(m.indentOf('\t- x'), 2);
});

test('diffText: changed line with context, far lines left out', () => {
    const a = ['h', '1', '2', '3', '- [ ] x', '4', '5', '6', 'end'].join('\n');
    const b = ['h', '1', '2', '3', '- [x] x', '4', '5', '6', 'end'].join('\n');
    assert.strictEqual(m.diffText(a, b, 1), [
        '@@ line 5',
        '  3',
        '- - [ ] x',
        '+ - [x] x',
        '  4',
    ].join('\n'));
});

test('diffText: added lines, two hunks', () => {
    const a = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n');
    const b = ['a', 'new', 'b', 'c', 'd', 'e', 'f', 'g', 'tail'].join('\n');
    assert.strictEqual(m.diffText(a, b, 1), [
        '@@ line 2',
        '  a',
        '+ new',
        '  b',
        '@@ line 9',
        '  g',
        '+ tail',
    ].join('\n'));
});

test('diffText: no change -> empty', () => {
    assert.strictEqual(m.diffText('a\nb', 'a\nb'), '');
});

const moveFixture = [
    '## A',          // 0
    '- [ ] a1',      // 1
    '  - [ ] a1x',   // 2
    '    note',      // 3
    '- [ ] a2',      // 4
    '',              // 5
    '## B',          // 6
    '- [ ] b1',      // 7
    '',              // 8
];

test('moveItem: down past a sibling, subtree comes along', () => {
    assert.deepStrictEqual(m.moveItem(moveFixture, 1, 5, 0), [
        '## A', '- [ ] a2', '- [ ] a1', '  - [ ] a1x', '    note', '', '## B', '- [ ] b1', '',
    ]);
});

test('moveItem: up into another section', () => {
    assert.deepStrictEqual(m.moveItem(moveFixture, 7, 1, 0), [
        '## A', '- [ ] b1', '- [ ] a1', '  - [ ] a1x', '    note', '- [ ] a2', '', '## B', '',
    ]);
});

test('moveItem: re-indents the subtree', () => {
    assert.deepStrictEqual(m.moveItem(moveFixture, 1, 7, 2).slice(3, 7), [
        '## B', '  - [ ] a1', '    - [ ] a1x', '      note',
    ]);
    assert.deepStrictEqual(m.moveItem(moveFixture, 2, 4, 0).slice(1, 5), [
        '- [ ] a1', '- [ ] a1x', '  note', '- [ ] a2',
    ]);
});

test('moveItem: in place is unchanged, into itself throws', () => {
    assert.deepStrictEqual(m.moveItem(moveFixture, 1, 1, 0), moveFixture);
    assert.deepStrictEqual(m.moveItem(moveFixture, 1, 4, 0), moveFixture);
    assert.throws(() => m.moveItem(moveFixture, 1, 2, 0));
});

test('moveIndentRange', () => {
    // Before a2: top level up to a child of a1x (the note above is at 4).
    assert.deepStrictEqual(m.moveIndentRange(moveFixture, 7, 4), { min: 0, max: 4 });
    // Before a1x: must be a child of a1.
    assert.deepStrictEqual(m.moveIndentRange(moveFixture, 7, 2), { min: 2, max: 2 });
    // End of section A (after a2): top level or child of a2.
    assert.deepStrictEqual(m.moveIndentRange(moveFixture, 7, 5), { min: 0, max: 2 });
    // First in section B: top level only.
    assert.deepStrictEqual(m.moveIndentRange(moveFixture, 1, 7), { min: 0, max: 0 });
    // a1 at its own place: its own lines are skipped.
    assert.deepStrictEqual(m.moveIndentRange(moveFixture, 1, 1), { min: 0, max: 0 });
    // a1x right after itself: child of a1 or top level.
    assert.deepStrictEqual(m.moveIndentRange(moveFixture, 2, 4), { min: 0, max: 2 });
});

test('taskDates: not before + due, ISO, optional time', () => {
    const d = m.taskDates('(not before 2027-01-01) (due 2027-02-10 14:30) MVA-oppgave');
    assert.deepStrictEqual(d.notBefore, { date: '2027-01-01', time: null });
    assert.deepStrictEqual(d.due, { date: '2027-02-10', time: '14:30' });
    assert.strictEqual(d.title, 'MVA-oppgave');
    assert.deepStrictEqual(m.taskDates('(due 2027-02-10) (not before 2027-01-01 08:00) X'),
        { notBefore: { date: '2027-01-01', time: '08:00' }, due: { date: '2027-02-10', time: null }, title: 'X' });
});

test('taskDates: done-date prefix is not a date prefix and stays in the text', () => {
    assert.deepStrictEqual(m.taskDates('(03.10.2026) koble opp'), { notBefore: null, due: null, title: '(03.10.2026) koble opp' });
    const d = m.taskDates('(24.11.2026) (due 2026-11-30) Kjøpe');
    assert.deepStrictEqual(d.due, { date: '2026-11-30', time: null });
    assert.strictEqual(d.title, '(24.11.2026) Kjøpe');
});

test('taskDates: non-ISO, impossible or non-leading groups stay text', () => {
    const none = (text) => assert.deepStrictEqual(m.taskDates(text), { notBefore: null, due: null, title: text });
    none('(due 10.02.2027) X');
    none('(due 2027-02-30) X');
    none('(due 2027-02-10 24:00) X');
    none('(due 2027-02-10 9:30) X');
    none('(not before 2027-1-1) X');
    none('Tur (due 2027-02-10)');
    none('(Due 2027-02-10) X');
    const twice = m.taskDates('(due 2027-02-10) (due 2027-03-10) X');
    assert.strictEqual(twice.due.date, '2027-02-10');
    assert.strictEqual(twice.title, '(due 2027-03-10) X');
});

test('nowKey is local YYYY-MM-DD HH:MM', () => {
    assert.strictEqual(m.nowKey(new Date(2027, 0, 5, 7, 3)), '2027-01-05 07:03');
});

test('isLater: hidden until the not-before date (00:00) or time', () => {
    const line = '- [ ] (not before 2027-01-01) X';
    assert.strictEqual(m.isLater(line, '2026-12-31 23:59'), true);
    assert.strictEqual(m.isLater(line, '2027-01-01 00:00'), false);
    const timed = '  - [ ] (not before 2027-01-01 14:30) X';
    assert.strictEqual(m.isLater(timed, '2027-01-01 14:29'), true);
    assert.strictEqual(m.isLater(timed, '2027-01-01 14:30'), false);
    assert.strictEqual(m.isLater('- [ ] (due 2027-01-01) X', '2020-01-01 00:00'), false);
    assert.strictEqual(m.isLater('Note (not before 2027-01-01)', '2020-01-01 00:00'), false);
});

test('dueState: later / today / overdue, none when finished', () => {
    const line = '- [ ] (due 2027-02-10) X';
    assert.strictEqual(m.dueState(line, '2027-02-09 23:59'), 'later');
    assert.strictEqual(m.dueState(line, '2027-02-10 23:59'), 'today');
    assert.strictEqual(m.dueState(line, '2027-02-11 00:00'), 'overdue');
    const timed = '- [ ] (due 2027-02-10 14:30) X';
    assert.strictEqual(m.dueState(timed, '2027-02-10 14:29'), 'today');
    assert.strictEqual(m.dueState(timed, '2027-02-10 14:30'), 'overdue');
    assert.strictEqual(m.dueState('- [x] (due 2027-02-10) X', '2028-01-01 00:00'), null);
    assert.strictEqual(m.dueState('- [-] (due 2027-02-10) X', '2028-01-01 00:00'), null);
    assert.strictEqual(m.dueState('- [ ] X', '2028-01-01 00:00'), null);
});

test('pickTopTodo and subtaskCount skip not-yet items when given now', () => {
    const lines = m.parseLines([
        '## TODO',
        '- [ ] (not before 2027-01-01) MVA',
        '- [ ] Now',
        '  - [ ] (not before 2027-01-01) Later sub',
        '    - [ ] Under later sub',
        '  - [ ] Open sub',
    ].join('\n'));
    assert.deepStrictEqual(m.pickTopTodo(lines, '2026-12-01 10:00').nextUp, [2]);
    assert.deepStrictEqual(m.pickTopTodo(lines, '2027-01-01 10:00').nextUp, [1, 2]);
    assert.deepStrictEqual(m.pickTopTodo(lines).nextUp, [1, 2]);
    assert.deepStrictEqual(m.subtaskCount(lines, 2, '2026-12-01 10:00'), { open: 1, total: 1 });
    assert.deepStrictEqual(m.subtaskCount(lines, 2), { open: 3, total: 3 });
});

test('setNotBefore: sets, replaces and removes, keeps due and done-date', () => {
    const nb = { date: '2026-12-04', time: '16:00' };
    assert.strictEqual(m.setNotBefore('MVA', nb), '(not before 2026-12-04 16:00) MVA');
    assert.strictEqual(m.setNotBefore('(due 2027-02-10) (not before 2027-01-01) MVA', nb), '(not before 2026-12-04 16:00) (due 2027-02-10) MVA');
    assert.strictEqual(m.setNotBefore('(not before 2027-01-01) (due 2027-02-10 14:30) MVA', null), '(due 2027-02-10 14:30) MVA');
    assert.strictEqual(m.setNotBefore('(24.11.2026) X', { date: '2027-01-01', time: null }), '(not before 2027-01-01) (24.11.2026) X');
    assert.strictEqual(m.setNotBefore('X', null), 'X');
});

test('snoozeOptions: this weekend (what is left), next Monday, next weekend', () => {
    const at = (date) => m.snoozeOptions(date).map((row) => row.title + ': ' + row.options.map((o) => o.label + ' ' + o.date + ' ' + o.time).join(', '));
    // Monday 2026-11-23 10:00: all of this weekend.
    assert.deepStrictEqual(at(new Date(2026, 10, 23, 10, 0)), [
        'This weekend: Friday 2026-11-27 16:00, Saturday 2026-11-28 07:00, Sunday 2026-11-29 07:00',
        'Next week: Monday 2026-11-30 16:00',
        'Next weekend: Friday 2026-12-04 16:00, Saturday 2026-12-05 07:00, Sunday 2026-12-06 07:00']);
    // Saturday 2026-11-28 10:00: only Sunday left this weekend.
    assert.deepStrictEqual(at(new Date(2026, 10, 28, 10, 0)), [
        'This weekend: Sunday 2026-11-29 07:00',
        'Next week: Monday 2026-11-30 16:00',
        'Next weekend: Friday 2026-12-04 16:00, Saturday 2026-12-05 07:00, Sunday 2026-12-06 07:00']);
    // Friday 15:59 keeps Friday 16:00; at 16:00 it is gone.
    assert.strictEqual(at(new Date(2026, 10, 27, 15, 59))[0], 'This weekend: Friday 2026-11-27 16:00, Saturday 2026-11-28 07:00, Sunday 2026-11-29 07:00');
    assert.strictEqual(at(new Date(2026, 10, 27, 16, 0))[0], 'This weekend: Saturday 2026-11-28 07:00, Sunday 2026-11-29 07:00');
    // Sunday 2026-11-29 08:00: no this-weekend row; next week is tomorrow.
    assert.deepStrictEqual(at(new Date(2026, 10, 29, 8, 0)), [
        'Next week: Monday 2026-11-30 16:00',
        'Next weekend: Friday 2026-12-04 16:00, Saturday 2026-12-05 07:00, Sunday 2026-12-06 07:00']);
    // Year rollover: Thursday 2026-12-31.
    assert.deepStrictEqual(at(new Date(2026, 11, 31, 12, 0))[1], 'Next week: Monday 2027-01-04 16:00');
});

test('setDue: sets, replaces and removes, keeps not-before', () => {
    assert.strictEqual(m.setDue('MVA', { date: '2027-02-10', time: null }), '(due 2027-02-10) MVA');
    assert.strictEqual(m.setDue('(due 2027-02-10) (not before 2027-01-01) MVA', { date: '2027-03-01', time: '14:30' }),
        '(not before 2027-01-01) (due 2027-03-01 14:30) MVA');
    assert.strictEqual(m.setDue('(not before 2027-01-01) (due 2027-02-10) MVA', null), '(not before 2027-01-01) MVA');
    assert.strictEqual(m.setDue('(24.11.2026) X', { date: '2027-01-01', time: null }), '(due 2027-01-01) (24.11.2026) X');
});

test('dueOptions: today, tomorrow, Friday, next Monday, no repeats', () => {
    const at = (date) => m.dueOptions(date).map((o) => o.label + ' ' + o.date);
    // Monday 2026-11-23
    assert.deepStrictEqual(at(new Date(2026, 10, 23, 10)), ['Today 2026-11-23', 'Tomorrow 2026-11-24', 'Friday 2026-11-27', 'Next Monday 2026-11-30']);
    // Thursday: tomorrow is Friday
    assert.deepStrictEqual(at(new Date(2026, 10, 26, 10)), ['Today 2026-11-26', 'Tomorrow 2026-11-27', 'Next Monday 2026-11-30']);
    // Friday: today is Friday
    assert.deepStrictEqual(at(new Date(2026, 10, 27, 10)), ['Today 2026-11-27', 'Tomorrow 2026-11-28', 'Next Monday 2026-11-30']);
    // Saturday: next Friday, after next Monday (date order)
    assert.deepStrictEqual(at(new Date(2026, 10, 28, 10)), ['Today 2026-11-28', 'Tomorrow 2026-11-29', 'Next Monday 2026-11-30', 'Friday 2026-12-04']);
    // Sunday: tomorrow is next Monday
    assert.deepStrictEqual(at(new Date(2026, 10, 29, 10)), ['Today 2026-11-29', 'Tomorrow 2026-11-30', 'Friday 2026-12-04']);
});

test('todoListForHash: known lists only, exact hash', () => {
    assert.strictEqual(m.todoListForHash('#/todo/work'), 'work');
    assert.strictEqual(m.todoListForHash('#/todo'), null);
    assert.strictEqual(m.todoListForHash('#/todo/nope'), null);
    assert.strictEqual(m.todoListForHash('#/todo/work/x'), null);
    assert.strictEqual(m.todoListForHash('#/todo/constructor'), null);
    assert.strictEqual(m.TODO_LISTS.work.path, 'work/TODO.md');
});

test('todoListMessage: list title, then the edits joined like the pending slot', () => {
    assert.strictEqual(m.todoListMessage('work', ['Check: a']), 'Work TODO: Check: a');
    assert.strictEqual(m.todoListMessage('work', ['Check: a', 'Edit: b → c']), 'Work TODO: Check: a; Edit: b → c');
});

// ---- shared by the full list and the todo_items / todo_item_update MCP tools ----

const ITEMS_TODO = [
    '# TODO',
    '',
    '- [ ] Before any section',
    '',
    '## Work',
    '- [ ] (due 2026-11-30) Overdue thing',
    '  - [ ] Child of overdue',
    '  Note line, not a task',
    '- [x] (24.11.2026) Done thing',
    '  - [ ] Open child of done',
    '- [-] Dropped thing',
    '- [ ] (not before 2026-12-05) Snoozed parent',
    '  - [ ] (not before 2026-12-09) Snoozed child',
    '- [ ] (not before 2026-12-01 13:00) Snooze just over',
    '* [ ] (due 2026-12-01 18:00) Star bullet, due today',
    '',
    '## Home',
    '- [ ] Paint',
    '\t- [X] Tabbed done',
    '',
];
const ITEMS_NOW = '2026-12-01 13:05';

test('listVisibility: Hide done / Later, subtrees go along', () => {
    const shown = (hideDone, showLater) => m.listVisibility(ITEMS_TODO, ITEMS_NOW, hideDone, showLater).shown
        .map((s, i) => (s && m.TASK.test(ITEMS_TODO[i]) ? i : null)).filter((i) => i !== null);
    assert.deepStrictEqual(shown(false, true), [2, 5, 6, 8, 9, 10, 11, 12, 13, 14, 17, 18]);
    assert.deepStrictEqual(shown(true, false), [2, 5, 6, 13, 14, 17]);
    assert.deepStrictEqual(shown(true, true), [2, 5, 6, 11, 12, 13, 14, 17]);
    // The "Later (N)" count: with Later off only the top snoozed item; on, the nested one shows and counts too.
    assert.strictEqual(m.listVisibility(ITEMS_TODO, ITEMS_NOW, true, false).laterCount, 1);
    assert.strictEqual(m.listVisibility(ITEMS_TODO, ITEMS_NOW, true, true).laterCount, 2);
});

test('openItems: open items as the list shows them', () => {
    const r = m.openItems(ITEMS_TODO, ITEMS_NOW, false, null);
    assert.deepStrictEqual(r.items.map((it) => it.text), ['Before any section', 'Overdue thing', 'Child of overdue', 'Snooze just over', 'Star bullet, due today', 'Paint']);
    assert.deepStrictEqual(r.items[0], { id: m.itemId(2, ITEMS_TODO[2]), line: 3, text: 'Before any section', section: 'TODO' });
    assert.deepStrictEqual(r.items[1], { id: m.itemId(5, ITEMS_TODO[5]), line: 6, text: 'Overdue thing', section: 'Work', due: '2026-11-30', dueState: 'overdue' });
    assert.strictEqual(r.items[2].parent, 'Overdue thing');
    assert.strictEqual(r.items[3].notBefore, '2026-12-01 13:00');
    assert.strictEqual(r.items[3].snoozed, undefined);
    assert.deepStrictEqual([r.items[4].due, r.items[4].dueState], ['2026-12-01 18:00', 'today']);
    assert.deepStrictEqual([r.later, r.overdue, r.dueToday], [1, 1, 1]);
});

test('openItems: include_snoozed marks them, section filter', () => {
    const r = m.openItems(ITEMS_TODO, ITEMS_NOW, true, null);
    assert.deepStrictEqual(r.items.filter((it) => it.snoozed).map((it) => [it.text, it.parent || null, it.notBefore]),
        [['Snoozed parent', null, '2026-12-05'], ['Snoozed child', 'Snoozed parent', '2026-12-09']]);
    assert.strictEqual(r.later, 1);
    assert.deepStrictEqual(m.openItems(ITEMS_TODO, ITEMS_NOW, false, 'HOME').items.map((it) => it.text), ['Paint']);
    assert.strictEqual(m.openItems(ITEMS_TODO, ITEMS_NOW, false, 'home').later, 0);
    assert.strictEqual(m.openItems(ITEMS_TODO, ITEMS_NOW, false, 'wor').items.length, 4);
});

test('itemId / findItem: by line, then by hash when lines moved', () => {
    const id = m.itemId(17, '- [ ] Paint');
    assert.match(id, /^18-[0-9a-f]{8}$/);
    assert.strictEqual(m.findItem(ITEMS_TODO, id), 17);
    assert.strictEqual(m.findItem(['- [ ] New'].concat(ITEMS_TODO), id), 18);
    assert.strictEqual(m.findItem(['- [ ] Other'], id), -1);
    assert.strictEqual(m.findItem(['## Paint'], m.itemId(0, '## Paint')), -1, 'headings are not items');
    assert.strictEqual(m.findItem(ITEMS_TODO, '../x'), -1);
    assert.strictEqual(m.locateLine(['a', 'b'], 5, (l) => l === 'b'), 1);
});

test('parseWhen: the date prefix rules', () => {
    assert.deepStrictEqual(m.parseWhen('2027-02-10'), { date: '2027-02-10', time: null });
    assert.deepStrictEqual(m.parseWhen(' 2027-02-10 14:30 '), { date: '2027-02-10', time: '14:30' });
    ['2027-02-30', '2027-2-1', '2027-02-10 24:00', '2027-02-10 X', '', null].forEach((v) => assert.strictEqual(m.parseWhen(v), null, String(v)));
});

test('taskAction: the app\'s line changes and commit wording', () => {
    const line = '  - [ ] (due 2027-02-10) (24.11.2026) MVA';
    assert.deepStrictEqual(m.taskAction(line, 'check'), { line: '  - [x] (due 2027-02-10) (24.11.2026) MVA', message: 'Check: (due 2027-02-10) (24.11.2026) MVA' });
    assert.deepStrictEqual(m.taskAction('- [X] X', 'uncheck'), { line: '- [ ] X', message: 'Uncheck: X' });
    assert.deepStrictEqual(m.taskAction('- [-] X', 'uncheck'), { line: '- [ ] X', message: 'Reopen: X' });
    assert.deepStrictEqual(m.taskAction('- [ ] X', 'drop'), { line: '- [-] X', message: 'Drop: X' });
    assert.deepStrictEqual(m.taskAction('- [-] X', 'reopen'), { line: '- [ ] X', message: 'Reopen: X' });
    assert.deepStrictEqual(m.taskAction(line, 'snooze', { date: '2026-12-04', time: '16:00' }),
        { line: '  - [ ] (not before 2026-12-04 16:00) (due 2027-02-10) (24.11.2026) MVA', message: 'Snooze: (24.11.2026) MVA (until 2026-12-04 16:00)' });
    assert.deepStrictEqual(m.taskAction('- [ ] (not before 2027-01-01) (due 2027-02-10) X', 'unsnooze'), { line: '- [ ] (due 2027-02-10) X', message: 'Unsnooze: X' });
    assert.deepStrictEqual(m.taskAction('- [ ] (due 2027-02-10) (not before 2027-01-01) X', 'due', { date: '2027-03-01', time: null }),
        { line: '- [ ] (not before 2027-01-01) (due 2027-03-01) X', message: 'Due: X (due 2027-03-01)' });
    assert.deepStrictEqual(m.taskAction('- [ ] (due 2027-02-10) X', 'undue'), { line: '- [ ] X', message: 'Remove due: X' });
    assert.strictEqual(m.taskAction('## Not a task', 'check'), null);
});

test('itemUpdate: one line changed, errors with codes', () => {
    const content = ITEMS_TODO.join('\n');
    const id = m.itemId(17, '- [ ] Paint');
    const r = m.itemUpdate(content, 'main', id, 'check');
    assert.deepStrictEqual(m.parseLines(r.content).filter((l, i) => l !== ITEMS_TODO[i]), ['- [x] Paint']);
    assert.deepStrictEqual([r.line, r.message], ['- [x] Paint', 'Check: Paint']);
    assert.strictEqual(m.itemUpdate(content, 'work', id, 'check').message, 'Work TODO: Check: Paint');
    assert.strictEqual(m.itemUpdate(content, 'main', id, 'snooze', '2026-12-04').line, '- [ ] (not before 2026-12-04) Paint');
    assert.strictEqual(m.itemUpdate(content, 'main', id, 'delete').code, 400);
    assert.strictEqual(m.itemUpdate(content, 'main', 'x', 'check').code, 400);
    assert.strictEqual(m.itemUpdate(content, 'main', id, 'snooze', '2026-02-30').code, 400);
    assert.strictEqual(m.itemUpdate(content, 'main', '18-00000000', 'check').code, 409);
});

test('todoListPaths: main plus TODO_LISTS', () => {
    assert.deepStrictEqual(m.todoListPaths(), { main: 'TODO.md', work: 'work/TODO.md' });
});

if (failures > 0) {
    console.log(failures + ' todo-model test(s) failed.');
    process.exit(1);
}
console.log('All todo-model tests OK.');
