<?php

// Unit tests for manual invoices in src/common/bank.php: check digits (same cases as the
// worker's payments.ts), the form's validation, the document type, create / edit / delete
// (filed at once, renamed all or nothing, the duplicate warning, only while unpaid and
// without a payment marker), the list item, and the payable rules (the worker's
// buildManualBatch). Made-up data only.
// Run: php tests/bank-manual-test.php

error_reporting(-1);
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});
if (!class_exists('HttpException')) {
    class HttpException extends Exception {
        public $details = null;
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
function code(callable $fn) {
    try {
        $fn();
        return null;
    } catch (Throwable $e) {
        return get_class($e) . ' ' . $e->getCode() . ' ' . $e->getMessage();
    }
}
function rmTree(string $d): void {
    foreach (array_diff(scandir($d), array('.', '..')) as $f) {
        $p = "$d/$f";
        is_dir($p) && !is_link($p) ? rmTree($p) : unlink($p);
    }
    rmdir($d);
}
function tree(string $base): array {
    $out = array();
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($base, FilesystemIterator::SKIP_DOTS));
    foreach ($it as $f) {
        $rel = substr($f->getPathname(), strlen($base) + 1);
        if ($rel !== '.filing.lock') {
            $out[] = $rel;
        }
    }
    sort($out);
    return $out;
}

// --- check digits (payments.test.ts: the same cases) ------------------------------
check('account mod 11: good ones', array(true, true, true, true), array_map('bankAccountCheckOk', array('1234.56.78997', '12345678997', '1234 56 78903', '12345678989')));
check('account mod 11: bad ones', array(false, false, false, false, false, false), array_map('bankAccountCheckOk', array('1234.56.78990', '12345678998', '1234567899', 'abc', '', null)));
check('KID mod 10 or mod 11, 2-25 digits: good', array(true, true, true, true), array_map('bankKidCheckOk', array('0000000012344', '0000000012343', '123455', '00')));
check('KID: bad', array(false, false, false, false, false, false, false),
    array_map('bankKidCheckOk', array('0000000012345', '1', '12345678901234567890123456', '12a4', '', null, ' 123455')));
check('message: 1-140, no control characters', array(true, true, false, false, false),
    array(bankManualMessageOk('Faktura 4711'), bankManualMessageOk(str_repeat('æ', 140)), bankManualMessageOk(str_repeat('x', 141)), bankManualMessageOk("a\x07b"), bankManualMessageOk('  ')));

// --- validation -------------------------------------------------------------------
$good = array('senderName' => ' Fake  Rørlegger AS ', 'senderOrgNo' => '999 999 991', 'creditAccount' => '1234.56.78997', 'kid' => '0000 0000 12344',
    'message' => '', 'amount' => 1234.5, 'dueDate' => '2026-12-20', 'subject' => 'privat');
$v = bankManualValidate($good);
check('validate: good -> clean fields', array(array(), array(
    'sender' => array('name' => 'Fake Rørlegger AS', 'orgNo' => '999999991'), 'amount' => 1234.5, 'currency' => 'NOK', 'dueDate' => '2026-12-20',
    'kid' => '0000000012344', 'message' => null, 'creditAccount' => '12345678997', 'subject' => 'privat',
)), array($v['errors'], $v['fields']));
check('validate: amount as text, whole kroner as int; a message instead of a KID', array(array(), 899, null, 'Faktura 4711'),
    (fn($v) => array($v['errors'], $v['fields']['amount'], $v['fields']['kid'], $v['fields']['message']))(bankManualValidate(array_merge($good, array('amount' => '899,00', 'kid' => '', 'message' => ' Faktura 4711 ')))));
$errs = fn(array $over) => array_keys(bankManualValidate(array_merge($good, $over))['errors']);
check('validate: each rule', array(
    array('senderName'), array('senderOrgNo'), array('creditAccount'), array('creditAccount'), array('kid'), array('kid'), array('kid'), array('kid'),
    array('message'), array('amount'), array('amount'), array('amount'), array('dueDate'), array('subject'),
), array(
    $errs(array('senderName' => '  ')), $errs(array('senderOrgNo' => '12345')), $errs(array('creditAccount' => '1234.56.7899')), $errs(array('creditAccount' => '1234.56.78990')),
    $errs(array('kid' => '0000000012345')), $errs(array('kid' => '', 'message' => '')), $errs(array('message' => 'x')), $errs(array('kid' => '1')),
    $errs(array('kid' => '', 'message' => str_repeat('x', 141))), $errs(array('amount' => 0)), $errs(array('amount' => 1.005)), $errs(array('amount' => '12.3.4')),
    $errs(array('dueDate' => '2026-02-30')), $errs(array('subject' => 'shop')),
));
check('validate: not an array -> every required field', array('senderName', 'creditAccount', 'kid', 'amount', 'dueDate', 'subject'), array_keys(bankManualValidate('x')['errors']));

// --- document type -----------------------------------------------------------------
$tmp = sys_get_temp_dir() . '/pd-manual-test-' . bin2hex(random_bytes(4));
mkdir($tmp, 0700, true);
$files = array('pdf' => "%PDF-1.4 fake\n%%EOF\n", 'jpg' => "\xFF\xD8\xFF\xE0fake", 'png' => "\x89PNG\r\n\x1a\nfake", 'txt' => 'fake text', 'html' => '<html>%PDF-');
foreach ($files as $k => $bytes) {
    file_put_contents("$tmp/doc.$k", $bytes);
}
check('doc type by magic bytes, never the name', array('pdf', 'jpg', 'png', null, null, null),
    array(bankManualDocType("$tmp/doc.pdf"), bankManualDocType("$tmp/doc.jpg"), bankManualDocType("$tmp/doc.png"), bankManualDocType("$tmp/doc.txt"), bankManualDocType("$tmp/doc.html"), bankManualDocType("$tmp/none")));
check('new id: m- + 12 base32', 1, preg_match(BANK_MANUAL_ID_RE, bankManualNewId()));

// --- create / edit / delete -------------------------------------------------------
$invoices = "$tmp/invoices";
$f1 = bankManualValidate($good)['fields'];
$c1 = bankManualCreate($invoices, $f1, "$tmp/doc.jpg", 'jpg', 'Fake phone (eeeeeeee)', bankEfakturaRulesParse(''), false, '2026-12-09T10:00:00Z');
$base = realpath($invoices);
$id1 = $c1['item']['meta']['eInvoiceId'];
$N1 = 'NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Rørlegger AS';
check('create: filed at once under subject/year, NOT-PAID name, faktura.jpg + metadata', array("privat/2026/$N1/faktura.jpg", "privat/2026/$N1/metadata.json"), tree($base));
check('create: metadata', array('kind' => 'manual', 'eInvoiceId' => $id1, 'sender' => array('name' => 'Fake Rørlegger AS', 'orgNo' => '999999991'), 'amount' => 1234.5,
    'currency' => 'NOK', 'dueDate' => '2026-12-20', 'kid' => '0000000012344', 'message' => null, 'creditAccount' => '12345678997', 'subject' => 'privat',
    'subjectBy' => 'picked', 'createdAt' => '2026-12-09T10:00:00Z', 'createdByDevice' => 'Fake phone (eeeeeeee)'),
    json_decode(file_get_contents("$base/privat/2026/$N1/metadata.json"), true));
check('create: same account, amount and KID as a filed invoice -> duplicates, nothing saved', array(array(array('eInvoiceId' => $id1, 'kind' => 'manual', 'sender' => 'Fake Rørlegger AS', 'dueDate' => '2026-12-20', 'paid' => false)), 2),
    array(bankManualCreate($invoices, $f1, "$tmp/doc.jpg", 'jpg', 'd', null, false)['duplicates'], count(tree($base))));
$c2 = bankManualCreate($invoices, $f1, "$tmp/doc.pdf", 'pdf', 'd', null, true, '2026-12-09T10:01:00Z');
$id2 = $c2['item']['meta']['eInvoiceId'];
check('create: "Save anyway" -> a second one, the name gets " (2)"', array("privat/2026/$N1 (2)/faktura.pdf", "privat/2026/$N1 (2)/metadata.json"),
    array_values(array_filter(tree($base), fn($p) => str_contains($p, '(2)'))));
check('create: a sender rule\'s Folder is used', 'kredittkort/firma/2027',
    dirname(bankManualCreate($invoices, array_merge($f1, array('subject' => 'firma', 'dueDate' => '2027-01-05', 'amount' => 10)), "$tmp/doc.png", 'png', 'd',
        bankEfakturaRulesParse("| 999999991 | Fake Rørlegger AS | firma | kredittkort |\n"), false)['item']['rel']));
check('find by the manual segment; not by a bank', array($id1, null), array(bankEfakturaFiledOne($base, 'manual', $id1)['meta']['eInvoiceId'] ?? null, bankEfakturaFiledOne($base, 'fakebank', $id1)));

// Edit: new amount, a message instead of the KID, another subject, a new document.
$f1b = bankManualValidate(array_merge($good, array('amount' => 99, 'kid' => '', 'message' => 'Faktura 1', 'subject' => 'firma')))['fields'];
$e1 = bankManualEdit($base, $id1, $f1b, "$tmp/doc.pdf", 'pdf', 'Fake laptop (ffffffff)', null, false, '2026-12-09T11:00:00Z');
$N1b = 'NOT-PAID - 2026-12-20 - 99 kr - Fake Rørlegger AS';
check('edit: moved and renamed (all or nothing), the new document replaces the old', array("firma/2026/$N1b/faktura.pdf", "firma/2026/$N1b/metadata.json"),
    array_values(array_filter(tree($base), fn($p) => str_contains($p, '99 kr'))));
check('edit: metadata (created kept, edited set, the id kept)', array($id1, 99, null, 'Faktura 1', 'firma', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z', 'Fake laptop (ffffffff)'),
    (fn($m) => array($m['eInvoiceId'], $m['amount'], $m['kid'], $m['message'], $m['subject'], $m['createdAt'], $m['editedAt'], $m['editedByDevice']))($e1['item']['meta']));
check('edit: duplicate of another one (not itself) warns', array(0, 1), array(
    count(bankManualEdit($base, $id1, $f1b, null, null, 'd', null, false)['duplicates'] ?? array()),
    count(bankManualEdit($base, $id2, $f1b, null, null, 'd', null, false)['duplicates'] ?? array()),
));
// Paid, or a payment started whose result is not settled: no edit, no delete. A failed or
// cleared payment left it payable again: editable.
$m1 = "$base/firma/2026/$N1b/metadata.json";
$setM1 = function (array $changes) use (&$m1) {
    file_put_contents($m1, json_encode(array_merge(json_decode(file_get_contents($m1), true), $changes)));
};
$refused = fn() => array(substr((string)code(fn() => bankManualEdit($base, $id1, $f1b, null, null, 'd', null, true)), 0, 17),
    substr((string)code(fn() => bankManualDelete($base, $id1)), 0, 17));
foreach (array('signing', 'completed', 'weird') as $state) {
    $setM1(array('payment' => array('state' => $state, 'bundleId' => 'fake-bundle-1')));
    check("edit/delete refused with a $state marker (409)", array('HttpException 409', 'HttpException 409'), $refused());
}
$setM1(array('payment' => null, 'paidBy' => 'personal-dashboard'));
check('edit/delete refused when paid (409)', array('HttpException 409', 'HttpException 409'), $refused());
$setM1(array('paidBy' => null, 'payment' => array('state' => 'cleared', 'bundleId' => 'fake-bundle-1')));
check('edit allowed with a cleared marker (payable again); the marker is kept', array(false, 'cleared'),
    (fn($r) => array(isset($r['duplicates']), $r['item']['meta']['payment']['state'] ?? null))(bankManualEdit($base, $id1, $f1b, null, null, 'd', null, true)));
$setM1(array('payment' => array('state' => 'failed', 'status' => 'NOT_SIGNED')));
check('editable: failed or cleared marker yes; signing, paid no', array(true, true, false, false, false), array(
    bankManualEditable(array('kind' => 'manual', 'payment' => array('state' => 'failed'))), bankManualEditable(array('kind' => 'manual', 'payment' => array('state' => 'cleared'))),
    bankManualEditable(array('kind' => 'manual', 'payment' => array('state' => 'signing'))), bankManualEditable(array('kind' => 'manual', 'payment' => 'x')),
    bankManualEditable(array('kind' => 'manual', 'paidBy' => 'personal-dashboard')),
));
// The new document cannot take its place (a directory faktura.jpg is in the way): the edit
// is undone (old place, old metadata), no hidden file left, and it fails.
$before = tree($base);
$metaBefore = json_decode(file_get_contents($m1), true);
mkdir(dirname($m1) . '/faktura.jpg/x', 0700, true);
$f1c = bankManualValidate(array_merge($good, array('amount' => 98, 'subject' => 'privat')))['fields'];
check('edit: a document that cannot be stored -> RuntimeException, nothing changed', array('RuntimeException', $metaBefore, true, array()),
    array(explode(" ", (string)code(fn() => bankManualEdit($base, $id1, $f1c, "$tmp/doc.jpg", "jpg", "d", null, true)))[0], json_decode(file_get_contents($m1), true),
        is_dir(dirname($m1) . '/faktura.jpg'), array_values(array_filter(tree($base), fn($p) => str_contains($p, '.new.')))));
rmTree(dirname($m1) . '/faktura.jpg');
check('edit/delete: unknown id or an eFaktura id -> 404', array('HttpException 404', 'HttpException 404'), array(
    substr((string)code(fn() => bankManualDelete($base, 'm-aaaaaaaaaaaa')), 0, 17), substr((string)code(fn() => bankManualDelete($base, '1001')), 0, 17)));
bankManualDelete($base, $id2);
check('delete: the folder is gone', array(), array_values(array_filter(tree($base), fn($p) => str_contains($p, '(2)'))));

// --- list item and payable --------------------------------------------------------
$conns = array('fakebank' => array('id' => 'fakebank', 'features' => array('payments', 'manualPayments', 'manualPaymentsMessage'),
    'accounts' => array(array('number' => '1234.56.78901', 'name' => 'Fake brukskonto', 'subject' => 'privat'), array('number' => '1234.56.78902', 'name' => 'Fake drift', 'subject' => 'firma'))));
$c3 = bankManualCreate($invoices, array_merge($f1, array('amount' => 500)), "$tmp/doc.pdf", 'pdf', 'd', null, false);
$id3 = $c3['item']['meta']['eInvoiceId'];
$api = fn(?array $c = null, ?array $item = null) => bankEfakturaApiItem($base, $item ?? bankEfakturaFiledOne($base, 'manual', $id3), $c ?? $conns);
$i3 = $api();
check('list item: kind manual, no connection, editable, pays from the subject\'s account, payable, first payment to the account',
    array('manual', null, true, 'fakebank', true, null, true, array('pdf')),
    array($i3['kind'], $i3['connection'], $i3['editable'], $i3['payFrom']['connection'], $i3['payable'], $i3['notPayableReason'], $i3['firstToAccount'], $i3['documents']));
check('list item: an eFaktura gets kind efaktura', 'efaktura', bankEfakturaListItem(array('meta' => array('eInvoiceId' => '1', 'connection' => 'fakebank'), 'where' => 'filed', 'dir' => $tmp))['kind']);
$no = fn(array $conn) => $api(array('fakebank' => array_merge($conns['fakebank'], $conn)))['notPayableReason'];
check('payable: the bank needs manualPayments (Storebrand does not report it yet)', 'fakebank cannot pay manual invoices from Personal Dashboard yet.',
    $no(array('features' => array('payments'))));
check('payable: limits', 'Over the limit of 100 kr per payment.', $no(array('maxPaymentNok' => 100)));
$msgItem = bankEfakturaFiledOne($base, 'manual', $id1);
$msgItem['meta']['payment'] = null; // (the failed marker above) -> no marker for this check
unset($msgItem['meta']['payment']);
check('payable: a message needs manualPaymentsMessage', array(null, 'fakebank cannot pay manual invoices with a message yet.'), array(
    $api(null, $msgItem)['notPayableReason'],
    $api(array('fakebank' => array_merge($conns['fakebank'], array('features' => array('manualPayments')))), $msgItem)['notPayableReason'],
));
$bad = fn(array $over) => $api(null, array_merge($c3['item'], array('meta' => array_merge($c3['item']['meta'], $over))))['notPayableReason'];
check('payable: each rule (the worker\'s order)', array(
    'Already paid.', "A payment of this invoice was started 2026-12-09T10:00:00Z and its result is unknown: check the bank's outgoing payments.",
    'Not in NOK.', 'No amount to pay.', 'No due date.', 'No KID or message.', 'Both a KID and a message.', 'Bad KID (check digit).', 'Bad account to pay to (check digit).',
    'No account for firma2 in any bank.',
), array(
    $bad(array('paidBy' => 'personal-dashboard')), $bad(array('payment' => array('state' => 'signing', 'startedAt' => '2026-12-09T10:00:00Z'))),
    $bad(array('currency' => 'SEK')), $bad(array('amount' => 0)), $bad(array('dueDate' => null)), $bad(array('kid' => null)), $bad(array('message' => 'x')),
    $bad(array('kid' => '0000000012345')), $bad(array('creditAccount' => '12345678990')), $bad(array('subject' => 'firma2')),
));
unlink(dirname($c3['item']['json']) . '/faktura.pdf');
check('payable: the document gone (not saved with "No document") -> not payable', 'No saved document: add the invoice document (PDF or picture), or Edit it and choose No document.', $api()['notPayableReason']);

// "No document" (e.g. an account transfer): created without one,
// the folder holds metadata.json only (noDocument true), listed and payable; an edit may add a
// document (noDocument dropped), keep having none, or remove it again.
$nd = bankManualCreate($invoices, array_merge($f1, array('amount' => 321, 'dueDate' => '2026-12-21')), null, null, 'd', null, false, '2026-12-09T12:00:00Z');
$ndId = $nd['item']['meta']['eInvoiceId'];
$ndDir = fn() => bankEfakturaFiledOne($base, 'manual', $ndId)['dir'];
$ndFiles = fn() => array_values(array_diff(scandir($ndDir()), array('.', '..')));
$ndApi = fn() => bankEfakturaApiItem($base, bankEfakturaFiledOne($base, 'manual', $ndId), $conns);
check('no document: created, metadata.json only, noDocument true, filed under the usual name',
    array(array('metadata.json'), true, 'privat/2026/NOT-PAID - 2026-12-21 - 321 kr - Fake Rørlegger AS'),
    array($ndFiles(), $nd['item']['meta']['noDocument'], $nd['item']['rel']));
check('no document: list item (documents [], noDocument true) and payable', array(array(), true, true, null),
    (fn($i) => array($i['documents'], $i['noDocument'], $i['payable'], $i['notPayableReason']))($ndApi()));
check('no document: an eFaktura with noDocument still needs its document', 'No saved document (PDF): only invoices with their document are paid.',
    bankEfakturaApiItem($base, array('meta' => array('eInvoiceId' => '77', 'connection' => 'fakebank', 'noDocument' => true, 'subject' => 'privat', 'amount' => 1, 'currency' => 'NOK',
        'dueDate' => '2026-12-20', 'kid' => '0000000012344', 'creditAccount' => '12345678997', 'source' => array('kind' => 'pdf')), 'where' => 'filed', 'dir' => $tmp, 'rel' => 'x', 'folder' => null), $conns)['notPayableReason']);
$fnd = bankManualValidate(array_merge($good, array('amount' => 321, 'dueDate' => '2026-12-21', 'kid' => '0000000012343')))['fields'];
check('no document: an edit without a document keeps having none', array(array('metadata.json'), true),
    (fn($r) => array($ndFiles(), $r['item']['meta']['noDocument'] ?? null))(bankManualEdit($base, $ndId, $fnd, null, null, 'd', null, true)));
check('no document: an edit adds one (noDocument dropped)', array(array('faktura.png', 'metadata.json'), false, array('png')),
    (fn($r) => array($ndFiles(), isset($r['item']['meta']['noDocument']), $ndApi()['documents']))(bankManualEdit($base, $ndId, $fnd, "$tmp/doc.png", 'png', 'd', null, true)));
check('no document: an edit removes it again (file gone, noDocument true, payable)', array(array('metadata.json'), true, true),
    (fn($r) => array($ndFiles(), $r['item']['meta']['noDocument'], $ndApi()['payable']))(bankManualEdit($base, $ndId, $fnd, null, null, 'd', null, true, null, false, true)));
check('no document: a new document and removeDocument together -> RuntimeException', 'RuntimeException',
    explode(' ', (string)code(fn() => bankManualEdit($base, $ndId, $fnd, "$tmp/doc.png", 'png', 'd', null, true, null, false, true)))[0]);
// pull.sh: once paid, a folder with metadata.json only is listed (and its fingerprint is that file's).
$ndMeta = bankEfakturaFiledOne($base, 'manual', $ndId)['json'];
file_put_contents($ndMeta, json_encode(array_merge(json_decode(file_get_contents($ndMeta), true), array('paidBy' => 'personal-dashboard'))));
bankEfakturaLocked($base, fn() => bankEfakturaCollect($base, bankEfakturaRulesParse('')));
$pulled = array_values(array_filter(bankEfakturaPullList($base), fn($p) => str_contains($p['rel'], '321 kr')));
check('no document: paid -> renamed and listed for pull.sh (metadata.json only)', array('privat/2026/2026-12-21 - 321 kr - Fake Rørlegger AS', true),
    array($pulled[0]['rel'] ?? null, is_string($pulled[0]['fingerprint'] ?? null)));
check('no document: pull done deletes it', array($pulled[0]['rel'] => null), bankEfakturaPullDone($base, array(array($pulled[0]['fingerprint'], $pulled[0]['rel']))));
// A paid invoice to the same account: no longer the first payment.
$m3 = $c3['item']['json'];
file_put_contents($m3, json_encode(array_merge(json_decode(file_get_contents($m3), true), array('paidBy' => 'personal-dashboard'))));
$e4 = bankManualCreate($invoices, array_merge($f1, array('amount' => 7)), "$tmp/doc.pdf", 'pdf', 'd', null, false);
check('firstToAccount: false once a filed invoice to that account is paid', false, $api(null, $e4['item'])['firstToAccount']);
// The eFaktura rules never apply to manual invoices and vice versa.
check('eFaktura payable refuses nothing new; a manual one has its own rules', true, bankEfakturaApiItem($base, $e4['item'], $conns)['payable']);
// Collect lists manual invoices next to eFakturas and leaves them where they are.
$col = bankEfakturaLocked($base, fn() => bankEfakturaCollect($base, bankEfakturaRulesParse('')));
check('collect: manual invoices listed and kept in step like eFakturas (paid -> NOT-PAID dropped; no rule -> no category folder)',
    array(4, 'privat/2026/2026-12-20 - 500 kr - Fake Rørlegger AS/metadata.json', 'firma/2027/NOT-PAID - 2027-01-05 - 10 kr - Fake Rørlegger AS/metadata.json'),
    array(count($col['items']), tree($base)[4], tree($base)[3]));

rmTree($tmp);
exit($failures > 0 ? 1 : 0);
