<?php

// Unit tests for src/common/status/checks.php. Run: php tests/status-checks-test.php

require __DIR__ . '/../src/common/status/checks.php';

$failures = 0;

function check($name, $expected, $actual) {
    global $failures;
    if ($expected === $actual) {
        echo "ok   $name\n";
    } else {
        $failures++;
        echo "FAIL $name\n  expected: " . var_export($expected, true) . "\n  actual:   " . var_export($actual, true) . "\n";
    }
}

function byId(array $checks) {
    $out = array();
    foreach ($checks as $c) {
        $out[$c['id']] = $c;
    }
    return $out;
}

function sortedIds(array $checks) {
    $ids = array_map(function ($c) { return $c['id']; }, $checks);
    sort($ids);
    return $ids;
}

// :: responds
$r = checksResponds('x', 'X responds', httpResult(200, '', null, 0.1, 'text/html'));
check('responds_200_ok', 'OK', $r[0]['level']);
$r = checksResponds('x', 'X responds', httpResult(302, '', null, 0.1, 'text/html'));
check('responds_302_ok', 'OK', $r[0]['level']);
$r = checksResponds('x', 'X responds', httpResult(500, '', null, 0.1, 'text/html'));
check('responds_500_error', 'ERROR', $r[0]['level']);
check('responds_500_message', true, str_contains($r[0]['message'], '500'));
$r = checksResponds('x', 'X responds', httpResult(null, '', 'Connection timed out', 5.0, ''));
check('responds_no_connection_error', array('ERROR', 'Connection timed out'), array($r[0]['level'], $r[0]['message']));

// :: worstLevel
check('worst_empty', 'OK', worstLevel(array()));
check('worst_mixed', 'ERROR', worstLevel(array('OK', 'ERROR', 'WARN')));
check('worst_warn', 'WARN', worstLevel(array('OK', 'WARN')));

// :: Servers (host-status)
function hostHttp(array $data, $code = 200) {
    return httpResult($code, json_encode($data), null, 0.1, 'application/json');
}
function hostData($load15, $used, $avail) {
    return array('hostname' => 'h', 'cpus' => 4, 'load' => array(0.5, 0.6, $load15),
        'disks' => array(array('mount' => '/', 'size' => $used + $avail, 'used' => $used, 'avail' => $avail)));
}
$by = byId(checksHostStatus('h', hostHttp(hostData(1.0, 50, 50))));
check('host_ids', array('h', 'h: disk /', 'h: load'), sortedIds(array_values($by)));
check('host_ok', array('OK', 'OK', 'OK'), array($by['h']['level'], $by['h: load']['level'], $by['h: disk /']['level']));
check('host_child_endpoint', array(null, 'h', 'h'), array($by['h']['endpoint'], $by['h: load']['endpoint'], $by['h: disk /']['endpoint']));
check('host_disk_message', '50% used, 0.0 GB free of 0.0 GB', $by['h: disk /']['message']);
check('host_load_message', 'Load 0.50 0.60 1.00 on 4 CPUs', $by['h: load']['message']);
$by = byId(checksHostStatus('h', hostHttp(hostData(6.0, 95, 5))));
check('host_warn', array('WARN', 'WARN'), array($by['h: load']['level'], $by['h: disk /']['level']));
$by = byId(checksHostStatus('h', hostHttp(hostData(12.0, 98, 2))));
check('host_error', array('ERROR', 'ERROR'), array($by['h: load']['level'], $by['h: disk /']['level']));
$by = byId(checksHostStatus('h', hostHttp(hostData(0.0, 94, 6))));
check('host_just_below_warn', 'OK', $by['h: disk /']['level']);
$by = byId(checksHostStatus('h', hostHttp(hostData(0.0, 100, 0)), array('/')));
check('host_may_be_full', array('OK', '100% used, 0.0 GB free of 0.0 GB (may be full)'), array($by['h: disk /']['level'], $by['h: disk /']['message']));
$by = byId(checksHostStatus('h', hostHttp(hostData(0.0, 100, 0)), array('/data')));
check('host_may_be_full_other_mount', 'ERROR', $by['h: disk /']['level']);
$r = checksHostStatus('h', httpResult(null, '', 'Connection refused', 0.1, ''));
check('host_unreachable', array(1, 'ERROR', 'Connection refused'), array(count($r), $r[0]['level'], $r[0]['message']));
$r = checksHostStatus('h', httpResult(200, '{"hostname":"h"}', null, 0.1, 'application/json'));
check('host_bad_format', array(1, 'ERROR'), array(count($r), $r[0]['level']));
$r = checksHostStatus('h', hostHttp(hostData(1.0, 50, 50), 500));
check('host_http500', 'ERROR', $r[0]['level']);

