<?php

// POST {id}: lock again. Only the app (not OAuth/MCP) may.
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_string($data->id ?? null)) {
    throw new HttpException('id must be a string.', 400);
}
if (isOAuthDevice($device)) {
    throw new HttpException('Unlocks can only be changed in the Personal Dashboard app.', 403);
}
jsonOut(unlockClose($data->id, (string)($device->deviceName ?? ''), time(), 'lock', $device));
