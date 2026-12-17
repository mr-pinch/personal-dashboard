<?php

// Archiving finished TODO items (rules: ../archive/README.md in the repo).
// Finished top-level items ("- [x]" done or "- [-]" dropped, at no indent), with their subtree, move
// from TODO.md to archive/YYYY-MM.md, YYYY-MM = the month the item was
// checked off (newest commit that added that exact line; this month if none).
// In the month file they go at the end of the same "## Section" they had in
// TODO.md (created at the end of the file if missing). Lines are copied as is.
// Then "## " headings left with nothing under them are archived too: removed
// from TODO.md, and added to this month's file unless items of theirs just
// went to a month file (the heading is there already).
//
// archivePlan() and archiveApply() are pure (tests/archive-test.php); the
// git part is repoArchiveTodo().

const ARCHIVE_DIR = 'archive';
const ARCHIVE_NO_SECTION = '## Other';

/**
 * The finished top-level items in $todo, in file order. Each:
 * {section: "## Heading" (ARCHIVE_NO_SECTION above the first one),
 *  start, end (line indexes, end exclusive), lines}.
 * The subtree is the following lines indented deeper; blank lines count only
 * when more of the subtree follows them.
 */
function archivePlan(string $todo): array {
    $lines = explode("\n", $todo);
    $items = array();
    $section = ARCHIVE_NO_SECTION;
    $count = count($lines);
    for ($i = 0; $i < $count; $i++) {
        $line = $lines[$i];
        if (preg_match('/^#{1,6}\s/', $line)) {
            // Sections are "## " headings; "# Title" and "### Sub" are not.
            if (preg_match('/^##\s/', $line)) {
                $section = rtrim($line);
            }
            continue;
        }
        if (!preg_match('/^[-*] \[[xX-]\]/', $line)) {
            continue;
        }
        $end = $i + 1;
        for ($j = $i + 1; $j < $count && !preg_match('/^#{1,6}\s/', $lines[$j]); $j++) {
            if (trim($lines[$j]) === '') {
                continue;
            }
            if (!preg_match('/^\s/', $lines[$j])) {
                break;
            }
            $end = $j + 1;
        }
        $items[] = array('section' => $section, 'start' => $i, 'end' => $end, 'lines' => array_slice($lines, $i, $end - $i));
        $i = $end - 1;
    }
    return $items;
}

/**
 * Applies $items (from archivePlan, each with a 'month' added) to $todo, then
 * archives the "## " headings left empty (see archiveEmptySections). A
 * heading whose items went along in this run is already in their month file;
 * any other goes to the month file of $month (this month).
 * $existing: archive path => current content, for month files that exist.
 * Returns {todo: new TODO.md, files: path => new content, headings: the
 * archived "## " headings, in file order}.
 */
function archiveApply(string $todo, array $items, array $existing, string $month): array {
    $lines = explode("\n", $todo);
    foreach (array_reverse($items) as $item) {
        array_splice($lines, $item['start'], $item['end'] - $item['start']);
    }

    $files = array();
    $add = function (string $month, string $section, array $itemLines) use (&$files, $existing) {
        $path = archivePath($month);
        if (!isset($files[$path])) {
            $files[$path] = $existing[$path] ?? ('# Archive ' . $month . "\n");
        }
        $files[$path] = archiveInsert($files[$path], $section, $itemLines);
    };
    foreach ($items as $item) {
        $add($item['month'], $item['section'], $item['lines']);
    }

    $withItems = array_map(fn($item) => $item['section'], $items);
    $headings = array();
    $empty = archiveEmptySections($lines);
    // The last section removed: what was above it becomes the end of the file.
    $atEnd = $empty && end($empty)[1] === count($lines);
    foreach (array_reverse($empty) as list($start, $end)) {
        $section = rtrim($lines[$start]);
        array_unshift($headings, $section);
        if (!in_array($section, $withItems, true)) {
            $add($month, $section, array());
        }
        array_splice($lines, $start, $end - $start);
    }
    // A heading already in its month file leaves that file unchanged.
    $files = array_filter($files, fn($content, $path) => ($existing[$path] ?? null) !== $content, ARRAY_FILTER_USE_BOTH);
    $text = implode("\n", $lines);
    if ($atEnd) {
        $text = rtrim($text, "\n") . (substr($todo, -1) === "\n" ? "\n" : '');
    }
    return array('todo' => $text, 'files' => $files, 'headings' => $headings);
}

/**
 * The "## " sections in $lines with nothing in them: only blank lines up to
 * the next "# "/"## " heading or the end. A "### " sub-heading counts as
 * content. Each: [start, end), the heading and the blank lines after it.
 */
function archiveEmptySections(array $lines): array {
    $out = array();
    $count = count($lines);
    for ($h = 0; $h < $count; $h++) {
        if (!preg_match('/^##\s/', $lines[$h])) {
            continue;
        }
        $j = $h + 1;
        while ($j < $count && trim($lines[$j]) === '') {
            $j++;
        }
        if ($j === $count || preg_match('/^#{1,2}\s/', $lines[$j])) {
            $out[] = array($h, $j);
        }
    }
    return $out;
}

function archivePath(string $month): string {
    return ARCHIVE_DIR . '/' . $month . '.md';
}

