<?php

// Unit tests for src/common/status/state.php (statusApply, no I/O). Run: php tests/status-state-test.php

require __DIR__ . '/../src/common/status/state.php';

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

$service = array('id' => 'svc', 'short' => 'S', 'name' => 'Svc', 'site' => 'x', 'repo' => null, 'endpoints' => array());

function run(array $checks, $responses = array('ep-all' => array('v' => 1))) {
    return array('checks' => $checks, 'responses' => $responses, 'checkedAt' => 0);
}

function ck($id, $level, $endpoint = null) {
    return checkResult($id, $id, $level, "msg $id $level", false, $endpoint);
}

function trKeys(array $transitions) {
    return array_map(function ($t) { return array($t['check'], $t['from'], $t['to']); }, $transitions);
}

// First run
$r = statusApply(null, $service, run(array(ck('a', 'OK'), ck('b', 'OK'))), 100);
check('apply_first_run_ok level', 'OK', $r['state']['level']);
check('apply_first_run_ok since/lastOk', array(100, 100), array($r['state']['since'], $r['state']['lastOk']));
check('apply_first_run_ok transitions', array(), $r['transitions']);

// Goes ERROR
$prev = statusApply(null, $service, run(array(ck('a', 'OK'), ck('b', 'OK')), array('r' => 'old')), 100)['state'];
$r = statusApply($prev, $service, run(array(ck('a', 'OK'), ck('b', 'ERROR')), array('r' => 'new')), 200);
check('apply_goes_error level', 'ERROR', $r['state']['level']);
check('apply_goes_error since/lastOk', array(200, 100), array($r['state']['since'], $r['state']['lastOk']));
check('apply_goes_error transitions', array(array(null, 'OK', 'ERROR'), array('b', 'OK', 'ERROR')), trKeys($r['transitions']));
check('apply_goes_error responsesAtLastOk', array('r' => 'old'), $r['state']['responsesAtLastOk']);
check('apply_goes_error responses', array('r' => 'new'), $r['state']['responses']);
check('apply_goes_error check since', array(100, 200), array($r['state']['checks']['a']['since'], $r['state']['checks']['b']['since']));
check('apply_goes_error check lastOk', array(200, 100), array($r['state']['checks']['a']['lastOk'], $r['state']['checks']['b']['lastOk']));

// Recovers
$r2 = statusApply($r['state'], $service, run(array(ck('a', 'OK'), ck('b', 'OK')), array('r' => 'back')), 300);
check('apply_recovers transitions', array(array(null, 'ERROR', 'OK'), array('b', 'ERROR', 'OK')), trKeys($r2['transitions']));
check('apply_recovers lastOk', 300, $r2['state']['lastOk']);
check('apply_recovers responsesAtLastOk', array('r' => 'back'), $r2['state']['responsesAtLastOk']);

// Dropped check
$prev = statusApply(null, $service, run(array(ck('ep-all', 'OK'), ck('kid', 'OK', 'ep-all'))), 100)['state'];
$r = statusApply($prev, $service, run(array(ck('ep-all', 'OK'))), 200);
check('apply_dropped_check_removed state', array('ep-all'), array_keys($r['state']['checks']));
check('apply_dropped_check_removed transitions', array(), $r['transitions']);

// Endpoint failure
$all = array(ck('ep-all', 'OK'), ck('kid', 'OK', 'ep-all'), ck('kid2', 'WARN', 'ep-all'), ck('other', 'OK'));
$prev = statusApply(null, $service, run($all), 100)['state'];
$r = statusApply($prev, $service, run(array(ck('ep-all', 'ERROR'), ck('other', 'OK'))), 200);
check('apply_endpoint_failure level', 'ERROR', $r['state']['level']);
check('apply_endpoint_failure children', array('UNKNOWN', 'UNKNOWN'), array($r['state']['checks']['kid']['level'], $r['state']['checks']['kid2']['level']));
check('apply_endpoint_failure lastOk kept', 100, $r['state']['checks']['kid']['lastOk']);
check('apply_endpoint_failure transitions', array(array(null, 'WARN', 'ERROR'), array('ep-all', 'OK', 'ERROR')), trKeys($r['transitions']));

// Unknown children come back (same level as before: no check transition, since kept)
$r2 = statusApply($r['state'], $service, run($all), 300);
check('apply_unknown_children_come_back levels', array('OK', 'WARN'), array($r2['state']['checks']['kid']['level'], $r2['state']['checks']['kid2']['level']));
check('apply_unknown_children_come_back transitions', array(array(null, 'ERROR', 'WARN'), array('ep-all', 'ERROR', 'OK')), trKeys($r2['transitions']));
check('apply_unknown_children_come_back since kept', array(100, 100), array($r2['state']['checks']['kid']['since'], $r2['state']['checks']['kid2']['since']));

// OK -> UNKNOWN -> ERROR: one check transition OK -> ERROR
$r3 = statusApply($r['state'], $service, run(array(ck('ep-all', 'OK'), ck('kid', 'ERROR', 'ep-all'), ck('kid2', 'WARN', 'ep-all'), ck('other', 'OK'))), 300);
$kidTr = array_values(array_filter($r3['transitions'], function ($t) { return $t['check'] === 'kid'; }));
check('apply_unknown_then_error transitions', array(array('kid', 'OK', 'ERROR')), array_map(function ($t) { return array($t['check'], $t['from'], $t['to']); }, $kidTr));
check('apply_unknown_then_error since', 300, $r3['state']['checks']['kid']['since']);

