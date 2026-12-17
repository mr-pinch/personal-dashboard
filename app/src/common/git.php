<?php

// Git is the storage: TODO.md and the other .md files live in a clone of this
// repo (PD_REPO_DIR). The clone never holds local-only state — every read and
// write starts with fetch + reset --hard to the remote branch, and every write
// ends with a push. Editing them by hand and pushing from elsewhere is always
// safe.

require_once __DIR__ . '/merge.php';

const TODO_FILE = 'TODO.md';

function repoDir() {
    $dir = getenv('PD_REPO_DIR') ?: '/data/repo';
    if (!is_dir($dir . '/.git')) {
        throw new Exception('No git clone at [' . $dir . ']. Run setup-server.sh.');
    }
    return $dir;
}

function repoBranch() {
    return getenv('PD_BRANCH') ?: 'main';
}

/**
 * Run git in the repo. Returns [exitCode, stdout, stderr]; throws on a
 * non-zero exit unless $allowFail.
 */
function git(array $args, $allowFail = false) {
    $cmd = array_merge(array('git', '-C', repoDir()), $args);
    $proc = proc_open($cmd, array(1 => array('pipe', 'w'), 2 => array('pipe', 'w')), $pipes);
    if (!is_resource($proc)) {
        throw new Exception('Unable to start git.');
    }
    $stdout = stream_get_contents($pipes[1]);
    $stderr = stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    $code = proc_close($proc);
    if ($code != 0 && !$allowFail) {
        throw new Exception('git ' . implode(' ', $args) . ' failed [' . $code . ']: ' . $stderr);
    }
    return array($code, $stdout, $stderr);
}

