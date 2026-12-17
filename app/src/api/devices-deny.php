<?php

// POST {ref}: deny (delete) a pending device request (see deviceDeny()).
$me = checkAuthAndGetDevice();
deviceRequireSameOrigin();
$data = readJsonBody();
jsonOut(deviceDeny($me, $data->ref ?? null, time()));
