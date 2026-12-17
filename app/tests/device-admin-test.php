<?php

// Unit tests for src/common/devices.php (the #/devices rules). Run: php tests/device-admin-test.php
// HTTP-level checks (CSRF, routes, authenticate): tests/devices-api-test.sh.

class HttpException extends Exception {
}

$dir = sys_get_temp_dir() . '/pd-device-admin-test-' . getmypid();
mkdir($dir . '/devices', 0777, true);
putenv('PD_DEVICE_DIR=' . $dir . '/devices');
putenv('PD_UNLOCK_DIR=' . $dir . '/unlocks');
putenv('PD_BANK_DATA_DIR=' . $dir . '/bank');

error_reporting(-1);
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});

require __DIR__ . '/../src/common/unlocks.php';
require __DIR__ . '/../src/common/bank.php';
require __DIR__ . '/../src/common/devices.php';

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

/** [code, message] of the HttpException $fn throws, or null. */
function thrown(callable $fn) {
    try {
        $fn();
    } catch (HttpException $e) {
        return array($e->getCode(), $e->getMessage());
    }
    return null;
}

$NOW = 1800000000;

function mk(string $id, string $name, string $status, array $extra = array()): object {
    global $NOW;
    $device = (object)($extra + array('deviceId' => $id, 'deviceName' => $name, 'authenticated' => $status, 'registeredAt' => date('c', $NOW - 60)));
    file_put_contents(deviceDir() . "/device-$id.json", json_encode($device));
    return $device;
}

function load(string $id): ?object {
    $f = deviceDir() . "/device-$id.json";
    return is_file($f) ? json_decode(file_get_contents($f)) : null;
}

function audit(): array {
    $out = array();
    foreach (glob(bankAuditDir() . '/app-*.jsonl') ?: array() as $f) {
        foreach (file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            $out[] = json_decode($line, true);
        }
    }
    return $out;
}

function lastAudit(): array {
    $a = audit();
    return end($a) ?: array();
}

$BANK = 'bbbbbbbb-0000-4000-8000-000000000001';
$PLAIN = 'cccccccc-0000-4000-8000-000000000002';
$OAUTH = 'dddddddd-0000-4000-8000-000000000003';
$NEW1 = '11111111-0000-4000-8000-000000000004';
$NEW2 = '22222222-0000-4000-8000-000000000005';
$OLD = '33333333-0000-4000-8000-000000000006';
$CONN = '44444444-0000-4000-8000-000000000007';

$bank = mk($BANK, 'bank phone', 'SUCCESS', array('banking' => true));
$plain = mk($PLAIN, 'laptop', 'SUCCESS');
$oauth = mk($OAUTH, 'claude.ai connector dddddddd', 'SUCCESS', array('source' => 'oauth', 'banking' => true));
mk($NEW1, 'new phone', 'NOT_YET', array('userAgent' => 'UA1', 'ipAddress' => '10.0.0.1'));
mk($NEW2, 'new tablet', 'NOT_YET', array('requestedLevel' => 'banking'));
mk($OLD, 'old request', 'NOT_YET', array('registeredAt' => date('c', $NOW - DEVICE_REQUEST_LIFETIME - 1)));
mk($CONN, 'claude.ai connector 44444444', 'NOT_YET', array('source' => 'oauth'));

$ref = fn($id) => deviceRef((object)array('deviceId' => $id));

// --- levels ---
check('level of banking device', 'banking', deviceLevelOf($bank));
check('level of plain device', 'approved', deviceLevelOf($plain));
check('oauth never banking', 'approved', deviceLevelOf($oauth));
check('pending has no level', null, deviceLevelOf(load($NEW1)));

// --- list ---
$list = deviceAdminList($plain, $NOW);
$names = array_map(fn($d) => $d['name'], $list['pending']);
sort($names);
check('pending list: app devices only (no connector)', array('new phone', 'new tablet', 'old request'), $names);
check('approved list', 3, count($list['approved']));
check('myLevel', 'approved', $list['myLevel']);
check('plain device: banking not grantable', array('approved' => true, 'banking' => false), array_column($list['levels'], 'grantable', 'id'));
check('banking device: banking grantable', true, array_column(deviceAdminList($bank, $NOW)['levels'], 'grantable', 'id')['banking']);
$json = json_encode($list);
$leaks = array_filter(array($BANK, $PLAIN, $OAUTH, $NEW1, $NEW2, $OLD, $CONN), fn($id) => str_contains($json, $id));
check('list never holds a full device id (token)', array(), array_values($leaks));
$byName = array_column($list['pending'], null, 'name');
check('pending row fields', array('new phone', '11111111', 'UA1', '10.0.0.1', 'approved', false), array($byName['new phone']['name'], $byName['new phone']['id8'], $byName['new phone']['userAgent'], $byName['new phone']['ipAddress'], $byName['new phone']['requestedLevel'], $byName['new phone']['expired']));
check('requested level shown', 'banking', $byName['new tablet']['requestedLevel']);
check('old request expired', true, $byName['old request']['expired']);
check('self flag', true, array_column($list['approved'], 'self', 'name')['laptop']);

