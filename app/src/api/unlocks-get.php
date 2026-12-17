<?php

// GET: state of every unlock (see common/unlocks.php).
checkAuthAndGetDevice();

$now = time();
jsonOut(array('unlocks' => unlockStates($now), 'now' => $now));
