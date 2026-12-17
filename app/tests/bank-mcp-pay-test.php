<?php

// Unit tests for manual invoices and payments over MCP in src/common/bank.php:
// bankManualToolInput() (the form's rules on the JSON input, the document as base64:
// type by its bytes and matching contentType, 20 MB), bankMcpPayPlan() (kind, payable, one
// bank, manual only with bankIdPerPayment, the MCP cap per payment and in all) and
// bankMcpMaxPaymentNok(). Made-up data only.
// Run: php tests/bank-mcp-pay-test.php

error_reporting(-1);
// The size checks decode documents of 20+ MB (as base64 in JSON): more than the CLI's
// default 128M (the app container runs with 256M, src/Dockerfile).
ini_set('memory_limit', '512M');
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});
if (!class_exists('HttpException')) {
    class HttpException extends Exception {
        public $details = null;
        public function __construct($message, $code, $details = null) {
            parent::__construct($message, $code);
            $this->details = $details;
        }
    }
}
require __DIR__ . '/../src/common/bank.php';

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
function err(callable $fn): string {
    try {
        $fn();
        return 'none';
    } catch (HttpException $e) {
        $keys = is_array($e->details['errors'] ?? null) ? implode(',', array_keys($e->details['errors'])) : '-';
        return $e->getCode() . ' ' . $keys;
    }
}
$o = fn(array $a) => json_decode(json_encode($a));

$jpeg = "\xFF\xD8\xFF\xE0fake jpeg";
$pdf = "%PDF-1.4 fake";
$valid = array(
    'sender' => array('name' => 'Fake Rørlegger AS', 'orgNo' => '999999999'), 'creditAccount' => '1234.56.78997', 'kid' => '0000000012344',
    'amount' => '1 100,50', 'dueDate' => '2027-01-22', 'subject' => 'privat',
    'document' => array('filename' => 'faktura.jpg', 'contentType' => 'image/jpeg', 'base64' => base64_encode($jpeg)),
);

// --- bankManualToolInput ---
$r = bankManualToolInput($o($valid), true);
check('tool input: valid -> the form fields', array('sender' => array('name' => 'Fake Rørlegger AS', 'orgNo' => '999999999'), 'amount' => 1100.5, 'currency' => 'NOK',
    'dueDate' => '2027-01-22', 'kid' => '0000000012344', 'message' => null, 'creditAccount' => '12345678997', 'subject' => 'privat'), $r['fields']);
check('tool input: the decoded document and its type', array($jpeg, 'jpg', false), array($r['doc'], $r['docType'], $r['allowDuplicate']));
check('tool input: saveAnyway true', true, bankManualToolInput($o($valid + array('saveAnyway' => true)), true)['allowDuplicate']);
check('tool input: saveAnyway not a bool -> 400', '400 saveAnyway', err(fn() => bankManualToolInput($o($valid + array('saveAnyway' => 'yes')), true)));
$msg = $valid;
unset($msg['kid']);
$msg['message'] = 'Faktura 4711';
check('tool input: a message instead of a KID', array(null, 'Faktura 4711'), array_values(array_intersect_key(bankManualToolInput($o($msg), true)['fields'], array('kid' => 1, 'message' => 1))));
check('tool input: no org no is fine', null, bankManualToolInput($o(array_replace($valid, array('sender' => array('name' => 'Fake AS')))), true)['fields']['sender']['orgNo']);
// The form's check digits and rules, each named.
check('tool input: a typo in the account and the KID -> 400 both named', '400 creditAccount,kid',
    err(fn() => bankManualToolInput($o(array_replace($valid, array('creditAccount' => '1234.56.78990', 'kid' => '0000000012345'))), true)));
check('tool input: both KID and message -> 400', '400 kid', err(fn() => bankManualToolInput($o($valid + array('message' => 'x')), true)));
check('tool input: amount 0 / bad date / bad subject -> 400', '400 amount,dueDate,subject',
    err(fn() => bankManualToolInput($o(array_replace($valid, array('amount' => 0, 'dueDate' => '22.01.2027', 'subject' => 'x'))), true)));
check('tool input: sender not an object / unknown sender key -> 400', '400 senderName|400 senderName',
    err(fn() => bankManualToolInput($o(array_replace($valid, array('sender' => 'Fake'))), true)) . '|'
    . err(fn() => bankManualToolInput($o(array_replace($valid, array('sender' => array('name' => 'x', 'account' => '1')))), true)));
