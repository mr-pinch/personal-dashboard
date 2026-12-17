<?php

// Status state per service, transitions between runs, and the files they live in.

require_once __DIR__ . '/services.php';

const STATUS_TRANSITIONS_MAX_BYTES = 1048576;
const STATUS_TRANSITIONS_KEEP_SECONDS = 90 * 86400;

/**
 * Merge a fresh run into the previous state.
 * Returns ['state' => ..., 'transitions' => [...]]. Checks missing from the run are dropped,
 * except those whose endpoint's responds check is not OK: they stay as UNKNOWN (no transitions).
 */
function statusApply($prev, array $service, array $run, $now) {
    $prevChecks = is_array($prev) ? $prev['checks'] : array();
    $transitions = array();
    $checks = array();
    $runById = array();
    foreach ($run['checks'] as $c) {
        $runById[$c['id']] = $c;
    }

    foreach ($runById as $id => $c) {
        $p = $prevChecks[$id] ?? null;
        $level = $c['level'];
        // An endpoint check (no parent): when it stopped answering (first failed run after
        // an OK one), and when the result it last served was made.
        $downSince = null;
        if ($c['endpoint'] === null && $level !== 'OK') {
            $prevDown = $p !== null && $p['level'] !== 'OK';
            $downSince = $prevDown ? ($p['downSince'] ?? $p['since'] ?? $now) : $now;
            // Failing long enough: ERROR (an unreachable endpoint is red, not yellow).
            if (isset($c['errorAfter']) && $now - $downSince >= $c['errorAfter']) {
                $level = 'ERROR';
            }
        }
        // A check coming back from UNKNOWN is compared with the level it had before.
        $fromLevel = $p['level'] ?? null;
        $fromSince = $p['since'] ?? null;
        if ($fromLevel === 'UNKNOWN') {
            $fromLevel = $p['knownLevel'] ?? null;
            $fromSince = $p['knownSince'] ?? null;
        }
        $since = $now;
        if ($fromLevel !== null && $fromLevel === $level && $fromSince !== null) {
            $since = $fromSince;
        }
        if ($fromLevel !== null && $fromLevel !== $level) {
            $transitions[] = array('time' => $now, 'service' => $service['id'], 'check' => $id,
                'from' => $fromLevel, 'to' => $level, 'message' => $c['message']);
        }
        $checks[$id] = array(
            'id' => $id,
            'name' => $c['name'],
            'level' => $level,
            'message' => $c['message'],
            'muted' => $c['muted'],
            'endpoint' => $c['endpoint'],
            'since' => $since,
            'lastOk' => $level === 'OK' ? $now : ($p['lastOk'] ?? null),
        );
        if ($c['endpoint'] === null) {
            $checks[$id]['downSince'] = $downSince;
            $checks[$id]['resultAt'] = $c['resultAt'] ?? ($p['resultAt'] ?? null);
        }
    }

    // Children of a failed endpoint keep their last result, greyed out.
    foreach ($prevChecks as $id => $p) {
        if (isset($runById[$id]) || $p['endpoint'] === null) {
            continue;
        }
        $parent = $runById[$p['endpoint']] ?? null;
        if ($parent === null || $parent['level'] === 'OK') {
            continue;
        }
        if ($p['level'] !== 'UNKNOWN') {
            $p['knownLevel'] = $p['level'];
            $p['knownSince'] = $p['since'];
            $p['since'] = $now;
            $p['message'] = 'Unknown, endpoint failed. Last: ' . $p['message'];
        }
        $p['level'] = 'UNKNOWN';
        $checks[$id] = $p;
    }

    $levels = array();
    $worstMessage = 'All checks OK';
    $worstRank = 0;
    foreach ($checks as $c) {
        if ($c['level'] === 'UNKNOWN') {
            continue;
        }
        $levels[] = $c['level'];
        $rank = $c['level'] === 'ERROR' ? 2 : ($c['level'] === 'OK' ? 0 : 1);
        if ($rank > $worstRank) {
            $worstRank = $rank;
            $worstMessage = $c['name'] . ': ' . $c['message'];
        }
    }
    $level = worstLevel($levels);

    $prevLevel = is_array($prev) ? $prev['level'] : null;
    $since = $now;
    if ($prevLevel === $level) {
        $since = $prev['since'];
    }
    if ($prevLevel !== null && $prevLevel !== $level) {
        array_unshift($transitions, array('time' => $now, 'service' => $service['id'], 'check' => null,
            'from' => $prevLevel, 'to' => $level, 'message' => $worstMessage));
    }

    return array(
        'state' => array(
            'id' => $service['id'],
            'level' => $level,
            'since' => $since,
            'lastOk' => $level === 'OK' ? $now : (is_array($prev) ? $prev['lastOk'] : null),
            'lastChecked' => $now,
            'checks' => $checks,
            'responses' => $run['responses'],
            'responsesAtLastOk' => $level === 'OK' ? $run['responses'] : (is_array($prev) ? $prev['responsesAtLastOk'] : null),
        ),
        'transitions' => $transitions,
    );
}

