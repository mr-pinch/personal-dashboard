<?php

// POST {path, baseSha, content, message}: the client's full edited copy of a
// tracked .md file and the commit it was edited from. See repoSaveFile().
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_string($data->path ?? null) || !is_string($data->baseSha ?? null) || !is_string($data->content ?? null) || !is_string($data->message ?? null)) {
    throw new HttpException('path, baseSha, content and message are required strings.', 400);
}
jsonOut(repoSaveFile($data->path, $data->baseSha, $data->content, saveMessage($data->message, 'Update ' . $data->path, $device)));
