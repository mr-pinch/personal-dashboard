<?php

// POST /api/bank/manual-invoice/<id>/delete -> {deleted: <id>} (MCP bank_manual_invoice_delete):
// removes the manual invoice's folder, under the app's rules (only while unpaid with no
// payment marker or a failed / cleared one, else 409; not while a pay job holds it, 409 / 503;
// unknown id 404). Audited manual-invoice deleted (the id). $bankInvoiceId is set by the router.
$device = requireBankingDevice('manual-invoice');
bankRequireMethod('POST');
$base = bankInvoicesBase();
if ($base === null) {
    bankRefuse($device, 'manual-invoice', 'not-found', array('eInvoiceId' => $bankInvoiceId), 'No manual invoice ' . $bankInvoiceId . '.', 404);
}
bankManualRequireNoPayment($device, $bankInvoiceId);
try {
    bankManualDelete($base, $bankInvoiceId);
} catch (HttpException $e) {
    bankRefuse($device, 'manual-invoice', $e->getCode() === 404 ? 'not-found' : 'refused', array('eInvoiceId' => $bankInvoiceId, 'message' => $e->getMessage()), $e->getMessage(), $e->getCode());
}
bankAudit(array('action' => 'manual-invoice', 'device' => bankDeviceLabel($device), 'outcome' => 'deleted', 'details' => array('eInvoiceId' => $bankInvoiceId)));
jsonOut(array('deleted' => $bankInvoiceId));
