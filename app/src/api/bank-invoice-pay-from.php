<?php

// POST /api/bank/invoice/<connection>/<eInvoiceId>/pay-from {account: {connection, number} | null}
// -> {invoice}. The owner's choice of the account that pays a filed invoice (metadata
// payFromAccount, the folder does not move): one of the invoice's payFromOptions, in any
// bank; null = back to the default (bankEfakturaPayFrom()). <connection> = the invoice's
// connection as listed (the bank that saved it). Moves no money: paying stays app only.
// Audited invoice-pay-from with the eInvoiceId and the chosen connection, never account numbers.
$device = requireBankingDevice('invoice-pay-from');
$data = readJsonBody();
if (!bankValidConnectionId($bankConnection) || !bankValidEInvoiceId($bankInvoiceId)) {
    bankRefuse($device, 'invoice-pay-from', 'invalid', array('field' => 'path'), 'Not a connection id and eInvoiceId.', 400);
}
// Manual invoices are app only: their pay-from account is not chosen over MCP.
if ($bankConnection === BANK_MANUAL_SEGMENT && ($GLOBALS['pdBankVia'] ?? null) === 'mcp') {
    bankRefuse($device, 'invoice-pay-from', 'denied', array('eInvoiceId' => $bankInvoiceId, 'manual' => true),
        'Manual invoices are changed only in the Personal Dashboard app.', 403, null);
}
$account = is_object($data) && property_exists($data, 'account') ? $data->account : false;
if ($account !== null && !($account instanceof stdClass && bankValidConnectionId($account->connection ?? null) && is_string($account->number ?? null)
    && strlen($account->number) <= 64)) {
    bankRefuse($device, 'invoice-pay-from', 'invalid', array('field' => 'account', 'eInvoiceId' => $bankInvoiceId),
        'account must be {connection, number} (one of the invoice\'s payFromOptions) or null.', 400, $bankConnection);
}
$account = $account === null ? null : array('connection' => $account->connection, 'number' => $account->number);
$audit = array('eInvoiceId' => $bankInvoiceId, 'payFromConnection' => $account['connection'] ?? null);
$base = bankInvoicesBase();
if ($base === null) {
    bankRefuse($device, 'invoice-pay-from', 'not-found', $audit, 'No saved eFaktura ' . $bankInvoiceId . ' at ' . $bankConnection . '.', 404, $bankConnection);
}
$conns = bankWorkerConnections();
try {
    $item = bankEfakturaSetPayFrom($base, $bankConnection, $bankInvoiceId, $account, bankPayAccounts($conns));
} catch (HttpException $e) {
    bankRefuse($device, 'invoice-pay-from', $e->getCode() === 404 ? 'not-found' : 'refused', $audit, $e->getMessage(), $e->getCode(), $bankConnection);
} catch (RuntimeException $e) {
    bankRefuse($device, 'invoice-pay-from', 'failed', $audit + array('message' => $e->getMessage()), $e->getMessage(), 500, $bankConnection);
}
bankAudit(array(
    'connection' => $bankConnection, 'action' => 'invoice-pay-from', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => $audit,
));
jsonOut(array('invoice' => bankEfakturaApiItem($base, $item, $conns)));
