<?php

// POST {path, baseSha, message}: delete a tracked .md file read at baseSha. See repoDeleteFile().
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_string($data->path ?? null) || !is_string($data->baseSha ?? null) || !is_string($data->message ?? null)) {
    throw new HttpException('path, baseSha and message are required strings.', 400);
}
jsonOut(repoDeleteFile($data->path, $data->baseSha, saveMessage($data->message, 'Delete ' . $data->path, $device)));
