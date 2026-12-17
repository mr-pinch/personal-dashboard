<?php

// Unit tests for the account list in src/common/bank.php (GET accounts):
// bankSavedAccounts() (the worker's accounts/<c>.json, real files only) and
// bankAccountList() (order, configured/fetched, file-only accounts).
// Run: php tests/bank-accounts-test.php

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

$tmp = sys_get_temp_dir() . '/bank-accounts-test-' . bin2hex(random_bytes(4));
mkdir($tmp . '/data/accounts', 0700, true);
putenv('PD_BANK_DATA_DIR=' . $tmp . '/data');
$saved = array(
    'connection' => 'examplebank', 'fetchedAt' => '2026-12-01T10:00:00.000Z',
    'accounts' => array(
        array('number' => '1234.56.78902', 'name' => 'Drift (bank)', 'subject' => 'firma', 'balance' => 2500, 'currency' => 'NOK'),
        array('number' => '9999.00.00001', 'name' => 'Not configured', 'subject' => 'privat', 'balance' => -1.5, 'currency' => 'NOK'),
        'junk', array('name' => 'No number'),
    ),
);
file_put_contents($tmp . '/data/accounts/examplebank.json', json_encode($saved));

check('saved: none for an unknown connection', null, bankSavedAccounts('nobank'));
check('saved: bad connection id', null, bankSavedAccounts('../x'));
$s = bankSavedAccounts('examplebank');
check('saved: fetchedAt and the valid accounts', array('2026-12-01T10:00:00.000Z', array('1234.56.78902', '9999.00.00001')), array($s['fetchedAt'], array_column($s['accounts'], 'number')));
file_put_contents($tmp . '/outside.json', json_encode($saved));
symlink($tmp . '/outside.json', $tmp . '/data/accounts/linked.json');
check('saved: a symlinked file is not read', null, bankSavedAccounts('linked'));
file_put_contents($tmp . '/data/accounts/broken.json', '{not json');
check('saved: unreadable JSON', null, bankSavedAccounts('broken'));

$configured = array(
    array('number' => '1234.56.78901', 'name' => 'Brukskonto', 'subject' => 'privat', 'paysEfaktura' => true),
    array('number' => '1234.56.78902', 'name' => 'Drift', 'subject' => 'firma'),
);
$list = bankAccountList($s, $configured, array('1234.56.78901', '5555.55.55555', '1234.56.78902'));
check('list: saved order, then configured, then file-only',
    array('1234.56.78902', '9999.00.00001', '1234.56.78901', '5555.55.55555'), array_column($list, 'number'));
check('list: a fetched + configured account (the config name over the bank\'s)', array(
    'number' => '1234.56.78902', 'name' => 'Drift', 'balance' => 2500, 'currency' => 'NOK', 'subject' => 'firma', 'configured' => true, 'fetched' => true,
), $list[0]);
check('list: fetched only', array(false, true, -1.5, 'privat'), array($list[1]['configured'], $list[1]['fetched'], $list[1]['balance'], $list[1]['subject']));
check('list: configured only (no balance)', array(
    'number' => '1234.56.78901', 'name' => 'Brukskonto', 'subject' => 'privat', 'paysEfaktura' => true, 'configured' => true, 'fetched' => false,
), $list[2]);
check('list: file only', array('number' => '5555.55.55555', 'name' => null, 'configured' => false, 'fetched' => false), $list[3]);
check('list: worker down (configured null), no saved file', array(array('number' => '5555.55.55555', 'name' => null, 'configured' => false, 'fetched' => false)),
    bankAccountList(null, null, array('5555.55.55555')));
check('list: nothing at all', array(), bankAccountList(null, array(), array()));
check('list: digits-only account numbers stay strings (written NNNN.NN.NNNNN), one row per account', array('1234.56.78901'), array_column(bankAccountList(null, array(array('number' => '12345678901', 'name' => 'X')), array('12345678901')), 'number'));