check('tool input: an unknown field -> 400 (nothing taken silently)', '400 input', err(fn() => bankManualToolInput($o($valid + array('origin' => 'mcp')), true)));
check('tool input: not an object -> 400', '400 input', err(fn() => bankManualToolInput('x', true)));
// The document.
$noDoc = $valid;
unset($noDoc['document']);
// "No document": optional on create too.
check('tool input: no document on create -> "No document" (null)', array(null, null, false),
    array_values(array_intersect_key(bankManualToolInput($o($noDoc), true), array('doc' => 1, 'docType' => 1, 'removeDocument' => 1))));
check('tool input: no document on edit -> kept (null)', array(null, null, false), array_values(array_intersect_key(bankManualToolInput($o($noDoc), false), array('doc' => 1, 'docType' => 1, 'removeDocument' => 1))));
check('tool input: removeDocument on edit', true, bankManualToolInput($o($noDoc + array('removeDocument' => true)), false)['removeDocument']);
check('tool input: removeDocument on create / not a bool / with a document -> 400', '400 removeDocument|400 removeDocument|400 document',
    err(fn() => bankManualToolInput($o($noDoc + array('removeDocument' => true)), true)) . '|'
    . err(fn() => bankManualToolInput($o($noDoc + array('removeDocument' => 'yes')), false)) . '|'
    . err(fn() => bankManualToolInput($o($valid + array('removeDocument' => true)), false)));
$doc = fn(array $d) => $o(array_replace($valid, array('document' => $d)));
check('tool input: not base64 -> 400', '400 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.jpg', 'contentType' => 'image/jpeg', 'base64' => '!!!')), true)));
check('tool input: contentType not pdf/jpeg/png -> 415', '415 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.gif', 'contentType' => 'image/gif', 'base64' => base64_encode($jpeg))), true)));
check('tool input: bytes not a PDF/JPEG/PNG -> 415', '415 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.pdf', 'contentType' => 'application/pdf', 'base64' => base64_encode('<html>'))), true)));
check('tool input: bytes not the contentType (a JPEG said to be a PDF) -> 415', '415 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.pdf', 'contentType' => 'application/pdf', 'base64' => base64_encode($jpeg))), true)));
check('tool input: a PDF', 'pdf', bankManualToolInput($doc(array('filename' => 'a.pdf', 'contentType' => 'application/pdf', 'base64' => base64_encode($pdf))), true)['docType']);
check('tool input: a PNG', 'png', bankManualToolInput($doc(array('filename' => 'a.png', 'contentType' => 'image/png', 'base64' => base64_encode("\x89PNG\r\n\x1a\n" . 'x'))), true)['docType']);
check('tool input: a bad filename -> 400', '400 document|400 document', err(fn() => bankManualToolInput($doc(array('filename' => "a\nb", 'contentType' => 'image/jpeg', 'base64' => base64_encode($jpeg))), true))
    . '|' . err(fn() => bankManualToolInput($doc(array('filename' => '', 'contentType' => 'image/jpeg', 'base64' => base64_encode($jpeg))), true)));
check('tool input: an unknown document key -> 400', '400 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.jpg', 'contentType' => 'image/jpeg', 'base64' => base64_encode($jpeg), 'path' => '/etc/passwd')), true)));
$big = $jpeg . str_repeat("\0", BANK_MANUAL_MAX_BYTES - strlen($jpeg) + 1);
check('tool input: 20 MB + 1 byte decoded -> 413', '413 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.jpg', 'contentType' => 'image/jpeg', 'base64' => base64_encode($big))), true)));
$max = substr($big, 0, BANK_MANUAL_MAX_BYTES);
check('tool input: exactly 20 MB -> ok', BANK_MANUAL_MAX_BYTES, strlen(bankManualToolInput($doc(array('filename' => 'a.jpg', 'contentType' => 'image/jpeg', 'base64' => base64_encode($max))), true)['doc']));
check('tool input: far over 20 MB of base64 -> 413 before decoding', '413 document', err(fn() => bankManualToolInput($doc(array('filename' => 'a.jpg', 'contentType' => 'image/jpeg', 'base64' => str_repeat('A', 30 * 1024 * 1024))), true)));
unset($big, $max);

// --- bankMcpMaxPaymentNok ---
check('mcp cap: default 10 000', 10000, bankMcpMaxPaymentNok(array()));
check('mcp cap: the configured one', 2500, bankMcpMaxPaymentNok(array('maxMcpPaymentNok' => 2500)));
check('mcp cap: unusable -> default', array(10000, 10000, 10000), array(bankMcpMaxPaymentNok(null), bankMcpMaxPaymentNok(array('maxMcpPaymentNok' => 0)), bankMcpMaxPaymentNok(array('maxMcpPaymentNok' => '5'))));