// :: Storage

function statusDir() {
    $dir = getenv('PD_STATUS_DIR');
    $dir = is_string($dir) && $dir !== '' ? $dir : '/data/status';
    if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
        throw new Exception('Could not create status dir ' . $dir);
    }
    return $dir;
}

function statusWriteAtomic($path, $content) {
    $tmp = $path . '.' . getmypid() . '.tmp';
    file_put_contents($tmp, $content);
    rename($tmp, $path);
}

/** id => state for every saved service; [] if none. */
function statusLoadAll() {
    $all = array();
    foreach (glob(statusDir() . '/service-*.json') as $file) {
        $state = json_decode((string)file_get_contents($file), true);
        if (is_array($state) && isset($state['id'])) {
            $all[$state['id']] = $state;
        }
    }
    return $all;
}

function statusSaveService(array $state) {
    statusWriteAtomic(statusDir() . '/service-' . $state['id'] . '.json',
        json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
}

function statusAppendTransitions(array $transitions) {
    if ($transitions === array()) {
        return;
    }
    $path = statusDir() . '/transitions.jsonl';
    $lines = '';
    foreach ($transitions as $t) {
        $lines .= json_encode($t, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
    }
    file_put_contents($path, $lines, FILE_APPEND);

    if (filesize($path) > STATUS_TRANSITIONS_MAX_BYTES) {
        $cutoff = time() - STATUS_TRANSITIONS_KEEP_SECONDS;
        $kept = '';
        foreach (file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            $row = json_decode($line, true);
            if (is_array($row) && ($row['time'] ?? 0) >= $cutoff) {
                $kept .= $line . "\n";
            }
        }
        statusWriteAtomic($path, $kept);
    }
}

/**
 * Run $fn holding the exclusive status lock shared by the checker and "Check now".
 * $timeoutSeconds null = block until free (checker); otherwise give up with HTTP 503 (web requests).
 */
function withStatusLock(callable $fn, $timeoutSeconds = null) {
    $handle = fopen(statusDir() . '/status.lock', 'c');
    if ($timeoutSeconds === null) {
        flock($handle, LOCK_EX);
    } else {
        $deadline = microtime(true) + $timeoutSeconds;
        while (!flock($handle, LOCK_EX | LOCK_NB)) {
            if (microtime(true) >= $deadline) {
                fclose($handle);
                throw new HttpException('A check is already running, try again shortly.', 503);
            }
            usleep(250000);
        }
    }
    try {
        return $fn();
    } finally {
        flock($handle, LOCK_UN);
        fclose($handle);
    }
}

/** Check one service (or all when null): run, apply, save, log transitions. */
/** $fresh: Check now by a person (hosts run again without their caches); the 5-minute checker does not. */
function statusCheckNow($serviceId, $lockTimeoutSeconds = null, $fresh = false) {
    withStatusLock(function () use ($serviceId, $fresh) {
        $saved = statusLoadAll();
        foreach (statusServices() as $service) {
            if ($serviceId !== null && $service['id'] !== $serviceId) {
                continue;
            }
            $run = statusRunService($service, 'httpFetch', array('fresh' => $fresh));
            $result = statusApply($saved[$service['id']] ?? null, $service, $run, $run['checkedAt']);
            statusSaveService($result['state']);
            statusAppendTransitions($result['transitions']);
        }
    }, $lockTimeoutSeconds);
}
