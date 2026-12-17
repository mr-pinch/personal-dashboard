<?php

// MCP unlocks: named, time-limited unlocks that guard groups of MCP tools.
// State per unlock in /data/unlocks/<id>.json, event log in log.jsonl, all under unlocks.lock.
// Needs HttpException (index.php).

function unlockRegistry() {
    return array(
        'bank-mcp' => array(
            'id' => 'bank-mcp',
            'title' => 'Bank over MCP',
            'durations' => array(15, 60, 240),
            'maxMinutes' => 240,
            'requires' => 'banking',
        ),
    );
}

function unlockDir() {
    $dir = getenv('PD_UNLOCK_DIR');
    return is_string($dir) && $dir !== '' ? $dir : '/data/unlocks';
}

function isOAuthDevice(object $device) {
    return ($device->source ?? '') === 'oauth';
}

/** "<device name> (<first 8 of the id>)": never the full id (for an OAuth device it is the access token). */
function unlockDeviceLabel(object $device): string {
    return (string)($device->deviceName ?? '') . ' (' . substr((string)($device->deviceId ?? ''), 0, 8) . ')';
}

/** The refusal for a device without a permission, with the exact command to grant it (8-char id prefix, as approve-device.sh takes). */
function devicePermissionRefusal(object $device, string $permission): string {
    $id = substr((string)($device->deviceId ?? ''), 0, 8);
    return 'This device does not have ' . $permission . '. Approve it with ./approve-device.sh --' . $permission . ' ' . ($id !== '' ? $id : '<device>') . '.';
}

function deviceHas(object $device, string $permission) {
    return ($device->$permission ?? false) === true;
}