// WARN
$r = statusApply(null, $service, run(array(ck('a', 'OK'), ck('b', 'WARN'))), 100);
check('apply_warn_level', 'WARN', $r['state']['level']);

// Service transition message comes from the worst check, not the first non-OK one
$prev = statusApply(null, $service, run(array(ck('w', 'OK'), ck('e', 'OK'))), 100)['state'];
$r = statusApply($prev, $service, run(array(ck('w', 'WARN'), ck('e', 'ERROR'))), 200);
check('apply_service_message_is_worst', 'e: msg e ERROR', $r['transitions'][0]['message']);

// An unreachable endpoint (errorAfter): WARN at first, ERROR after 10 min, one transition each way
require_once __DIR__ . '/../src/common/status/api.php';
$site = function ($level, $at) {
    $c = checkResult('site', 'Site health responds', $level, $level === 'OK' ? 'HTTP 200' : 'HTTP 530', false, null);
    return $level === 'OK' ? withResultAt($c, $at - 60) : errorAfter($c, 600);
};
$siteRun = function ($level, $at, $kidLevel = 'WARN') use ($site) {
    $checks = array($site($level, $at));
    if ($level === 'OK') {
        $checks[] = ck('k1', $kidLevel, 'site');
        $checks[] = ck('k2', 'OK', 'site');
    }
    return run($checks);
};
$s0 = statusApply(null, $service, $siteRun('OK', 1000), 1000)['state'];
$s1r = statusApply($s0, $service, $siteRun('WARN', 1300), 1300);
$s1 = $s1r['state'];
check('unreachable_first_warn', array('WARN', 'WARN', 1300, 1000, 940), array($s1['level'], $s1['checks']['site']['level'], $s1['checks']['site']['downSince'], $s1['checks']['site']['lastOk'], $s1['checks']['site']['resultAt']));
check('unreachable_kids_unknown', array('UNKNOWN', 'UNKNOWN'), array($s1['checks']['k1']['level'], $s1['checks']['k2']['level']));
$s2 = statusApply($s1, $service, $siteRun('WARN', 1800), 1800)['state'];
check('unreachable_under_10_min_still_warn', array('WARN', 1300), array($s2['checks']['site']['level'], $s2['checks']['site']['downSince']));
$s3r = statusApply($s2, $service, $siteRun('WARN', 1900), 1900);
$s3 = $s3r['state'];
check('unreachable_10_min_error', array('ERROR', 'ERROR', 1300), array($s3['level'], $s3['checks']['site']['level'], $s3['checks']['site']['downSince']));
check('unreachable_10_min_transitions', array(array(null, 'WARN', 'ERROR'), array('site', 'WARN', 'ERROR')), trKeys($s3r['transitions']));
check('unreachable_10_min_transition_message', 'Site health responds: HTTP 530', $s3r['transitions'][0]['message']);
$down = statusDownEndpoints($s3['checks']);
check('down_summary', array(array('endpoint' => 'site', 'name' => 'Site health responds', 'level' => 'ERROR', 'message' => 'HTTP 530',
    'since' => 1300, 'lastOk' => 1000, 'resultAt' => 940, 'unknown' => 2)), $down);
check('down_in_service_view', 1, count(statusServiceView($service, $s3)['down']));
$s4r = statusApply($s3, $service, $siteRun('OK', 2200), 2200);
check('unreachable_recovers', array(array(null, 'ERROR', 'WARN'), array('site', 'ERROR', 'OK')), trKeys($s4r['transitions']));
check('unreachable_recovers_clears', array(null, 2140, array()), array($s4r['state']['checks']['site']['downSince'], $s4r['state']['checks']['site']['resultAt'], statusDownEndpoints($s4r['state']['checks'])));
// Without errorAfter a failing endpoint keeps its own level; an old state without downSince counts from since.
$old = $s2;
unset($old['checks']['site']['downSince']);
$old['checks']['site']['since'] = 1200;
check('down_since_from_old_state', array('ERROR', 1200), (function () use ($old, $service, $siteRun) {
    $c = statusApply($old, $service, $siteRun('WARN', 1850), 1850)['state']['checks']['site'];
    return array($c['level'], $c['downSince']);
})());
$plain = statusApply($s0, $service, run(array(checkResult('site', 'Site health responds', 'WARN', 'x'))), 5000)['state'];
check('no_error_after_stays_warn', 'WARN', statusApply($plain, $service, run(array(checkResult('site', 'Site health responds', 'WARN', 'x'))), 9000)['state']['checks']['site']['level']);
check('down_none_when_all_ok', array(), statusDownEndpoints($s0['checks']));

// Check-now lock wait is bounded (HTTP 503), the checker's wait is not
class HttpException extends Exception {
}
putenv('PD_STATUS_DIR=' . sys_get_temp_dir() . '/pd-state-test-' . getmypid());
statusDir();
$holder = proc_open(array('php', '-r', '$h = fopen(getenv("PD_STATUS_DIR") . "/status.lock", "c"); flock($h, LOCK_EX); echo "x"; sleep(3);'), array(1 => array('pipe', 'w')), $pipes);
fread($pipes[1], 1);
$code = null;
try {
    withStatusLock(function () {}, 1);
} catch (HttpException $e) {
    $code = $e->getCode();
}
check('lock_timeout_503', 503, $code);
proc_terminate($holder);
proc_close($holder);
@unlink(statusDir() . '/status.lock');
@rmdir(statusDir());

exit($failures === 0 ? 0 : 1);
