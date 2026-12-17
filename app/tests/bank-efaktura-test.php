<?php

// Unit tests for the eFaktura filing in src/common/bank.php: rules (parse, match,
// remember), folder names (amounts, unsafe characters, clashes, no due date), target path,
// filing (a folder per invoice; rule, picked never overridden, a filed kind-none copy
// replaced, failures leave the inbox copy, old-layout leftovers), paid (paidBy), pull.sh's
// list/done and "Pays from". Made-up data only.
// Run: php tests/bank-efaktura-test.php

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

function throwsCode(callable $fn) {
    try {
        $fn();
        return null;
    } catch (Throwable $e) {
        return get_class($e) . ' ' . $e->getCode();
    }
}

// --- rules -------------------------------------------------------------------
$md = "# eFaktura rules\n\nSome text | with a pipe that is not a row.\n\n"
    . "| Sender org no | Sender name | Subject |\n|---|---|---|\n"
    . "| 999 999 991 | Fake Strøm AS | firma |\n"
    . "|  | Fake Telefon AS | PRIVAT |\n"
    . "| 999999993 | Fake Forsikring | firma2\n"
    . "| | Unknown subject AS | shop |\n"
    . "| | | privat |\n"
    . "| 999999994 | Fake A \\| B | privat |\n";
$rules = bankEfakturaRulesParse($md);
check('rules: parsed rows (tolerant: spaces, case, missing end pipe, escaped pipe)', array(
    array('orgNo' => '999999991', 'name' => 'Fake Strøm AS', 'subject' => 'firma', 'folder' => null),
    array('orgNo' => null, 'name' => 'Fake Telefon AS', 'subject' => 'privat', 'folder' => null),
    array('orgNo' => '999999993', 'name' => 'Fake Forsikring', 'subject' => 'firma2', 'folder' => null),
    array('orgNo' => '999999994', 'name' => 'Fake A | B', 'subject' => 'privat', 'folder' => null),
), $rules);
// 4 columns: Folder (a category folder), optional per row; a bad one counts as none.
$md4 = "| Sender org no | Sender name | Subject | Folder |\n|---|---|---|---|\n"
    . "| 999999991 | Fake Kort AS | privat | Kredittkort |\n"
    . "| | Fake Strøm AS | firma | |\n"
    . "| | Fake Bad AS | firma | ../x |\n"
    . "| | Fake Subject AS | firma | privat |\n"
    . "| | Fake Three AS | firma2 |\n";
check('rules: 4th column Folder (lowercased; empty, bad or a subject name = none; 3 columns fine)', array('kredittkort', null, null, null, null),
    array_column(bankEfakturaRulesParse($md4), 'folder'));
check('folder: valid ones', array(true, true, false, false, false, false, false),
    array_map('bankValidFolder', array('kredittkort', 'a-1', 'Kredittkort', 'inbox', 'firma', '-x', '../x')));
check('remember: a replaced row keeps its Folder', '| 999999991 | Fake Kort AS | firma | Kredittkort |',
    explode("\n", bankEfakturaRulesRemember($md4, array('name' => 'Fake Kort AS', 'orgNo' => '999999991'), 'firma'))[2]);
check('remember: a new row in a 4-column table gets an empty Folder cell', '|  | Fake Ny AS | privat | |',
    explode("\n", bankEfakturaRulesRemember($md4, array('name' => 'Fake Ny AS', 'orgNo' => null), 'privat'))[7]);
check('remember: a 3-column row stays 3 columns', '|  | Fake Three AS | firma |',
    explode("\n", bankEfakturaRulesRemember($md4, array('name' => 'Fake Three AS', 'orgNo' => null), 'firma'))[6]);
check('rules: null / empty file = no rules', array(array(), array()), array(bankEfakturaRulesParse(null), bankEfakturaRulesParse('')));
$sub = fn($sender) => bankEfakturaRuleFor($rules, $sender)['subject'] ?? null;
check('match: org no', 'firma', $sub(array('name' => 'Other name', 'orgNo' => '999999991')));
check('match: org no wins over name', 'firma2', $sub(array('name' => 'Fake Telefon AS', 'orgNo' => '999999993')));
check('match: name, any case, trimmed', 'privat', $sub(array('name' => '  fake telefon as ', 'orgNo' => null)));
check('match: name when the org no has no rule', 'privat', $sub(array('name' => 'Fake Telefon AS', 'orgNo' => '888888888')));
check('match: a rule with another org no does not match by name', null, $sub(array('name' => 'Fake Strøm AS', 'orgNo' => '888888888')));
check('match: name of an org rule, sender without org no', 'firma', $sub(array('name' => 'FAKE STRØM AS', 'orgNo' => null)));
check('match: not exact name', null, $sub(array('name' => 'Fake Telefon', 'orgNo' => null)));
check('match: no sender', null, $sub(null));

$new = bankEfakturaRulesRemember(null, array('name' => 'Fake Vann AS', 'orgNo' => '999 999 995'), 'firma');
check('remember: new file from the template', BANK_EFAKTURA_RULES_TEMPLATE . "| 999999995 | Fake Vann AS | firma | |\n", $new);
check('remember: new file parses back', array(array('orgNo' => '999999995', 'name' => 'Fake Vann AS', 'subject' => 'firma', 'folder' => null)), bankEfakturaRulesParse($new));
$r2 = bankEfakturaRulesRemember($md, array('name' => 'Renamed Strøm', 'orgNo' => '999999991'), 'firma2');
check('remember: replaces the row with the org no, in place', "| 999999991 | Renamed Strøm | firma2 |", explode("\n", $r2)[6]);
check('remember: same number of lines', count(explode("\n", $md)), count(explode("\n", $r2)));
$r3 = bankEfakturaRulesRemember($md, array('name' => 'fake telefon as', 'orgNo' => null), 'firma');
check('remember: replaces the name-only row', "|  | fake telefon as | firma |", explode("\n", $r3)[7]);
$r4 = bankEfakturaRulesRemember($md, array('name' => 'Fake Telefon AS', 'orgNo' => '999999996'), 'firma2');
check('remember: org no known, a name-only row of that name is upgraded', '| 999999996 | Fake Telefon AS | firma2 |', explode("\n", $r4)[7]);
$r5 = bankEfakturaRulesRemember($md, array('name' => "New | Sender\nAS", 'orgNo' => null), 'privat');
check('remember: new row after the last table row, cleaned name', '|  | New Sender AS | privat |', explode("\n", $r5)[12]);
check('remember: other lines kept', true, str_contains($r5, 'Some text | with a pipe') && str_contains($r5, '| | Unknown subject AS | shop |'));
$r6 = bankEfakturaRulesRemember("# Rules\n\nNo table yet.\n", array('name' => 'Fake Vann AS', 'orgNo' => null), 'privat');
check('remember: no table -> table appended', "# Rules\n\nNo table yet.\n\n| Sender org no | Sender name | Subject | Folder |\n|---|---|---|---|\n|  | Fake Vann AS | privat | |\n", $r6);
foreach (array('Fake  Kraft AS', 'Fake | Kraft AS', " Fake\tKraft  AS ") as $odd) {
    $rr = bankEfakturaRulesParse(bankEfakturaRulesRemember(null, array('name' => $odd, 'orgNo' => null), 'firma'));
    check('remember then match, name ' . json_encode($odd), 'firma', bankEfakturaRuleFor($rr, array('name' => $odd, 'orgNo' => null))['subject'] ?? null);
    check('remember twice, one row, name ' . json_encode($odd), 1, count(bankEfakturaRulesParse(bankEfakturaRulesRemember(bankEfakturaRulesRemember(null, array('name' => $odd, 'orgNo' => null), 'firma'), array('name' => $odd, 'orgNo' => null), 'privat'))));
}
check('remember: idempotent', $r2, bankEfakturaRulesRemember($r2, array('name' => 'Renamed Strøm', 'orgNo' => '999999991'), 'firma2'));

// --- names, target -----------------------------------------------------------
check('amount: Norwegian style (space thousands, decimal comma, ,00 dropped, minus kept, unknown ?)',
    array('303,16', '2 412', '1 234,50', '0', '-50', '-1 000 000,05', '7,10', '?', '?', '?', '1 234,50', '0,01'),
    array_map('bankEfakturaAmountText', array(303.16, 2412.00, 1234.5, 0, -50, -1000000.05, 7.1, null, 'x', INF, '1234.5', 0.005)));
check('safe text: unsafe characters as -, whitespace collapsed, case and letters kept, capped, no leading dot',
    array('Fake Strøm - Æ-Å AS', 'a-b-c-d-e-f-g-h', 'Fake AS', 'x-y', 'AS'),
    array(bankEfakturaSafeText('Fake  Strøm / Æ:Å AS', 80), bankEfakturaSafeText('a\\b*c?d"e<f>g|h', 80), bankEfakturaSafeText("  Fake\n\tAS. ", 80),
        bankEfakturaSafeText("x\x01y", 80), bankEfakturaSafeText('...AS', 80)));
check('safe text: max characters (not bytes)', 80, mb_strlen(bankEfakturaSafeText(str_repeat('ø', 200), 80)));
$meta = fn($id, $extra = array()) => array_merge(array(
    'connection' => 'fakebank', 'eInvoiceId' => $id, 'sender' => array('name' => 'Fake Strøm AS', 'orgNo' => '999999991'),
    'amount' => 1234.5, 'currency' => 'NOK', 'dueDate' => '2026-12-20', 'kid' => '0000000012345', 'creditAccount' => '1234.56.78990',
    'status' => 'UNPAID', 'documentType' => 'INVOICE', 'source' => array('host' => 'fakebank.test', 'kind' => 'pdf'),
    'savedAt' => '2026-12-07T12:00:00.000Z', 'subject' => null, 'subjectBy' => null,
), $extra);
$paid = fn($id, $extra = array()) => $meta($id, array_merge(array('paidBy' => 'personal-dashboard'), $extra));
check('name: NOT-PAID - <due> - <amount> kr - <sender>', 'NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS', bankEfakturaName($meta('1')));
check('name: paid (by us): no prefix', '2026-12-20 - 2 412 kr - Fake Strøm AS', bankEfakturaName($paid('1', array('amount' => 2412.0))));
check('name: no due date, unknown amount, odd sender', 'NOT-PAID - no-due-date - ? kr - Fake - Sender- AS',
    bankEfakturaName($meta('1', array('dueDate' => null, 'amount' => null, 'sender' => array('name' => " Fake / Sender:\n AS ", 'orgNo' => null)))));
check('name: no sender name, a bad due date', 'NOT-PAID - no-due-date - 10 kr - Unknown sender',
    bankEfakturaName($meta('1', array('dueDate' => '../../x', 'amount' => 10, 'sender' => array('name' => ' .. ')))));
check('name: never a path', false, str_contains(bankEfakturaName($meta('1', array('sender' => array('name' => '../../etc/passwd')))), '/'));
check('target: subject/yyyy from dueDate', array('dir' => 'firma/2026', 'name' => 'NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS'), bankEfakturaTarget($meta('fake-ef-1001'), 'firma'));
check('target: next year due', 'privat/2027', bankEfakturaTarget($meta('x1', array('dueDate' => '2027-01-03')), 'privat')['dir']);
check('target: no due date -> savedAt year', 'firma2/2026', bankEfakturaTarget($meta('x2', array('dueDate' => null, 'savedAt' => '2026-03-01T00:00:00Z')), 'firma2')['dir']);
check('paid: only paidBy personal-dashboard; the bank\'s status word never', array(false, false, false, false, true, false),
    array_map('bankEfakturaPaid', array(array('status' => 'Processed'), array('status' => 'Paid'), array('status' => 'Unpaid'), null,
        array('status' => 'Unpaid', 'paidBy' => 'personal-dashboard'), array('paidBy' => 'bank'))));
