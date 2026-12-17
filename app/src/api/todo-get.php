<?php

// GET: latest TODO.md from GitHub, plus the commit it was read at. The
// client sends that sha back as baseSha when saving. build lets a stale
// page (e.g. an installed app resumed from memory) notice and reload.
// GET ?sha=<commit>: TODO.md as it was at that commit (the client's base,
// to show what an unsynced edit changed).
checkAuthAndGetDevice();

$sha = $_GET['sha'] ?? null;
$result = withRepoLock(function () use ($sha) {
    repoSync();
    if (is_string($sha)) {
        return array('sha' => $sha, 'content' => todoAtCommit($sha));
    }
    return array('sha' => repoHeadSha(), 'content' => todoRead(), 'build' => pdBuild());
});
jsonOut($result);
