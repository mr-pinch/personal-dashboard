<?php

// Unit tests for the fetch-file logic in src/common/bank.php (merging periods,
// missing periods, superseding). Same cases as the worker's test/sync.test.ts
// for missing(): the two must agree. Run: php tests/bank-fetches-test.php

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

function p($from, $to) {
    return array('from' => $from, 'to' => $to);
}

$today = '2026-11-29';
$missing = fn($fetched) => bankFetchMissing(bankMergePeriods($fetched), $today);

check('addDays', array('2026-03-01', '2026-02-28', '2026-10-30'), array(bankAddDays('2026-02-28', 1), bankAddDays('2026-03-01', -1), bankAddDays($today, -BANK_SETTLE_DAYS)));
check('merge: overlapping and back-to-back join, bad skipped',
    array(p('2026-01-01', '2026-02-10'), p('2026-03-01', '2026-03-31')),
    bankMergePeriods(array(p('2026-03-01', '2026-03-31'), p('2026-01-01', '2026-01-31'), p('2026-02-01', '2026-02-10'),
        p('2026-01-15', '2026-01-20'), p('2026-05-01', '2026-04-01'), p('x', '2026-01-01'), p('2026-02-30', '2026-03-01'))));
check('missing: nothing fetched', array(p('2000-01-01', '2026-10-29')), $missing(array()));
check('missing: complete', array(), $missing(array(p('2000-01-01', $today))));
check('missing: history, inner gap, old tail',
    array(p('2000-01-01', '2024-12-31'), p('2025-07-01', '2025-07-31'), p('2026-10-01', '2026-10-29')),
    $missing(array(p('2025-01-01', '2025-06-30'), p('2025-08-01', '2026-09-30'))));
check('missing: gap inside the settle window is not missing', array(), $missing(array(p('2000-01-01', '2026-11-05'), p('2026-11-10', '2026-11-20'))));
check('missing: gap reaching into the settle window is cut', array(p('2026-10-21', '2026-10-29')), $missing(array(p('2000-01-01', '2026-10-20'), p('2026-11-01', $today))));
check('missing: long pause, the days after the last covered day', array(p('2026-07-01', '2026-10-29')), $missing(array(p('2000-01-01', '2026-06-30'))));
check('missing: history from before 2000 counts as complete', array(), $missing(array(p('1990-01-01', $today))));
check('missing: future fetches ignored', array(p('2000-01-01', '2026-10-29')), $missing(array(p('2027-01-01', '2027-02-01'))));

$f = fn($from, $to, $time, $rows) => array('name' => "{$from}_{$to}.json", 'from' => $from, 'to' => $to, 'fetchedAt' => gmdate('c', $time), 'time' => $time, 'rows' => $rows, 'account' => '1234.56.7890x');
$row = fn($id, $date, $text) => array('id' => $id, 'account' => '1234.56.7890x', 'date' => $date, 'text' => $text, 'amount' => -1);
// Newest first, as bankTransactionFiles() returns them.
$files = array(
    $f('2026-01-15', '2026-01-31', 2000, array($row('t2', '2026-01-16', 'Grocer'), $row('t3', '2026-01-25', 'Fake salary'))),
    $f('2026-01-01', '2026-01-31', 1000, array($row('t1', '2026-01-05', 'Bakery'), $row('r1', '2026-01-18', 'Reservation'), $row('t2', '2026-01-16', 'Pending grocer'), $row('t9', '2025-12-31', 'Odd date outside'))),
);
check('supersede: older rows in a newer period are dropped, others kept',
    array('t2 Grocer', 't3 Fake salary', 't1 Bakery', 't9 Odd date outside'),
    array_map(fn($t) => $t['id'] . ' ' . $t['text'], bankMergedTransactions($files)));
$short = array(
    $f('2000-01-01', '2026-03-31', 3000, array($row('n1', '2026-03-10', 'Recent only'))),
    $f('2026-01-01', '2026-01-31', 1000, array($row('o1', '2026-01-10', 'Older real row'), $row('o2', '2026-03-12', 'Old reservation'))),
);
check('supersede: a newer file covers only from its earliest row (short/capped fetch hides nothing older)',
    array('n1', 'o1'), array_column(bankMergedTransactions($short), 'id'));
$empty = array(
    $f('2026-01-15', '2026-01-31', 2000, array()),
    $f('2026-01-01', '2026-01-31', 1000, array($row('r1', '2026-01-18', 'Reservation'))),
);
check('supersede: a newer file without rows supersedes nothing', array('r1'), array_column(bankMergedTransactions($empty), 'id'));
// SpareBank 1's switch to stable ids: an old file's rows (the bank's per-fetch ids) are
// replaced by a newer fetch of the same period with new ids, not kept beside them.
$newIds = array(
    $f('2026-11-01', '2026-11-30', 2000, array($row('sb1-aaaa', '2026-11-02', 'Shop'), $row('sb1-aaaa-2', '2026-11-02', 'Shop'), $row('sb1-bbbb', '2026-11-20', 'Salary'))),
    $f('2026-11-01', '2026-11-30', 1000, array($row('OLDID1', '2026-11-02', 'Shop'), $row('OLDID2', '2026-11-02', 'Shop'), $row('OLDID3', '2026-11-20', 'Salary'))),
);
check('supersede: a newer fetch with new (stable) ids replaces the old ids of that period',
    array('sb1-aaaa', 'sb1-aaaa-2', 'sb1-bbbb'), array_column(bankMergedTransactions($newIds), 'id'));
$noDate = array($f('2026-01-15', '2026-01-31', 2000, array()), $f('2026-01-01', '2026-01-31', 1000, array(array('text' => 'No date', 'amount' => 1))));
check('supersede: a row without a date is kept', array('No date'), array_column(bankMergedTransactions($noDate), 'text'));

$s = bankFetchSummary($files, $today);
check('summary: coverage, history, last fetch, missing', array(
    array(p('2026-01-01', '2026-01-31')), false, gmdate('c', 2000), array(p('2000-01-01', '2025-12-31'), p('2026-02-01', '2026-10-29')),
), array($s['coverage'], $s['historyComplete'], $s['lastFetchedAt'], $s['missing']));
check('summary: fetches with counts, newest first', array('2026-01-15 2', '2026-01-01 4'), array_map(fn($x) => $x['from'] . ' ' . $x['count'], $s['fetches']));
check('summary: complete history', true, bankFetchSummary(array($f('1999-01-01', $today, 1, array())), $today)['historyComplete']);

exit($failures > 0 ? 1 : 0);
