<?php

// GET ?connection=&account= -> {transactions, files, fetches} from all files in
// /data/bank/transactions/<connection>/<account>/ (the worker writes one per
// fetch, named <from>_<to>.json; read by bankTransactionFiles()). A newer fetch
// supersedes older rows in its period (bankMergedTransactions()). fetches =
// [{from, to, fetchedAt, count}] per file, newest fetch first, also for fetches
// that found nothing.
$device = requireBankingDevice('transactions-read');
bankRequireMethod('GET');

$connection = $_GET['connection'] ?? null;
$account = $_GET['account'] ?? null;
foreach (array('connection' => $connection, 'account' => $account) as $name => $value) {
    if (!is_string($value) || !bankValidSegment($value)) {
        bankRefuse($device, 'transactions-read', 'invalid', array('field' => $name), $name . ' must be letters, digits, dot, dash or underscore.', 400);
    }
}

$files = bankTransactionFiles($connection, $account);
$fetches = array_map(fn($f) => array('from' => $f['from'], 'to' => $f['to'], 'fetchedAt' => $f['fetchedAt'], 'count' => count($f['rows'])), $files);
bankAudit(array(
    'connection' => $connection, 'action' => 'transactions-read', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => array('files' => count($files)),
));
jsonOut(array(
    'transactions' => bankMergedTransactions($files),
    'files' => array_column($files, 'name'),
    'fetches' => $fetches,
));
