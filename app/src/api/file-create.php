<?php

// POST {path, content, message}: create a new .md file. See repoCreateFile().
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_string($data->path ?? null) || !is_string($data->content ?? null) || !is_string($data->message ?? null)) {
    throw new HttpException('path, content and message are required strings.', 400);
}
jsonOut(repoCreateFile($data->path, $data->content, saveMessage($data->message, 'Create ' . $data->path, $device)));
