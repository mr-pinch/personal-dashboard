<?php

// POST {list, id, baseSha, action, until?}: change one item of a TODO list the
// way the app's buttons do (taskAction() in todo-model.js, via todoModel()),
// without sending the whole file. The line is changed in the file as it was
// at baseSha and saved through repoSaveFile(), so the merge, 409 and replay
// rules are todo_save's.
$device = checkAuthAndGetDevice();
$data = readJsonBody();

foreach (array('id', 'baseSha', 'action') as $field) {
    if (!is_string($data->$field ?? null)) {
        throw new HttpException('id, baseSha and action are required strings.', 400);
    }
}
$list = $data->list ?? 'main';
$path = todoListPath($list);
$base = withRepoLock(function () use ($path, $data) {
    repoSync();
    requireMdFile($path);
    return fileAtCommit($path, $data->baseSha);
});
$until = $data->until ?? null;
$edit = todoModel(array('cmd' => 'update', 'content' => $base, 'list' => $list, 'id' => $data->id, 'action' => $data->action, 'until' => is_string($until) ? $until : null));
$saved = repoSaveFile($path, $data->baseSha, $edit['content'], saveMessage($edit['message'], $edit['message'], $device));
unset($saved['content']);
jsonOut($saved + array('list' => $list, 'path' => $path, 'line' => $edit['line'], 'message' => $edit['message']));