check('target: bad subject refused', 'RuntimeException 0', throwsCode(fn() => bankEfakturaTarget($meta('x4'), '../inbox')));
check('target: bad id refused', 'RuntimeException 0', throwsCode(fn() => bankEfakturaTarget($meta('../x'), 'firma')));
check('name is: itself or with a clash number', array(true, true, true, false, false, false),
    array(bankEfakturaNameIs('A - 1 kr - B', 'A - 1 kr - B'), bankEfakturaNameIs('A - 1 kr - B (2)', 'A - 1 kr - B'), bankEfakturaNameIs('A - 1 kr - B (13)', 'A - 1 kr - B'),
        bankEfakturaNameIs('A - 1 kr - B (1)', 'A - 1 kr - B'), bankEfakturaNameIs('NOT-PAID - A - 1 kr - B', 'A - 1 kr - B'), bankEfakturaNameIs('A - 1 kr - B (x)', 'A - 1 kr - B')));
check('old stem ids (old layout leftovers)', array(array('connection' => 'otherbank', 'eInvoiceId' => 'ab_cd'), null),
    array(bankEfakturaOldStemIds('NOT-PAID_2026-01-01_x_otherbank_ab_cd'), bankEfakturaOldStemIds('2026-01-01_x_1007')));

// --- filing -----------------------------------------------------------------
function tmpBase(): string {
    $d = sys_get_temp_dir() . '/pd-efaktura-test-' . bin2hex(random_bytes(4));
    mkdir($d . '/inbox/fakebank', 0700, true);
    return realpath($d);
}
function rmTree(string $d): void {
    foreach (array_diff(scandir($d), array('.', '..')) as $f) {
        $p = "$d/$f";
        is_dir($p) && !is_link($p) ? rmTree($p) : unlink($p);
    }
    rmdir($d);
}
// An inbox copy as the worker saves it: inbox/<c>/<id>/ with faktura.<ext> + metadata.json.
function inboxSave(string $base, array $m, array $docs = array('pdf')): void {
    $dir = "$base/inbox/{$m['connection']}/{$m['eInvoiceId']}";
    if (!is_dir($dir)) {
        mkdir($dir, 0700, true);
    }
    foreach ($docs as $ext) {
        file_put_contents("$dir/faktura.$ext", "fake $ext of {$m['eInvoiceId']}");
    }
    file_put_contents("$dir/metadata.json", json_encode($m, JSON_PRETTY_PRINT));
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
function setMeta(string $file, array $changes): void {
    file_put_contents($file, json_encode(array_merge(json_decode(file_get_contents($file), true), $changes), JSON_PRETTY_PRINT));
}
$rulesFirma = bankEfakturaRulesParse("| 999999991 | Fake Strøm AS | firma |\n");
$N1 = 'NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS';
$U1 = 'NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Ukjent AS';

$base = tmpBase();
inboxSave($base, $meta('1001'));
inboxSave($base, $meta('1002', array('sender' => array('name' => 'Fake Ukjent AS', 'orgNo' => null), 'source' => array('host' => 'h.test', 'kind' => 'html-snapshot'))), array('mhtml', 'png'));
inboxSave($base, $meta('1003', array('connection' => 'otherbank', 'sender' => array('name' => 'Fake Annen AS', 'orgNo' => null))));
$c = bankEfakturaCollect($base, $rulesFirma);
check('collect: one filed by rule', 1, $c['filed']);
check('collect: a folder per invoice (inbox: the id; filed: the name), faktura.<ext> + metadata.json', array(
    "firma/2026/$N1/faktura.pdf", "firma/2026/$N1/metadata.json",
    'inbox/fakebank/1002/faktura.mhtml', 'inbox/fakebank/1002/faktura.png', 'inbox/fakebank/1002/metadata.json',
    'inbox/otherbank/1003/faktura.pdf', 'inbox/otherbank/1003/metadata.json',
), tree($base));
$filedMeta = json_decode(file_get_contents("$base/firma/2026/$N1/metadata.json"), true);
check('collect: filed metadata has subject, subjectBy rule, keeps connection/id/kind/amount', array('firma', 'rule', 'fakebank', '1001', 'pdf', 1234.5),
    array($filedMeta['subject'], $filedMeta['subjectBy'], $filedMeta['connection'], $filedMeta['eInvoiceId'], $filedMeta['source']['kind'], $filedMeta['amount']));
check('collect: the empty inbox folder is gone', false, file_exists("$base/inbox/fakebank/1001"));
$items = array_map('bankEfakturaListItem', $c['items']);
check('collect: items (inbox first), filed flag, documents best first', array('1002 inbox png,mhtml ', '1003 inbox pdf ', '1001 filed pdf firma'),
    array_map(fn($i) => $i['eInvoiceId'] . ' ' . ($i['filed'] ? 'filed' : 'inbox') . ' ' . implode(',', $i['documents']) . ' ' . $i['subject'], $items));
check('collect: the other bank\'s inbox listed too, its connection kept', array('otherbank'), array_values(array_column(array_filter($items, fn($i) => $i['connection'] !== 'fakebank'), 'connection')));
$again = bankEfakturaCollect($base, $rulesFirma);
check('collect: again is idempotent', array(0, 0, 3, array()), array($again['filed'], $again['renamed'], count($again['items']), $again['attention']));
rmTree("$base/inbox/otherbank");

// Picked: inbox -> filed, then never moved by a rule.
$p = bankEfakturaPick($base, 'fakebank', '1002', 'firma2');
check('pick: inbox item filed under the subject', array(true, 'firma2', 'picked'), array($p['changed'], $p['item']['meta']['subject'], $p['item']['meta']['subjectBy']));
check('pick: snapshot docs moved along', true, is_file("$base/firma2/2026/$U1/faktura.mhtml") && is_file("$base/firma2/2026/$U1/faktura.png") && !file_exists("$base/inbox/fakebank/1002"));
$p = bankEfakturaPick($base, 'fakebank', '1001', 'privat');
check('pick: filed by rule -> moved to the picked subject', array("privat/2026/$N1", 'picked'), array($p['item']['rel'], $p['item']['meta']['subjectBy']));
check('pick: old place empty', array(), glob("$base/firma/2026/*"));
$c = bankEfakturaCollect($base, $rulesFirma);
check('picked is not overridden by the rule', array(0, 'privat picked'), array($c['filed'], implode(',', array_map(fn($i) => $i['meta']['subject'] . ' ' . $i['meta']['subjectBy'], array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === '1001')))));
check('pick: same again is no change', false, bankEfakturaPick($base, 'fakebank', '1001', 'privat')['changed']);
check('pick: unknown id -> 404', 'HttpException 404', throwsCode(fn() => bankEfakturaPick($base, 'fakebank', '9999', 'firma')));
check('pick: other connection -> 404', 'HttpException 404', throwsCode(fn() => bankEfakturaPick($base, 'otherbank', '1001', 'firma')));

// A filed kind-none copy is replaced by a better inbox copy, keeping the picked subject.
// Same sender, due date and amount as 1001's picked privat copy? No: 1004 goes to firma2.
inboxSave($base, $meta('1004', array('amount' => 99, 'source' => array('host' => 'unknown.test', 'kind' => 'none', 'note' => 'No handler for this site.'))), array('png', 'html'));
bankEfakturaPick($base, 'fakebank', '1004', 'firma2');
$N4 = 'NOT-PAID - 2026-12-20 - 99 kr - Fake Strøm AS';
check('none filed', true, is_file("$base/firma2/2026/$N4/faktura.png"));
inboxSave($base, $meta('1004', array('amount' => 99)));
$c = bankEfakturaCollect($base, $rulesFirma);
check('none replaced: filed now', 1, $c['filed']);
check('none replaced: only the new copy (same name, no clash number), picked subject kept', array("firma2/2026/$N4/faktura.pdf", "firma2/2026/$N4/metadata.json"),
    array_values(array_filter(tree($base), fn($f) => str_contains($f, '99 kr'))));
$m4 = json_decode(file_get_contents("$base/firma2/2026/$N4/metadata.json"), true);
check('none replaced: metadata kind pdf, picked', array('pdf', 'firma2', 'picked'), array($m4['source']['kind'], $m4['subject'], $m4['subjectBy']));
// A none filed by rule, the better copy without a rule match keeps the old subject.
inboxSave($base, $meta('1005', array('amount' => 55, 'sender' => array('name' => 'Fake Ukjent AS', 'orgNo' => null), 'source' => array('host' => 'u.test', 'kind' => 'none', 'note' => 'No PDF download came.'))), array('png'));
bankEfakturaPick($base, 'fakebank', '1005', 'firma');
inboxSave($base, $meta('1005', array('amount' => 55, 'sender' => array('name' => 'Fake Ukjent AS', 'orgNo' => null))));
check('none replaced by POST too (inbox copy + filed none)', array('firma', 'pdf'), (function () use ($base) {
    $p = bankEfakturaPick($base, 'fakebank', '1005', 'firma');
    return array($p['item']['meta']['subject'], $p['item']['meta']['source']['kind']);
})());
check('none replaced by POST: png gone, no aside folder left', array("firma/2026/NOT-PAID - 2026-12-20 - 55 kr - Fake Ukjent AS/faktura.pdf", "firma/2026/NOT-PAID - 2026-12-20 - 55 kr - Fake Ukjent AS/metadata.json"),
    array_values(array_filter(tree($base), fn($f) => str_starts_with($f, 'firma/2026/'))));

// A filed good copy and an inbox copy: left for a check by hand, nothing moved.
inboxSave($base, $meta('1001'));
$c = bankEfakturaCollect($base, $rulesFirma);
check('saved twice: attention, inbox kept', array(1, 'inbox/fakebank/1001', true), array(count($c['attention']), $c['attention'][0]['file'], is_file("$base/inbox/fakebank/1001/metadata.json")));
check('saved twice: POST -> 409', 'HttpException 409', throwsCode(fn() => bankEfakturaPick($base, 'fakebank', '1001', 'firma')));
rmTree("$base/inbox/fakebank/1001");

// The race (worker saving while a pick files): a filed copy (metadata kind none) that holds
// the documents, and an inbox copy of kind pdf whose PDF is missing. The inbox copy must
// not replace the filed one (that would delete the filed PDF).
$R = 'NOT-PAID - 2026-12-20 - 10,10 kr - Fake Strøm AS';
inboxSave($base, $meta('1010', array('amount' => 10.1, 'source' => array('host' => 'u.test', 'kind' => 'none', 'note' => 'No PDF download came.'))), array('png', 'html', 'pdf'));
bankEfakturaPick($base, 'fakebank', '1010', 'firma2');
inboxSave($base, $meta('1010', array('amount' => 10.1)), array());
$c = bankEfakturaCollect($base, $rulesFirma);
check('incomplete inbox copy: nothing filed, filed docs kept, inbox metadata left', array(0, array(
    "firma2/2026/$R/faktura.html", "firma2/2026/$R/faktura.pdf", "firma2/2026/$R/faktura.png", "firma2/2026/$R/metadata.json", 'inbox/fakebank/1010/metadata.json'
)), array($c['filed'], array_values(array_filter(tree($base), fn($f) => str_contains($f, '1010') || str_contains($f, '10,10')))));
check('incomplete inbox copy: attention, and the filed copy is the listed one', array(array(BANK_EFAKTURA_INCOMPLETE), array('filed')),
    array(array_column(array_filter($c['attention'], fn($a) => $a['eInvoiceId'] === '1010'), 'problem'),
        array_column(array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === '1010'), 'where')));
check('incomplete inbox copy: find shows the filed copy', 'filed', bankEfakturaFind($base, 'fakebank', '1010')['where']);
$p = bankEfakturaPick($base, 'fakebank', '1010', 'firma');
check('incomplete inbox copy: a pick moves the filed copy, inbox metadata untouched', array('firma', true, true),
    array($p['item']['meta']['subject'], is_file("$base/firma/2026/$R/faktura.pdf"), is_file("$base/inbox/fakebank/1010/metadata.json")));