/** Append {time, ...entry} to log.jsonl as one JSON line. */
function unlockLog(array $entry) {
    unlockEnsureDir();
    $line = json_encode(array('time' => time()) + $entry, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
    file_put_contents(unlockDir() . '/log.jsonl', $line, FILE_APPEND | LOCK_EX);
    // bank-mcp events also go to the bank audit log (bank.php; no hard dependency).
    if (($entry['unlock'] ?? null) === 'bank-mcp' && function_exists('bankAuditUnlockEvent')) {
        try {
            bankAuditUnlockEvent($entry);
        } catch (Throwable $e) {
            error_log('bank audit mirror failed: ' . $e->getMessage());
        }
    }
}

function unlockEnsureDir() {
    $dir = unlockDir();
    if (is_dir($dir)) {
        return;
    }
    try {
        mkdir($dir, 0770, true);
    } catch (Throwable $e) {
        // Another request may have created it at the same moment.
        if (!is_dir($dir)) {
            throw $e;
        }
    }
}

function unlockWithLock(callable $fn) {
    unlockEnsureDir();
    $handle = fopen(unlockDir() . '/unlocks.lock', 'c');
    flock($handle, LOCK_EX);
    try {
        return $fn();
    } finally {
        flock($handle, LOCK_UN);
        fclose($handle);
    }
}

function unlockEntry(string $id) {
    $entry = unlockRegistry()[$id] ?? null;
    if ($entry === null) {
        throw new HttpException('Unknown unlock: ' . $id, 404);
    }
    return $entry;
}

function unlockWriteAtomic(string $path, array $data) {
    $tmp = $path . '.' . getmypid() . '.tmp';
    file_put_contents($tmp, json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    rename($tmp, $path);
}

/** Stored state, or an empty (locked) one when missing or unreadable. */
function unlockReadStored(string $id) {
    $path = unlockDir() . '/' . $id . '.json';
    $data = is_file($path) ? json_decode((string)file_get_contents($path), true) : null;
    $data = is_array($data) ? $data : array();
    return array(
        'unlockedUntil' => is_int($data['unlockedUntil'] ?? null) ? $data['unlockedUntil'] : null,
        'unlockedBy' => is_string($data['unlockedBy'] ?? null) ? $data['unlockedBy'] : null,
        'unlockedAt' => is_int($data['unlockedAt'] ?? null) ? $data['unlockedAt'] : null,
        // "<name> (<id prefix>)" of the device that unlocked (null in state written before it existed).
        'unlockedByDevice' => is_string($data['unlockedByDevice'] ?? null) ? $data['unlockedByDevice'] : null,
        'expired' => ($data['expired'] ?? false) === true,
    );
}

function unlockWriteStored(string $id, array $stored) {
    unlockWriteAtomic(unlockDir() . '/' . $id . '.json', $stored);
}

/** Public state from stored state; marks and logs an expiry once. Call under the lock. */
function unlockStateLocked(string $id, int $now) {
    $entry = unlockEntry($id);
    $stored = unlockReadStored($id);
    $unlocked = $stored['unlockedUntil'] !== null && $now < $stored['unlockedUntil'];
    if (!$unlocked && $stored['unlockedUntil'] !== null && !$stored['expired']) {
        $stored['expired'] = true;
        unlockWriteStored($id, $stored);
        unlockLog(array('event' => 'expired', 'unlock' => $id, 'by' => $stored['unlockedBy'], 'unlockedUntil' => $stored['unlockedUntil']));
    }
    return array(
        'id' => $id,
        'title' => $entry['title'],
        'unlocked' => $unlocked,
        'unlockedUntil' => $unlocked ? $stored['unlockedUntil'] : null,
        'unlockedBy' => $unlocked ? $stored['unlockedBy'] : null,
        'unlockedAt' => $unlocked ? $stored['unlockedAt'] : null,
        'durations' => $entry['durations'],
    );
}

function unlockState(string $id, int $now) {
    unlockEntry($id);
    return unlockWithLock(function () use ($id, $now) {
        return unlockStateLocked($id, $now);
    });
}

function unlockStates(int $now) {
    $states = array();
    foreach (array_keys(unlockRegistry()) as $id) {
        $states[] = unlockState($id, $now);
    }
    return $states;
}

function unlockOpen(string $id, int $minutes, object $device, int $now) {
    $entry = unlockEntry($id);
    if (isOAuthDevice($device)) {
        throw new HttpException('Unlocks can only be changed in the Personal Dashboard app.', 403);
    }
    if (!in_array($minutes, $entry['durations'], true) || $minutes > $entry['maxMinutes']) {
        throw new HttpException('Unlock for ' . implode(', ', $entry['durations']) . ' minutes.', 400);
    }
    if ($entry['requires'] !== null && !deviceHas($device, $entry['requires'])) {
        throw new HttpException(devicePermissionRefusal($device, $entry['requires']), 403);
    }
    return unlockWithLock(function () use ($id, $minutes, $device, $now) {
        $until = $now + $minutes * 60;
        $by = (string)($device->deviceName ?? '');
        unlockStateLocked($id, $now); // log a lapsed unlock as expired before replacing it
        unlockWriteStored($id, array('unlockedUntil' => $until, 'unlockedBy' => $by, 'unlockedAt' => $now, 'unlockedByDevice' => unlockDeviceLabel($device), 'expired' => false));
        unlockLog(array('event' => 'unlock', 'unlock' => $id, 'by' => $by, 'minutes' => $minutes, 'unlockedUntil' => $until, 'device' => unlockDeviceLabel($device)));
        return unlockStateLocked($id, $now);
    });
}

/** Lock again. No-op (no log line) when already locked. $by = device name or 'sign-out-all'. */
function unlockClose(string $id, string $by, int $now, string $event = 'lock', ?object $device = null) {
    unlockEntry($id);
    return unlockWithLock(function () use ($id, $by, $now, $event, $device) {
        $state = unlockStateLocked($id, $now);
        if ($state['unlocked']) {
            unlockCloseLocked($id, $by, $event, $device);
            return unlockStateLocked($id, $now);
        }
        return $state;
    });
}

/** Lock an unlocked $id and log $event. Call under the lock. */
function unlockCloseLocked(string $id, string $by, string $event, ?object $device) {
    unlockWriteStored($id, array('unlockedUntil' => null, 'unlockedBy' => null, 'unlockedAt' => null, 'unlockedByDevice' => null, 'expired' => false));
    unlockLog(array('event' => $event, 'unlock' => $id, 'by' => $by) + ($device !== null ? array('device' => unlockDeviceLabel($device)) : array()));
}

/**
 * Lock every unlock that $device opened (e.g. when its banking flag is removed) and
 * log $event for each. Matched on name + id prefix; state from before that was
 * stored is matched on the name. Returns the ids it locked.
 */
function unlockCloseOpenedBy(object $device, string $event, int $now): array {
    return unlockWithLock(function () use ($device, $event, $now) {
        $locked = array();
        foreach (array_keys(unlockRegistry()) as $id) {
            if (!unlockStateLocked($id, $now)['unlocked']) {
                continue;
            }
            $stored = unlockReadStored($id);
            $mine = $stored['unlockedByDevice'] !== null
                ? $stored['unlockedByDevice'] === unlockDeviceLabel($device)
                : $stored['unlockedBy'] === (string)($device->deviceName ?? '');
            if ($mine) {
                unlockCloseLocked($id, (string)($device->deviceName ?? ''), $event, $device);
                $locked[] = $id;
            }
        }
        return $locked;
    });
}

/**
 * Guard a route whose tool has `unlock`: MCP calls and OAuth devices are refused (403,
 * logged as mcp-refused) while it is locked, and logged as mcp-call while it is
 * unlocked. via = 'mcp' (through /mcp) or 'http' (an OAuth device on /api). App callers pass.
 */
function unlockGuard(array $route, object $device, bool $viaMcp, int $now): void {
    $id = $route['tool']['unlock'] ?? null;
    if ($id === null || (!$viaMcp && !isOAuthDevice($device))) {
        return;
    }
    $state = unlockState($id, $now);
    $line = array('unlock' => $id, 'tool' => $route['tool']['name'], 'by' => (string)($device->deviceName ?? ''), 'via' => $viaMcp ? 'mcp' : 'http', 'device' => unlockDeviceLabel($device));
    if (!$state['unlocked']) {
        unlockLog(array('event' => 'mcp-refused') + $line);
        throw new HttpException($state['title'] . ' is locked. Unlock it in the Personal Dashboard app.', 403);
    }
    unlockLog(array('event' => 'mcp-call') + $line);
}

/** The tool description, prefixed with "Requires '<title>' to be unlocked. " when it has `unlock`. */
function unlockToolDescription(array $tool): string {
    $id = $tool['unlock'] ?? null;
    if ($id === null) {
        return $tool['description'];
    }
    return "Requires '" . unlockEntry($id)['title'] . "' to be unlocked. " . $tool['description'];
}