// Serialize all repo access (php -S is single-worker today, but be safe).
function withRepoLock(callable $fn) {
    $lock = fopen('/data/repo.lock', 'c');
    flock($lock, LOCK_EX);
    try {
        return $fn();
    }
    finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function repoSync() {
    git(array('fetch', '--quiet', 'origin', repoBranch()));
    git(array('reset', '--quiet', '--hard', 'origin/' . repoBranch()));
}

function repoHeadSha() {
    return trim(git(array('rev-parse', 'HEAD'))[1]);
}

function todoRead() {
    return file_get_contents(repoDir() . '/' . TODO_FILE);
}

function todoAtCommit($sha) {
    return fileAtCommit(TODO_FILE, $sha);
}

function fileAtCommit($file, $sha) {
    if (!preg_match('/^[0-9a-f]{40}$/', $sha)) {
        throw new HttpException('Invalid baseSha.', 400);
    }
    list($code, $stdout) = git(array('show', $sha . ':' . $file), true);
    if ($code != 0) {
        throw new HttpException('Unknown baseSha [' . $sha . '] for ' . $file . '.', 409);
    }
    return $stdout;
}

// Paths of all tracked .md files. These are the only files the file API
// touches: an exact match here also rules out ../ and the like.
function mdFiles() {
    $out = git(array('ls-files', '-z', '--', '*.md'))[1];
    return array_values(array_filter(explode("\0", $out), fn($f) => $f !== ''));
}

function requireMdFile($file) {
    if (!is_string($file) || !in_array($file, mdFiles(), true)) {
        throw new HttpException('No such .md file.', 404);
    }
}

/**
 * Save a client's full edited copy of $file, edited from commit $baseSha: the
 * edit is 3-way merged onto the latest remote version, committed and pushed.
 * Replay-safe: a save whose changes are already in the remote file is a
 * no-op. HttpException 409 on conflict.
 */
function repoSaveFile($file, $baseSha, $content, $message) {
    return withRepoLock(function () use ($file, $baseSha, $content, $message) {
        // A push can lose a race against a push from elsewhere: re-sync, re-merge.
        for ($attempt = 1; $attempt <= 3; $attempt++) {
            repoSync();
            requireMdFile($file);
            $headSha = repoHeadSha();
            $current = file_get_contents(repoDir() . '/' . $file);

            if ($headSha === $baseSha) {
                $merged = $content;
            }
            else {
                $base = fileAtCommit($file, $baseSha);
                $merged = mergeText($content, $base, $current);
                if ($merged === null) {
                    throw new HttpException(
                        'Conflict: ' . $file . ' was changed elsewhere in the same place (or on a neighbouring line). Reload and redo the change.',
                        409,
                        fileConflictReport($file, $baseSha, $content, $base, $current, $headSha, $message)
                    );
                }
            }

            if ($merged === $current) {
                return array('sha' => $headSha, 'content' => $current, 'committed' => false);
            }

            file_put_contents(repoDir() . '/' . $file, $merged);
            git(array('add', '--', $file));
            git(array('commit', '--quiet', '-m', $message));
            list($code, , $stderr) = git(array('push', '--quiet', 'origin', 'HEAD:' . repoBranch()), true);
            if ($code == 0) {
                logPerm('FILE_SAVE', 'INFO', 'Pushed ' . $file . ': ' . strtok($message, "\n"));
                return array('sha' => repoHeadSha(), 'content' => $merged, 'committed' => true);
            }
            logPerm('FILE_SAVE', 'WARN', 'Push failed (attempt ' . $attempt . '): ' . $stderr);
        }
        throw new Exception('Push failed 3 times.');
    });
}

// A path a new .md file may get: relative, ends in .md, every segment starts
// with a letter or digit (so no "..", no dotfiles, nothing under .git) and
// holds only letters, digits, space, ".", "_" and "-".
function validNewMdPath($file) {
    if (!is_string($file) || strlen($file) > 200 || !str_ends_with($file, '.md')) {
        return false;
    }
    foreach (explode('/', $file) as $segment) {
        if (!preg_match('/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u', $segment) || str_ends_with($segment, ' ')) {
            return false;
        }
    }
    return true;
}

/**
 * Create $file (not tracked yet) with $content, commit and push. Replay-safe:
 * if it already exists with the same content, a no-op. HttpException 400 on a
 * bad path, 409 if something else is already at that path.
 */
function repoCreateFile($file, $content, $message) {
    if (!validNewMdPath($file)) {
        throw new HttpException('Invalid path: use letters, digits, space, ".", "_" or "-", folders separated by "/", ending in .md.', 400);
    }
    return withRepoLock(function () use ($file, $content, $message) {
        // A push can lose a race against a push from elsewhere: re-sync, retry.
        for ($attempt = 1; $attempt <= 3; $attempt++) {
            repoSync();
            $full = repoDir() . '/' . $file;
            if (in_array($file, mdFiles(), true)) {
                $current = file_get_contents($full);
                if ($current === $content) {
                    return array('path' => $file, 'sha' => repoHeadSha(), 'content' => $current, 'committed' => false);
                }
                throw new HttpException($file . ' already exists.', 409);
            }
            // Untracked leftovers, or a file where a folder should be.
            for ($p = $file; $p !== '.' && $p !== ''; $p = dirname($p)) {
                $at = repoDir() . '/' . $p;
                if ($p === $file ? file_exists($at) : (file_exists($at) && !is_dir($at))) {
                    throw new HttpException('Something is already at ' . $p . '.', 409);
                }
            }

            if (!is_dir(dirname($full))) {
                mkdir(dirname($full), 0777, true);
            }
            file_put_contents($full, $content);
            git(array('add', '--', $file));
            git(array('commit', '--quiet', '-m', $message));
            list($code, , $stderr) = git(array('push', '--quiet', 'origin', 'HEAD:' . repoBranch()), true);
            if ($code == 0) {
                logPerm('FILE_SAVE', 'INFO', 'Created ' . $file . ': ' . strtok($message, "\n"));
                return array('path' => $file, 'sha' => repoHeadSha(), 'content' => $content, 'committed' => true);
            }
            logPerm('FILE_SAVE', 'WARN', 'Push failed (attempt ' . $attempt . '): ' . $stderr);
        }
        throw new Exception('Push failed 3 times.');
    });
}

/**
 * Delete tracked $file, read at commit $baseSha, commit and push. Refuses
 * (409) if the file changed since $baseSha, so a delete never drops edits
 * the caller has not seen. TODO.md cannot be deleted (400). Replay-safe:
 * a file that existed at $baseSha and is gone now is a no-op.
 */
function repoDeleteFile($file, $baseSha, $message) {
    if ($file === TODO_FILE) {
        throw new HttpException(TODO_FILE . ' cannot be deleted.', 400);
    }
    return withRepoLock(function () use ($file, $baseSha, $message) {
        // A push can lose a race against a push from elsewhere: re-sync, retry.
        for ($attempt = 1; $attempt <= 3; $attempt++) {
            repoSync();
            if (!is_string($file) || !in_array($file, mdFiles(), true)) {
                if (is_string($file) && validNewMdPath($file)) {
                    fileAtCommit($file, $baseSha); // 400/409 if it was never there
                    return array('path' => $file, 'sha' => repoHeadSha(), 'committed' => false);
                }
                throw new HttpException('No such .md file.', 404);
            }
            $current = file_get_contents(repoDir() . '/' . $file);
            if (fileAtCommit($file, $baseSha) !== $current) {
                throw new HttpException(
                    $file . ' was changed since ' . substr($baseSha, 0, 7) . '. Read it again (file_get) and check before deleting.',
                    409,
                    array('commitsSinceBase' => fileCommitsSince($file, $baseSha))
                );
            }

            git(array('rm', '--quiet', '--', $file));
            git(array('commit', '--quiet', '-m', $message));
            list($code, , $stderr) = git(array('push', '--quiet', 'origin', 'HEAD:' . repoBranch()), true);
            if ($code == 0) {
                logPerm('FILE_SAVE', 'INFO', 'Deleted ' . $file . ': ' . strtok($message, "\n"));
                return array('path' => $file, 'sha' => repoHeadSha(), 'committed' => true);
            }
            logPerm('FILE_SAVE', 'WARN', 'Push failed (attempt ' . $attempt . '): ' . $stderr);
        }
        throw new Exception('Push failed 3 times.');
    });
}

// What a 409 needs for debugging: the clashing hunks, what landed on GitHub
// since the client's base, and (on disk, /data/conflicts/) all three full
// versions, so the merge can be replayed with git merge-file.
function fileConflictReport($file, $baseSha, $ours, $base, $current, $headSha, $message) {
    $marked = mergeTextMarked($ours, $base, $current, array(
        'this device',
        'base ' . substr($baseSha, 0, 7),
        'GitHub ' . substr($headSha, 0, 7),
    ));
    $report = array(
        'file' => $file,
        'baseSha' => $baseSha,
        'headSha' => $headSha,
        'message' => $message,
        'commitsSinceBase' => fileCommitsSince($file, $baseSha),
        'hunks' => mergeConflictHunks($marked),
    );

    $dir = '/data/conflicts';
    if (!is_dir($dir)) {
        mkdir($dir, 0700, true);
    }
    $saved = $dir . '/' . date('Ymd-His') . '-' . bin2hex(random_bytes(3)) . '.json';
    file_put_contents($saved, json_encode($report + array(
        'at' => date('c'),
        'ours' => $ours,
        'base' => $base,
        'theirs' => $current,
        'marked' => $marked,
    ), JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    $report['savedAs'] = $saved;

    logPerm('FILE_SAVE', 'WARN', 'Conflict in ' . $file . ', saved ' . $saved . ': base ' . $baseSha . ', head ' . $headSha
        . ', ' . count($report['hunks']) . ' hunk(s), message: ' . strtok($message, "\n"));
    return $report;
}

// The commit message for a save: the client's, or $default if empty.
function saveMessage($message, $default, $device) {
    return (trim($message) !== '' ? trim($message) : $default)
        . "\n\nFrom personal-dashboard app, device: " . ($device->deviceName ?: $device->deviceId);
}

/**
 * 3-way merge of a client's edit (base -> ours) onto the current file
 * (theirs). Returns the merged text, or null on conflict. Identical changes
 * on both sides merge cleanly, which makes replaying a save harmless. When
 * merge-file conflicts (it does on neighbouring lines too), mergeLines()
 * gets a second, line-by-line try.
 */
function mergeText($ours, $base, $theirs) {
    list($code, $stdout) = mergeFile($ours, $base, $theirs, array());
    return $code == 0 ? $stdout : mergeLines($ours, $base, $theirs);
}

/**
 * Same merge, but for showing a conflict: diff3-style markers (the base
 * version too), labelled with $labels [ours, base, theirs]. Returns the
 * marked-up text.
 */
function mergeTextMarked($ours, $base, $theirs, array $labels) {
    $args = array('--diff3');
    foreach ($labels as $label) {
        $args[] = '-L';
        $args[] = $label;
    }
    return mergeFile($ours, $base, $theirs, $args)[1];
}

// git merge-file -p with extra $args. Returns [conflictCount, output].
function mergeFile($ours, $base, $theirs, array $args) {
    $tmp = sys_get_temp_dir() . '/pd-merge-' . bin2hex(random_bytes(6));
    mkdir($tmp);
    try {
        file_put_contents($tmp . '/ours', $ours);
        file_put_contents($tmp . '/base', $base);
        file_put_contents($tmp . '/theirs', $theirs);
        $cmd = array_merge(array('merge-file', '-p'), $args, array($tmp . '/ours', $tmp . '/base', $tmp . '/theirs'));
        list($code, $stdout) = git($cmd, true);
        if ($code < 0 || $code > 127) {
            throw new Exception('git merge-file failed [' . $code . '].');
        }
        return array($code, $stdout);
    }
    finally {
        foreach (array('ours', 'base', 'theirs') as $f) {
            if (file_exists($tmp . '/' . $f)) {
                unlink($tmp . '/' . $f);
            }
        }
        rmdir($tmp);
    }
}

/**
 * The conflict hunks of mergeTextMarked() output, each with up to $context
 * lines around it and the (1-based) line it starts on in that output.
 */
function mergeConflictHunks($marked, $context = 3) {
    $lines = explode("\n", $marked);
    $hunks = array();
    $start = null;
    foreach ($lines as $i => $line) {
        if ($start === null && str_starts_with($line, '<<<<<<< ')) {
            $start = $i;
        }
        elseif ($start !== null && str_starts_with($line, '>>>>>>> ')) {
            $from = max(0, $start - $context);
            $to = min(count($lines) - 1, $i + $context);
            $hunks[] = array('line' => $start + 1, 'text' => implode("\n", array_slice($lines, $from, $to - $from + 1)));
            $start = null;
        }
    }
    return $hunks;
}

// Commits touching $file after $baseSha up to HEAD, newest first.
function fileCommitsSince($file, $baseSha, $max = 20) {
    $out = git(array('log', '--max-count=' . $max, '--format=%h %cI %an: %s', $baseSha . '..HEAD', '--', $file))[1];
    return array_values(array_filter(explode("\n", $out), fn($l) => $l !== ''));
}