rmTree("$base/inbox/fakebank/1010");
// Without a filed copy: listed (inbox), not filed, a pick is refused.
inboxSave($base, $meta('1011', array('amount' => 11, 'source' => array('host' => 'h.test', 'kind' => 'html-snapshot'))), array('png'));
$c = bankEfakturaCollect($base, $rulesFirma);
check('incomplete, nothing filed: listed from the inbox, not filed', array(true, array()),
    array(in_array('1011', array_map(fn($i) => $i['where'] === 'inbox' ? $i['meta']['eInvoiceId'] : null, $c['items']), true), glob("$base/firma/2026/*11 kr*")));
check('incomplete, nothing filed: pick -> 409', 'HttpException 409', throwsCode(fn() => bankEfakturaPick($base, 'fakebank', '1011', 'firma')));
check('incomplete: a kind none copy without files is complete', false, bankEfakturaIncomplete(array('dir' => "$base/inbox/fakebank/x", 'meta' => array('source' => array('kind' => 'none')))));
rmTree("$base/inbox/fakebank/1011");

// Corrupt metadata: reported, never moved.
mkdir("$base/inbox/fakebank/1006");
file_put_contents("$base/inbox/fakebank/1006/metadata.json", '{not json');
file_put_contents("$base/inbox/fakebank/1006/faktura.pdf", 'fake');
mkdir("$base/firma/2026/Broken one");
file_put_contents("$base/firma/2026/Broken one/metadata.json", '[]');
$c = bankEfakturaCollect($base, $rulesFirma);
check('corrupt: both reported (a filed one for every connection: its connection is unknown)', array('firma/2026/Broken one/metadata.json -', 'inbox/fakebank/1006/metadata.json 1006'),
    array_map(fn($a) => $a['file'] . ' ' . ($a['eInvoiceId'] ?? '-'), $c['attention']));
check('corrupt: POST -> 409', 'HttpException 409', throwsCode(fn() => bankEfakturaPick($base, 'fakebank', '1006', 'firma')));
check('corrupt: files stay', true, is_file("$base/inbox/fakebank/1006/faktura.pdf"));
rmTree("$base/inbox/fakebank/1006");
rmTree("$base/firma/2026/Broken one");

// Metadata that names another invoice than its folder.
inboxSave($base, $meta('1008'));
rename("$base/inbox/fakebank/1008", "$base/inbox/fakebank/1009");
$c = bankEfakturaCollect($base, $rulesFirma);
check('mismatch: reported, not filed', array('1009', 0), array($c['attention'][0]['eInvoiceId'] ?? null, $c['filed']));
rmTree("$base/inbox/fakebank/1009");

// Old layout leftovers (a JSON per invoice): never read as invoices, listed once each, no crash.
file_put_contents("$base/inbox/fakebank/1012.json", json_encode($meta('1012')));
file_put_contents("$base/inbox/fakebank/1012.pdf", 'old pdf');
file_put_contents("$base/firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1013.json", json_encode($meta('1013')));
file_put_contents("$base/firma/2026/2026-12-20_fake-strom-as_otherbank_1014.json", json_encode($meta('1014')));
mkdir("$base/firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1015");
file_put_contents("$base/firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1015/01-faktura-side.pdf", 'old');
$c = bankEfakturaCollect($base, $rulesFirma);
check('old layout: listed under attention (every connection), nothing filed or moved', array(0, 0, array(
    'firma/2026/2026-12-20_fake-strom-as_otherbank_1014.json 1014 ' . BANK_EFAKTURA_OLD_LAYOUT,
    'firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1013.json 1013 ' . BANK_EFAKTURA_OLD_LAYOUT,
    'inbox/fakebank/1012.json 1012 ' . BANK_EFAKTURA_OLD_LAYOUT,
)), array($c['filed'], $c['renamed'], array_map(fn($a) => "{$a['file']} {$a['eInvoiceId']} {$a['problem']}", $c['attention'])));
check('old layout: not found as saved invoices', array(null, null), array(bankEfakturaFind($base, 'fakebank', '1012'), bankEfakturaFind($base, 'fakebank', '1013')));
check('old layout: the files stay', true, is_file("$base/inbox/fakebank/1012.pdf") && is_file("$base/firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1015/01-faktura-side.pdf"));
foreach (array("$base/inbox/fakebank/1012.json", "$base/inbox/fakebank/1012.pdf", "$base/firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1013.json", "$base/firma/2026/2026-12-20_fake-strom-as_otherbank_1014.json") as $f) {
    unlink($f);
}
rmTree("$base/firma/2026/NOT-PAID_2026-12-20_fake-strom-as_fakebank_1015");

// Symlinks are not read.
mkdir("$base/outside");
inboxSave($base, $meta('2001', array('connection' => 'outside')));
symlink("$base/inbox/outside/2001", "$base/inbox/fakebank/2001");
symlink("$base/inbox/outside", "$base/inbox/linkbank");
symlink("$base/outside", "$base/firma/2027");
check('symlinked inbox folder skipped', false, isset(bankEfakturaInbox($base, 'fakebank')['2001']));
check('symlinked connection dir skipped', array(), bankEfakturaInbox($base, 'linkbank'));
mkdir("$base/outside/x");
file_put_contents("$base/outside/x/metadata.json", json_encode($meta('2002')));
check('symlinked year dir skipped', null, bankEfakturaFiledOne($base, 'fakebank', '2002'));
check('inbox all: a symlinked connection dir skipped (no second copy)', array(array('2001' => 'outside'), array()),
    (fn($a) => array(array_map(fn($i) => $i['connection'], $a['items']), $a['twice']))(bankEfakturaInboxAll($base)));
unlink("$base/inbox/fakebank/2001");
unlink("$base/inbox/linkbank");
rmTree("$base/inbox/outside");

// A failed move leaves the inbox copy: the target year is a file.
$T = 'NOT-PAID - 2030-05-01 - 1 234,50 kr - Fake Strøm AS';
inboxSave($base, $meta('3001', array('dueDate' => '2030-05-01')));
file_put_contents("$base/firma/2030", 'in the way');
$c = bankEfakturaCollect($base, $rulesFirma);
check('failed move: reported', true, str_contains($c['attention'][0]['problem'] ?? '', 'Filing 3001 failed'));
check('failed move: inbox copy intact', array(true, true), array(is_file("$base/inbox/fakebank/3001/metadata.json"), is_file("$base/inbox/fakebank/3001/faktura.pdf")));
check('failed move: still listed (inbox)', true, in_array('3001', array_map(fn($i) => $i['meta']['eInvoiceId'], array_filter($c['items'], fn($i) => $i['where'] === 'inbox')), true));
unlink("$base/firma/2030");
mkdir("$base/firma/2030");
// Unwritable target dir: the move fails, inbox intact.
chmod("$base/firma/2030", 0500);
if (is_writable("$base/firma/2030")) {
    echo "ok   unwritable dir: skipped (running as root)\n";
} else {
    $c = bankEfakturaCollect($base, $rulesFirma);
    check('unwritable dir: inbox intact, nothing half-moved', array(true, true, array()), array(is_file("$base/inbox/fakebank/3001/faktura.pdf"), is_file("$base/inbox/fakebank/3001/metadata.json"), glob("$base/firma/2030/*")));
}
chmod("$base/firma/2030", 0700);
// The target name taken (another invoice, or anything else there): " (2)", nothing there touched.
mkdir("$base/firma/2030/$T");
file_put_contents("$base/firma/2030/$T/stray.txt", 'stray');
$c = bankEfakturaCollect($base, $rulesFirma);
check('name clash: filed as "<name> (2)", the other folder untouched', array(1, true, array('stray.txt')),
    array($c['filed'], is_file("$base/firma/2030/$T (2)/faktura.pdf"), array_values(array_diff(scandir("$base/firma/2030/$T"), array('.', '..')))));
// The same eInvoiceId saved by another bank too (filed by one, in the other's inbox): the inbox copy is left.
inboxSave($base, $meta('3001', array('connection' => 'otherbank', 'dueDate' => '2030-05-01')));
$c = bankEfakturaCollect($base, $rulesFirma);
check('same id filed by one bank, in another bank\'s inbox: saved twice, inbox copy left', array(0, array("inbox/otherbank/3001 Saved twice (also firma/2030/$T (2)): the inbox copy is left for a check by hand."), true),
    array($c['filed'], array_map(fn($a) => "{$a['file']} {$a['problem']}", $c['attention']), is_file("$base/inbox/otherbank/3001/metadata.json")));
rmTree("$base/inbox/otherbank");
rmTree("$base/firma/2030/$T");

// Paid state in the folder name: NOT-PAID - while unpaid, dropped once paid by us (paidBy).
$pb = tmpBase();
inboxSave($pb, $meta('4001'));
inboxSave($pb, $meta('4002', array('sender' => array('name' => 'Fake Ukjent AS', 'orgNo' => null))), array('pdf', 'png'));
$c = bankEfakturaCollect($pb, $rulesFirma);
check('not paid: filed by rule with the prefix', array(1, array("firma/2026/$N1/faktura.pdf", "firma/2026/$N1/metadata.json")),
    array($c['filed'], array_values(array_filter(tree($pb), fn($f) => str_starts_with($f, 'firma/')))));
$items = array_map('bankEfakturaListItem', $c['items']);
check('list: paid false for both, raw status kept', array(array(false, 'UNPAID'), array(false, 'UNPAID')), array_map(fn($i) => array($i['paid'], $i['status']), $items));
$p = bankEfakturaPick($pb, 'fakebank', '4002', 'firma2');
check('pick: picked subject and the prefix together', array("firma2/2026/$U1", true), array($p['item']['rel'], is_file("$pb/firma2/2026/$U1/faktura.png")));
check('find: by reading metadata.json', 'filed', bankEfakturaFind($pb, 'fakebank', '4002')['where']);
// The bank's status changes (the worker writes it in place): no rename, it is still not paid.
setMeta("$pb/firma2/2026/$U1/metadata.json", array('status' => 'Processed', 'statusAt' => '2026-12-08T09:00:00.000Z'));
$c = bankEfakturaCollect($pb, $rulesFirma);
check('bank status Processed: still NOT-PAID -, nothing renamed', array(0, true, false), array($c['renamed'], is_dir("$pb/firma2/2026/$U1"),
    bankEfakturaListItem(current(array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === '4002')))['paid']));
// Paid by our own payment (paidBy): the prefix goes.
setMeta("$pb/firma2/2026/$U1/metadata.json", array('paidBy' => 'personal-dashboard'));
$c = bankEfakturaCollect($pb, $rulesFirma);
$P2 = '2026-12-20 - 1 234,50 kr - Fake Ukjent AS';
check('paid: renamed, prefix gone, files along, subject and picked kept', array(1, 0, array("firma2/2026/$P2/faktura.pdf", "firma2/2026/$P2/faktura.png", "firma2/2026/$P2/metadata.json")),
    array($c['renamed'], $c['filed'], array_values(array_filter(tree($pb), fn($f) => str_starts_with($f, 'firma2/')))));
