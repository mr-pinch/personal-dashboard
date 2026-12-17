<?php

// GET ?connection= -> {connection, accounts, fetchedAt, configuredUnknown?}: the
// connection's accounts, also while signed out or with the worker down
// (bankAccountList()): the last accounts job's saved list (accounts/<c>.json,
// written by the worker; fetchedAt is its time, null without one), then configured
// accounts not in it (worker /connections; unreachable -> skipped,
// configuredUnknown: true), then account numbers that only have transaction files.
// Each: {number, name, balance?, currency?, subject?, paysEfaktura?, configured, fetched}.
$device = requireBankingDevice('accounts-read');
bankRequireMethod('GET');

$connection = $_GET['connection'] ?? null;
if (!is_string($connection) || !bankValidSegment($connection)) {
    bankRefuse($device, 'accounts-read', 'invalid', array('field' => 'connection'), 'connection must be letters, digits, dot, dash or underscore.', 400);
}

$saved = bankSavedAccounts($connection);
$configured = bankWorkerAccounts($connection);
$accounts = bankAccountList($saved, $configured, bankFetchAccounts($connection));
bankAudit(array(
    'connection' => $connection, 'action' => 'accounts-read', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => array('accounts' => count($accounts), 'fetched' => count($saved['accounts'] ?? array()), 'workerUp' => $configured !== null),
));
$out = array('connection' => $connection, 'accounts' => $accounts, 'fetchedAt' => $saved['fetchedAt'] ?? null);
if ($configured === null) {
    $out['configuredUnknown'] = true;
}
jsonOut($out);
