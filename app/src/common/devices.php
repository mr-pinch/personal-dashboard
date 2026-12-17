<?php

// Device admin in the app (#/devices, src/api/devices-*.php): list pending and
// approved devices, approve with a level, deny, revoke. Same device files and
// the same two levels as approve-device.sh / bin/devices.php:
//   approved = authenticated SUCCESS; banking = approved + "banking": true
//   (never on an OAuth connector).
// Rules (all checked here, server side):
// - Only an approved app device (not an OAuth connector, not over MCP) may use it.
// - Nobody grants, denies or revokes above their own level: banking needs a
//   banking approver.
// - Approving banking needs `confirm` = the device's 8-char id prefix (typed by hand).
// - Pending requests expire after DEVICE_REQUEST_LIFETIME; expired ones can only
//   be denied (and the device may ask again, see authenticate.php).
// - Every approve/deny/revoke, and every refused attempt, goes to the bank audit
//   log (action 'device').
// - The device id is the bearer token: it never leaves this file. The page gets
//   the 8-char prefix (as approve-device.sh shows it) and `ref`, a hash of the id.
// Needs HttpException (index.php), unlocks.php and bank.php.

const DEVICE_REQUEST_LIFETIME = 24 * 3600;

function deviceDir(): string {
    $dir = getenv('PD_DEVICE_DIR');
    return is_string($dir) && $dir !== '' ? rtrim($dir, '/') : '/data/devices';
}

/** Levels low to high. Rank 0 = not approved. */
function deviceLevels(): array {
    return array(
        'approved' => array('rank' => 1, 'title' => 'Approved (TODO, files, status)'),
        'banking' => array('rank' => 2, 'title' => 'Banking (approved + bank access)'),
    );
}

function deviceLevelOf(object $device): ?string {
    if (($device->authenticated ?? null) !== 'SUCCESS') {
        return null;
    }
    return (!isOAuthDevice($device) && deviceHas($device, 'banking')) ? 'banking' : 'approved';
}

function deviceRank(?string $level): int {
    return $level === null ? 0 : (deviceLevels()[$level]['rank'] ?? 0);
}

/** A stable handle for the page that is not the token. */
function deviceRef(object $device): string {
    return substr(hash('sha256', 'pd-device-ref:' . strtolower((string)($device->deviceId ?? ''))), 0, 24);
}

/** Pending request expired? A request without registeredAt counts as expired. */
function deviceRequestExpiresAt(object $device): ?int {
    $at = is_string($device->registeredAt ?? null) ? strtotime($device->registeredAt) : false;
    return $at === false ? null : $at + DEVICE_REQUEST_LIFETIME;
}

function deviceRequestExpired(object $device, int $now): bool {
    $until = deviceRequestExpiresAt($device);
    return $until === null || $now >= $until;
}

/** All readable device files (newest first), each with ->file. Unreadable files are skipped. */
function deviceLoadAll(): array {
    $devices = array();
    foreach (glob(deviceDir() . '/device-*.json') ?: array() as $file) {
        try {
            $device = json_decode((string)file_get_contents($file));
        } catch (ErrorException $e) {
            $device = null; // gone meanwhile
        }
        if (!is_object($device) || !is_string($device->deviceId ?? null)) {
            continue;
        }
        $device->file = $file;
        $devices[] = $device;
    }
    usort($devices, fn($a, $b) => strcmp((string)($b->registeredAt ?? ''), (string)($a->registeredAt ?? '')));
    return $devices;
}

function deviceWithLock(callable $fn) {
    bankMkdir(deviceDir());
    $handle = fopen(deviceDir() . '/devices.lock', 'c');
    flock($handle, LOCK_EX);
    try {
        return $fn();
    } finally {
        flock($handle, LOCK_UN);
        fclose($handle);
    }
}

