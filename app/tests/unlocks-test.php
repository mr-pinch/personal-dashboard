<?php

// Unit tests for src/common/unlocks.php. Run: php tests/unlocks-test.php

class HttpException extends Exception {
}

$dir = sys_get_temp_dir() . '/pd-unlocks-test-' . getmypid();
putenv('PD_UNLOCK_DIR=' . $dir);

require __DIR__ . '/../src/common/unlocks.php';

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

function logLines() {
    $path = unlockDir() . '/log.jsonl';
    return is_file($path) ? file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) : array();
}

function countEvent($event) {
    return count(array_filter(logLines(), function ($l) use ($event) {
        return strpos($l, '"event":"' . $event . '"') !== false;
    }));
}

$phone = (object)array('deviceName' => 'phone', 'authenticated' => 'SUCCESS', 'banking' => true);
$noBank = (object)array('deviceName' => 'laptop', 'authenticated' => 'SUCCESS');
$oauth = (object)array('deviceName' => 'claude', 'authenticated' => 'SUCCESS', 'source' => 'oauth', 'banking' => true);

check('registry bank-mcp', array('id' => 'bank-mcp', 'title' => 'Bank over MCP', 'durations' => array(15, 60, 240), 'maxMinutes' => 240, 'requires' => 'banking'), unlockRegistry()['bank-mcp']);
check('helpers', array(true, false, true, false), array(isOAuthDevice($oauth), isOAuthDevice($phone), deviceHas($phone, 'banking'), deviceHas($noBank, 'banking')));

check('locked without file', false, unlockState('bank-mcp', 1000)['unlocked']);

$s = unlockOpen('bank-mcp', 60, $phone, 1000);
check('open until', 1000 + 3600, $s['unlockedUntil']);
check('open by', 'phone', $s['unlockedBy']);
check('open unlocked', true, $s['unlocked']);
check('open log', 1, countEvent('unlock'));

check('unlocked at 4599', true, unlockState('bank-mcp', 4599)['unlocked']);
check('locked at 4600', false, unlockState('bank-mcp', 4600)['unlocked']);
unlockState('bank-mcp', 4700);
check('expired logged once', 1, countEvent('expired'));

$s = unlockOpen('bank-mcp', 15, $phone, 2000);
check('reopen until', 2000 + 900, $s['unlockedUntil']);
$s = unlockOpen('bank-mcp', 15, $phone, 2100);
check('reopen while unlocked', 2100 + 900, $s['unlockedUntil']);

check('bad duration 400', 400, (thrown(function () use ($phone) { unlockOpen('bank-mcp', 30, $phone, 1000); }) ?? array(null))[0]);
$t = thrown(function () use ($noBank) { unlockOpen('bank-mcp', 60, $noBank, 1000); });
check('no banking', array(403, 'This device does not have banking. Approve it with ./approve-device.sh --banking <device>.'), $t);
$noBankWithId = (object)array('deviceId' => '1a2b3c4d-0000-4000-8000-000000000000', 'deviceName' => 'laptop', 'authenticated' => 'SUCCESS');
$t = thrown(function () use ($noBankWithId) { unlockOpen('bank-mcp', 60, $noBankWithId, 1000); });
check('no banking names the device', array(403, 'This device does not have banking. Approve it with ./approve-device.sh --banking 1a2b3c4d.'), $t);
$t = thrown(function () use ($oauth) { unlockOpen('bank-mcp', 60, $oauth, 1000); });
check('oauth refused', array(403, 'Unlocks can only be changed in the Personal Dashboard app.'), $t);
check('unknown 404', 404, (thrown(function () { unlockState('nope', 1000); }) ?? array(null))[0]);
check('unknown open 404', 404, (thrown(function () use ($phone) { unlockOpen('nope', 15, $phone, 1000); }) ?? array(null))[0]);

file_put_contents(unlockDir() . '/bank-mcp.json', 'not json');
check('corrupt state is locked', false, unlockState('bank-mcp', 1000)['unlocked']);

unlockOpen('bank-mcp', 60, $phone, 1050);
$s = unlockClose('bank-mcp', 'phone', 1100);
check('close locks', false, $s['unlocked']);
check('close log', 1, countEvent('lock'));
check('close log by', true, strpos(implode("\n", logLines()), '"by":"phone"') !== false);
unlockClose('bank-mcp', 'phone', 1200);
check('close again no log', 1, countEvent('lock'));

check('states list', array('bank-mcp'), array_column(unlockStates(1300), 'id'));

