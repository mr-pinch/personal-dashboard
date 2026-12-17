<?php

// Long-running checker: checks every service every 5 minutes. Run as its own
// container (see docker-compose.yml). "Check now" in the API shares the lock.

error_reporting(-1);
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});

require __DIR__ . '/../common/status/state.php';

const CHECKER_INTERVAL_SECONDS = 300;

while (true) {
    $start = microtime(true);
    try {
        statusCheckNow(null);
        $result = 'ok';
    } catch (Throwable $e) {
        $result = 'ERROR ' . get_class($e) . ': ' . $e->getMessage() . ' at ' . $e->getFile() . ':' . $e->getLine();
    }
    $elapsed = microtime(true) - $start;
    echo date('c') . ' checked all services in ' . round($elapsed, 1) . 's: ' . $result . "\n";
    sleep((int)max(10, ceil(CHECKER_INTERVAL_SECONDS - $elapsed)));
}
