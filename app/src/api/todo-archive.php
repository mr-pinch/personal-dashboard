<?php

// POST {apply}: archive finished top-level TODO items to archive/YYYY-MM.md.
// apply false: preview only. See repoArchiveTodo() in common/archive.php.
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_bool($data->apply ?? null)) {
    throw new HttpException('apply is a required boolean.', 400);
}
jsonOut(repoArchiveTodo($data->apply, $device));
