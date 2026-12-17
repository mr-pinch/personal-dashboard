<?php

// Pure mapping from fetched HTTP responses to status checks. No I/O here.
//
// A check is ['id','name','level','message','muted','endpoint']. Levels are
// OK, WARN, ERROR; anything unexpected is ERROR, never OK.

const NOT_UNDERSTOOD = 'Response format not understood';

function checkResult($id, $name, $level, $message, $muted = false, $endpoint = null) {
    return array(
        'id' => (string)$id,
        'name' => (string)$name,
        'level' => $level,
        'message' => (string)$message,
        'muted' => $muted,
        'endpoint' => $endpoint,
    );
}

/** $code is null when no response was received at all. */
function httpResult($code, $body, $error, $seconds, $contentType) {
    return array(
        'code' => $code,
        'body' => $body,
        'error' => $error,
        'seconds' => $seconds,
        'contentType' => $contentType,
    );
}

function worstLevel(array $levels) {
    $worst = 'OK';
    foreach ($levels as $level) {
        if ($level === 'ERROR') {
            return 'ERROR';
        }
        if ($level !== 'OK') {
            // WARN, or an unknown level, which must not read as OK.
            $worst = 'WARN';
        }
    }
    return $worst;
}

function noResponseMessage(array $http) {
    return ($http['error'] ?? '') !== '' ? $http['error'] : 'No response';
}

/** Plain HTTP check: OK on 2xx/3xx. */
function checksResponds($id, $name, array $http) {
    $code = $http['code'] ?? null;
    if ($code === null) {
        return array(checkResult($id, $name, 'ERROR', noResponseMessage($http)));
    }
    $level = ($code >= 200 && $code < 400) ? 'OK' : 'ERROR';
    return array(checkResult($id, $name, $level, 'HTTP ' . $code));
}

// :: Load and disk (hostStatus in a healthcheck result)

const HOST_DISK_WARN_PERCENT = 95;
const HOST_DISK_ERROR_PERCENT = 98;
// 15-minute load average per CPU.
const HOST_LOAD_WARN = 1.5;
const HOST_LOAD_ERROR = 3.0;

function hostStatusValid($data) {
    if (!is_array($data) || !is_int($data['cpus'] ?? null) || $data['cpus'] < 1
        || !is_array($data['load'] ?? null) || count($data['load']) !== 3 || !is_array($data['disks'] ?? null)) {
        return false;
    }
    foreach ($data['load'] as $l) {
        if (!is_int($l) && !is_float($l)) {
            return false;
        }
    }
    foreach ($data['disks'] as $d) {
        if (!is_array($d) || !is_string($d['mount'] ?? null) || !is_int($d['size'] ?? null)
            || !is_int($d['used'] ?? null) || !is_int($d['avail'] ?? null)) {
            return false;
        }
    }
    return true;
}

function hostLevel($value, $warn, $error) {
    return $value >= $error ? 'ERROR' : ($value >= $warn ? 'WARN' : 'OK');
}

function gigabytes($bytes) {
    return number_format($bytes / 1e9, 1, '.', '') . ' GB';
}

/**
 * Responds check `$id` plus a load check and one check per disk, all children of endpoint `$id`.
 * Mounts in $mayBeFull are always OK.
 */
function checksHostStatus($id, array $http, array $mayBeFull = array()) {
    $code = $http['code'] ?? null;
    if ($code === null) {
        return array(checkResult($id, $id . ' responds', 'ERROR', noResponseMessage($http)));
    }
    $data = json_decode($http['body'] ?? '', true);
    if ($code !== 200 || !hostStatusValid($data)) {
        return array(checkResult($id, $id . ' responds', 'ERROR', NOT_UNDERSTOOD . ' (HTTP ' . $code . ')'));
    }
    $checks = array(checkResult($id, $id . ' responds', 'OK', 'HTTP ' . $code));

    $p = $id . ': ';
    $perCpu = $data['load'][2] / $data['cpus'];
    $checks[] = checkResult($p . 'load', $p . 'load', hostLevel($perCpu, HOST_LOAD_WARN, HOST_LOAD_ERROR),
        'Load ' . implode(' ', array_map(function ($l) { return number_format($l, 2, '.', ''); }, $data['load'])) . ' on ' . $data['cpus'] . ' CPUs', false, $id);

    foreach ($data['disks'] as $d) {
        $total = $d['used'] + $d['avail'];
        if ($total <= 0) {
            continue;
        }
        // Like df: used / (used + available), rounded up.
        $percent = (int)ceil($d['used'] * 100 / $total);
        $full = in_array($d['mount'], $mayBeFull, true);
        $checks[] = checkResult($p . 'disk ' . $d['mount'], $p . 'disk ' . $d['mount'],
            $full ? 'OK' : hostLevel($percent, HOST_DISK_WARN_PERCENT, HOST_DISK_ERROR_PERCENT),
            $percent . '% used, ' . gigabytes($d['avail']) . ' free of ' . gigabytes($d['size']) . ($full ? ' (may be full)' : ''), false, $id);
    }
    return $checks;
}