$m42 = json_decode(file_get_contents("$pb/firma2/2026/$P2/metadata.json"), true);
check('paid: metadata after the rename', array('Processed', '2026-12-08T09:00:00.000Z', 'firma2', 'picked', 'personal-dashboard'), array($m42['status'], $m42['statusAt'], $m42['subject'], $m42['subjectBy'], $m42['paidBy']));
check('paid: list says paid, statusAt shown', array(true, '2026-12-08T09:00:00.000Z'), (function () use ($c) {
    $i = bankEfakturaListItem(current(array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === '4002')));
    return array($i['paid'], $i['statusAt']);
})());
$again = bankEfakturaCollect($pb, $rulesFirma);
check('no rename loop: listing again renames nothing', array(0, 0, array()), array($again['renamed'], $again['filed'], $again['attention']));
// Not paid again: the prefix comes back.
setMeta("$pb/firma2/2026/$P2/metadata.json", array('paidBy' => null));
$c = bankEfakturaCollect($pb, $rulesFirma);
check('unpaid again: prefix back', array(1, true), array($c['renamed'], is_file("$pb/firma2/2026/$U1/faktura.png")));
// Paid while the paid name is taken: " (2)".
mkdir("$pb/firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS");
setMeta("$pb/firma/2026/$N1/metadata.json", array('paidBy' => 'personal-dashboard'));
$c = bankEfakturaCollect($pb, $rulesFirma);
check('paid, name taken: renamed to "<name> (2)"', array(1, true), array($c['renamed'], is_file("$pb/firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS (2)/faktura.pdf")));
check('paid, name taken: stable on the next list', 0, bankEfakturaCollect($pb, $rulesFirma)['renamed']);
rmdir("$pb/firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS");
// An inbox copy replacing a filed none copy that was NOT-PAID -: the new copy's metadata decides.
inboxSave($pb, $meta('4003', array('amount' => 3, 'source' => array('host' => 'u.test', 'kind' => 'none', 'note' => 'No handler for this site.'))), array('png'));
bankEfakturaPick($pb, 'fakebank', '4003', 'privat');
inboxSave($pb, $paid('4003', array('amount' => 3)));
$c = bankEfakturaCollect($pb, $rulesFirma);
check('none replaced by a paid copy: no prefix, old folder gone', array('privat/2026/2026-12-20 - 3 kr - Fake Strøm AS/faktura.pdf', 'privat/2026/2026-12-20 - 3 kr - Fake Strøm AS/metadata.json'),
    array_values(array_filter(tree($pb), fn($f) => str_starts_with($f, 'privat/'))));

// --- pull.sh: list the paid filed folders, delete the ones the laptop verified -----------
$list = bankEfakturaPullList($pb);
check('pull list: paid filed folders only (never NOT-PAID -, never the inbox)', array('privat/2026/2026-12-20 - 3 kr - Fake Strøm AS', 'firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS (2)'),
    array_column($list, 'rel'));
check('pull list: a fingerprint per folder', true, (bool)preg_match('/^[0-9a-f]{64}$/', $list[0]['fingerprint'] ?? ''));
$byRel = array_column($list, 'fingerprint', 'rel');
// Changed since it was listed: kept.
file_put_contents("$pb/privat/2026/2026-12-20 - 3 kr - Fake Strøm AS/faktura.pdf", 'changed');
$done = bankEfakturaPullDone($pb, array(
    array($byRel['firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS (2)'], 'firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS (2)'),
    array($byRel['privat/2026/2026-12-20 - 3 kr - Fake Strøm AS'], 'privat/2026/2026-12-20 - 3 kr - Fake Strøm AS'),
    array('x', "firma2/2026/$U1"),
    array('x', 'inbox/fakebank/4001'),
    array('x', '../outside/2026/x'),
    array('x', 'firma/2026/..'),
    array('x', 'firma/2026/.hidden'),
    array('x', '/etc/passwd'),
));
check('pull done: deleted only the verified, unchanged, paid one; the rest kept with a reason', array(
    'firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS (2)' => null,
    'privat/2026/2026-12-20 - 3 kr - Fake Strøm AS' => 'changed since it was listed',
    "firma2/2026/$U1" => 'not paid (or no readable metadata)',
    'inbox/fakebank/4001' => 'not a filed invoice folder',
    '../outside/2026/x' => 'not a filed invoice folder',
    'firma/2026/..' => 'not a filed invoice folder',
    'firma/2026/.hidden' => 'not a filed invoice folder',
    '/etc/passwd' => 'not a filed invoice folder',
), $done);
check('pull done: the folder and its empty year and subject dirs gone; the rest stays', array(false, false, true, true),
    array(file_exists("$pb/firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS (2)"), file_exists("$pb/firma"), is_dir("$pb/privat/2026/2026-12-20 - 3 kr - Fake Strøm AS"), is_dir("$pb/firma2/2026/$U1")));
check('pull done: no log or index file left in invoices/', array('.filing.lock'), array_values(array_filter(scandir($pb), fn($n) => $n[0] === '.' && $n !== '.' && $n !== '..')));
// A category folder: pruned too when empty.
mkdir("$pb/kort/privat/2026", 0700, true);
rename("$pb/privat/2026/2026-12-20 - 3 kr - Fake Strøm AS", "$pb/kort/privat/2026/2026-12-20 - 3 kr - Fake Strøm AS");
$l2 = bankEfakturaPullList($pb);
check('pull: from a category folder, then the empty category dir goes', array(array('kort/privat/2026/2026-12-20 - 3 kr - Fake Strøm AS'), array('kort/privat/2026/2026-12-20 - 3 kr - Fake Strøm AS' => null), false),
    array(array_column($l2, 'rel'), bankEfakturaPullDone($pb, array(array($l2[0]['fingerprint'], $l2[0]['rel']))), file_exists("$pb/kort")));
rmTree($pb);

// Rules are read only when an inbox invoice needs one.
$calls = 0;
$local = 0;
$lazy = function (bool $fresh) use (&$calls, &$local, $rulesFirma) { $fresh ? $calls++ : $local++; return $rulesFirma; };
bankEfakturaCollect($base, $lazy);
check('lazy rules: empty inbox -> not fetched', 0, $calls);
inboxSave($base, $meta('3005', array('amount' => 5)));
$local = 0;
$c = bankEfakturaCollect($base, $lazy);
check('lazy rules: an inbox invoice -> fetched once, filed; the folder check reads the local copy once', array(1, 1, 1), array($calls, $c['filed'], $local));

check('find: inbox first, else filed, else null', array('filed', null), array(bankEfakturaFind($base, 'fakebank', '3001')['where'], bankEfakturaFind($base, 'fakebank', 'nope')));
check('sort: newest due first, null last', array('b', 'a', 'c'), array_column(bankEfakturaSort(array(
    array('eInvoiceId' => 'a', 'dueDate' => '2026-01-01'), array('eInvoiceId' => 'c', 'dueDate' => null), array('eInvoiceId' => 'b', 'dueDate' => '2026-02-01'),
)), 'eInvoiceId'));
rmTree($base);

// --- several documents and category folders ---------------------------------------
$mb = tmpBase();
// A multi-document inbox copy: inbox/<c>/<id>/ with "NN <title>.pdf" + metadata.json listing them.
$multiSave = function (string $base, array $m, array $files) {
    $dir = "$base/inbox/{$m['connection']}/{$m['eInvoiceId']}";
    if (!is_dir($dir)) {
        mkdir($dir, 0700, true);
    }
    foreach ($files as $f) {
        file_put_contents("$dir/$f", "%PDF-1 fake $f");
    }
    file_put_contents("$dir/metadata.json", json_encode($m, JSON_PRETTY_PRINT));
};
$docs = array(
    array('file' => '01 Faktura side.pdf', 'title' => 'Faktura side', 'kind' => 'html-print'),
    array('file' => '02 Forsikringsdokumenter.pdf', 'title' => 'Forsikringsdokumenter', 'kind' => 'pdf'),
    array('file' => '03 Faktura.pdf', 'title' => 'Faktura', 'kind' => 'pdf'),
);
$mm = fn($id, $extra = array()) => $meta($id, array_merge(array('documents' => $docs, 'amount' => 2400.0,
    'sender' => array('name' => 'Fake Forsikring AS', 'orgNo' => '999999994'), 'source' => array('host' => 'edok.ec.evry.com', 'kind' => 'html-print')), $extra));
$multiSave($mb, $mm('5001'), array_column($docs, 'file'));
$rulesF = bankEfakturaRulesParse("| 999999994 | Fake Forsikring AS | privat |\n| 999999991 | Fake Strøm AS | firma | kredittkort |\n");
$c = bankEfakturaCollect($mb, $rulesF);
$F = 'NOT-PAID - 2026-12-20 - 2 400 kr - Fake Forsikring AS';
check('multi: filed as one folder with its documents + metadata.json', array(
    "privat/2026/$F/01 Faktura side.pdf", "privat/2026/$F/02 Forsikringsdokumenter.pdf", "privat/2026/$F/03 Faktura.pdf", "privat/2026/$F/metadata.json",
), tree($mb));
$li = bankEfakturaListItem($c['items'][0]);
check('multi: list item: documents pdf, documentList titles + index (no paths), folder null', array(array('pdf'), array(
    array('index' => 0, 'title' => 'Faktura side', 'kind' => 'html-print'),
    array('index' => 1, 'title' => 'Forsikringsdokumenter', 'kind' => 'pdf'),
    array('index' => 2, 'title' => 'Faktura', 'kind' => 'pdf'),
), null), array($li['documents'], $li['documentList'], $li['folder']));
check('multi: document paths by index; out of range null', array(true, null),
    array(str_ends_with((string)bankEfakturaDocPath($c['items'][0], 2), "/$F/03 Faktura.pdf"), bankEfakturaDocPath($c['items'][0], 3)));
// Paid: the folder renamed.
setMeta("$mb/privat/2026/$F/metadata.json", array('paidBy' => 'personal-dashboard'));
$c = bankEfakturaCollect($mb, $rulesF);
$FP = '2026-12-20 - 2 400 kr - Fake Forsikring AS';
check('multi: paid -> the folder renamed, NOT-PAID - gone', array(1, array(
    "privat/2026/$FP/01 Faktura side.pdf", "privat/2026/$FP/02 Forsikringsdokumenter.pdf", "privat/2026/$FP/03 Faktura.pdf", "privat/2026/$FP/metadata.json",
)), array($c['renamed'], tree($mb)));
// A picked subject moves the folder too.
$p = bankEfakturaPick($mb, 'fakebank', '5001', 'firma2');
check('multi: pick moves the folder', true, is_file("$mb/firma2/2026/$FP/02 Forsikringsdokumenter.pdf") && !file_exists("$mb/privat/2026/$FP"));
// Incomplete: a listed document missing -> left in the inbox, attention.
$multiSave($mb, $mm('5002'), array('01 Faktura side.pdf'));
$c = bankEfakturaCollect($mb, $rulesF);
check('multi: a listed document missing -> not filed, attention', array(true, true),
    array(is_file("$mb/inbox/fakebank/5002/metadata.json"), in_array(BANK_EFAKTURA_INCOMPLETE, array_column($c['attention'], 'problem'), true)));
// Bad document names are never used as paths.
check('multi: bad document names dropped', array('01 A.pdf', '04 Vilkår ÆØÅ.pdf'), array_column(bankEfakturaDocList(array('documents' => array(
    array('file' => '01 A.pdf', 'title' => 'A'), array('file' => '../x.pdf'), array('file' => '02 b.pdf/../../y'), array('file' => '03-c.pdf'), 'x',
    array('file' => '04 Vilkår ÆØÅ.pdf'), array('file' => '05 a:b.pdf'), array('file' => '06 ' . str_repeat('x', 61) . '.pdf'),
))), 'file'));
// Category folder: the rule's Folder puts it under <folder>/<subject>/<yyyy>/.
$multiSave($mb, $mm('5003', array('sender' => array('name' => 'Fake Strøm AS', 'orgNo' => '999999991'))), array_column($docs, 'file'));
$c = bankEfakturaCollect($mb, $rulesF);
$K = 'NOT-PAID - 2026-12-20 - 2 400 kr - Fake Strøm AS';
check('folder: filed under kredittkort/firma/2026/, list carries folder', array(true, true, 'kredittkort'), array(
    is_file("$mb/kredittkort/firma/2026/$K/metadata.json"), is_file("$mb/kredittkort/firma/2026/$K/01 Faktura side.pdf"),
    bankEfakturaListItem(array_values(array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === '5003'))[0])['folder'],
));
check('folder: found by the filed lookup', 'kredittkort', bankEfakturaFiledOne($mb, 'fakebank', '5003')['folder']);
// The rule's folder changes: moved on the next list; removed: moved back out. Single-document invoices too.
inboxSave($mb, $meta('5004'));
bankEfakturaCollect($mb, $rulesF);
check('folder: a single-document invoice too', true, is_file("$mb/kredittkort/firma/2026/$N1/faktura.pdf"));
$rulesG = bankEfakturaRulesParse("| 999999991 | Fake Strøm AS | firma | kort |\n");
$c = bankEfakturaCollect($mb, $rulesG);
check('folder: rule changed -> moved on the next list (whole folders)', array(2, true, true, false), array($c['renamed'],
    is_file("$mb/kort/firma/2026/$K/02 Forsikringsdokumenter.pdf"), is_file("$mb/kort/firma/2026/$N1/faktura.pdf"),
    file_exists("$mb/kredittkort/firma/2026/$K")));
