<?php

// GET: {workerUp, connections, savedAt}. Worker unreachable -> the saved copy, every
// state 'unknown', the saved one in lastKnownState (plus savedAt).
$device = requireBankingDevice('status-view');
bankRequireMethod('GET');

$res = bankWorker('GET', '/connections');
if ($res['code'] === 200 && is_array($res['json'])) {
    bankStateSave($res['json']);
    $saved = bankStateLoad();
    bankAudit(array('action' => 'status-view', 'device' => bankDeviceLabel($device), 'outcome' => 'ok', 'details' => array('workerUp' => true)));
    jsonOut(array('workerUp' => true, 'connections' => $res['json'], 'savedAt' => $saved['savedAt'] ?? null));
} elseif ($res['code'] === null) {
    $saved = bankStateLoad();
    $connections = array();
    foreach ($saved['connections'] ?? array() as $c) {
        $c = is_array($c) ? $c : array();
        // The saved state is only the last known one: say so, keep it apart.
        $c['lastKnownState'] = is_string($c['state'] ?? null) ? $c['state'] : 'unknown';
        $c['savedAt'] = $saved['savedAt'] ?? null;
        $c['state'] = 'unknown';
        $connections[] = $c;
    }
    bankAudit(array('action' => 'status-view', 'device' => bankDeviceLabel($device), 'outcome' => 'ok', 'details' => array('workerUp' => false)));
    jsonOut(array('workerUp' => false, 'connections' => $connections, 'savedAt' => $saved['savedAt'] ?? null));
} else {
    bankAudit(array('action' => 'status-view', 'device' => bankDeviceLabel($device), 'outcome' => 'failed', 'details' => array('code' => $res['code'])));
    bankWorkerFail($res);
}