// :: Servers (healthcheck on each production host: /health on port 9182)

// The root timer runs every 5 min; older than this is ERROR (production is always on).
const HOST_HEALTH_STALE_SECONDS = 900;

/** ", healthcheck <commit>, run N s" from a healthcheck result: shows an old version or a slow host. */
function hostRunInfo(array $data) {
    $parts = array();
    if (is_string($data['commit'] ?? null) && preg_match('/^[0-9a-f]{7,40}$/', $data['commit'])) {
        $parts[] = 'healthcheck ' . substr($data['commit'], 0, 7);
    }
    $s = is_string($data['startedAt'] ?? null) ? strtotime($data['startedAt']) : false;
    $f = is_string($data['finishedAt'] ?? null) ? strtotime($data['finishedAt']) : false;
    if ($s !== false && $f !== false && $f >= $s) {
        $parts[] = 'run ' . ($f - $s) . ' s';
    }
    return $parts === array() ? '' : ' (' . implode(', ', $parts) . ')';
}

/**
 * One production host's healthcheck result (JSON, one host): responds `$id`,
 * `$id: result age`, one check `$id: <check>` per line (healthLines), and load + one
 * disk check per mount from hostStatus with the HOST_* limits (`$id: load`, `$id: disk
 * <mount>`, the same ids as the old host-status endpoint). Unreachable, not understood
 * or older than 15 min: ERROR. Mounts in $mayBeFull or hostStatus.mayBeFull are always OK.
 */
function checksHostHealth($id, array $http, $now, array $mayBeFull = array(), $checkNowNote = null) {
    $name = $id . ' responds';
    $code = $http['code'] ?? null;
    if ($code === null) {
        return array(checkResult($id, $name, 'ERROR', noResponseMessage($http)));
    }
    $data = json_decode($http['body'] ?? '', true);
    if ($code !== 200) {
        $error = is_array($data) && is_string($data['error'] ?? null) ? ' ' . substr($data['error'], 0, 60) : '';
        return array(checkResult($id, $name, 'ERROR', 'HTTP ' . $code . $error));
    }
    if (!healthValid($data)) {
        return array(checkResult($id, $name, 'ERROR', NOT_UNDERSTOOD . ' (HTTP ' . $code . ')'));
    }
    $finished = strtotime($data['finishedAt']);
    $checks = array(withResultAt(checkResult($id, $name, 'OK', 'HTTP ' . $code), $finished));
    $age = $now - $finished;
    $stale = $age > HOST_HEALTH_STALE_SECONDS;
    // When the host runs next (its timer), and whether this was a fresh run
    // (Check now: no hourly cache on the host, so SMART and updates are new too).
    $next = is_string($data['nextRunAt'] ?? null) ? strtotime($data['nextRunAt']) : false;
    $checks[] = checkResult($id . ': result age', $id . ': result age', $stale ? 'ERROR' : 'OK',
        ($stale ? 'Old: ' . (int)floor($age / 60) . ' min, ' : '') . 'result from ' . gmdate('Y-m-d H:i', $finished) . ' UTC'
        . (($data['fresh'] ?? false) === true ? ' (fresh run)' : '')
        . hostRunInfo($data)
        . ($next !== false && $next > $now ? '; next host run ~' . gmdate('H:i', $next) . ' UTC' : '')
        . ($checkNowNote !== null ? '; Check now: ' . $checkNowNote : ''), false, $id);

    $checks = array_merge($checks, healthLines($data['checks'], function ($c) use ($id) {
        return array($id . ': ' . $c['check'], $id . ': ' . $c['check']);
    }, $id));

    $status = null;
    foreach ($data['hosts'] as $h) {
        if (is_array($h) && hostStatusValid($h['hostStatus'] ?? null)) {
            $status = $h['hostStatus'];
            break;
        }
    }
    if ($status === null) {
        $checks[] = checkResult($id . ': load', $id . ': load', 'ERROR', 'No load/disk data (hostStatus) in the result', false, $id);
        return $checks;
    }
    foreach (is_array($status['mayBeFull'] ?? null) ? $status['mayBeFull'] : array() as $m) {
        if (is_string($m)) {
            $mayBeFull[] = $m;
        }
    }
    $fake = httpResult(200, json_encode($status), null, 0, 'application/json');
    foreach (checksHostStatus($id, $fake, $mayBeFull) as $hc) {
        if ($hc['endpoint'] !== null) {
            $checks[] = $hc; // its responds check is ours above
        }
    }
    return $checks;
}

// :: Health result lines