// $content with $items added at the end of $section (made if missing).
function archiveInsert(string $content, string $section, array $items): string {
    $lines = explode("\n", rtrim($content, "\n"));
    $h = null;
    foreach ($lines as $i => $line) {
        if (rtrim($line) === $section) {
            $h = $i;
            break;
        }
    }
    if ($h === null) {
        array_push($lines, '', $section);
        if ($items) {
            array_push($lines, '', ...$items);
        }
        return implode("\n", $lines) . "\n";
    }
    if (!$items) {
        return $content;
    }
    // After the last non-blank line of the section.
    $at = $h + 1;
    for ($i = $h + 1; $i < count($lines) && !preg_match('/^#{1,6}\s/', $lines[$i]); $i++) {
        if (trim($lines[$i]) !== '') {
            $at = $i + 1;
        }
    }
    if ($at === $h + 1) {
        array_splice($lines, $at, 0, array_merge(array(''), $items));
    } else {
        array_splice($lines, $at, 0, $items);
    }
    return implode("\n", $lines) . "\n";
}

// YYYY-MM of the newest commit that added a copy of exactly $line to TODO.md
// (in the committer's own time zone), or this month if none did. Newest, not
// oldest: the same text may have been checked off (and archived) before.
// -S also hits removals and longer lines containing $line, so each hit is
// checked by counting exact lines before and after.
function archiveCheckedMonth(string $line): string {
    $out = git(array('log', '--format=%H %cI', '-S' . $line, '--', TODO_FILE))[1];
    foreach (array_filter(explode("\n", $out), fn($l) => $l !== '') as $hit) {
        list($sha, $date) = explode(' ', $hit, 2);
        if (archiveLineCount($sha, $line) > archiveLineCount($sha . '^', $line)) {
            return substr($date, 0, 7);
        }
    }
    return date('Y-m');
}

// How many lines of TODO.md at $rev are exactly $line (0 if it has no TODO.md).
function archiveLineCount(string $rev, string $line): int {
    list($code, $stdout) = git(array('show', $rev . ':' . TODO_FILE), true);
    if ($code != 0) {
        return 0;
    }
    return count(array_keys(explode("\n", $stdout), $line, true));
}

/**
 * Preview ($apply false) or do the archiving on the latest TODO.md. Applying
 * archives what is finished at that moment (one commit for TODO.md and the
 * month files, pushed), plus the "## " headings left empty. Nothing
 * finished and no empty heading: a no-op (committed false).
 * Returns {sha, items: [{month, section, path, lines}], headings: ["## ..."],
 * committed}.
 */
function repoArchiveTodo(bool $apply, $device) {
    return withRepoLock(function () use ($apply, $device) {
        // A push can lose a race against a push from elsewhere: re-sync, redo.
        for ($attempt = 1; $attempt <= 3; $attempt++) {
            repoSync();
            $todo = todoRead();
            $items = archivePlan($todo);
            foreach ($items as &$item) {
                $item['month'] = archiveCheckedMonth($item['lines'][0]);
            }
            unset($item);
            $summary = array_map(fn($item) => array(
                'month' => $item['month'],
                'section' => $item['section'],
                'path' => archivePath($item['month']),
                'lines' => $item['lines'],
            ), $items);

            $month = date('Y-m');
            $existing = array();
            foreach (array_unique(array_merge(array($month), array_map(fn($item) => $item['month'], $items))) as $m) {
                $path = archivePath($m);
                if (in_array($path, mdFiles(), true)) {
                    $existing[$path] = file_get_contents(repoDir() . '/' . $path);
                }
            }
            $result = archiveApply($todo, $items, $existing, $month);

            if (!$apply || (!$items && !$result['headings'])) {
                return array('sha' => repoHeadSha(), 'items' => $summary, 'headings' => $result['headings'], 'committed' => false);
            }

            file_put_contents(repoDir() . '/' . TODO_FILE, $result['todo']);
            $paths = array(TODO_FILE);
            foreach ($result['files'] as $path => $content) {
                $full = repoDir() . '/' . $path;
                if (!is_dir(dirname($full))) {
                    mkdir(dirname($full), 0777, true);
                }
                file_put_contents($full, $content);
                $paths[] = $path;
            }
            git(array_merge(array('add', '--'), $paths));
            git(array('commit', '--quiet', '-m', saveMessage(archiveMessage($items, $result['headings'], array_keys($result['files'])), '', $device)));
            list($code, , $stderr) = git(array('push', '--quiet', 'origin', 'HEAD:' . repoBranch()), true);
            if ($code == 0) {
                logPerm('FILE_SAVE', 'INFO', archiveMessage($items, $result['headings'], array_keys($result['files'])));
                return array('sha' => repoHeadSha(), 'items' => $summary, 'headings' => $result['headings'], 'committed' => true);
            }
            logPerm('FILE_SAVE', 'WARN', 'Push failed (attempt ' . $attempt . '): ' . $stderr);
        }
        throw new Exception('Push failed 3 times.');
    });
}

// Commit message for an archive of $items and empty $headings into $paths.
function archiveMessage(array $items, array $headings, array $paths): string {
    $what = array();
    if ($items) {
        $what[] = count($items) . ' finished TODO item(s)';
    }
    if ($headings) {
        $what[] = count($headings) . ' empty heading(s)';
    }
    return 'Archive ' . implode(' and ', $what) . ($paths ? ' to ' . implode(', ', $paths) : '');
}
