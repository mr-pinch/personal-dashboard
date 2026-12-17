<?php

// Self-registers a device (NOT_YET) and returns its status. Approve in the
// app (#/devices) or with ./approve-device.sh. Never changes an existing device's status.
$data = readJsonBody();
validateDeviceId($data->deviceId ?? null);

$deviceFile = getDeviceFile($data->deviceId);
// A pending request that expired (DEVICE_REQUEST_LIFETIME, common/devices.php) is asked
// anew: same id, fresh time, name, IP and user agent. Never an approved device.
if (file_exists($deviceFile)) {
    $existing = json_decode(file_get_contents($deviceFile));
    if (is_object($existing) && ($existing->authenticated ?? null) === 'NOT_YET' && ($existing->source ?? '') !== 'oauth' && deviceRequestExpired($existing, time())) {
        unlink($deviceFile);
    }
}
if (!file_exists($deviceFile)) {
    if (!is_dir(deviceDir())) {
        mkdir(deviceDir(), 0777, true);
    }
    $device = new stdClass();
    $device->deviceId = strtolower($data->deviceId);
    $device->deviceName = (string)($data->deviceName ?? '');
    // Scrubbed: json_encode gives false on bad UTF-8, which would write an empty file.
    $device->userAgent = isset($_SERVER['HTTP_USER_AGENT']) ? mb_scrub($_SERVER['HTTP_USER_AGENT'], 'UTF-8') : null;
    $device->ipAddress = $_SERVER['REMOTE_ADDR'] ?? null;
    $device->authenticated = 'NOT_YET';
    // Shown to the approver; the approver picks the level that is granted.
    $device->requestedLevel = in_array($data->requestedLevel ?? null, array_keys(deviceLevels()), true) ? $data->requestedLevel : 'approved';
    $device->registeredAt = date('c');
    file_put_contents($deviceFile, json_encode($device, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    // The id is the device's bearer token: only its 8-char prefix goes to the log.
    logPerm('AUTHENTICATE', 'INFO', 'New device [' . substr($device->deviceId, 0, 8) . '] ' . $device->deviceName);
}

$device = json_decode(file_get_contents($deviceFile));
jsonOut(array(
    'deviceId' => $device->deviceId,
    'deviceName' => $device->deviceName,
    'authenticated' => $device->authenticated,
));