// --- who may manage ---
check('oauth device refused', array(403, 'Devices can only be managed in the Personal Dashboard app.'), thrown(fn() => deviceAdminList($oauth, $NOW)));
check('oauth refusal audited', array('device', 'denied', 'access'), array(lastAudit()['action'], lastAudit()['outcome'], lastAudit()['details']['tried']));
$GLOBALS['pdApiCall'] = array('viaMcp' => true);
check('via /mcp refused', 403, thrown(fn() => deviceAdminList($bank, $NOW))[0] ?? null);
unset($GLOBALS['pdApiCall']);
check('oauth cannot approve', 403, thrown(fn() => deviceApprove($oauth, $ref($NEW1), 'approved', null, $NOW))[0] ?? null);
check('oauth approve left device pending', 'NOT_YET', load($NEW1)->authenticated);

// --- non-banking session cannot grant banking ---
$before = count(audit());
$t = thrown(fn() => deviceApprove($plain, $ref($NEW1), 'banking', '11111111', $NOW));
check('non-banking grants banking -> 403', array(403, 'You cannot grant banking: this device does not have it itself.'), $t);
check('still pending, no banking flag', array('NOT_YET', false), array(load($NEW1)->authenticated, isset(load($NEW1)->banking)));
check('refusal audited', array('denied', 'approve', 'banking', 'new phone (11111111)', 'laptop (cccccccc)'), array(lastAudit()['outcome'], lastAudit()['details']['tried'], lastAudit()['details']['level'], lastAudit()['details']['target'], lastAudit()['device']));
check('one audit line per refusal', $before + 1, count(audit()));
check('non-banking grants banking, unknown ref -> still 403', 403, thrown(fn() => deviceApprove($plain, str_repeat('0', 24), 'banking', null, $NOW))[0] ?? null);

// --- bad input ---
check('unknown level -> 400', 400, thrown(fn() => deviceApprove($bank, $ref($NEW1), 'admin', null, $NOW))[0] ?? null);
check('level missing -> 400', 400, thrown(fn() => deviceApprove($bank, $ref($NEW1), null, null, $NOW))[0] ?? null);
check('bad ref -> 400', 400, thrown(fn() => deviceApprove($bank, 'nope', 'approved', null, $NOW))[0] ?? null);
check('a raw device id is not a ref -> 400', 400, thrown(fn() => deviceApprove($bank, $NEW1, 'approved', null, $NOW))[0] ?? null);
check('unknown ref -> 404', 404, thrown(fn() => deviceApprove($bank, str_repeat('0', 24), 'approved', null, $NOW))[0] ?? null);

// --- expired request cannot be approved ---
$t = thrown(fn() => deviceApprove($bank, $ref($OLD), 'approved', null, $NOW));
check('expired -> 410', 410, $t[0] ?? null);
check('expired stays pending', 'NOT_YET', load($OLD)->authenticated);
check('expired refusal audited', array('denied', 'approve', 'old request (33333333)'), array(lastAudit()['outcome'], lastAudit()['details']['tried'], lastAudit()['details']['target']));
check('expires exactly at registeredAt + lifetime', 410, thrown(fn() => deviceApprove($bank, $ref($NEW2), 'approved', null, $NOW - 60 + DEVICE_REQUEST_LIFETIME))[0] ?? null);
mk('55555555-0000-4000-8000-000000000008', 'no time', 'NOT_YET', array('registeredAt' => null));
check('request without registeredAt counts as expired', 410, thrown(fn() => deviceApprove($bank, $ref('55555555-0000-4000-8000-000000000008'), 'approved', null, $NOW))[0] ?? null);

// --- connectors are approved only on their own page ---
check('pending connector cannot be approved here', 409, thrown(fn() => deviceApprove($bank, $ref($CONN), 'approved', null, $NOW))[0] ?? null);

