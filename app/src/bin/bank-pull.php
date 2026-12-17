<?php

// The server side of bank/pull.sh, run inside the container (docker exec):
//   php bin/bank-pull.php list   the paid filed eFaktura folders (bankEfakturaPullList),
//                                one "<fingerprint>\t<path below invoices/>" per line
//   php bin/bank-pull.php done   reads such lines on stdin (the ones the laptop has a
//                                verified copy of) and deletes each folder that is still
//                                paid and unchanged (bankEfakturaPullDone); prints
//                                "deleted\t<path>" or "kept\t<path>\t<why>"; exit 1 if any kept
// Unpaid invoices (NOT-PAID - ...) and the inbox are never listed or deleted. Audited
// (action efaktura-pull, counts only).

error_reporting(-1);
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});

// bank.php throws HttpException (defined in index.php for the web).
class HttpException extends Exception {
}
require __DIR__ . '/../common/bank.php';

$cmd = $argv[1] ?? '';
$base = bankInvoicesBase();
if ($cmd === 'list') {
    foreach ($base === null ? array() : bankEfakturaPullList($base) as $p) {
        echo $p['fingerprint'], "\t", $p['rel'], "\n";
    }
    exit(0);
}
if ($cmd === 'done') {
    $pairs = array();
    foreach (explode("\n", (string)stream_get_contents(STDIN)) as $line) {
        if (trim($line) !== '') {
            $pairs[] = explode("\t", $line, 2) + array(1 => '');
        }
    }
    $result = $base === null || $pairs === array() ? array() : bankEfakturaPullDone($base, $pairs);
    $kept = 0;
    foreach ($result as $rel => $problem) {
        echo $problem === null ? "deleted\t$rel\n" : "kept\t$rel\t$problem\n";
        $kept += $problem === null ? 0 : 1;
    }
    bankAudit(array('action' => 'efaktura-pull', 'device' => 'pull.sh (cli)', 'outcome' => $kept === 0 ? 'ok' : 'partial',
        'details' => array('deleted' => count($result) - $kept, 'kept' => $kept)));
    exit($kept === 0 ? 0 : 1);
}
fwrite(STDERR, "Usage: php bin/bank-pull.php list|done\n");
exit(2);
