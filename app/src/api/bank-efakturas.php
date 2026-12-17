<?php

// GET [?connection=] -> {connection, invoices, attention, filedNow, rulesProblem, payLimits}:
// the saved eFakturas of every bank as one list (inbox and filed, newest due date first);
// with a connection only the ones that bank listed (saved by it, or in metadata banks:
// bankEfakturaListedBy()). Each invoice carries banks and bankMismatch. Inbox invoices
// whose sender has a rule (bank/efaktura-rules.md in the data repo) are filed on the way
// (bankEfakturaCollect()). Each invoice carries payFrom {connection, number, name, chosen} |
// null, payFromProblem and payFromOptions (the account for its subject in any bank, R4:
// bankEfakturaPayFrom(); the worker being down does not fail the list), payable + notPayableReason
// (bankEfakturaPayable(): the pay job's batch rules, so the app offers only what the worker
// would take) and payment (the payment marker, if any). payLimits {<c>: {canPay,
// maxPaymentNok, maxBatchNok, maxBatch}} per connection of the worker ({} when it is
// unreachable).
$device = requireBankingDevice('efakturas-read');
bankRequireMethod('GET');

$connection = $_GET['connection'] ?? null;
if ($connection !== null && !bankValidConnectionId($connection)) {
    bankRefuse($device, 'efakturas-read', 'invalid', array('field' => 'connection'), 'connection must be a connection id.', 400);
}

// The rules: fresh (a git fetch) only when an inbox invoice needs one; the folder check of
// filed invoices reads the local checkout (bankEfakturaCollect() asks each at most once).
// null = unreadable: nothing filed or moved by rule.
$rulesProblem = null;
$rules = function (bool $fresh) use (&$rulesProblem) {
    try {
        $content = $fresh ? bankEfakturaRulesRead()['content'] : bankEfakturaRulesReadLocal();
        $parsed = bankEfakturaRulesParse($content);
        if ($parsed === array() && is_string($content) && str_contains($content, '|')) {
            logPerm('BANK', 'WARN', 'eFaktura rules file has a table but no readable rule (check bank/efaktura-rules.md)');
        }
        return $parsed;
    } catch (Throwable $e) {
        logPerm('BANK', 'WARN', 'eFaktura rules unreadable: ' . $e->getMessage());
        $rulesProblem = 'The eFaktura rules could not be read, so nothing was filed or moved by rule.';
        return null;
    }
};

$base = bankInvoicesBase();
try {
    $collected = $base === null
        ? array('items' => array(), 'attention' => array(), 'filed' => 0)
        : bankEfakturaLocked($base, fn() => bankEfakturaCollect($base, $rules));
} catch (Throwable $e) {
    logPerm('BANK', 'ERROR', 'eFaktura list failed: ' . $e->getMessage());
    bankRefuse($device, 'efakturas-read', 'failed', array('message' => 'The saved eFakturas could not be read.'), 'The saved eFakturas could not be read.', 500, $connection);
}

$conns = bankWorkerConnections();
$invoices = array();
// The accounts already paid to (manual invoices' firstToAccount), read once for the list.
$paidAccounts = bankPaidAccounts($collected['items']);
foreach ($collected['items'] as $item) {
    if ($connection === null || bankEfakturaListedBy($item['meta'], $connection)) {
        $invoices[] = bankEfakturaApiItem($base, $item, $conns, $paidAccounts);
    }
}
$payLimits = array();
foreach ($conns ?? array() as $id => $c) {
    $payLimits[$id] = bankPayLimits($c);
}

bankAudit(array(
    'connection' => $connection, 'action' => 'efakturas-read', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => array('invoices' => count($invoices), 'filedNow' => $collected['filed'], 'renamed' => $collected['renamed'] ?? 0, 'attention' => count($collected['attention'])),
));
jsonOut(array(
    'connection' => $connection,
    'invoices' => bankEfakturaSort($invoices),
    'attention' => $collected['attention'],
    'filedNow' => $collected['filed'],
    'rulesProblem' => $rulesProblem,
    'payLimits' => $payLimits ?: new stdClass(),
));
