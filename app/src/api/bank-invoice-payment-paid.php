<?php

// POST /api/bank/invoice/<connection>/<eInvoiceId>/payment-paid {confirm: "<eInvoiceId>"}
// -> {invoice}. The counterpart of payment-clear: the owner checked the bank's outgoing
// payments and this invoice WAS paid by the payment whose result is unknown. The invoice
// gets paidBy "personal-dashboard" + paidAt and the marker state "completed" (resolvedBy
// "owner", resolvedAt, resolvedByDevice); the next list drops NOT-PAID. App only
// (mcp => false, OAuth devices refused by requireBankingDevice); confirm must repeat the
// eInvoiceId. Refused while the job that started the payment is still queued or running,
// or when the worker cannot say. No settle wait: marking paid never enables a second
// payment. Audited payment-marked-paid (ids, device; never amounts).
$device = requireBankingDevice('payment-marked-paid');
$data = readJsonBody();
if (!bankValidConnectionId($bankConnection) || !bankValidEInvoiceId($bankInvoiceId)) {
    bankRefuse($device, 'payment-marked-paid', 'invalid', array('field' => 'path'), 'Not a connection id and eInvoiceId.', 400);
}
if (($data->confirm ?? null) !== $bankInvoiceId) {
    bankRefuse($device, 'payment-marked-paid', 'invalid', array('field' => 'confirm', 'eInvoiceId' => $bankInvoiceId),
        'confirm must be the eInvoiceId of the invoice: check the bank first.', 400, $bankConnection);
}
$audit = array('eInvoiceId' => $bankInvoiceId);
$base = bankInvoicesBase();
$f = $base === null ? null : bankEfakturaFiledOne($base, $bankConnection, $bankInvoiceId);
if ($f === null) {
    bankRefuse($device, 'payment-marked-paid', 'not-found', $audit, 'No filed eFaktura ' . $bankInvoiceId . ' at ' . $bankConnection . '.', 404, $bankConnection);
}
if (($f['meta']['paidBy'] ?? null) !== null) {
    bankRefuse($device, 'payment-marked-paid', 'refused', $audit, 'This invoice is already marked paid.', 409, $bankConnection);
}
$marker = bankPaymentUnresolved($f['meta']);
if ($marker === null) {
    bankRefuse($device, 'payment-marked-paid', 'refused', $audit, 'This invoice has no payment with an unknown result.', 409, $bankConnection);
}
$audit += array('bundleId' => is_string($marker['bundleId'] ?? null) ? $marker['bundleId'] : null, 'startedAt' => $marker['startedAt'] ?? null, 'state' => $marker['state'] ?? null);
// Audited under the paying bank (the marker's connection; markers from before: the invoice's).
$payConn = bankValidConnectionId($marker['connection'] ?? null) ? $marker['connection'] : $bankConnection;
if (($marker['state'] ?? null) === 'completed') {
    bankRefuse($device, 'payment-marked-paid', 'refused', $audit, 'This payment is already completed.', 409, $payConn);
}
bankPaymentJobEnded($device, 'payment-marked-paid', $audit, $marker, $payConn);
try {
    $item = bankEfakturaPaymentPaid($base, $bankConnection, $bankInvoiceId, bankDeviceLabel($device),
        array('bundleId' => $marker['bundleId'] ?? null, 'startedAt' => $marker['startedAt'] ?? null));
} catch (HttpException $e) {
    bankRefuse($device, 'payment-marked-paid', $e->getCode() === 404 ? 'not-found' : 'refused', $audit, $e->getMessage(), $e->getCode(), $payConn);
} catch (RuntimeException $e) {
    bankRefuse($device, 'payment-marked-paid', 'failed', $audit + array('message' => $e->getMessage()), $e->getMessage(), 500, $payConn);
}
bankAudit(array(
    'connection' => $payConn, 'action' => 'payment-marked-paid', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => $audit + array('message' => 'payment marked paid by ' . bankDeviceLabel($device) . ' after checking the bank'),
));
jsonOut(array('invoice' => bankEfakturaApiItem($base, $item, bankWorkerConnections())));
