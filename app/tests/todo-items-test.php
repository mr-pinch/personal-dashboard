<?php

// Tests for src/common/todo-items.php: the PHP side only hands the work to the
// app's TODO model (todo-model.js, rules tested in tests/todo-model-test.js)
// through node. Needs node on PATH. Run: php tests/todo-items-test.php

if (!class_exists('HttpException')) {
    class HttpException extends Exception {
    }
}
require __DIR__ . '/../src/common/todo-items.php';
require __DIR__ . '/../src/common/routes.php';

$failures = 0;

function check($name, $expected, $actual) {
    global $failures;
    if ($expected === $actual) {
        echo "ok   $name\n";
    } else {
        $failures++;
        echo "FAIL $name\n  expected: " . var_export($expected, true) . "\n  actual:   " . var_export($actual, true) . "\n";
    }
}

function httpCode(callable $fn) {
    try {
        $fn();
        return null;
    } catch (HttpException $e) {
        return $e->getCode();
    }
}

$todo = "# TODO\n\n## Work\n- [ ] (due 2026-11-30) Late\n- [x] Done\n- [ ] (not before 2099-01-01) Later\n\n## Home\n- [ ] Paint ø\n";
$r = todoModel(array('cmd' => 'items', 'content' => $todo, 'includeSnoozed' => false, 'section' => null, 'now' => '2026-12-01 13:05'));
check('items via node', array('Late', 'Paint ø'), array_column($r['items'], 'text'));
check('items: counts', array(1, 1, 0), array($r['later'], $r['overdue'], $r['dueToday']));
check('items: now passed through', '2026-12-01 13:05', $r['now']);
check('items: section filter', array('Paint ø'), array_column(todoModel(array('cmd' => 'items', 'content' => $todo, 'section' => 'home'))['items'], 'text'));
check('now is Oslo time', 1, preg_match('/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/', todoModel(array('cmd' => 'items', 'content' => ''))['now']));
$expectedNow = (new DateTimeImmutable('now', new DateTimeZone('Europe/Oslo')))->format('Y-m-d H:i');
check('now = Europe/Oslo clock', $expectedNow, todoModel(array('cmd' => 'items', 'content' => ''))['now']);

$id = $r['items'][1]['id'];
$u = todoModel(array('cmd' => 'update', 'content' => $todo, 'list' => 'work', 'id' => $id, 'action' => 'check'));
check('update via node', array('- [x] Paint ø', 'Work TODO: Check: Paint ø'), array($u['line'], $u['message']));
check('update: only that line', str_replace('- [ ] Paint ø', '- [x] Paint ø', $todo), $u['content']);
check('update: unknown id -> 409', 409, httpCode(fn() => todoModel(array('cmd' => 'update', 'content' => $todo, 'list' => 'main', 'id' => '9-00000000', 'action' => 'check'))));
check('update: bad action -> 400', 400, httpCode(fn() => todoModel(array('cmd' => 'update', 'content' => $todo, 'list' => 'main', 'id' => $id, 'action' => 'nope'))));

check('list path', 'work/TODO.md', todoListPath('work'));
check('unknown list -> 400', 400, httpCode(fn() => todoListPath('nope')));
check('list not a string -> 400', 400, httpCode(fn() => todoListPath(array('main'))));
check('flag', array(true, true, true, false, false, false), array_map('todoFlag', array(true, 'true', '1', 'false', '0', null)));

// The route's list enum matches the model's lists (TODO_LISTS + main).
$lists = array_keys(todoModel(array('cmd' => 'lists')));
$byFile = array_column(apiRoutes(), null, 'file');
check('todo_items list enum', $lists, $byFile['todo-items.php']['tool']['inputSchema']['properties']['list']['enum']);
check('todo_item_update list enum', $lists, $byFile['todo-item-update.php']['tool']['inputSchema']['properties']['list']['enum']);
check('todo_item_update action enum = TASK_ACTIONS', todoModel(array('cmd' => 'actions')),
    $byFile['todo-item-update.php']['tool']['inputSchema']['properties']['action']['enum']);

if ($failures > 0) {
    echo "$failures failure(s)\n";
    exit(1);
}
echo "All todo-items tests passed.\n";
