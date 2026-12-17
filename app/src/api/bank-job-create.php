<?php

// POST {connection, action, params} -> the worker's Job.
// actions pay and payManual (params {invoices: [eInvoiceId]}) move money: here only an approved
// app device with banking may start them (the app asks its own approval), never an OAuth (MCP)
// device and never through /mcp (bank_job_start does not list them either). Over MCP payments
// start with bank_efaktura_pay / bank_manual_pay (bankMcpPay(): params origin 'mcp'); params
// origin is refused here for every action, so the app's POST job can never set it. The worker
// checks the batch itself.
$device = requireBankingDevice('job-request');
$data = readJsonBody();

$connection = $data->connection ?? null;
if (!is_string($connection) || preg_match('/^[a-z0-9][a-z0-9-]*$/', $connection) !== 1) {
    bankRefuse($device, 'job-request', 'invalid', array('field' => 'connection'), 'connection must be a connection id.', 400);
}
$appOnly = array('pay', 'payManual');
$actions = array('login', 'status', 'logout', 'accounts', 'transactions', 'sync', 'efaktura');
$action = $data->action ?? null;
$viaMcp = ($GLOBALS['pdBankVia'] ?? null) === 'mcp' || isOAuthDevice($device) || (($GLOBALS['pdApiCall']['viaMcp'] ?? false) === true);
if (is_string($action) && in_array($action, $appOnly, true) && $viaMcp) {
    $why = 'Payments are not started with bank_job_start: use bank_efaktura_pay or bank_manual_pay.';
    bankRefuse($device, 'job-request', 'denied', array('job' => $action, 'message' => $why), $why, 403, $connection);
}
if (!is_string($action) || !in_array($action, array_merge($actions, $viaMcp ? array() : $appOnly), true)) {
    bankRefuse($device, 'job-request', 'invalid', array('field' => 'action'), 'action must be one of: ' . implode(', ', $actions) . '.', 400, $connection);
}
$params = $data->params ?? new stdClass();
if (!is_object($params)) {
    bankRefuse($device, 'job-request', 'invalid', array('field' => 'params'), 'params must be an object.', 400, $connection);
}
// origin 'mcp' is set only by bankMcpPay() (the MCP pay tools), never taken from a request.
if (property_exists($params, 'origin')) {
    bankRefuse($device, 'job-request', 'invalid', array('field' => 'params.origin', 'job' => $action), 'params.origin cannot be set.', 400, $connection);
}
$details = array('job' => $action);
if ($action === 'pay' || $action === 'payManual') {
    // {invoices: [eInvoiceId]}, 1-20 distinct ids; nothing else is passed on.
    $ids = $params->invoices ?? null;
    if (!is_array($ids) || count($ids) < 1 || count($ids) > BANK_PAY_MAX_BATCH
        || count(array_filter($ids, fn($id) => bankValidEInvoiceId($id))) !== count($ids) || count(array_unique($ids)) !== count($ids)) {
        bankRefuse($device, 'job-request', 'invalid', array('field' => 'params', 'job' => $action),
            'params.invoices must be 1 to ' . BANK_PAY_MAX_BATCH . ' different eInvoice ids.', 400, $connection);
    }
    $params = array('invoices' => array_values($ids));
    $details['invoices'] = $params['invoices'];
}

$res = bankWorker('POST', '/jobs', array('connection' => $connection, 'action' => $action, 'params' => $params));
$ok = $res['code'] === 200 && is_array($res['json']);
bankAudit(array(
    'connection' => $connection,
    'action' => 'job-request',
    'jobId' => $ok && is_string($res['json']['id'] ?? null) ? $res['json']['id'] : null,
    'device' => bankDeviceLabel($device),
    'outcome' => $ok ? 'ok' : 'failed',
    'details' => $details,
));
if (!$ok) {
    bankWorkerFail($res);
}
jsonOut($res['json']);
