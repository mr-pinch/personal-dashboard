<?php

// Unit tests for src/common/archive.php (archivePlan, archiveApply; no I/O).
// Run: php tests/archive-test.php

require __DIR__ . '/../src/common/archive.php';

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

$todo = md(array(
    '# TODO',
    '',
    '- [x] Before any section',
    '',
    '## Work',
    '- [ ] Open',
    '  - [x] Done child stays',
    '- [x] Done',
    '  - [x] Child',
    '',
    '    More child after a blank',
    '- [X] Capital X',
    '',
    '## Home',
    '- [x] Last in section',
    '  - [ ] Open child goes along',
    '',
    '## Empty',
));

$plan = archivePlan($todo);
check('plan: finds top-level done items only', 4, count($plan));
check('plan: no-section item', array(ARCHIVE_NO_SECTION, array('- [x] Before any section')), array($plan[0]['section'], $plan[0]['lines']));
check('plan: subtree incl. blank inside, not after',
    array('- [x] Done', '  - [x] Child', '', '    More child after a blank'), $plan[1]['lines']);
check('plan: capital X', '- [X] Capital X', $plan[2]['lines'][0]);
check('plan: subtree stops at blank + heading', array('- [x] Last in section', '  - [ ] Open child goes along'), $plan[3]['lines']);
check('plan: section', '## Home', $plan[3]['section']);
check('plan: nothing done', array(), archivePlan(md(array('## A', '- [ ] x', '  - [x] y', '  - [-] z'))));
check('plan: dropped top-level item is finished', array(array('- [-] Dropped', '  - [ ] Open child goes along')),
    array_map(fn($item) => $item['lines'], archivePlan(md(array('## A', '- [ ] Open', '- [-] Dropped', '  - [ ] Open child goes along')))));

$plan[0]['month'] = '2026-09';
$plan[1]['month'] = '2026-10';
$plan[2]['month'] = '2026-10';
$plan[3]['month'] = '2026-10';
$existing = array('archive/2026-10.md' => md(array(
    '# Archive 2026-10',
    '',
    '## Work',
    '',
    '- [x] Archived earlier',
    '',
    '## Garden',
    '',
    '- [x] Old garden item',
)));
$r = archiveApply($todo, $plan, $existing, '2026-11');

check('apply: TODO.md keeps everything else, empty headings go', md(array(
    '# TODO',
    '',
    '',
    '## Work',
    '- [ ] Open',
    '  - [x] Done child stays',
)), $r['todo']);
check('apply: archived headings', array('## Home', '## Empty'), $r['headings']);
check('apply: already empty heading to this month', md(array(
    '# Archive 2026-11',
    '',
    '## Empty',
)), $r['files']['archive/2026-11.md']);
check('apply: new month file', md(array(
    '# Archive 2026-09',
    '',
    ARCHIVE_NO_SECTION,
    '',
    '- [x] Before any section',
)), $r['files']['archive/2026-09.md']);
check('apply: existing month file, end of section, new section at end', md(array(
    '# Archive 2026-10',
    '',
    '## Work',
    '',
    '- [x] Archived earlier',
    '- [x] Done',
    '  - [x] Child',
    '',
    '    More child after a blank',
    '- [X] Capital X',
    '',
    '## Garden',
    '',
    '- [x] Old garden item',
    '',
    '## Home',
    '',
    '- [x] Last in section',
    '  - [ ] Open child goes along',
)), $r['files']['archive/2026-10.md']);

// Empty headings
$r = archiveApply(md(array(
    '# TODO',
    '',
    '## Trip A',
    '',
    '',
    '## Trip B',
    '- [ ] Open',
    '',
    '## Notes only',
    'Some note',
    '',
    '## Sub only',
    '### Sub',
    '',
    '## Last',
    '',
)), array(), array('archive/2026-11.md' => md(array('# Archive 2026-11', '', '## Last', '', '- [x] Earlier'))), '2026-11');
check('empty: only empty "## " sections go', md(array(
    '# TODO',
    '',
    '## Trip B',
    '- [ ] Open',
    '',
    '## Notes only',
    'Some note',
    '',
    '## Sub only',
    '### Sub',
)), $r['todo']);
check('empty: headings', array('## Trip A', '## Last'), $r['headings']);
check('empty: heading added to this month, existing one left alone', array('archive/2026-11.md'), array_keys($r['files']));
check('empty: month file', md(array('# Archive 2026-11', '', '## Last', '', '- [x] Earlier', '', '## Trip A')), $r['files']['archive/2026-11.md']);
$r = archiveApply(md(array('# TODO', '', '## Last', '')), array(), array('archive/2026-11.md' => md(array('# Archive 2026-11', '', '## Last'))), '2026-11');
check('empty: heading already in month file -> file unchanged', array(), $r['files']);
check('empty: nothing to do', array('todo' => md(array('## A', '- [ ] x')), 'files' => array(), 'headings' => array()),
    archiveApply(md(array('## A', '- [ ] x')), array(), array(), '2026-11'));

// Empty section heading in an existing file
check('insert: into empty section', md(array('# A', '', '## Work', '', '- [x] x', '', '## Next')),
    archiveInsert(md(array('# A', '', '## Work', '', '## Next')), '## Work', array('- [x] x')));

if ($failures) {
    echo "$failures failure(s)\n";
    exit(1);
}
