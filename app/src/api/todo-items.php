<?php

// GET ?list=main|work[&include_snoozed=true][&section=<text>]: the open items
// of a TODO list as the app's full list shows them (Hide done on, Later off
// unless include_snoozed): openItems() in todo-model.js, via todoModel().
// sha is the commit read at: send it as baseSha to todo_item_update.
checkAuthAndGetDevice();

$list = $_GET['list'] ?? 'main';
$path = todoListPath($list);
$section = $_GET['section'] ?? null;
if ($section !== null && !is_string($section)) {
    throw new HttpException('section must be a string.', 400);
}
$includeSnoozed = todoFlag($_GET['include_snoozed'] ?? false);

$read = withRepoLock(function () use ($path) {
    repoSync();
    requireMdFile($path);
    return array('sha' => repoHeadSha(), 'content' => file_get_contents(repoDir() . '/' . $path));
});
$items = todoModel(array('cmd' => 'items', 'content' => $read['content'], 'includeSnoozed' => $includeSnoozed, 'section' => $section));
jsonOut(array('list' => $list, 'path' => $path, 'sha' => $read['sha']) + $items);
