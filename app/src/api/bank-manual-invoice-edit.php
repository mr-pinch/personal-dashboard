<?php

// POST /api/bank/manual-invoice/<id> {the create's fields, all of them; document optional
// (without it the document, or having none, is kept), removeDocument? (true: remove it)} -> {invoice} (MCP bank_manual_invoice_edit). The app's
// edit rules: only while unpaid with no payment marker or a failed / cleared one (else 409),
// not while a pay job holds it (409; the worker cannot say: 503), unknown id 404, the
// duplicate warning as on create. Audited manual-invoice edited (ids only). $bankInvoiceId is
// set by the router.
$device = requireBankingDevice('manual-invoice');
bankRequireMethod('POST');
$base = bankInvoicesBase();
if ($base === null) {
    bankRefuse($device, 'manual-invoice', 'not-found', array('eInvoiceId' => $bankInvoiceId), 'No manual invoice ' . $bankInvoiceId . '.', 404);
}
$req = bankManualToolRequest($device, false, $bankInvoiceId);
$given = readJsonBody()->eInvoiceId ?? $bankInvoiceId;
if ($given !== $bankInvoiceId) {
    bankRefuse($device, 'manual-invoice', 'invalid', array('eInvoiceId' => $bankInvoiceId, 'field' => 'eInvoiceId'), 'eInvoiceId does not match the invoice edited.', 400);
}
bankManualRequireNoPayment($device, $bankInvoiceId);
$label = bankDeviceLabel($device);
$tmp = null;
try {
    $tmp = bankManualTempDoc($req['doc']);
    // Over MCP the subject (the paying account) cannot change (keepSubject).
    $res = bankManualEdit($base, $bankInvoiceId, $req["fields"], $tmp, $req["docType"], $label, bankManualRules(), $req["allowDuplicate"], null, bankViaMcp($device), $req["removeDocument"]);
} catch (HttpException $e) {
    bankRefuse($device, 'manual-invoice', $e->getCode() === 404 ? 'not-found' : 'refused', array('eInvoiceId' => $bankInvoiceId, 'message' => $e->getMessage()), $e->getMessage(), $e->getCode());
} catch (RuntimeException $e) {
    logPerm('BANK', 'ERROR', 'manual invoice not changed: ' . $e->getMessage());
    bankRefuse($device, 'manual-invoice', 'failed', array('eInvoiceId' => $bankInvoiceId), 'The manual invoice could not be changed.', 500);
} finally {
    if ($tmp !== null && is_file($tmp)) {
        unlink($tmp);
    }
}
if (isset($res['duplicates'])) {
    bankManualDuplicateRefuse($device, $res['duplicates'], $bankInvoiceId);
}
bankAudit(array(
    'action' => 'manual-invoice', 'device' => $label, 'outcome' => 'edited',
    'details' => array('eInvoiceId' => $bankInvoiceId, 'document' => $req['docType'] ?? ($req['removeDocument'] ? 'removed' : 'kept'), 'duplicateConfirmed' => $req['allowDuplicate']),
));
jsonOut(array('invoice' => bankEfakturaApiItem($base, $res['item'], bankWorkerConnections())));