// --- bankMcpPayPlan ---
$inv = fn(string $id, string $kind, float $amount, string $conn = 'flk', bool $payable = true) => array('eInvoiceId' => $id, 'kind' => $kind, 'amount' => $amount,
    'payable' => $payable, 'notPayableReason' => $payable ? null : 'Already paid.', 'payFrom' => array('connection' => $conn, 'number' => '1234.56.78901'));
$conns = array(
    'flk' => array('id' => 'flk', 'features' => array('manualPayments', 'bankIdPerPayment')),
    'sb' => array('id' => 'sb', 'features' => array('payments', 'manualPayments'), 'maxMcpPaymentNok' => 1000),
);
$plan = function (array $ids, array $items, ?array $c, string $kind) {
    try {
        return bankMcpPayPlan($ids, $items, $c, $kind);
    } catch (HttpException $e) {
        return $e->getCode() . ' ' . $e->getMessage();
    }
};
check('plan: manual on a bankIdPerPayment bank -> that bank', 'flk', $plan(array('m-a', 'm-b'), array($inv('m-a', 'manual', 500), $inv('m-b', 'manual', 9500)), $conns, 'manual'));
check('plan: manual on a bank without bankIdPerPayment -> 403', 403, (int)$plan(array('m-a'), array($inv('m-a', 'manual', 500, 'sb')), $conns, 'manual'));
check('plan: an eFaktura in a manual batch -> 409', "409 ef-1: not a manual invoice (pay eFakturas with bank_efaktura_pay).", $plan(array('m-a', 'ef-1'), array($inv('m-a', 'manual', 5), $inv('ef-1', 'efaktura', 5)), $conns, 'manual'));
check('plan: a manual invoice in an eFaktura batch -> 409', "409 m-a: a manual invoice (pay it with bank_manual_pay).", $plan(array('m-a'), array($inv('m-a', 'manual', 5, 'sb')), $conns, 'efaktura'));
check('plan: eFaktura on any bank (no bankIdPerPayment needed)', 'sb', $plan(array('ef-1'), array($inv('ef-1', 'efaktura', 999.99, 'sb')), $conns, 'efaktura'));
check('plan: not payable -> 409 with the reason', '409 m-a: not payable: Already paid.', $plan(array('m-a'), array($inv('m-a', 'manual', 5, 'flk', false)), $conns, 'manual'));
check('plan: not found -> 409', '409 m-x: no filed invoice with this id.', $plan(array('m-x'), array(null), $conns, 'manual'));
check('plan: two banks -> 409', 409, (int)$plan(array('ef-1', 'ef-2'), array($inv('ef-1', 'efaktura', 5, 'sb'), $inv('ef-2', 'efaktura', 5, 'flk')), $conns, 'efaktura'));
check('plan: one payment over the default cap (10 000) -> 409', 409, (int)$plan(array('m-a'), array($inv('m-a', 'manual', 10000.01)), $conns, 'manual'));
check('plan: exactly the cap -> ok', 'flk', $plan(array('m-a'), array($inv('m-a', 'manual', 10000)), $conns, 'manual'));
check('plan: the total over the cap -> 409', 409, (int)$plan(array('m-a', 'm-b'), array($inv('m-a', 'manual', 5000), $inv('m-b', 'manual', 5000.01)), $conns, 'manual'));
check('plan: the configured cap of the paying bank', 409, (int)$plan(array('ef-1'), array($inv('ef-1', 'efaktura', 1000.01, 'sb')), $conns, 'efaktura'));
check('plan: worker unreachable -> 503', 503, (int)$plan(array('m-a'), array($inv('m-a', 'manual', 5)), null, 'manual'));

// --- review fixes: an amount PHP cannot read, the daily MCP total, the subject over MCP ---
check('plan: an amount it cannot read -> 409 (never counted as 0)', '409 m-a: no amount to pay.',
    $plan(array('m-a'), array(array_replace($inv('m-a', 'manual', 5), array('amount' => null))), $conns, 'manual'));
check('plan: amount 1.005 (not whole øre) -> 409', '409 m-a: no amount to pay.', $plan(array('m-a'), array($inv('m-a', 'manual', 1.005)), $conns, 'manual'));
$planDaily = function (array $ids, array $items, array $c, int $spent) {
    try {
        return bankMcpPayPlan($ids, $items, $c, 'manual', fn(string $conn) => $conn === 'flk' ? $spent : 999999999);
    } catch (HttpException $e) {
        return $e->getCode() . ' ' . $e->getMessage();
    }
};
check('daily: 19 600 kr already + 500 > 20 000 (default) -> 409', '409 Over the limit of 20 000 kr per 24 hours for payments started over MCP (19 600 kr already): pay it in the Personal Dashboard app.',
    $planDaily(array('m-a'), array($inv('m-a', 'manual', 500)), $conns, 1960000));
