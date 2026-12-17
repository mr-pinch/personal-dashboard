<?php

// POST {baseSha, content, message}: the client's full edited TODO.md and the
// commit it was edited from. See repoSaveFile().
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_string($data->baseSha ?? null) || !is_string($data->content ?? null) || !is_string($data->message ?? null)) {
    throw new HttpException('baseSha, content and message are required strings.', 400);
}
jsonOut(repoSaveFile(TODO_FILE, $data->baseSha, $data->content, saveMessage($data->message, 'Update TODO', $device)));
