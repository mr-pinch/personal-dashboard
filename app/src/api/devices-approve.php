<?php

// POST {ref, level, confirm?}: approve a pending device with a level (see deviceApprove()).
$me = checkAuthAndGetDevice();
deviceRequireSameOrigin();
$data = readJsonBody();
jsonOut(deviceApprove($me, $data->ref ?? null, $data->level ?? null, $data->confirm ?? null, time()));
