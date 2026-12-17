<?php

// POST {id, minutes}: unlock for that long. Only the app (not OAuth/MCP) may; see unlockOpen().
$device = checkAuthAndGetDevice();
$data = readJsonBody();

if (!is_string($data->id ?? null)) {
    throw new HttpException('id must be a string.', 400);
}
if (!is_int($data->minutes ?? null)) {
    throw new HttpException('minutes must be an integer.', 400);
}
jsonOut(unlockOpen($data->id, $data->minutes, $device, time()));
