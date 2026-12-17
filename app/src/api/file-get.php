<?php

// GET ?path=<repo path>: latest content of a tracked .md file, plus the commit
// it was read at (send it back as baseSha when saving).
checkAuthAndGetDevice();

$file = $_GET['path'] ?? null;
jsonOut(withRepoLock(function () use ($file) {
    repoSync();
    requireMdFile($file);
    return array('path' => $file, 'sha' => repoHeadSha(), 'content' => file_get_contents(repoDir() . '/' . $file));
}));