$c = bankEfakturaCollect($mb, $rulesFirma);
check('folder: rule without a folder -> moved out of it', array(2, true), array($c['renamed'], is_file("$mb/firma/2026/$K/metadata.json")));
check('folder: again: no moves', 0, bankEfakturaCollect($mb, $rulesFirma)['renamed']);
// Rules unreadable (null): nothing moved.
bankEfakturaCollect($mb, $rulesG);
$c = bankEfakturaCollect($mb, fn(bool $fresh) => null);
check('folder: rules unreadable -> left where they are', array(0, true), array($c['renamed'], is_file("$mb/kort/firma/2026/$K/metadata.json")));
check('target: with a folder; a bad folder refused', array('kort/firma/2026', 'RuntimeException 0'),
    array(bankEfakturaTarget($meta('x'), 'firma', 'kort')['dir'], throwsCode(fn() => bankEfakturaTarget($meta('x'), 'firma', '../x'))));
rmTree($mb);

// --- pays from (R4: across banks, the worker's payFromAccount, same cases and texts) ----
$accounts = array(
    array('number' => '1234.56.78901', 'name' => 'Fake brukskonto', 'subject' => 'privat', 'paysEfaktura' => false),
    array('number' => '1234.56.78902', 'name' => 'Fake firma drift', 'subject' => 'firma', 'paysEfaktura' => false),
    array('number' => '1234.56.78903', 'name' => 'Fake firma regninger', 'subject' => 'firma', 'paysEfaktura' => true),
    array('number' => '1234.56.78904', 'name' => 'Fake firma sparing', 'subject' => 'firma', 'paysEfaktura' => false),
    array('number' => '1234.56.78905', 'name' => 'Fake privat 2', 'subject' => 'privat', 'paysEfaktura' => false),
);
$one = bankPayAccounts(array('fakebank' => array('id' => 'fakebank', 'accounts' => $accounts)));
$pf = fn($number, $name, $conn = 'fakebank', $chosen = false) => array(array('connection' => $conn, 'number' => $number, 'name' => $name, 'chosen' => $chosen), null);
check('payFrom: the one account of the subject (first of several without the flag)', $pf('1234.56.78901', 'Fake brukskonto'), bankEfakturaPayFrom($one, 'privat', null));
check('payFrom: several -> paysEfaktura', $pf('1234.56.78903', 'Fake firma regninger'), bankEfakturaPayFrom($one, 'firma', null));
check('payFrom: none -> No account for firma2 in any bank', array(null, 'No account for firma2 in any bank'), bankEfakturaPayFrom($one, 'firma2', null));
check('payFrom: no subject yet', array(null, 'No subject yet'), bankEfakturaPayFrom($one, null, null));
check('payFrom: worker unreachable', array(null, 'Bank worker unreachable'), bankEfakturaPayFrom(null, 'firma', null));
check('payFrom: no accounts at all', array(null, 'No account for firma in any bank'), bankEfakturaPayFrom(array(), 'firma', null));

// Two banks: a (privat only), b (two firma accounts, one flagged): payments.test.ts CONNS.
$conns2 = array(
    'a' => array('id' => 'a', 'features' => array('payments'), 'accounts' => array(array('number' => '1111.11.11111', 'name' => 'Fake a privat', 'subject' => 'privat'))),
    'b' => array('id' => 'b', 'features' => array('payments'), 'accounts' => array(
        array('number' => '2222.22.22222', 'name' => 'Fake b drift', 'subject' => 'firma', 'paysEfaktura' => true),
        array('number' => '3333.33.33333', 'name' => 'Fake b sparing', 'subject' => 'firma'),
    )),
);
$pa2 = bankPayAccounts($conns2);
check('payAccounts: every connection\'s accounts with their connection, config order; null unreachable; junk skipped', array(
    array(array('a', '1111.11.11111', 'privat', false), array('b', '2222.22.22222', 'firma', true), array('b', '3333.33.33333', 'firma', false)),
    null, array(),
), array(
    array_map(fn($a) => array($a['connection'], $a['number'], $a['subject'], $a['paysEfaktura']), $pa2),
    bankPayAccounts(null),
    bankPayAccounts(array('x' => array('id' => 'x', 'accounts' => array('junk', array('name' => 'no number'))), 'y' => array('id' => 'y'))),
));
check('payFrom: across banks, the flagged one', $pf('2222.22.22222', 'Fake b drift', 'b'), bankEfakturaPayFrom($pa2, 'firma', null));
check('payFrom: across banks, a flagged one in a later bank wins over the first unflagged one', $pf('2222.22.22222', 'Fake b drift', 'b'), bankEfakturaPayFrom(bankPayAccounts(array(
    'a' => array('accounts' => array(array('number' => '3333.33.33333', 'name' => 'Fake b sparing', 'subject' => 'firma'))),
    'b' => array('accounts' => array(array('number' => '2222.22.22222', 'name' => 'Fake b drift', 'subject' => 'firma', 'paysEfaktura' => true))),
)), 'firma', null));
$two = bankPayAccounts(array('a' => array('accounts' => array(array('number' => '1111.11.11112', 'name' => 'Fake a drift', 'subject' => 'firma', 'paysEfaktura' => true)))) + array('b' => $conns2['b']));
check('payFrom: two flagged -> config problem', array(null, '2 accounts pay firma eFakturas (paysEfaktura): fix the bank config'), bankEfakturaPayFrom($two, 'firma', null));
check('payFrom: chosen wins (also over two flagged, also an unflagged one); null = the default', array(
    $pf('1111.11.11112', 'Fake a drift', 'a', true), $pf('3333.33.33333', 'Fake b sparing', 'b', true), $pf('2222.22.22222', 'Fake b drift', 'b'),
), array(
    bankEfakturaPayFrom($two, 'firma', array('connection' => 'a', 'number' => '1111.11.11112')),
    bankEfakturaPayFrom($pa2, 'firma', array('connection' => 'b', 'number' => '3333.33.33333')),
    bankEfakturaPayFrom($pa2, 'firma', null),
));
$gone = array();
foreach (array(
    array('connection' => 'b', 'number' => '9999.99.99999'),  // removed from the config
    array('connection' => 'a', 'number' => '1111.11.11111'),  // privat, not firma
    array('connection' => 'a', 'number' => '2222.22.22222'),  // the number, but in another bank
    array('connection' => 'c', 'number' => '2222.22.22222'),  // a bank that is gone
    'b', 7, array('connection' => 'b'), array('b', '2222.22.22222'), // not a choice at all
) as $chosen) {
    $gone[] = bankEfakturaPayFrom($pa2, 'firma', $chosen);
}
check('payFrom: chosen gone -> problem, no fallback', array_fill(0, 8, array(null, 'The chosen account is no longer set up for firma: choose again')), $gone);
$plain = bankPayAccounts(array(
    'a' => array('accounts' => array(array('number' => '1111.11.11111', 'name' => 'Fake a privat', 'subject' => 'privat'))),
    'b' => array('accounts' => array(array('number' => '2222.22.22223', 'name' => 'Fake b privat', 'subject' => 'privat'))),
));
check('payFrom: none flagged -> the first in config order', $pf('1111.11.11111', 'Fake a privat', 'a'), bankEfakturaPayFrom($plain, 'privat', null));
check('payFrom: the number is the config\'s text', '2222.22.22222', bankEfakturaPayFrom($pa2, 'firma', array('connection' => 'b', 'number' => '2222.22.22222'))[0]['number']);
check('options: every firma account of every bank, default marked', array(
    array('connection' => 'b', 'number' => '2222.22.22222', 'name' => 'Fake b drift', 'default' => true),
    array('connection' => 'b', 'number' => '3333.33.33333', 'name' => 'Fake b sparing', 'default' => false),
), bankEfakturaPayFromOptions($pa2, 'firma'));
check('options: two flagged -> no default; no subject / unreachable -> none', array(array(false, false, false), array(), array()), array(
    array_column(bankEfakturaPayFromOptions($two, 'firma'), 'default'), bankEfakturaPayFromOptions($pa2, null), bankEfakturaPayFromOptions(null, 'firma'),
));

// --- paying: payable (the worker's batch rules), the marker, release by hand, MCP view ---
check('pay limits: worker values, defaults, canPay from the feature', array(
    array('canPay' => true, 'maxPaymentNok' => 20000, 'maxBatchNok' => 100000, 'maxBatch' => 20, 'canPayManual' => false, 'canPayMessage' => false),
    array('canPay' => false, 'maxPaymentNok' => 50000, 'maxBatchNok' => 100000, 'maxBatch' => 20, 'canPayManual' => false, 'canPayMessage' => false),
    array('canPay' => false, 'maxPaymentNok' => 50000, 'maxBatchNok' => 100000, 'maxBatch' => 20, 'canPayManual' => false, 'canPayMessage' => false),
    array('canPay' => true, 'maxPaymentNok' => 50000, 'maxBatchNok' => 100000, 'maxBatch' => 20, 'canPayManual' => true, 'canPayMessage' => true),
), array(
    bankPayLimits(array('features' => array('eFaktura', 'payments'), 'maxPaymentNok' => 20000, 'maxBatchNok' => -5)),
    bankPayLimits(array('features' => array('eFaktura'), 'maxPaymentNok' => '9')),
    bankPayLimits(null),
    bankPayLimits(array('features' => array('payments', 'manualPayments', 'manualPaymentsMessage'))),
));
check('account digits: 11 digits with dots/spaces, else null', array('12345678990', '12345678990', null, null, null),
    array(bankAccountDigits('1234.56.78990'), bankAccountDigits(' 1234 56 78990 '), bankAccountDigits('1234.56.7899'), bankAccountDigits('1234-56-78990'), bankAccountDigits(12345678990)));
check('to øre: whole øre only', array(123450, 99, null, null, null), array(bankToOre(1234.5), bankToOre(0.99), bankToOre(1.005), bankToOre('12'), bankToOre(NAN)));
check('marker: unresolved unless failed/cleared (no state = unresolved)', array(false, false, true, true, true, true, false), array_map(fn($p) => bankPaymentUnresolved($p) !== null, array(
    array('payment' => array('state' => 'failed')), array('payment' => array('state' => 'cleared')), array('payment' => array('state' => 'signing')),
    array('payment' => array('state' => 'odd')), array('payment' => array()), array('payment' => 'x'), array('subject' => 'firma'),
)));

$pb2 = tmpBase();
$pay = fn($id, $extra = array()) => $meta($id, array_merge(array('subject' => 'firma', 'subjectBy' => 'picked'), $extra));
$filedSave = function (string $base, array $m, ?array $docs = null): array {
    $parent = "$base/{$m['subject']}/2026";
    if (!is_dir($parent)) {
        mkdir($parent, 0700, true);
    }
    $dir = "$parent/" . bankEfakturaFreeName($parent, bankEfakturaName($m));
    mkdir($dir, 0700);
    foreach ($docs ?? array('faktura.pdf') as $f) {
        file_put_contents("$dir/$f", "%PDF fake $f");
    }
    file_put_contents("$dir/metadata.json", json_encode($m, JSON_PRETTY_PRINT));
    return bankEfakturaFiledOne($base, $m['connection'], $m['eInvoiceId']);
};
$conn = array('id' => 'fakebank', 'features' => array('eFaktura', 'payments'), 'maxPaymentNok' => 2000, 'maxBatchNok' => 5000, 'accounts' => array(
    array('number' => '1234.56.78902', 'name' => 'Fake firma drift', 'subject' => 'firma', 'paysEfaktura' => true),
    array('number' => '1234.56.7890', 'name' => 'Fake short', 'subject' => 'firma2', 'paysEfaktura' => false),
));
$why = fn(array $item, ?array $c = null) => bankEfakturaApiItem($pb2, $item, array('fakebank' => $c === null ? $conn : $c));
$ok = $why($filedSave($pb2, $pay('p1')));
check('payable: a filed, unpaid invoice with document, accounts, KID, due date, within the limit', array(true, null, '1234.56.78902'),
    array($ok['payable'], $ok['notPayableReason'], $ok['payFrom']['number']));
