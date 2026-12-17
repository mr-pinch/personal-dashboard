<?php

// POST {ref}: revoke (delete) an approved device (see deviceRevoke()).
$me = checkAuthAndGetDevice();
deviceRequireSameOrigin();
$data = readJsonBody();
jsonOut(deviceRevoke($me, $data->ref ?? null, time()));
