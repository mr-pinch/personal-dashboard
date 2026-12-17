<?php

// POST /api/bank/invoice/<connection>/<eInvoiceId>/subject {subject, remember?}
// -> {invoice, changed, remembered, rememberError}. Sets a picked subject: the saved
// invoice is moved to invoices/<subject>/<yyyy>/ (subjectBy 'picked', never overridden by
// a rule). remember: true also adds or replaces the sender's row in
// bank/efaktura-rules.md (a commit in the data repo; sender and subject only). A failed
// remember does not undo the move: rememberError says why.
$device = requireBankingDevice('invoice-subject');
$data = readJsonBody();
if (!bankValidConnectionId($bankConnection) || !bankValidEInvoiceId($bankInvoiceId)) {
    bankRefuse($device, 'invoice-subject', 'invalid', array('field' => 'path'), 'Not a connection id and eInvoiceId.', 400);
}
// A manual invoice's subject (and with it the paying account) is changed only with Edit in
// the app (bankManualEdit: its rules), never here (this is an MCP tool too).
if ($bankConnection === BANK_MANUAL_SEGMENT) {
    bankRefuse($device, 'invoice-subject', 'refused', array('eInvoiceId' => $bankInvoiceId, 'manual' => true),
        'A manual invoice\'s subject is changed with Edit in the Personal Dashboard app.', 409, null);
}
$subject = $data->subject ?? null;
if (!bankValidSubject($subject)) {
    bankRefuse($device, 'invoice-subject', 'invalid', array('field' => 'subject'), 'subject must be one of: ' . implode(', ', BANK_SUBJECTS) . '.', 400, $bankConnection);
}
$remember = $data->remember ?? false;
if (!is_bool($remember)) {
    bankRefuse($device, 'invoice-subject', 'invalid', array('field' => 'remember'), 'remember must be true or false.', 400, $bankConnection);
}

$audit = array('eInvoiceId' => $bankInvoiceId, 'subject' => $subject, 'remember' => $remember);
$base = bankInvoicesBase();
if ($base === null) {
    bankRefuse($device, 'invoice-subject', 'not-found', $audit, 'No saved eFaktura ' . $bankInvoiceId . ' at ' . $bankConnection . '.', 404, $bankConnection);
}
try {
    $picked = bankEfakturaPick($base, $bankConnection, $bankInvoiceId, $subject);
} catch (HttpException $e) {
    bankRefuse($device, 'invoice-subject', $e->getCode() === 404 ? 'not-found' : 'refused', $audit, $e->getMessage(), $e->getCode(), $bankConnection);
} catch (RuntimeException $e) {
    bankRefuse($device, 'invoice-subject', 'failed', $audit + array('message' => $e->getMessage()), $e->getMessage(), 500, $bankConnection);
}

$remembered = false;
$rememberError = null;
if ($remember) {
    try {
        bankEfakturaRemember($picked['item']['meta']['sender'] ?? null, $subject);
        $remembered = true;
    } catch (Throwable $e) {
        logPerm('BANK', 'WARN', 'eFaktura rule not saved: ' . $e->getMessage());
        $rememberError = $e instanceof HttpException ? $e->getMessage() : 'The rule could not be saved.';
    }
}

bankAudit(array(
    'connection' => $bankConnection, 'action' => 'invoice-subject', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => $audit + array('changed' => $picked['changed'], 'remembered' => $remembered),
));
jsonOut(array(
    'invoice' => bankEfakturaApiItem($base, $picked['item'], bankWorkerConnections()),
    'changed' => $picked['changed'],
    'remembered' => $remembered,
    'rememberError' => $rememberError,
));