$cases = array(
    array('Already paid.', $pay('p2', array('paidBy' => 'personal-dashboard'))),
    array('Not filed yet: pick a subject first.', null),
    array("A payment of this invoice was started 2026-12-07T12:00:00.000Z and its result is unknown: check the bank's outgoing payments.",
        $pay('p4', array('payment' => array('state' => 'signing', 'bundleId' => 'b1', 'startedAt' => '2026-12-07T12:00:00.000Z', 'jobId' => 'job-1')))),
    array('No saved document (PDF): only invoices with their document are paid.', $pay('p5', array('source' => array('host' => 'h', 'kind' => 'none')))),
    array('The banks disagree on amount, kid: check the invoice in each bank.', $pay('p21', array('subject' => 'privat', 'banks' => array('otherbank' => array(
        'amount' => 99, 'currency' => 'NOK', 'dueDate' => '2026-12-20', 'kid' => '0000000012346', 'creditAccount' => '1234.56.78990'))))),
    array('No account for privat in any bank.', $pay('p6', array('subject' => 'privat'))),
    array('Bad account to pay from (Fake short).', $pay('p7', array('subject' => 'firma2'))),
    array('Not in NOK.', $pay('p8', array('currency' => 'EUR'))),
    array('No amount to pay.', $pay('p9', array('amount' => 0))),
    array('Over the limit of 2 000 kr per payment.', $pay('p10', array('amount' => 2000.01))),
    array('No due date.', $pay('p11', array('dueDate' => null))),
    array('No KID: only payments with a KID can be made here.', $pay('p12', array('kid' => null))),
    array('Bad KID.', $pay('p13', array('kid' => '1234 5'))),
    array('No account to pay to.', $pay('p14', array('creditAccount' => '1234.56.7899'))),
);
$got = array();
foreach ($cases as [$reason, $m]) {
    if ($m === null) {
        // An inbox copy (not filed yet).
        inboxSave($pb2, $meta('p3', array('subject' => null)));
        $got[] = $why(bankEfakturaInbox($pb2, 'fakebank')['p3'])['notPayableReason'];
        continue;
    }
    $got[] = $why($filedSave($pb2, $m))['notPayableReason'];
}
check('payable: each rule, its reason (same order as the worker\'s buildBatch)', array_column($cases, 0), $got);
check('payable: a resolved marker (failed / cleared) is payable again', array(true, true), array(
    $why($filedSave($pb2, $pay('p15', array('payment' => array('state' => 'failed', 'startedAt' => 'x')))))['payable'],
    $why($filedSave($pb2, $pay('p16', array('payment' => array('state' => 'cleared', 'startedAt' => 'x')))))['payable'],
));
check('payable: worker unreachable -> not payable, why', array(false, 'Bank worker unreachable.'),
    (fn($i) => array($i['payable'], $i['notPayableReason']))(bankEfakturaApiItem($pb2, bankEfakturaFiledOne($pb2, 'fakebank', 'p1'), null)));
inboxSave($pb2, $pay('p1'));
check('payable: also in the inbox -> no', 'Also in the inbox: check it by hand.', $why(bankEfakturaFiledOne($pb2, 'fakebank', 'p1'))['notPayableReason']);
rmTree("$pb2/inbox/fakebank/p1");
$multi = $filedSave($pb2, $pay('p17', array('source' => array('host' => 'h', 'kind' => 'html-print'),
    'documents' => array(array('file' => '01 Faktura side.pdf', 'title' => 'Faktura side'), array('file' => '02 Vilkår.pdf', 'title' => 'Vilkår')))),
    array('01 Faktura side.pdf', '02 Vilkår.pdf'));
check('payable: multi-document invoice with every document', true, $why($multi)['payable']);
unlink("{$multi['dir']}/02 Vilkår.pdf");
check('payable: a listed document missing -> no', false, $why(bankEfakturaFiledOne($pb2, 'fakebank', 'p17'))['payable']);
check('list item: payment marker and paidAt passed on', array('signing', null), (fn($i) => array($i['payment']['state'], $i['paidAt']))($why(bankEfakturaFiledOne($pb2, 'fakebank', 'p4'))));

// Release by hand: only an unresolved marker, under the lock, the rest of the marker kept.
$f4 = bankEfakturaFiledOne($pb2, 'fakebank', 'p4');
check('clear: another marker than the one checked -> 409', 'HttpException 409',
    throwsCode(fn() => bankEfakturaPaymentClear($pb2, 'fakebank', 'p4', 'Phone (aaaaaaaa)', array('bundleId' => 'other', 'startedAt' => '2026-12-07T12:00:00.000Z'))));
$cleared = bankEfakturaPaymentClear($pb2, 'fakebank', 'p4', 'Phone (aaaaaaaa)', array('bundleId' => 'b1', 'startedAt' => '2026-12-07T12:00:00.000Z'), '2026-12-08T09:00:00.000Z');
check('clear: state cleared (+from, at, by), rest kept, written to disk, same folder', array(
    array('state' => 'cleared', 'bundleId' => 'b1', 'startedAt' => '2026-12-07T12:00:00.000Z', 'jobId' => 'job-1', 'clearedFrom' => 'signing',
        'clearedAt' => '2026-12-08T09:00:00.000Z', 'clearedBy' => 'Phone (aaaaaaaa)'),
    true, $f4['dir'],
), array(json_decode(file_get_contents("{$f4['dir']}/metadata.json"), true)['payment'], $why($cleared)['payable'], $cleared['dir']));
check('clear: again -> 409 (nothing unknown left)', 'HttpException 409', throwsCode(fn() => bankEfakturaPaymentClear($pb2, 'fakebank', 'p4', 'x', null)));
check('clear: paid invoice -> 409; no marker -> 409; completed -> 409; unknown id -> 404', array('HttpException 409', 'HttpException 409', 'HttpException 409', 'HttpException 404'), array(
    throwsCode(fn() => bankEfakturaPaymentClear($pb2, 'fakebank', 'p2', 'x', null)),
    throwsCode(fn() => bankEfakturaPaymentClear($pb2, 'fakebank', 'p1', 'x', null)),
    throwsCode(function () use ($pb2, $filedSave, $pay) {
        $filedSave($pb2, $pay('p18', array('payment' => array('state' => 'completed', 'bundleId' => 'b2', 'startedAt' => 's'))));
        return bankEfakturaPaymentClear($pb2, 'fakebank', 'p18', 'x', null);
    }),
    throwsCode(fn() => bankEfakturaPaymentClear($pb2, 'fakebank', 'nope', 'x', null)),
));
check('clear: no tmp file left, only metadata.json and the document', array('faktura.pdf', 'metadata.json'), array_values(array_diff(scandir($f4['dir']), array('.', '..'))));

// Marked paid by hand (the owner saw it in the bank): paidBy + paidAt, marker completed.
$f19 = $filedSave($pb2, $pay('p19', array('payment' => array('state' => 'signing', 'bundleId' => 'b3', 'startedAt' => '2026-12-08T10:00:00.000Z', 'jobId' => 'job-3'))));
check('paid: not in place yet as NOT-PAID', true, str_starts_with(basename($f19['dir']), 'NOT-PAID - '));
check('paid: another marker than the one checked -> 409, nothing written', array('HttpException 409', null),
    array(throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'p19', 'Phone (aaaaaaaa)', array('bundleId' => 'b3', 'startedAt' => 'other'))),
        json_decode(file_get_contents("{$f19['dir']}/metadata.json"), true)['paidBy'] ?? null));
$paid = bankEfakturaPaymentPaid($pb2, 'fakebank', 'p19', 'Phone (aaaaaaaa)', array('bundleId' => 'b3', 'startedAt' => '2026-12-08T10:00:00.000Z'), '2026-12-08T11:00:00.000Z');
$m19 = json_decode(file_get_contents("{$f19['dir']}/metadata.json"), true);
check('paid: paidBy personal-dashboard, paidAt, marker completed (+resolvedBy owner, at, device, from), rest kept', array(
    'personal-dashboard', '2026-12-08T11:00:00.000Z',
    array('state' => 'completed', 'bundleId' => 'b3', 'startedAt' => '2026-12-08T10:00:00.000Z', 'jobId' => 'job-3', 'markedPaidFrom' => 'signing',
        'resolvedBy' => 'owner', 'resolvedAt' => '2026-12-08T11:00:00.000Z', 'resolvedByDevice' => 'Phone (aaaaaaaa)'),
    true, false, 'Already paid.',
), array($m19['paidBy'], $m19['paidAt'], $m19['payment'], bankEfakturaPaid($m19), $why($paid)['payable'], $why($paid)['notPayableReason']));
check('paid: the next list renames it without NOT-PAID', array(false, false),
    array(bankEfakturaInPlace($pb2, $paid, null), str_starts_with(bankEfakturaTarget($m19, 'firma', null)['name'], 'NOT-PAID')));
check('paid: again -> 409; a paid one -> 409; no marker -> 409; cleared -> 409; failed -> 409; completed -> 409; unknown id -> 404',
    array_merge(array_fill(0, 6, 'HttpException 409'), array('HttpException 404')), array(
    throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'p19', 'x', null)),
    throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'p2', 'x', null)),
    throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'p1', 'x', null)),
    throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'p4', 'x', null)),
    throwsCode(function () use ($pb2, $filedSave, $pay) {
        $filedSave($pb2, $pay('p20', array('payment' => array('state' => 'failed', 'bundleId' => 'b4', 'startedAt' => 's'))));
        return bankEfakturaPaymentPaid($pb2, 'fakebank', 'p20', 'x', null);
    }),
    throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'p18', 'x', null)),
    throwsCode(fn() => bankEfakturaPaymentPaid($pb2, 'fakebank', 'nope', 'x', null)),
));
check('paid: no tmp file left', array('faktura.pdf', 'metadata.json'), array_values(array_diff(scandir($f19['dir']), array('.', '..'))));
rmTree($pb2);

// Release waits: the settle time after startedAt, and a receipt check after the job's end and that time.
$t0 = strtotime('2026-12-08T12:00:00Z');
$mk = array('state' => 'signing', 'startedAt' => '2026-12-08T12:00:00.000Z');
$w = fn(array $extra, ?string $end, int $now) => bankPaymentReleaseWait(array_merge($mk, $extra), $end, $now);
check('release wait: under 15 min -> wait (minutes said)', true, str_starts_with((string)$w(array('receiptCheckedAt' => '2026-12-08T12:10:00Z'), null, $t0 + 600), 'Wait: the payment started 10 min ago'));
check('release wait: no receipt check -> wait', true, str_starts_with((string)$w(array(), null, $t0 + 3600), "Wait: the bank's receipt has not been checked"));
check('release wait: checked before the settle time -> wait', true, $w(array('receiptCheckedAt' => '2026-12-08T12:14:00Z'), null, $t0 + 3600) !== null);
check('release wait: checked after the settle time but before the job ended -> wait', true, $w(array('receiptCheckedAt' => '2026-12-08T12:20:00Z'), '2026-12-08T12:30:00Z', $t0 + 3600) !== null);
check('release wait: checked after both -> may release', null, $w(array('receiptCheckedAt' => '2026-12-08T12:31:00Z'), '2026-12-08T12:30:00Z', $t0 + 3600));
check('release wait: unknown job end, checked after the settle time -> may release', null, $w(array('receiptCheckedAt' => '2026-12-08T12:16:00Z'), null, $t0 + 3600));
check('release wait: no startedAt -> needs a check after the job end', array(true, null), array(
    bankPaymentReleaseWait(array('state' => 'signing'), '2026-12-08T12:30:00Z', $t0 + 3600) !== null,
    bankPaymentReleaseWait(array('state' => 'signing', 'receiptCheckedAt' => '2026-12-08T12:31:00Z'), '2026-12-08T12:30:00Z', $t0 + 3600)));