// Guard for unlock-tagged tools.
$route = array('tool' => array('name' => 'bank_x', 'unlock' => 'bank-mcp', 'description' => 'D'));
$plain = array('tool' => array('name' => 'todo_get', 'description' => 'T'));
$refusal = array(403, 'Bank over MCP is locked. Unlock it in the Personal Dashboard app.');
unlockClose('bank-mcp', 'phone', 1400);
check('guard off mcp throws', $refusal, thrown(function () use ($route, $phone) { unlockGuard($route, $phone, true, 1400); }));
check('guard off app caller ok', null, thrown(function () use ($route, $phone) { unlockGuard($route, $phone, false, 1400); }));
check('guard off oauth http throws', $refusal, thrown(function () use ($route, $oauth) { unlockGuard($route, $oauth, false, 1400); }));
check('guard off no log', 0, countEvent('mcp-call'));
$refusedLines = array_values(array_map(fn($l) => json_decode($l, true), array_filter(logLines(), fn($l) => strpos($l, '"event":"mcp-refused"') !== false)));
check('guard off logs mcp-refused (mcp, oauth http)', array(array('bank_x', 'mcp', 'phone'), array('bank_x', 'http', 'claude')), array_map(fn($e) => array($e['tool'], $e['via'], $e['by']), $refusedLines));
unlockOpen('bank-mcp', 15, $phone, 1500);
check('guard on no throw', null, thrown(function () use ($route, $oauth) { unlockGuard($route, $oauth, true, 1500); }));
check('guard on one log', 1, countEvent('mcp-call'));
$callLine = json_decode(array_values(array_filter(logLines(), fn($l) => strpos($l, '"event":"mcp-call"') !== false))[0], true);
check('guard on log fields', array('event' => 'mcp-call', 'unlock' => 'bank-mcp', 'tool' => 'bank_x', 'by' => 'claude', 'via' => 'mcp'), array_intersect_key($callLine, array_flip(array('event', 'unlock', 'tool', 'by', 'via'))));
unlockGuard($route, $oauth, false, 1500);
$callLine = json_decode(array_values(array_filter(logLines(), fn($l) => strpos($l, '"event":"mcp-call"') !== false))[1], true);
check('guard on oauth http: via http', 'http', $callLine['via']);
unlockClose('bank-mcp', 'phone', 1600);
check('guard plain never throws', null, thrown(function () use ($plain, $oauth) { unlockGuard($plain, $oauth, true, 1600); }));
check('guard plain no log', 2, countEvent('mcp-call'));
check('tool description prefixed', "Requires 'Bank over MCP' to be unlocked. D", unlockToolDescription($route['tool']));
check('tool description plain', 'T', unlockToolDescription($plain['tool']));

// A lapsed unlock nobody read is logged as expired before the next unlock.
$before = countEvent('expired');
unlockOpen('bank-mcp', 15, $phone, 5000);
unlockOpen('bank-mcp', 15, $phone, 5000 + 900 + 10);
check('lapsed unlock logged once', $before + 1, countEvent('expired'));
$events = array_map(fn($l) => json_decode($l, true)['event'], logLines());
check('expired between unlocks', array('unlock', 'expired', 'unlock'), array_slice($events, -3));

// The device that unlocked is stored (name + id prefix); unbanking it locks what it opened.
$tablet = (object)array('deviceName' => 'tablet', 'deviceId' => 'aaaaaaaa-0000-4000-8000-000000000001', 'authenticated' => 'SUCCESS', 'banking' => true);
$tablet2 = (object)array('deviceName' => 'tablet', 'deviceId' => 'bbbbbbbb-0000-4000-8000-000000000002', 'authenticated' => 'SUCCESS', 'banking' => true);
unlockOpen('bank-mcp', 15, $tablet, 7000);
check('stored unlockedByDevice', 'tablet (aaaaaaaa)', json_decode(file_get_contents(unlockDir() . '/bank-mcp.json'), true)['unlockedByDevice']);
check('close opened by other device (same name): nothing', array(), unlockCloseOpenedBy($tablet2, 'unbanking', 7010));
check('still unlocked', true, unlockState('bank-mcp', 7010)['unlocked']);
check('close opened by device', array('bank-mcp'), unlockCloseOpenedBy($tablet, 'unbanking', 7020));
check('locked after', false, unlockState('bank-mcp', 7020)['unlocked']);
$last = json_decode(logLines()[count(logLines()) - 1], true);
check('unbanking log line', array('unbanking', 'bank-mcp', 'tablet', 'tablet (aaaaaaaa)'), array($last['event'], $last['unlock'], $last['by'], $last['device']));
check('close opened by: already locked, nothing', array(), unlockCloseOpenedBy($tablet, 'unbanking', 7030));
// State written before unlockedByDevice existed: matched on the name.
file_put_contents(unlockDir() . '/bank-mcp.json', json_encode(array('unlockedUntil' => 9000, 'unlockedBy' => 'tablet', 'unlockedAt' => 8000, 'expired' => false)));
check('old state: matched on name', array('bank-mcp'), unlockCloseOpenedBy($tablet2, 'unbanking', 8100));

array_map('unlink', glob($dir . '/*'));
@rmdir($dir);

exit($failures === 0 ? 0 : 1);