// Personal Dashboard's own load/disk checks (hostStatus) cover these, so healthcheck's are not relayed.
const HEALTH_SKIP_CHECKS = array('load', 'disk space');

/**
 * healthcheck lines as checks, children of $endpoint: FAIL -> ERROR, WARN -> WARN,
 * INFO -> OK ("INFO: " message), SKIP and load/disk space dropped, anything else ERROR.
 * $ids($line) returns array(id, name); the first line with an id wins.
 */
function healthLines(array $lines, callable $ids, $endpoint) {
    $checks = array();
    $seen = array();
    $map = array('FAIL' => 'ERROR', 'WARN' => 'WARN', 'INFO' => 'OK', 'OK' => 'OK');
    foreach ($lines as $c) {
        if ($c['status'] === 'SKIP' || in_array($c['check'], HEALTH_SKIP_CHECKS, true)) {
            continue;
        }
        list($id, $name) = $ids($c);
        if (isset($seen[$id])) {
            continue;
        }
        $seen[$id] = true;
        $level = $map[$c['status']] ?? 'ERROR';
        $message = ($c['status'] === 'INFO' ? 'INFO: ' : '') . $c['message'];
        if (!isset($map[$c['status']])) {
            $message = 'Unknown status ' . substr($c['status'], 0, 20) . ': ' . $message;
        }
        $checks[] = checkResult($id, $name, $level, $message, false, $endpoint);
    }
    return $checks;
}

function healthValid($data) {
    if (!is_array($data) || ($data['version'] ?? null) !== 1 || !is_string($data['finishedAt'] ?? null)
        || strtotime($data['finishedAt']) === false || !is_array($data['hosts'] ?? null) || !is_array($data['checks'] ?? null)) {
        return false;
    }
    foreach ($data['checks'] as $c) {
        if (!is_array($c) || !is_string($c['status'] ?? null) || !is_string($c['host'] ?? null)
            || !is_string($c['check'] ?? null) || !is_string($c['message'] ?? null)) {
            return false;
        }
    }
    return true;
}

/** An endpoint check that is not OK yet: statusApply raises it to ERROR once it has failed $seconds. */
function errorAfter(array $check, $seconds) {
    $check['errorAfter'] = $seconds;
    return $check;
}

/** An endpoint check that is OK: $resultAt is when the result it served was made ("last results from"). */
function withResultAt(array $check, $resultAt) {
    $check['resultAt'] = $resultAt;
    return $check;
}

// :: Bank dependencies

const BANK_DEPS_WARN_DAYS = 30;
const BANK_DEPS_ERROR_DAYS = 60;

/**
 * One check per dependency in app/bank/DEPENDENCIES.json: OK when `updated`
 * is at most 30 days old, WARN up to 60, ERROR after. An unreadable
 * manifest is a single ERROR `bank-deps`.
 */
function checksBankDeps(array $http, $now) {
    $name = 'Bank dependencies';
    if (($http['code'] ?? null) === null) {
        return array(checkResult('bank-deps', $name, 'ERROR', noResponseMessage($http)));
    }
    $data = json_decode($http['body'] ?? '', true);
    if (!is_array($data) || !is_array($data['deps'] ?? null) || $data['deps'] === array()) {
        return array(checkResult('bank-deps', $name, 'ERROR', 'DEPENDENCIES.json not understood'));
    }
    $checks = array();
    $seen = array();
    foreach ($data['deps'] as $dep) {
        $depName = is_array($dep) ? (string)($dep['name'] ?? '') : '';
        $version = is_array($dep) ? (string)($dep['version'] ?? '') : '';
        $updated = is_array($dep) ? (string)($dep['updated'] ?? '') : '';
        $time = preg_match('/^\d{4}-\d{2}-\d{2}$/', $updated) ? strtotime($updated . ' 00:00:00 UTC') : false;
        if ($depName === '' || $time === false) {
            return array(checkResult('bank-deps', $name, 'ERROR', 'DEPENDENCIES.json not understood'));
        }
        if (isset($seen[$depName])) {
            return array(checkResult('bank-deps', $name, 'ERROR', 'duplicate dependency ' . $depName));
        }
        $seen[$depName] = true;
        if ($time > $now) {
            $checks[] = checkResult('bank-dep-' . $depName, $depName, 'WARN', $depName . ' ' . $version . ', updated date is in the future', false, 'bank-deps');
            continue;
        }
        $days = (int)floor(($now - $time) / 86400);
        $level = $days <= BANK_DEPS_WARN_DAYS ? 'OK' : ($days <= BANK_DEPS_ERROR_DAYS ? 'WARN' : 'ERROR');
        $checks[] = checkResult('bank-dep-' . $depName, $depName, $level, $depName . ' ' . $version . ', updated ' . $days . ' days ago', false, 'bank-deps');
    }
    return $checks;
}
