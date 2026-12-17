<?php

// GET /api/status/<id> -> one service plus raw responses and endpoints. $statusServiceId is set by the router.
require_once __DIR__ . '/../common/status/api.php';

checkAuthAndGetDevice();
$service = statusFindService($statusServiceId);
$saved = statusLoadAll();
jsonOut(statusServiceDetail($service, $saved[$service['id']] ?? null));