// --- banking needs the typed confirmation ---
check('banking without confirm -> 400', array(400, 'To grant banking, type the device code 22222222 to confirm.'), thrown(fn() => deviceApprove($bank, $ref($NEW2), 'banking', null, $NOW)));
check('banking with wrong confirm -> 400', 400, thrown(fn() => deviceApprove($bank, $ref($NEW2), 'banking', '11111111', $NOW))[0] ?? null);
check('banking with confirm = a full id -> 400', 400, thrown(fn() => deviceApprove($bank, $ref($NEW2), 'banking', $NEW2, $NOW))[0] ?? null);
check('still pending after bad confirms', 'NOT_YET', load($NEW2)->authenticated);
$v = deviceApprove($bank, $ref($NEW2), 'banking', ' 22222222 ', $NOW);
check('banking approve', array('banking', 'SUCCESS', true, 'bank phone (bbbbbbbb)'), array($v['level'], load($NEW2)->authenticated, load($NEW2)->banking, load($NEW2)->approvedBy));
check('banking approve audited', array('device', 'approve', 'banking', 'new tablet (22222222)', 'bank phone (bbbbbbbb)'), array(lastAudit()['action'], lastAudit()['outcome'], lastAudit()['details']['level'], lastAudit()['details']['target'], lastAudit()['device']));
check('other fields kept', 'banking', load($NEW2)->requestedLevel);
check('approve twice -> 409', 409, thrown(fn() => deviceApprove($bank, $ref($NEW2), 'banking', '22222222', $NOW))[0] ?? null);

// --- plain approve by a non-banking device ---
$v = deviceApprove($plain, $ref($NEW1), 'approved', null, $NOW);
check('approved approve', array('approved', 'SUCCESS', false), array($v['level'], load($NEW1)->authenticated, isset(load($NEW1)->banking)));
check('approve audited', array('approve', 'approved', 'laptop (cccccccc)'), array(lastAudit()['outcome'], lastAudit()['details']['level'], lastAudit()['device']));

// --- deny ---
check('deny an approved device -> 409', 409, thrown(fn() => deviceDeny($bank, $ref($NEW1), $NOW))[0] ?? null);
check('deny a connector -> 409', 409, thrown(fn() => deviceDeny($bank, $ref($CONN), $NOW))[0] ?? null);
check('deny expired', array('denied' => true), deviceDeny($plain, $ref($OLD), $NOW));
check('denied file gone', null, load($OLD));
check('deny audited', array('deny', 'old request (33333333)', true), array(lastAudit()['outcome'], lastAudit()['details']['target'], lastAudit()['details']['expired']));

// --- revoke ---
check('revoke self -> 409', 409, thrown(fn() => deviceRevoke($plain, $ref($PLAIN), $NOW))[0] ?? null);
check('non-banking revokes banking -> 403', 403, thrown(fn() => deviceRevoke($plain, $ref($NEW2), $NOW))[0] ?? null);
check('banking device kept', 'SUCCESS', load($NEW2)->authenticated);
check('revoke refusal audited', array('denied', 'revoke'), array(lastAudit()['outcome'], lastAudit()['details']['tried']));
check('revoke a pending device -> 409', 409, thrown(fn() => deviceRevoke($bank, $ref('55555555-0000-4000-8000-000000000008'), $NOW))[0] ?? null);
// A banking device that opened an unlock: revoking it locks that unlock.
unlockOpen('bank-mcp', 60, load($NEW2), $NOW);
$r = deviceRevoke($bank, $ref($NEW2), $NOW);
check('revoke banking device', array('revoked' => true, 'locked' => array('bank-mcp')), $r);
check('revoked file gone', null, load($NEW2));
check('its unlock locked', false, unlockState('bank-mcp', $NOW)['unlocked']);
check('revoke audited', array('revoke', 'banking', 'new tablet (22222222)'), array(lastAudit()['outcome'], lastAudit()['details']['level'], lastAudit()['details']['target']));
check('plain revokes connector', array('revoked' => true, 'locked' => array()), deviceRevoke($plain, $ref($OAUTH), $NOW));
check('connector file gone', null, load($OAUTH));

// --- no token in the audit log ---
$auditText = implode("\n", array_map('json_encode', audit()));
$leaks = array_filter(array($BANK, $PLAIN, $OAUTH, $NEW1, $NEW2, $OLD, $CONN), fn($id) => str_contains($auditText, $id));
check('audit never holds a full device id', array(), array_values($leaks));
check('list shows recent device audit entries', true, count(deviceAdminList($bank, $NOW)['audit']) > 0);

// --- expiry helpers ---
check('expiresAt', $NOW - 60 + DEVICE_REQUEST_LIFETIME, deviceRequestExpiresAt((object)array('registeredAt' => date('c', $NOW - 60))));

exec('rm -rf ' . escapeshellarg($dir));
if ($failures > 0) {
    echo "$failures failure(s)\n";
    exit(1);
}
echo "All device admin tests passed.\n";