check('daily: exactly 20 000 -> ok', 'flk', $planDaily(array('m-a'), array($inv('m-a', 'manual', 400)), $conns, 1960000));
check('daily: the configured maxMcpDailyNok', 409, (int)$planDaily(array('m-a'), array($inv('m-a', 'manual', 500)),
    array('flk' => $conns['flk'] + array('maxMcpDailyNok' => 499)), 0));
check('daily: default / configured / unusable', array(20000, 3000, 20000), array(bankMcpMaxDailyNok(array()), bankMcpMaxDailyNok(array('maxMcpDailyNok' => 3000)), bankMcpMaxDailyNok(array('maxMcpDailyNok' => -1))));

// bankMcpSpentOre: MCP markers of this bank in the last 24 h, paid or unknown; not failed/cleared, older, the app's, other banks.
$tmp = sys_get_temp_dir() . '/mcp-pay-test-' . bin2hex(random_bytes(4));
$now = strtotime('2026-12-11T12:00:00Z');
$mk = fn(string $state, string $at, float $amount, ?string $origin = 'mcp', string $conn = 'flk') => array('state' => $state, 'connection' => $conn,
    'startedAt' => $at, 'amount' => $amount) + ($origin === null ? array() : array('origin' => $origin));
$n = 0;
foreach (array(
    $mk('completed', '2026-12-11T02:00:00.000Z', 9600), $mk('signing', '2026-12-10T13:00:00.000Z', 100.5),
    $mk('failed', '2026-12-11T11:00:00.000Z', 5000), $mk('cleared', '2026-12-11T11:00:00.000Z', 5000),
    $mk('completed', '2026-12-10T11:00:00.000Z', 5000), $mk('completed', '2026-12-11T11:00:00.000Z', 5000, null),
    $mk('completed', '2026-12-11T11:00:00.000Z', 5000, 'mcp', 'sb'),
) as $marker) {
    $d = "$tmp/privat/2026/x-" . $n++;
    mkdir($d, 0777, true);
    file_put_contents("$d/metadata.json", json_encode(array('kind' => 'manual', 'eInvoiceId' => 'm-' . str_repeat('a', 11) . $n, 'payment' => $marker)));
}
check('spent: 9 600 + 100,50 (paid and unknown MCP payments of flk in 24 h)', 970050, bankMcpSpentOre($tmp, 'flk', $now));
check('spent: another bank', 500000, bankMcpSpentOre($tmp, 'sb', $now));

// Over MCP the subject of a manual invoice cannot change (keepSubject); the app's edit can.
$base = "$tmp/inv";
$docFile = "$tmp/doc.jpg";
file_put_contents($docFile, $jpeg);
$fields = bankManualToolInput($o($valid), true)['fields'];
$created = bankManualCreate($base, $fields, $docFile, 'jpg', 'Fake device (eeeeeeee)', array(), false, '2026-12-11T10:00:00Z');
$mid = $created['item']['meta']['eInvoiceId'];
$base = realpath($base);
check('mcp edit: another subject -> 400 subject, nothing changed', '400 subject', err(fn() => bankManualEdit($base, $mid, array_replace($fields, array('subject' => 'firma')), null, null, 'x', array(), true, null, true)));
check('mcp edit: unchanged', 'privat', bankManualFind($base, $mid)['meta']['subject']);
check('mcp edit: the same subject, another amount -> ok', 460, bankManualEdit($base, $mid, array_replace($fields, array('amount' => 460)), null, null, 'x', array(), true, null, true)['item']['meta']['amount']);
check('app edit: another subject -> ok', 'firma', bankManualEdit($base, $mid, array_replace($fields, array('subject' => 'firma')), null, null, 'x', array(), true)['item']['meta']['subject']);
check('mcp input: payFromAccount is not an input (only the app chooses it)', '400 input', err(fn() => bankManualToolInput($o($valid + array('payFromAccount' => array('connection' => 'x', 'number' => '1'))), true)));
exec('rm -rf ' . escapeshellarg($tmp));

echo $failures === 0 ? "all passed\n" : "$failures failed\n";
exit($failures === 0 ? 0 : 1);
