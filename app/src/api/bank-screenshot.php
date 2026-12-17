<?php

// GET /api/bank/screenshot/<connection> -> the worker's PNG. $bankConnection is set by the router.
$device = requireBankingDevice('screenshot');
bankRequireMethod('GET');
if (preg_match('/^[a-z0-9][a-z0-9-]*$/', $bankConnection) !== 1) {
    bankRefuse($device, 'screenshot', 'invalid', array('field' => 'connection'), 'connection must be a connection id.', 400);
}

$res = bankWorker('GET', '/screenshot/' . $bankConnection);
bankAudit(array(
    'connection' => $bankConnection, 'action' => 'screenshot', 'device' => bankDeviceLabel($device),
    'outcome' => $res['code'] === 200 ? 'ok' : 'failed',
));
if ($res['code'] !== 200) {
    bankWorkerFail($res);
}
http_response_code(200);
header('Content-Type: image/png');
header('Cache-Control: no-store');
echo $res['body'];
