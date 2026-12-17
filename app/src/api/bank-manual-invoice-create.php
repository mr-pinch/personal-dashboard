<?php

// POST /api/bank/manual-invoice {sender {name, orgNo?}, creditAccount, kid | message, amount,
// dueDate, subject, document? {filename, contentType, base64} (none: "No document"), saveAnyway?} -> {invoice}
// (MCP bank_manual_invoice_create). The app form's rules
// (bankManualToolInput(): check digits, 20 MB, type by its bytes) and filing
// (bankManualCreate()); a filed invoice with the same account, amount and KID or message:
// 409 with details.duplicates unless saveAnyway. Audited manual-invoice created (ids only,
// via mcp when over MCP).
$device = requireBankingDevice('manual-invoice');
bankRequireMethod('POST');
$req = bankManualToolRequest($device, true);
$tmp = null;
try {
    $tmp = bankManualTempDoc($req['doc']);
    $res = bankManualCreate(bankDataDir() . '/invoices', $req['fields'], $tmp, $req['docType'], bankDeviceLabel($device), bankManualRules(), $req['allowDuplicate']);
} catch (RuntimeException $e) {
    logPerm('BANK', 'ERROR', 'manual invoice not saved: ' . $e->getMessage());
    bankRefuse($device, 'manual-invoice', 'failed', array('message' => 'not saved'), 'The manual invoice could not be saved.', 500);
} finally {
    if ($tmp !== null && is_file($tmp)) {
        unlink($tmp);
    }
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