/** Atomic write keeping all other fields. Errors never carry the path (it holds the token). */
function deviceWrite(object $device): void {
    $file = $device->file;
    $copy = clone $device;
    unset($copy->file);
    try {
        $tmp = $file . '.' . getmypid() . '.tmp';
        file_put_contents($tmp, json_encode($copy, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        if (is_file($file)) {
            chmod($tmp, fileperms($file) & 0777);
        }
        rename($tmp, $file);
    } catch (ErrorException $e) {
        throw new Exception('Could not write the device file.');
    }
}

function deviceDelete(object $device): void {
    try {
        unlink($device->file);
    } catch (ErrorException $e) {
        if (is_file($device->file)) {
            throw new Exception('Could not delete the device file.');
        }
    }
}

/** What the page may see of a device: never the id itself. */
function deviceView(object $device, object $me, int $now): array {
    $pending = ($device->authenticated ?? null) === 'NOT_YET';
    $requested = is_string($device->requestedLevel ?? null) && isset(deviceLevels()[$device->requestedLevel]) ? $device->requestedLevel : 'approved';
    $out = array(
        'ref' => deviceRef($device),
        'name' => (string)($device->deviceName ?? ''),
        'id8' => substr((string)$device->deviceId, 0, 8),
        'source' => isOAuthDevice($device) ? 'oauth' : 'app',
        'registeredAt' => is_string($device->registeredAt ?? null) ? $device->registeredAt : null,
        'ipAddress' => is_string($device->ipAddress ?? null) ? $device->ipAddress : null,
        'userAgent' => is_string($device->userAgent ?? null) ? $device->userAgent : null,
        'self' => strtolower((string)$device->deviceId) === strtolower((string)($me->deviceId ?? '')),
    );
    if ($pending) {
        $out['requestedLevel'] = $requested;
        $out['expiresAt'] = deviceRequestExpiresAt($device);
        $out['expired'] = deviceRequestExpired($device, $now);
    } else {
        $out['level'] = deviceLevelOf($device);
        $out['approvedAt'] = is_string($device->approvedAt ?? null) ? $device->approvedAt : null;
        $out['approvedBy'] = is_string($device->approvedBy ?? null) ? $device->approvedBy : null;
    }
    return $out;
}

/**
 * Only an approved app device may manage devices: not an OAuth connector (it would
 * approve itself more power), not through /mcp. Refusals are audited.
 */
function deviceRequireAdmin(object $me): void {
    $viaMcp = ($GLOBALS['pdApiCall']['viaMcp'] ?? false) === true;
    if (isOAuthDevice($me) || $viaMcp) {
        deviceRefuse($me, 'access', null, 'Devices can only be managed in the Personal Dashboard app.', 403);
    }
    if (deviceLevelOf($me) === null) {
        throw new HttpException('Device not approved.', 403);
    }
}

/**
 * CSRF guard for the POST actions. Auth is a bearer header (no cookies), which a
 * cross-site page cannot set without a CORS preflight we never allow; on top of
 * that a cross-site browser request (Sec-Fetch-Site) or a non-JSON body is refused.
 */
function deviceRequireSameOrigin(): void {
    $site = $_SERVER['HTTP_SEC_FETCH_SITE'] ?? null;
    if ($site !== null && !in_array($site, array('same-origin', 'none'), true)) {
        throw new HttpException('Cross-site request refused.', 403);
    }
    $type = strtolower(trim(explode(';', (string)($_SERVER['CONTENT_TYPE'] ?? $_SERVER['HTTP_CONTENT_TYPE'] ?? ''))[0]));
    if ($type !== 'application/json') {
        throw new HttpException('Content-Type must be application/json.', 415);
    }
}

function deviceAudit(object $me, string $outcome, ?object $target, array $details = array()): void {
    if ($target !== null) {
        $details = array('target' => unlockDeviceLabel($target), 'targetSource' => isOAuthDevice($target) ? 'oauth' : 'app') + $details;
    }
    bankAudit(array('action' => 'device', 'device' => unlockDeviceLabel($me), 'outcome' => $outcome, 'details' => $details === array() ? new stdClass() : $details));
    if (function_exists('logPerm')) {
        logPerm('DEVICES', $outcome === 'denied' ? 'WARN' : 'INFO', $outcome . ' by ' . unlockDeviceLabel($me) . ($target !== null ? ' on ' . unlockDeviceLabel($target) : '') . (isset($details['level']) ? ' level ' . $details['level'] : '') . (isset($details['message']) ? ': ' . $details['message'] : ''));
    }
}

/** Audit a refused attempt ('denied', with what was tried) and throw. */
function deviceRefuse(object $me, string $tried, ?object $target, string $message, int $code, array $details = array()): never {
    deviceAudit($me, 'denied', $target, array('tried' => $tried) + $details + array('message' => $message));
    throw new HttpException($message, $code);
}

function deviceFindByRef(mixed $ref): ?object {
    if (!is_string($ref) || !preg_match('/^[a-f0-9]{24}$/', $ref)) {
        throw new HttpException('ref is not valid.', 400);
    }
    foreach (deviceLoadAll() as $device) {
        if (hash_equals(deviceRef($device), $ref)) {
            return $device;
        }
    }
    return null;
}

/** GET /api/devices: {pending, approved, levels, myLevel, requestLifetime, audit, now}. */
function deviceAdminList(object $me, int $now): array {
    deviceRequireAdmin($me);
    $pending = array();
    $approved = array();
    foreach (deviceLoadAll() as $device) {
        $status = $device->authenticated ?? null;
        if ($status === 'NOT_YET') {
            // Connectors are approved only with the code on their own page (see authorize.php).
            if (!isOAuthDevice($device)) {
                $pending[] = deviceView($device, $me, $now);
            }
        } elseif ($status === 'SUCCESS') {
            $approved[] = deviceView($device, $me, $now);
        }
    }
    $levels = array();
    foreach (deviceLevels() as $id => $level) {
        $levels[] = array('id' => $id, 'title' => $level['title'], 'grantable' => deviceRank($id) <= deviceRank(deviceLevelOf($me)));
    }
    $audit = array_values(array_filter(bankAuditRead(200, null), fn($e) => ($e['action'] ?? null) === 'device'));
    return array(
        'pending' => $pending,
        'approved' => $approved,
        'levels' => $levels,
        'myLevel' => deviceLevelOf($me),
        'requestLifetime' => DEVICE_REQUEST_LIFETIME,
        'audit' => array_slice($audit, 0, 20),
        'now' => $now,
    );
}

/** POST /api/devices/approve {ref, level, confirm?}. */
function deviceApprove(object $me, mixed $ref, mixed $level, mixed $confirm, int $now): array {
    deviceRequireAdmin($me);
    if (!is_string($level) || !isset(deviceLevels()[$level])) {
        throw new HttpException('level must be one of: ' . implode(', ', array_keys(deviceLevels())) . '.', 400);
    }
    return deviceWithLock(function () use ($me, $ref, $level, $confirm, $now) {
        $target = deviceFindByRef($ref);
        // Checked before anything about the target: a grant above our own level is always refused.
        if (deviceRank($level) > deviceRank(deviceLevelOf($me))) {
            deviceRefuse($me, 'approve', $target, 'You cannot grant ' . $level . ': this device does not have it itself.', 403, array('level' => $level));
        }
        if ($target === null) {
            throw new HttpException('No such device.', 404);
        }
        if (isOAuthDevice($target)) {
            deviceRefuse($me, 'approve', $target, 'Connectors are approved with the code on their login page.', 409, array('level' => $level));
        }
        if (($target->authenticated ?? null) !== 'NOT_YET') {
            deviceRefuse($me, 'approve', $target, 'This device is not waiting for approval.', 409, array('level' => $level));
        }
        if (deviceRequestExpired($target, $now)) {
            deviceRefuse($me, 'approve', $target, 'This request has expired. Open the app on that device again to ask anew.', 410, array('level' => $level));
        }
        $id8 = substr((string)$target->deviceId, 0, 8);
        if ($level === 'banking' && (!is_string($confirm) || !hash_equals($id8, strtolower(trim($confirm))))) {
            deviceRefuse($me, 'approve', $target, 'To grant banking, type the device code ' . $id8 . ' to confirm.', 400, array('level' => $level));
        }
        $target->authenticated = 'SUCCESS';
        if ($level === 'banking') {
            $target->banking = true;
        } else {
            unset($target->banking);
        }
        $target->approvedAt = date('c', $now);
        $target->approvedBy = unlockDeviceLabel($me);
        deviceWrite($target);
        deviceAudit($me, 'approve', $target, array('level' => $level));
        return deviceView($target, $me, $now);
    });
}

/** POST /api/devices/deny {ref}: deletes a pending request (it may ask again). */
function deviceDeny(object $me, mixed $ref, int $now): array {
    deviceRequireAdmin($me);
    return deviceWithLock(function () use ($me, $ref, $now) {
        $target = deviceFindByRef($ref);
        if ($target === null) {
            throw new HttpException('No such device.', 404);
        }
        if (($target->authenticated ?? null) !== 'NOT_YET' || isOAuthDevice($target)) {
            deviceRefuse($me, 'deny', $target, 'This device is not waiting for approval.', 409);
        }
        deviceDelete($target);
        deviceAudit($me, 'deny', $target, array('expired' => deviceRequestExpired($target, $now)));
        return array('denied' => true);
    });
}

/** POST /api/devices/revoke {ref}: deletes an approved device (its token stops working). */
function deviceRevoke(object $me, mixed $ref, int $now): array {
    deviceRequireAdmin($me);
    return deviceWithLock(function () use ($me, $ref, $now) {
        $target = deviceFindByRef($ref);
        if ($target === null) {
            throw new HttpException('No such device.', 404);
        }
        $level = deviceLevelOf($target);
        if ($level === null) {
            deviceRefuse($me, 'revoke', $target, 'This device is not approved.', 409);
        }
        if (strtolower((string)$target->deviceId) === strtolower((string)$me->deviceId)) {
            deviceRefuse($me, 'revoke', $target, 'This is the device you are using. Revoke it from another device.', 409);
        }
        if (deviceRank($level) > deviceRank(deviceLevelOf($me))) {
            deviceRefuse($me, 'revoke', $target, 'You cannot revoke a ' . $level . ' device: this device does not have ' . $level . ' itself.', 403, array('level' => $level));
        }
        deviceDelete($target);
        $locked = array();
        if ($level === 'banking') {
            foreach (unlockCloseOpenedBy($target, 'revoke', $now) as $id) {
                $locked[] = $id;
            }
        }
        deviceAudit($me, 'revoke', $target, array('level' => $level) + ($locked !== array() ? array('locked' => $locked) : array()));
        return array('revoked' => true, 'locked' => $locked);
    });
}
