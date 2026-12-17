<?php

// Unit tests for src/common/routes.php (the route table, no I/O). Run: php tests/routes-test.php
// The rule: every API endpoint has an MCP tool, or an exemption with a reason.

require __DIR__ . '/../src/common/routes.php';
if (!class_exists('HttpException')) {
    class HttpException extends Exception {
    }
}
require __DIR__ . '/../src/common/unlocks.php';

$failures = 0;

function check($name, $expected, $actual) {
    global $failures;
    if ($expected === $actual) {
        echo "ok   $name\n";
    } else {
        $failures++;
        echo "FAIL $name\n  expected: " . var_export($expected, true) . "\n  actual:   " . var_export($actual, true) . "\n";
    }
}

$routedFiles = array_column(apiRoutes(), 'file');
$sortedToolNames = array_map(fn($r) => $r['tool']['name'], apiTools());
sort($sortedToolNames);

// Every endpoint file is routed; every route has a tool or a reasoned exemption.
foreach (glob(__DIR__ . '/../src/api/*.php') as $f) check('routed: ' . basename($f), true, in_array(basename($f), $routedFiles, true));
foreach (apiRoutes() as $r) check('rule: ' . $r['file'], true, isset($r['tool']) || (($r['mcp'] ?? null) === false && trim($r['reason'] ?? '') !== ''));
check('tool names', ['bank_accounts','bank_audit','bank_efaktura_pay','bank_efakturas','bank_fetches','bank_invoice_pay_from','bank_invoice_subject','bank_job_get','bank_job_start','bank_manual_invoice_create','bank_manual_invoice_delete','bank_manual_invoice_edit','bank_manual_pay','bank_signout_all','bank_status','bank_transactions','file_create','file_delete','file_get','file_save','files_list','status_check','status_get','status_service','todo_archive','todo_get','todo_item_update','todo_items','todo_save','unlocks_get'], $sortedToolNames);
foreach (apiTools() as $r) check('title+hint: ' . $r['tool']['name'], true, ($r['tool']['title'] ?? '') !== '' && (isset($r['tool']['annotations']['readOnlyHint']) || isset($r['tool']['annotations']['destructiveHint'])));
foreach (apiTools() as $r) if (isset($r['tool']['unlock'])) check('unlock known: ' . $r['tool']['name'], true, isset(unlockRegistry()[$r['tool']['unlock']]));
// Bank: every bank tool is behind bank-mcp; typed input and screenshot are app-only.
$byFile = array_column(apiRoutes(), null, 'file');
foreach (apiRoutes() as $r) if (str_starts_with($r['file'], 'bank-') && isset($r['tool'])) check('bank tool behind bank-mcp: ' . $r['tool']['name'], 'bank-mcp', $r['tool']['unlock'] ?? null);
check('bank input not a tool', array(false, true), array($byFile['bank-job-input.php']['mcp'] ?? null, trim($byFile['bank-job-input.php']['reason'] ?? '') !== ''));
check('bank screenshot not a tool', array(false, true), array($byFile['bank-screenshot.php']['mcp'] ?? null, trim($byFile['bank-screenshot.php']['reason'] ?? '') !== ''));
$jobStart = $byFile['bank-job-create.php']['tool'];
check('bank_job_start action enum', array('login', 'status', 'logout', 'accounts', 'transactions', 'sync', 'efaktura'), $jobStart['inputSchema']['properties']['action']['enum']);
check('bank_job_start required', array('connection', 'action'), $jobStart['inputSchema']['required']);
check('bank_job_get path arg', array('id' => 'bankJobId'), $byFile['bank-job-get.php']['tool']['pathArgs']);
check('bank_job_get required', array('id'), $byFile['bank-job-get.php']['tool']['inputSchema']['required']);
check('bank_transactions required', array('connection', 'account'), $byFile['bank-transactions.php']['tool']['inputSchema']['required']);
check('bank_fetches required', array('connection'), $byFile['bank-fetches.php']['tool']['inputSchema']['required']);
check('bank_accounts required', array('connection'), $byFile['bank-accounts.php']['tool']['inputSchema']['required']);
check('bank invoice document not a tool', array(false, true), array($byFile['bank-invoice-document.php']['mcp'] ?? null, trim($byFile['bank-invoice-document.php']['reason'] ?? '') !== ''));
check('bank_efakturas: connection optional', array(null, 'string'), array($byFile['bank-efakturas.php']['tool']['inputSchema']['required'] ?? null, $byFile['bank-efakturas.php']['tool']['inputSchema']['properties']['connection']['type']));
check('bank_invoice_subject path args', array('connection' => 'bankConnection', 'eInvoiceId' => 'bankInvoiceId'), $byFile['bank-invoice-subject.php']['tool']['pathArgs']);
check('bank_invoice_subject subject enum', array('privat', 'firma', 'firma2'), $byFile['bank-invoice-subject.php']['tool']['inputSchema']['properties']['subject']['enum']);
$invDoc = $byFile['bank-invoice-document.php'];
check('invoice route: document', array('bankConnection' => 'examplebank', 'bankInvoiceId' => 'fake-ef_1'), apiRouteMatch('/api/bank/invoice/examplebank/fake-ef_1/document')['vars']);
check('invoice route: subject', 'bank-invoice-subject.php', apiRouteMatch('/api/bank/invoice/examplebank/1001/subject')['route']['file']);
check('invoice route: .. not matched', null, apiRouteMatch('/api/bank/invoice/examplebank/../document'));
check('invoice route: id with dot not matched', null, apiRouteMatch('/api/bank/invoice/examplebank/a.b/document'));
check('var pattern: invoice id ../x refused', 0, preg_match(apiRouteVarPattern($invDoc, 'bankInvoiceId'), '../x'));
check('var pattern: invoice id 65 chars refused', 0, preg_match(apiRouteVarPattern($invDoc, 'bankInvoiceId'), str_repeat('a', 65)));
check('bank_signout_all destructive', true, $byFile['bank-signout-all.php']['tool']['annotations']['destructiveHint'] ?? null);
foreach (array('bank-status.php', 'bank-job-get.php', 'bank-transactions.php', 'bank-fetches.php', 'bank-audit.php') as $f) check('read-only: ' . $f, true, $byFile[$f]['tool']['annotations']['readOnlyHint'] ?? null);
foreach (apiTools() as $r) if (str_starts_with($r['file'], 'bank-')) check('openWorld: ' . $r['tool']['name'], true, $r['tool']['annotations']['openWorldHint'] ?? null);
check('bank_job_start destructive', true, $jobStart['annotations']['destructiveHint'] ?? null);
// Path args over MCP are checked against the route's capture group.
foreach (apiRoutes() as $r) if (isset($r['pattern'])) check('one group per var: ' . $r['file'], count($r['vars']), preg_match_all('/\(([^()]*)\)/', $r['pattern']));
$jobGet = $byFile['bank-job-get.php'];
$statusSvc = $byFile['status-service.php'];
check('var pattern: job id ok', 1, preg_match(apiRouteVarPattern($jobGet, 'bankJobId'), 'job-1a2b'));
check('var pattern: ../screenshot/x refused', 0, preg_match(apiRouteVarPattern($jobGet, 'bankJobId'), '../screenshot/x'));
check('var pattern: trailing newline refused', 0, preg_match(apiRouteVarPattern($jobGet, 'bankJobId'), "job-1\n"));
check('var pattern: status ../x refused', 0, preg_match(apiRouteVarPattern($statusSvc, 'statusServiceId'), '../x'));
check('var pattern: status example ok', 1, preg_match(apiRouteVarPattern($statusSvc, 'statusServiceId'), 'example'));
check('status/check wins over pattern', 'status-check.php', apiRouteMatch('/api/status/check')['route']['file']);
check('path var', ['statusServiceId' => 'example'], apiRouteMatch('/api/status/example')['vars']);
check('no match', null, apiRouteMatch('/nope'));

exit($failures > 0 ? 1 : 0);