// :: bank dependency age
$now = strtotime('2026-12-31 UTC');
function depsHttp($updated) {
    return httpResult(200, json_encode(array('deps' => array(
        array('name' => 'playwright-core', 'version' => '1.65.0', 'updated' => $updated, 'source' => 'x'),
    ))), null, 0, 'application/json');
}
$r = checksBankDeps(depsHttp('2026-12-01'), $now);
check('bankdeps_ok', array(1, 'bank-dep-playwright-core', 'OK', 'playwright-core 1.65.0, updated 30 days ago'), array(count($r), $r[0]['id'], $r[0]['level'], $r[0]['message']));
$r = checksBankDeps(depsHttp('2026-11-30'), $now);
check('bankdeps_31_days_warn', 'WARN', $r[0]['level']);
$r = checksBankDeps(depsHttp('2026-11-20'), $now);
check('bankdeps_warn', array('WARN', 'playwright-core 1.65.0, updated 41 days ago'), array($r[0]['level'], $r[0]['message']));
$r = checksBankDeps(depsHttp('2026-11-01'), $now);
check('bankdeps_60_days_warn', 'WARN', $r[0]['level']);
$r = checksBankDeps(depsHttp('2026-10-31'), $now);
check('bankdeps_61_days_error', 'ERROR', $r[0]['level']);
$r = checksBankDeps(depsHttp('2026-10-01'), $now);
check('bankdeps_error', 'ERROR', $r[0]['level']);
$r = checksBankDeps(httpResult(200, '{not json', null, 0, 'application/json'), $now);
check('bankdeps_bad_json', array(1, 'bank-deps', 'ERROR'), array(count($r), $r[0]['id'], $r[0]['level']));
$r = checksBankDeps(httpResult(null, null, 'missing', 0, null), $now);
check('bankdeps_missing', array(1, 'bank-deps', 'ERROR', 'missing'), array(count($r), $r[0]['id'], $r[0]['level'], $r[0]['message']));
$r = checksBankDeps(httpResult(200, json_encode(array('deps' => array(array('name' => 'a', 'version' => '1', 'updated' => 'garbage')))), null, 0, 'application/json'), $now);
check('bankdeps_bad_date', array(1, 'ERROR'), array(count($r), $r[0]['level']));
$r = checksBankDeps(depsHttp('2027-01-05'), $now);
check('bankdeps_future_warn', array('WARN', 'playwright-core 1.65.0, updated date is in the future'), array($r[0]['level'], $r[0]['message']));
$dup = httpResult(200, json_encode(array('deps' => array(
    array('name' => 'a', 'version' => '1', 'updated' => '2026-12-30'),
    array('name' => 'a', 'version' => '2', 'updated' => '2026-12-30'),
))), null, 0, 'application/json');
$r = checksBankDeps($dup, $now);
check('bankdeps_duplicate', array(1, 'bank-deps', 'ERROR', 'duplicate dependency a'), array(count($r), $r[0]['id'], $r[0]['level'], $r[0]['message']));

// :: statusRunService reads a file endpoint without fetching
require_once __DIR__ . '/../src/common/status/services.php';
$tmp = tempnam(sys_get_temp_dir(), 'deps');
file_put_contents($tmp, json_encode(array('deps' => array(array('name' => 'x', 'version' => '1', 'updated' => date('Y-m-d'))))));
$svc = array('id' => 'b', 'short' => 'B', 'endpoints' => array(array('id' => 'bank-deps', 'file' => $tmp, 'kind' => 'bank-deps', 'json' => true)));
$noFetch = function ($url) { throw new Exception('fetch must not be called'); };
$run = statusRunService($svc, $noFetch);
check('file_endpoint_checks', array('bank-dep-x', 'OK'), array($run['checks'][0]['id'], $run['checks'][0]['level']));
check('file_endpoint_response', true, is_array($run['responses']['bank-deps']));
$svc['endpoints'][0]['file'] = $tmp . '.missing';
$run = statusRunService($svc, $noFetch);
check('file_endpoint_missing', array('bank-deps', 'ERROR'), array($run['checks'][0]['id'], $run['checks'][0]['level']));
unlink($tmp);

