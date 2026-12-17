<?php

// Unit tests for src/common/merge.php (mergeLines, no I/O). Run: php tests/merge-test.php

require __DIR__ . '/../src/common/merge.php';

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

function md(array $lines) {
    return implode("\n", $lines) . "\n";
}

$base = md(array('- [ ] A', '- [ ] B', '- [ ] C', '- [ ] D'));

// Neighbouring lines (merge-file conflicts on these)
check('neighbours merge',
    md(array('- [x] A', '- [x] B', '- [ ] C', '- [ ] D')),
    mergeLines(md(array('- [x] A', '- [ ] B', '- [ ] C', '- [ ] D')), $base, md(array('- [ ] A', '- [x] B', '- [ ] C', '- [ ] D'))));

// One side's change is a superset of the other's
check('superset merges to the superset',
    md(array('- [x] A', '- [x] B', '- [x] C', '- [ ] D')),
    mergeLines(md(array('- [x] A', '- [x] B', '- [x] C', '- [ ] D')), $base, md(array('- [ ] A', '- [x] B', '- [ ] C', '- [ ] D'))));

// Same insertion on both sides counts once, next to a change on one side
check('identical insertion once, next to an edit',
    md(array('- [ ] A', '- [ ] B', '  - [ ] New', '- [x] C', '- [ ] D')),
    mergeLines(md(array('- [ ] A', '- [ ] B', '  - [ ] New', '- [x] C', '- [ ] D')), $base, md(array('- [ ] A', '- [ ] B', '  - [ ] New', '- [ ] C', '- [ ] D'))));

// Identical edits (a replay)
$edited = md(array('- [x] A', '- [ ] B', '- [ ] C', '- [ ] D'));
check('replay is the same text', $edited, mergeLines($edited, $base, $edited));

// Real conflicts stay conflicts
check('same line changed differently -> conflict', null,
    mergeLines(md(array('- [ ] A here', '- [ ] B', '- [ ] C', '- [ ] D')), $base, md(array('- [ ] A there', '- [ ] B', '- [ ] C', '- [ ] D'))));
check('different insertions at the same point -> conflict', null,
    mergeLines(md(array('- [ ] A', '- [ ] X', '- [ ] B', '- [ ] C', '- [ ] D')), $base, md(array('- [ ] A', '- [ ] Y', '- [ ] B', '- [ ] C', '- [ ] D'))));
check('delete vs edit of the same line -> conflict', null,
    mergeLines(md(array('- [ ] A', '- [ ] C', '- [ ] D')), $base, md(array('- [ ] A', '- [x] B', '- [ ] C', '- [ ] D'))));

// Deletion next to an edit
check('delete next to an edit',
    md(array('- [ ] A', '- [x] C', '- [ ] D')),
    mergeLines(md(array('- [ ] A', '- [ ] C', '- [ ] D')), $base, md(array('- [ ] A', '- [ ] B', '- [x] C', '- [ ] D'))));

// A conflict of a kind seen in use: GitHub already had
// two of the device's checks and its new line; the device also checked the
// neighbouring lines. Expected = the device's version.
$dir = __DIR__ . '/fixtures/merge';
$ours = file_get_contents("$dir/example-1-ours.md");
check('example 1: merges to the device version', $ours,
    mergeLines($ours, file_get_contents("$dir/example-1-base.md"), file_get_contents("$dir/example-1-theirs.md")));

if ($failures) {
    echo "$failures failure(s)\n";
    exit(1);
}