// Every account the bank listed (saved), config only adding: ignore, no subject, name override, digits match.
$bankSaved = array('fetchedAt' => null, 'accounts' => array(
    array('number' => '1234.56.78901', 'name' => 'Bank name 1', 'balance' => 1, 'currency' => 'NOK'),
    array('number' => '1234.56.78903', 'name' => 'Sparekonto', 'balance' => 2, 'currency' => 'NOK'),
    array('number' => '1234.56.78909', 'name' => 'Old', 'subject' => 'privat', 'balance' => 3, 'currency' => 'NOK'),
    array('number' => '1234.56.78904', 'name' => 'Stale subject', 'subject' => 'firma', 'balance' => 4, 'currency' => 'NOK'),
));
$cfg2 = array(
    array('number' => '12345678901', 'name' => 'Mine', 'subject' => 'privat', 'paysEfaktura' => false),
    array('number' => '1234.56.78909', 'ignore' => true, 'paysEfaktura' => false),
    array('number' => '1234.56.78904', 'paysEfaktura' => false),
    array('number' => '1234.56.78905', 'paysEfaktura' => false),
);
$l2 = bankAccountList($bankSaved, $cfg2, array('1234.56.78909', '1234.56.78903'));
check('list: ignored left out everywhere; configured matched on digits; not listed twice',
    array('1234.56.78901', '1234.56.78903', '1234.56.78904', '1234.56.78905'), array_column($l2, 'number'));
check('list: config name over the bank\'s, its subject', array('Mine', 'privat', true), array($l2[0]['name'], $l2[0]['subject'], $l2[0]['configured']));
check('list: unconfigured bank account: its name, no subject', array('Sparekonto', false, false), array($l2[1]['name'], isset($l2[1]['subject']), $l2[1]['configured']));
check('list: configured without a subject: no subject (not the saved one), bank name', array('Stale subject', false, true), array($l2[2]['name'], isset($l2[2]['subject']), $l2[2]['configured']));
check('bankAccountKey', array('12345678901', '12345678901', '1234.56.7890x'), array(bankAccountKey('1234.56.78901'), bankAccountKey('1234 56 78901'), bankAccountKey('1234.56.7890X')));
check('bankAccountKey: only an account number is reduced to digits', array('1234.56.7890x', '12345678901a', '1234..5678901'), array(bankAccountKey('1234.56.7890X'), bankAccountKey('12345678901a'), bankAccountKey('1234..5678901')));
check('bankFormatAccountNumber', array('1234.56.78901', '1234.56.78901', '1234567890', '1234.56.7890x'), array_map('bankFormatAccountNumber', array('12345678901', '1234 56 78901', ' 1234567890 ', '1234.56.7890x')));
check('pay accounts: only configured with a subject, never ignored',
    array('1234.56.78901', '1234.56.78902'),
    array_column(bankPayAccounts(array('a' => array('accounts' => array(
        array('number' => '1234.56.78901', 'subject' => 'privat'),
        array('number' => '1234.56.78903'),
        array('number' => '1234.56.78909', 'ignore' => true, 'subject' => 'privat'),
        array('number' => '1234.56.78902', 'subject' => 'firma'),
    )))), 'number'));

// One account under two spellings: one row, and its transactions from both directories.
$l3 = bankAccountList(array('fetchedAt' => null, 'accounts' => array(array('number' => '1234.56.78901', 'name' => 'Bank'))),
    array(array('number' => '12345678901', 'name' => 'Mine', 'subject' => 'privat')), array('12345678901', '1234.56.78901', '1234.56.78902'));
check('list: 1234.56.78901 and 12345678901 (config, saved, dirs) are one account', array('1234.56.78901', '1234.56.78902'), array_column($l3, 'number'));
check('list: that row is the configured one with its name', array('Mine', true, 'privat'), array($l3[0]['name'], $l3[0]['configured'], $l3[0]['subject']));
foreach (array('12345678901' => '2026-01-01_2026-01-31', '1234.56.78901' => '2026-02-01_2026-02-28') as $dirName => $period) {
    mkdir($tmp . '/data/transactions/sb1/' . $dirName, 0700, true);
    file_put_contents($tmp . '/data/transactions/sb1/' . $dirName . '/' . $period . '.json', json_encode(array('account' => $dirName, 'from' => substr($period, 0, 10), 'to' => substr($period, 11), 'fetchedAt' => '2026-03-0' . (strlen($dirName) === 11 ? '1' : '2') . 'T00:00:00Z', 'transactions' => array())));
}
check('transaction files: both spellings of an account, newest first, whichever spelling is asked',
    array(array('2026-02-01', '2026-01-01'), array('2026-02-01', '2026-01-01')),
    array(array_column(bankTransactionFiles('sb1', '1234.56.78901'), 'from'), array_column(bankTransactionFiles('sb1', '12345678901'), 'from')));
check('transaction files: another account is not mixed in', array(), bankTransactionFiles('sb1', '1234.56.78902'));

exec('rm -rf ' . escapeshellarg($tmp));
exit($failures > 0 ? 1 : 0);
