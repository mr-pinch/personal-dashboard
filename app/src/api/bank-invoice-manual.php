<?php

// POST /api/bank/invoice/manual/<id> (multipart, as the create; document optional: without it
// the document, or having none, is kept; fields.removeDocument true removes it) -> {invoice}:
// edit a manual invoice (moved/renamed all or nothing, bankManualEdit()).
// DELETE /api/bank/invoice/manual/<id> -> {deleted: <id>}: remove its folder.
// Both only while it is unpaid and has no payment marker (else 409); unknown id 404. App
// only (over MCP: bank-manual-invoice-edit.php / -delete.php). Audited manual-invoice edited / deleted with the id. $bankInvoiceId is set by the router.
$device = requireBankingDevice('manual-invoice');
$method = $_SERVER['REQUEST_METHOD'] ?? '';
if ($method !== 'POST' && $method !== 'DELETE') {
    throw new HttpException('Method not allowed.', 405);
}
$base = bankInvoicesBase();
if ($base === null) {
    bankRefuse($device, 'manual-invoice', 'not-found', array('eInvoiceId' => $bankInvoiceId), 'No manual invoice ' . $bankInvoiceId . '.', 404);
}
$label = bankDeviceLabel($device);
// Not while a pay / payManual job has it (the worker also refuses a marker for an invoice
// changed since its batch was built); the worker cannot say -> 503.
bankManualRequireNoPayment($device, $bankInvoiceId);
$req = $method === 'POST' ? bankManualRequest($device, false, $bankInvoiceId) : null;
try {
    if ($req === null) {
        bankManualDelete($base, $bankInvoiceId);
    } else {
        $res = bankManualEdit($base, $bankInvoiceId, $req['fields'], $req['doc'], $req['docType'], $label, bankManualRules(), $req['allowDuplicate'], null, false, $req['removeDocument']);
    }
} catch (HttpException $e) {
    bankRefuse($device, 'manual-invoice', $e->getCode() === 404 ? 'not-found' : 'refused', array('eInvoiceId' => $bankInvoiceId, 'message' => $e->getMessage()), $e->getMessage(), $e->getCode());
} catch (RuntimeException $e) {
    logPerm('BANK', 'ERROR', 'manual invoice not changed: ' . $e->getMessage());
    bankRefuse($device, 'manual-invoice', 'failed', array('eInvoiceId' => $bankInvoiceId), 'The manual invoice could not be changed.', 500);
}
if ($req === null) {
    bankAudit(array('action' => 'manual-invoice', 'device' => $label, 'outcome' => 'deleted', 'details' => array('eInvoiceId' => $bankInvoiceId)));
    jsonOut(array('deleted' => $bankInvoiceId));
    return;
}
if (isset($res['duplicates'])) {
    bankManualDuplicateRefuse($device, $res['duplicates'], $bankInvoiceId);
}
bankAudit(array(
    'action' => 'manual-invoice', 'device' => $label, 'outcome' => 'edited',
    'details' => array('eInvoiceId' => $bankInvoiceId, 'document' => $req['docType'] ?? ($req['removeDocument'] ? 'removed' : 'kept'), 'duplicateConfirmed' => $req['allowDuplicate']),
));
jsonOut(array('invoice' => bankEfakturaApiItem($base, $res['item'], bankWorkerConnections())));