// :: Servers: a host's health result (checksHostHealth)
$now = strtotime('2026-11-30T19:30:00Z');
$healthHttp = function ($data, $code = 200) { return httpResult($code, json_encode($data), null, 0.1, 'application/json'); };
$prod = array(
    'version' => 1, 'finishedAt' => '2026-11-30T19:26:12Z',
    'hosts' => array(array('host' => 'server1', 'reachable' => true, 'hostStatus' => array('hostname' => 'server1', 'cpus' => 4,
        'load' => array(0.2, 0.3, 7.0), 'disks' => array(
            array('mount' => '/', 'size' => 100, 'used' => 50, 'avail' => 50),
            array('mount' => '/archive', 'size' => 100, 'used' => 100, 'avail' => 0),
            array('mount' => '/srv', 'size' => 100, 'used' => 99, 'avail' => 1)),
        'mayBeFull' => array('/srv')))),
    'checks' => array(
        array('status' => 'OK', 'host' => 'server1', 'check' => 'failed units', 'message' => 'none'),
        array('status' => 'FAIL', 'host' => 'server1', 'check' => 'OOM kills', 'message' => '2 OOM kills last 24 h'),
        array('status' => 'WARN', 'host' => 'server1', 'check' => 'container logs', 'message' => 'x: 3 error lines (capped at WARN on this host)'),
        array('status' => 'INFO', 'host' => 'server1', 'check' => 'security updates', 'message' => '3 pending'),
        array('status' => 'SKIP', 'host' => 'server1', 'check' => 'KVM VMs', 'message' => 'no libvirt'),
        array('status' => 'FAIL', 'host' => 'server1', 'check' => 'load', 'message' => 'high'),
        array('status' => 'OK', 'host' => 'server1', 'check' => 'disk space', 'message' => 'fine'),
    ),
);
$r = byId(checksHostHealth('server1', $healthHttp($prod), $now, array('/archive')));
check('hh_responds', array('OK', 'server1 responds', null), array($r['server1']['level'], $r['server1']['name'], $r['server1']['endpoint']));
check('hh_result_at', strtotime('2026-11-30T19:26:12Z'), $r['server1']['resultAt'] ?? null);
check('hh_age_ok', array('OK', 'server1'), array($r['server1: result age']['level'], $r['server1: result age']['endpoint']));
check('hh_line_ok', array('OK', 'server1: failed units', 'server1'),
    array($r['server1: failed units']['level'], $r['server1: failed units']['name'], $r['server1: failed units']['endpoint']));
check('hh_fail_is_error', 'ERROR', $r['server1: OOM kills']['level']);
check('hh_warn', 'WARN', $r['server1: container logs']['level']);
check('hh_info_is_ok', array('OK', 'INFO: 3 pending'), array($r['server1: security updates']['level'], $r['server1: security updates']['message']));
check('hh_skip_dropped', false, isset($r['server1: KVM VMs']));
check('hh_load_from_hoststatus', array('WARN', 'Load 0.20 0.30 7.00 on 4 CPUs'), array($r['server1: load']['level'], $r['server1: load']['message']));
check('hh_disk_same_ids', array('OK', 'server1'), array($r['server1: disk /']['level'], $r['server1: disk /']['endpoint']));
check('hh_maybefull_services', 'OK', $r['server1: disk /archive']['level']);
check('hh_maybefull_host', 'OK', $r['server1: disk /srv']['level']);
check('hh_no_disk_space_line', false, isset($r['server1: disk space']));
$r = byId(checksHostHealth('server1', $healthHttp($prod), $now + 3600));
check('hh_stale_error', array('ERROR', 'Old: 63 min, result from 2026-11-30 19:26 UTC'), array($r['server1: result age']['level'], $r['server1: result age']['message']));
check('hh_disk_full_without_maybefull', 'ERROR', $r['server1: disk /archive']['level']);
$noStatus = $prod;
$noStatus['hosts'] = array(array('host' => 'server1', 'reachable' => true));
$r = byId(checksHostHealth('server1', $healthHttp($noStatus), $now));
check('hh_no_hoststatus_error', 'ERROR', $r['server1: load']['level']);
foreach (array(
    'no_response' => array(httpResult(null, null, 'Connection refused', 1, null), 'Connection refused'),
    '503' => array($healthHttp(array('error' => 'no_result'), 503), 'HTTP 503 no_result'),
    '404_old_script' => array(httpResult(404, 'not found', null, 0, 'text/plain'), 'HTTP 404'),
    'old_format' => array($healthHttp(array('hostname' => 'x', 'cpus' => 1, 'load' => array(0, 0, 0), 'disks' => array())), NOT_UNDERSTOOD . ' (HTTP 200)'),
) as $case => $c) {
    $r = checksHostHealth('server1', $c[0], $now);
    check('hh_' . $case . '_error', array(1, 'server1', 'ERROR', $c[1]), array(count($r), $r[0]['id'], $r[0]['level'], $r[0]['message']));
}

exit($failures > 0 ? 1 : 0);
