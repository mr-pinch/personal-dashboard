<?php

// GET: paths of all tracked .md files.
checkAuthAndGetDevice();

jsonOut(withRepoLock(function () {
    repoSync();
    return array('sha' => repoHeadSha(), 'files' => mdFiles());
}));
