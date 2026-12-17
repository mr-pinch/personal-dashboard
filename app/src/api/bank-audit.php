<?php

// GET ?limit=200&connection= -> {entries}, newest first (app and worker files).
$device = requireBankingDevice('audit-view');
bankRequireMethod('GET');

$limit = isset($_GET['limit']) ? (int)$_GET['limit'] : 200;
$limit = max(1, min(1000, $limit));
$connection = $_GET['connection'] ?? null;
if ($connection === '') {
    $connection = null;
}
if ($connection !== null && (!is_string($connection) || preg_match('/^[a-z0-9][a-z0-9-]*$/', $connection) !== 1)) {
    bankRefuse($device, 'audit-view', 'invalid', array('field' => 'connection'), 'connection must be a connection id.', 400);
}
bankAudit(array('connection' => $connection, 'action' => 'audit-view', 'device' => bankDeviceLabel($device), 'outcome' => 'ok'));
jsonOut(array('entries' => bankAuditRead($limit, $connection)));
