<?php

// POST /api/status/check {"service": "<id>" | null} -> runs the checks now, returns the matching GET.
// Runs under the shared status lock (statusCheckNow), so parallel calls queue up.
// Fresh: the servers run healthcheck again on request (up to ~45 s).
require_once __DIR__ . '/../common/status/api.php';

checkAuthAndGetDevice();
$body = readJsonBody();
if (!property_exists($body, 'service') || ($body->service !== null && !is_string($body->service))) {
    throw new HttpException('service must be a service id or null.', 400);
}
if ($body->service === null) {
    statusCheckNow(null, 60, true);
    jsonOut(statusAllView());
} else {
    $service = statusFindService($body->service);
    statusCheckNow($service['id'], 60, true);
    $saved = statusLoadAll();
    jsonOut(statusServiceDetail($service, $saved[$service['id']] ?? null));
}