// Over MCP the pay questions' data (token, signing text) is hidden; kind and prompt stay.
$job = array('id' => 'j', 'events' => array(
    array('type' => 'progress', 'message' => 'Registering', 'data' => array('pay' => true, 'step' => 'register')),
    array('type' => 'input-needed', 'kind' => 'confirm-duplicate', 'prompt' => 'Pay anyway?', 'data' => array('token' => str_repeat('a', 32), 'item' => array('amount' => 1))),
    array('type' => 'input-needed', 'kind' => 'approve-payment', 'prompt' => 'Approve?', 'data' => array('token' => str_repeat('b', 32), 'signing' => array(), 'text' => 'Fra konto: x')),
    array('type' => 'input-needed', 'kind' => 'password', 'prompt' => 'Password'),
));
$shown = bankJobForMcp($job);
check('mcp job view: input-needed data redacted, kind/prompt kept, other events untouched', array(
    array('redacted' => true), array('redacted' => true), 'approve-payment Approve?', false, $job['events'][0],
), array($shown['events'][1]['data'], $shown['events'][2]['data'], $shown['events'][2]['kind'] . ' ' . $shown['events'][2]['prompt'],
    array_key_exists('data', $shown['events'][3]), $shown['events'][0]));
check('mcp job view: no token anywhere', false, str_contains(json_encode($shown), str_repeat('a', 32)) || str_contains(json_encode($shown), str_repeat('b', 32)));

// --- across banks -------------------------------------------------------------
// One list for every bank: inbox/<c>/ of every connection, filed copies by eInvoiceId only.
$xb = tmpBase();
inboxSave($xb, $meta('ef-1', array('connection' => 'a')));
inboxSave($xb, $meta('ef-2', array('connection' => 'b', 'sender' => array('name' => 'Fake Ukjent AS', 'orgNo' => null))));
$c = bankEfakturaCollect($xb, $rulesFirma);
$ids = array_map(fn($i) => $i['meta']['eInvoiceId'] . ' ' . $i['meta']['connection'] . ' ' . $i['where'], $c['items']);
sort($ids);
check('collect: inbox of two banks listed together, filed by rule', array(1, array('ef-1 a filed', 'ef-2 b inbox'), array()),
    array($c['filed'], $ids, $c['attention']));
// The same id in two inbox dirs (should not happen: R1): neither filed, both under attention.
inboxSave($xb, $meta('ef-3', array('connection' => 'a', 'amount' => 3)));
inboxSave($xb, $meta('ef-3', array('connection' => 'b', 'amount' => 3)));
check('inbox all: an id in two inbox dirs goes only to twice', array(false, array('inbox/a/ef-3', 'inbox/b/ef-3')),
    (fn($a) => array(isset($a['items']['ef-3']), $a['twice']['ef-3'] ?? null))(bankEfakturaInboxAll($xb)));
$c = bankEfakturaCollect($xb, $rulesFirma);
check('collect: same id in two inbox dirs -> attention Saved twice, neither filed', array(0, array(
    'ef-3 inbox/a/ef-3 Saved twice (also inbox/b/ef-3): check it by hand.',
    'ef-3 inbox/b/ef-3 Saved twice (also inbox/a/ef-3): check it by hand.',
), true, true, false), array($c['filed'], array_map(fn($a) => "{$a['eInvoiceId']} {$a['file']} {$a['problem']}", $c['attention']),
    is_file("$xb/inbox/a/ef-3/metadata.json"), is_file("$xb/inbox/b/ef-3/metadata.json"),
    in_array('ef-3', array_map(fn($i) => $i['meta']['eInvoiceId'], $c['items']), true)));
rmTree("$xb/inbox/a/ef-3");
rmTree("$xb/inbox/b/ef-3");
// The same id filed by two banks: the second one under attention, the first one listed.
$filedSave($xb, $pay('ef-4', array('connection' => 'a', 'amount' => 4)));
$filedSave($xb, $pay('ef-4', array('connection' => 'b', 'amount' => 4)));
$c = bankEfakturaCollect($xb, $rulesFirma);
check('collect: same id filed by a and b -> attention Filed twice', array(
    'ef-4 firma/2026/NOT-PAID - 2026-12-20 - 4 kr - Fake Strøm AS (2) Filed twice (also firma/2026/NOT-PAID - 2026-12-20 - 4 kr - Fake Strøm AS): check it by hand.',
), array_map(fn($a) => "{$a['eInvoiceId']} {$a['file']} {$a['problem']}", $c['attention']));
check('collect: filed twice: one copy listed', 1, count(array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === 'ef-4')));
$ef4 = array_values(array_filter($c['items'], fn($i) => $i['meta']['eInvoiceId'] === 'ef-4'))[0];
$xconns = array('a' => array('id' => 'a', 'features' => array('payments'), 'accounts' => array(array('number' => '1234.56.78902', 'name' => 'Fake firma a', 'subject' => 'firma'))));
check('payable: filed twice -> not payable (the worker\'s filedForPayment refuses it), from collect and from a single lookup', array(
    true, 'Filed twice: check it by hand.', 'Filed twice: check it by hand.', false,
), array(
    $ef4['filedTwice'],
    bankEfakturaApiItem($xb, $ef4, $xconns)['notPayableReason'],
    bankEfakturaApiItem($xb, bankEfakturaFiledOne($xb, 'a', 'ef-4'), $xconns)['notPayableReason'],
    bankEfakturaFiledTwice($xb, 'ef-1'),
));
// An inbox copy of an id another bank filed (kind none) replaces it, as for one bank.
$filedSave($xb, $pay('ef-5', array('connection' => 'a', 'amount' => 5, 'subjectBy' => 'picked', 'source' => array('host' => 'u.test', 'kind' => 'none'))), array('faktura.png'));
inboxSave($xb, $meta('ef-5', array('connection' => 'a', 'amount' => 5)));
$c = bankEfakturaCollect($xb, $rulesFirma);
check('collect: a filed none copy replaced by the inbox copy of the bank that saved it', array(1, 'pdf', 'firma picked'),
    (fn($f) => array($c['filed'], $f['meta']['source']['kind'], $f['meta']['subject'] . ' ' . $f['meta']['subjectBy']))(bankEfakturaFiledOne($xb, 'a', 'ef-5')));
// Old-layout inbox files of every connection.
file_put_contents("$xb/inbox/b/ef-6.json", '{}');
check('collect: old-layout inbox files of every connection', array('inbox/b/ef-6.json ef-6'),
    array_map(fn($a) => "{$a['file']} {$a['eInvoiceId']}", array_values(array_filter(bankEfakturaCollect($xb, $rulesFirma)['attention'], fn($a) => $a['problem'] === BANK_EFAKTURA_OLD_LAYOUT))));
unlink("$xb/inbox/b/ef-6.json");
// Metadata whose connection is not its inbox dir's.
inboxSave($xb, $meta('ef-7', array('connection' => 'a')));
rename("$xb/inbox/a/ef-7", "$xb/inbox/b/ef-7");
check('collect: inbox metadata naming another connection than its dir -> attention', array('inbox/b/ef-7 The metadata does not match its folder name: check it by hand.'),
    array_map(fn($a) => "{$a['file']} {$a['problem']}", array_values(array_filter(bankEfakturaCollect($xb, $rulesFirma)['attention'], fn($a) => $a['eInvoiceId'] === 'ef-7'))));
rmTree("$xb/inbox/b/ef-7");
rmTree($xb);

// banks: the per-bank listing; the saving bank's entry made from the top level when missing.
$entry = fn($over = array()) => array_merge(array('seenAt' => '2026-12-01T10:00:00Z', 'status' => 'Unpaid', 'sender' => array('name' => 'Fake AS', 'orgNo' => '999999991'),
    'amount' => 100, 'currency' => 'NOK', 'dueDate' => '2026-12-20', 'kid' => '0000000012345', 'creditAccount' => '1234.56.78990', 'documentType' => 'INVOICE'), $over);
$oldMeta = $meta('x1', array('connection' => 'a'));
check('banks: synthesized for old metadata', array('a' => array('seenAt' => '2026-12-07T12:00:00.000Z', 'status' => 'UNPAID',
    'sender' => array('name' => 'Fake Strøm AS', 'orgNo' => '999999991'), 'amount' => 1234.5, 'currency' => 'NOK', 'dueDate' => '2026-12-20',
    'kid' => '0000000012345', 'creditAccount' => '1234.56.78990', 'documentType' => 'INVOICE')), bankEfakturaBanks($oldMeta));
check('banks: the saving bank\'s own entry kept as written; others after it', array(array('a', 'b'), $entry(array('amount' => 7))),
    (fn($b) => array(array_keys($b), $b['a']))(bankEfakturaBanks($meta('x1', array('connection' => 'a', 'banks' => array('b' => $entry(), 'a' => $entry(array('amount' => 7))))))));
check('banks: missing saving bank synthesized first, then the listed ones', array('a', 'b'),
    array_keys(bankEfakturaBanks($meta('x1', array('connection' => 'a', 'banks' => array('b' => $entry()))))));
check('banks: not an object -> only the synthesized entry', array(array('a'), array('a'), array('a')), array(
    array_keys(bankEfakturaBanks($meta('x1', array('connection' => 'a', 'banks' => null)))),
    array_keys(bankEfakturaBanks($meta('x1', array('connection' => 'a', 'banks' => 'x')))),
    array_keys(bankEfakturaBanks($meta('x1', array('connection' => 'a', 'banks' => array($entry()))))),
));

// bankMismatch: the worker's listingMismatch (payments.ts), same cases as payments.test.ts.
$m = array('connection' => 'a', 'banks' => array('a' => $entry(), 'b' => $entry(array('amount' => 100.01, 'kid' => '0000000012346', 'status' => 'Processed'))));
check('mismatch: amount and kid differ, status ignored', array(
    array('field' => 'amount', 'values' => array('a' => 100, 'b' => 100.01)),
    array('field' => 'kid', 'values' => array('a' => '0000000012345', 'b' => '0000000012346')),
), bankEfakturaMismatch($m));
$mf = fn($banks, $extra = array()) => array_column(bankEfakturaMismatch(array_merge(array('banks' => $banks), $extra)), 'field');
check('mismatch: no banks, one bank, or not an object: nothing to compare', array(array(), array(), array(), array()),
    array(bankEfakturaMismatch(array()), $mf(null), $mf(array()), $mf(array('a' => $entry()))));
check('mismatch: same values in other spellings; status, sender, documentType differ: none', array(), $mf(array('a' => $entry(), 'b' => $entry(array(
    'amount' => 100.0, 'kid' => '0000 0000 12345', 'creditAccount' => '12345678990', 'status' => 'Processed',
    'sender' => array('name' => 'FAKE AS', 'orgNo' => null), 'documentType' => 'CREDIT', 'seenAt' => 'x', 'changedAt' => 'y')))));
