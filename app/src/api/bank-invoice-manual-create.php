<?php

// POST /api/bank/invoice/manual (multipart: fields = JSON {senderName, senderOrgNo, creditAccount,
// kid, message, amount, dueDate, subject, allowDuplicate}, document = PDF/JPEG/PNG, max 20 MB,
// optional: without it "No document", metadata noDocument) -> {invoice}. A manual invoice (paper, email, EHF), filed at once like an eFaktura
// (bankManualCreate()). A filed invoice with the same account, amount and KID or message:
// 409 with details.duplicates, unless allowDuplicate. App only (no MCP tool yet). Audited
// manual-invoice created with the id, never amounts, KID or accounts.
$device = requireBankingDevice('manual-invoice');
bankRequireMethod('POST');
$req = bankManualRequest($device, true);
try {
    $res = bankManualCreate(bankDataDir() . '/invoices', $req['fields'], $req['doc'], $req['docType'], bankDeviceLabel($device), bankManualRules(), $req['allowDuplicate']);
} catch (RuntimeException $e) {
    logPerm('BANK', 'ERROR', 'manual invoice not saved: ' . $e->getMessage());
    bankRefuse($device, 'manual-invoice', 'failed', array('message' => 'not saved'), 'The manual invoice could not be saved.', 500);
}
if (isset($res['duplicates'])) {
    bankManualDuplicateRefuse($device, $res['duplicates'], null);
}
$id = $res['item']['meta']['eInvoiceId'];
bankAudit(array(
    'action' => 'manual-invoice', 'device' => bankDeviceLabel($device), 'outcome' => 'created',
    'details' => array('eInvoiceId' => $id, 'document' => $req['docType'] ?? 'none', 'duplicateConfirmed' => $req['allowDuplicate']),
));
jsonOut(array('invoice' => bankEfakturaApiItem(bankInvoicesBase(), $res['item'], bankWorkerConnections())));
