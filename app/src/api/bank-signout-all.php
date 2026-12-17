<?php

// POST: sign out of every bank (the emergency action). Locks 'bank-mcp' first, so it
// is locked even when the worker cannot be reached. The worker call takes up to ~81 s.
$device = requireBankingDevice('signout-all');
bankRequireMethod('POST');
// The worker call waits up to 90 s (over MCP too). PHP's time limit counts CPU time
// on Linux, not waiting, but make sure it never cuts the sign-out short.
set_time_limit(150);

unlockClose('bank-mcp', 'sign-out-all', time());
$res = bankWorker('POST', '/signout-all', array(), 90);
$ok = $res['code'] === 200 && is_array($res['json']);
bankAudit(array(
    'action' => 'signout-all',
    'device' => bankDeviceLabel($device),
    'outcome' => $ok ? 'done' : 'failed',
    'details' => $ok ? array('results' => $res['json']) : array('code' => $res['code']),
));
if (!$ok) {
    bankWorkerFail($res);
}
jsonOut(array('results' => $res['json']));
