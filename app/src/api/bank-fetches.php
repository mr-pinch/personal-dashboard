<?php

// GET ?connection= -> {connection, today, accounts: {<account>: {fetches, coverage,
// historyComplete, lastFetchedAt, missing}}} for every account with saved fetch
// files (bankFetchSummary()). missing = what a sync ("Fetch all") still has to
// fetch besides the settle window it always refetches. An account never fetched
// is not listed.
$device = requireBankingDevice('fetches-read');
bankRequireMethod('GET');

$connection = $_GET['connection'] ?? null;
if (!is_string($connection) || !bankValidSegment($connection)) {
    bankRefuse($device, 'fetches-read', 'invalid', array('field' => 'connection'), 'connection must be letters, digits, dot, dash or underscore.', 400);
}

$today = gmdate('Y-m-d');
$accounts = array();
// One entry per account: its directories under every spelling (1234.56.78901 and
// 12345678901) together, under the NNNN.NN.NNNNN form for 11 digits.
foreach (bankFetchAccounts($connection) as $account) {
    $name = bankFormatAccountNumber($account);
    if (isset($accounts[$name])) {
        continue;
    }
    $files = bankTransactionFiles($connection, $account);
    if (count($files) > 0) {
        $accounts[$name] = bankFetchSummary($files, $today);
    }
}
bankAudit(array(
    'connection' => $connection, 'action' => 'fetches-read', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => array('accounts' => count($accounts)),
));
jsonOut(array('connection' => $connection, 'today' => $today, 'accounts' => $accounts === array() ? new stdClass() : $accounts));
