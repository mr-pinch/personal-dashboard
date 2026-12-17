<?php

// GET /api/bank/job/<id> -> the worker's Job. $bankJobId is set by the router.
// Over MCP (an OAuth device, or through /mcp) the pay job's own questions (input kinds
// approve-payment, confirm-duplicate) lose their data: the answer token and what the bank
// asks to sign are for the app only (bankJobForMcp()).
$device = requireBankingDevice('job-view');
bankRequireMethod('GET');

$res = bankWorker('GET', '/jobs/' . $bankJobId);
if ($res['code'] !== 200 || !is_array($res['json'])) {
    bankWorkerFail($res);
}
$viaMcp = ($GLOBALS['pdBankVia'] ?? null) === 'mcp' || isOAuthDevice($device);
jsonOut($viaMcp ? bankJobForMcp($res['json']) : $res['json']);