check('mismatch: each compared field, in order', array(array('amount'), array('currency'), array('dueDate'), array('kid'), array('creditAccount'), array('amount', 'kid')), array(
    $mf(array('a' => $entry(), 'b' => $entry(array('amount' => 100.01)))),
    $mf(array('a' => $entry(), 'b' => $entry(array('currency' => 'SEK')))),
    $mf(array('a' => $entry(), 'b' => $entry(array('dueDate' => '2026-12-21')))),
    $mf(array('a' => $entry(), 'b' => $entry(array('kid' => '0000000012346')))),
    $mf(array('a' => $entry(), 'b' => $entry(array('creditAccount' => '1234.56.78991')))),
    $mf(array('a' => $entry(), 'b' => $entry(), 'c' => $entry(array('amount' => 120, 'kid' => null)))),
));
check('mismatch: missing or unreadable values differ from real ones (and a broken entry from a good one)', array(
    array('kid'), array('amount'), array('kid'), array('amount', 'currency', 'dueDate', 'kid', 'creditAccount'),
), array(
    $mf(array('a' => $entry(), 'b' => $entry(array('kid' => null)))),
    $mf(array('a' => $entry(), 'b' => $entry(array('amount' => '100')))),
    $mf(array('a' => $entry(array('kid' => 'abc')), 'b' => $entry(array('kid' => 'xyz')))),
    $mf(array('a' => $entry(), 'b' => 'x')),
));
check('mismatch: the saving bank\'s entry made from the top level when missing (legacy invoices)', array(array(), array('amount')), array(
    $mf(array('b' => $entry(array('amount' => 1234.5, 'kid' => '0000000012345', 'creditAccount' => '1234.56.78990'))), $meta('x', array('connection' => 'a'))),
    $mf(array('b' => $entry(array('amount' => 99, 'kid' => '0000000012345', 'creditAccount' => '1234.56.78990'))), $meta('x', array('connection' => 'a'))),
));
check('listedBy: saving bank and banks entries', array(true, true, false), array(
    bankEfakturaListedBy($m, 'a'), bankEfakturaListedBy(array('connection' => 'c', 'banks' => array('b' => $entry())), 'b'), bankEfakturaListedBy($m, 'c'),
));
$li = bankEfakturaListItem(array('meta' => $m + $meta('x9'), 'where' => 'inbox', 'dir' => '/nonexistent', 'folder' => null));
check('list item: banks and bankMismatch', array(array('a', 'b'), array('amount', 'kid')), array(array_keys($li['banks']), array_column($li['bankMismatch'], 'field')));

// R9: pull.sh's list never looks at connection or banks.
$rb = tmpBase();
$filedSave($rb, $pay('ef-8', array('paidBy' => 'personal-dashboard', 'banks' => array('fakebank' => $entry(), 'otherbank' => $entry()))));
check('pull list: an invoice with banks{} of two banks is pulled like any paid one', array('firma/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS'),
    array_column(bankEfakturaPullList($rb), 'rel'));
rmTree($rb);

// The API item: pay-from across banks, payable per pay-from bank, the inbox of every bank.
$ab = tmpBase();
$fa = $filedSave($ab, $pay('ef-9', array('connection' => 'a')));
$conns = array('a' => array('id' => 'a', 'features' => array('payments'), 'accounts' => array(array('number' => '1234.56.78902', 'name' => 'Fake firma a', 'subject' => 'firma'))),
    'b' => array('id' => 'b', 'features' => array(), 'accounts' => array(array('number' => '1234.56.78903', 'name' => 'Fake firma b', 'subject' => 'firma'))));
$api = fn(array $c, ?array $f = null) => bankEfakturaApiItem($ab, $f ?? bankEfakturaFiledOne($ab, 'a', 'ef-9'), $c);
check('api item: pays from the first firma account of any bank; options of every bank', array('a', '1234.56.78902', false, true, null, array('a 1234.56.78902 1', 'b 1234.56.78903 0')), (fn($i) => array(
    $i['payFrom']['connection'], $i['payFrom']['number'], $i['payFrom']['chosen'], $i['payable'], $i['payFromProblem'],
    array_map(fn($o) => "{$o['connection']} {$o['number']} " . (int)$o['default'], $i['payFromOptions']),
))($api($conns)));
check('payable: pay-from bank without payments', array(false, 'b cannot pay eFakturas from Personal Dashboard yet.', 'b'),
    (fn($i) => array($i['payable'], $i['notPayableReason'], $i['payFrom']['connection']))($api(array('b' => $conns['b']))));
check('payable: limits are the pay-from bank\'s', 'Over the limit of 1 000 kr per payment.', $api(
    array('a' => $conns['a'] + array('maxPaymentNok' => 99999), 'b' => array('features' => array('payments'), 'maxPaymentNok' => 1000) + $conns['b']),
    $filedSave($ab, $pay('ef-16', array('connection' => 'a', 'payFromAccount' => array('connection' => 'b', 'number' => '1234.56.78903')))))['notPayableReason']);
check('payable: banks disagree -> not payable (before the pay-from checks)', array(false, 'The banks disagree on amount: check the invoice in each bank.'), (fn($i) => array($i['payable'], $i['notPayableReason']))(
    $api(array('b' => $conns['b']), $filedSave($ab, $pay('ef-10', array('connection' => 'a', 'banks' => array('b' => array('amount' => 1, 'currency' => 'NOK', 'dueDate' => '2026-12-20', 'kid' => '0000000012345', 'creditAccount' => '1234.56.78990'))))))));
check('payable: the pay-from problem as the reason (chosen account gone)', 'The chosen account is no longer set up for firma: choose again.',
    $api($conns, $filedSave($ab, $pay('ef-11', array('connection' => 'a', 'payFromAccount' => array('connection' => 'b', 'number' => '1234.56.78999')))))['notPayableReason']);
inboxSave($ab, $pay('ef-9', array('connection' => 'b')));
check('api item: also in another bank\'s inbox -> not payable', 'Also in the inbox: check it by hand.', $api($conns)['notPayableReason']);
rmTree("$ab/inbox/b/ef-9");
check('api item: inbox copy gone -> payable again', true, $api($conns)['payable']);

// setPayFrom: filed only, not paid, no unresolved marker, a candidate; metadata only.
$fa = bankEfakturaFiledOne($ab, 'a', 'ef-9');
$set = bankEfakturaSetPayFrom($ab, 'a', 'ef-9', array('connection' => 'b', 'number' => '12345678903'), bankPayAccounts($conns));
$onDisk = json_decode(file_get_contents("{$fa['dir']}/metadata.json"), true);
check('setPayFrom: writes payFromAccount in place (the config\'s number text), folder unchanged', array(
    array('connection' => 'b', 'number' => '1234.56.78903'), $fa['dir'], $fa['dir'], 'b', true, array('faktura.pdf', 'metadata.json'),
), array($onDisk['payFromAccount'], $set['dir'], bankEfakturaFiledOne($ab, 'a', 'ef-9')['dir'],
    $api($conns)['payFrom']['connection'], $api($conns)['payFrom']['chosen'], array_values(array_diff(scandir($fa['dir']), array('.', '..')))));
bankEfakturaSetPayFrom($ab, 'a', 'ef-9', null, bankPayAccounts($conns));
check('setPayFrom: null removes it (back to the default)', array(false, 'a', false), array(
    array_key_exists('payFromAccount', json_decode(file_get_contents("{$fa['dir']}/metadata.json"), true)), $api($conns)['payFrom']['connection'], $api($conns)['payFrom']['chosen'],
));
inboxSave($ab, $meta('ef-12', array('connection' => 'a')));
$filedSave($ab, $pay('ef-13', array('connection' => 'a', 'paidBy' => 'personal-dashboard')));
$filedSave($ab, $pay('ef-14', array('connection' => 'a', 'payment' => array('state' => 'signing', 'startedAt' => 's'))));
$b2 = array('connection' => 'b', 'number' => '1234.56.78903');
check('setPayFrom: inbox / paid / unresolved marker / not a candidate -> 409,409,409,400', array(
    'HttpException 409', 'HttpException 409', 'HttpException 409', 'HttpException 400', 'HttpException 400', 'HttpException 400', 'HttpException 404', 'HttpException 404', 'HttpException 503',
), array(
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-12', $b2, bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-13', $b2, bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-14', $b2, bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-9', array('connection' => 'a', 'number' => '1234.56.78903'), bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-9', array('connection' => 'b', 'number' => '1234.56.78901'), bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-9', array('connection' => 'b', 'number' => 'x'), bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'nope', $b2, bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'b', 'ef-9', $b2, bankPayAccounts($conns))),
    throwsCode(fn() => bankEfakturaSetPayFrom($ab, 'a', 'ef-9', $b2, null)),
));
check('setPayFrom: the messages', array('Pick a subject first.', 'That account is not set up for firma: choose one of the payFromOptions.'), array(
    (function () use ($ab, $b2, $conns) { try { bankEfakturaSetPayFrom($ab, 'a', 'ef-12', $b2, bankPayAccounts($conns)); } catch (HttpException $e) { return $e->getMessage(); } })(),
    (function () use ($ab, $conns) { try { bankEfakturaSetPayFrom($ab, 'a', 'ef-9', array('connection' => 'a', 'number' => '1234.56.78903'), bankPayAccounts($conns)); } catch (HttpException $e) { return $e->getMessage(); } })(),
));
check('setPayFrom: refusals wrote nothing', array(false, false), array(
    array_key_exists('payFromAccount', json_decode(file_get_contents("{$fa['dir']}/metadata.json"), true)),
    array_key_exists('payFromAccount', bankEfakturaFiledOne($ab, 'a', 'ef-14')['meta']),
));

// A new subject drops the choice; the same subject keeps it.
bankEfakturaSetPayFrom($ab, 'a', 'ef-9', $b2, bankPayAccounts($conns));
$p = bankEfakturaPick($ab, 'a', 'ef-9', 'firma');
$kept = $p['item']['meta']['payFromAccount'] ?? null;
bankEfakturaLocked($ab, fn() => bankEfakturaMove($ab, bankEfakturaFiledOne($ab, 'a', 'ef-9'), 'firma', 'picked', null, null));
$keptMove = json_decode(file_get_contents(bankEfakturaFiledOne($ab, 'a', 'ef-9')['json']), true)['payFromAccount'] ?? null;
$p = bankEfakturaPick($ab, 'a', 'ef-9', 'privat');
check('pick: a new subject drops payFromAccount; same subject keeps it', array($b2, $b2, false, false), array(
    $kept, $keptMove, array_key_exists('payFromAccount', $p['item']['meta']),
    array_key_exists('payFromAccount', json_decode(file_get_contents($p['item']['json']), true)),
));
// A filed kind-none copy replaced by the inbox copy: the choice goes with the subject it was made for.
$filedSave($ab, $pay('ef-15', array('connection' => 'a', 'payFromAccount' => $b2, 'source' => array('host' => 'u.test', 'kind' => 'none'))), array('faktura.png'));
inboxSave($ab, $meta('ef-15', array('connection' => 'a')));
bankEfakturaCollect($ab, $rulesFirma);
check('collect: a replaced none copy keeps its choice with its subject', array('firma', 'pdf', $b2),
    (fn($f) => array($f['meta']['subject'], $f['meta']['source']['kind'], $f['meta']['payFromAccount'] ?? null))(bankEfakturaFiledOne($ab, 'a', 'ef-15')));
// ...and keeps the other banks' listings (banks.<c>); the new copy's own entry wins for its bank.
$filedSave($ab, $pay('ef-17', array('connection' => 'a', 'source' => array('host' => 'u.test', 'kind' => 'none'),
    'banks' => array('a' => array('seenAt' => '2026-12-01T00:00:00Z', 'amount' => 1), 'b' => array('seenAt' => '2026-12-02T00:00:00Z', 'amount' => 99)))), array('faktura.png'));
inboxSave($ab, $meta('ef-17', array('connection' => 'a', 'banks' => array('a' => array('seenAt' => '2026-12-03T00:00:00Z', 'amount' => 5)))));
bankEfakturaCollect($ab, $rulesFirma);
check('collect replace keeps banks.b', array('pdf', array('a', 'b'), 5, 99, '2026-12-02T00:00:00Z'),
    (fn($m) => array($m['source']['kind'], array_keys($m['banks'] ?? array()), $m['banks']['a']['amount'] ?? null, $m['banks']['b']['amount'] ?? null, $m['banks']['b']['seenAt'] ?? null))(bankEfakturaFiledOne($ab, 'a', 'ef-17')['meta']));
rmTree($ab);

exit($failures > 0 ? 1 : 0);
