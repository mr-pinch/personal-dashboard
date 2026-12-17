<?php

// Bank API support: the banking guard, the worker client, the audit log and the
// saved connection state. Needs HttpException (index.php) and unlocks.php.
// Typed input (the value of POST /api/bank/job/<id>/input) never goes through
// anything in here that logs, audits or throws with it.

function bankDataDir(): string {
    $dir = getenv('PD_BANK_DATA_DIR');
    return is_string($dir) && $dir !== '' ? $dir : '/data/bank';
}

function bankMkdir(string $dir): void {
    if (is_dir($dir)) {
        return;
    }
    try {
        mkdir($dir, 0770, true);
    } catch (Throwable $e) {
        // Another request may have created it at the same moment.
        if (!is_dir($dir)) {
            throw $e;
        }
    }
}

/**
 * The banking access rule, the one place it is decided. Allowed: an approved device
 * that either has the banking flag and is not OAuth, or is an OAuth device (the
 * claude.ai connector) on a route whose tool is tagged 'bank-mcp' while bank-mcp is
 * unlocked (checked again here, after unlockGuard(); nothing is cached). So OAuth
 * devices never reach a route without that tag (typed input, screenshot).
 * A refusal is audited ($action, outcome 'denied', device name + 8-char id prefix);
 * a 401 is not. Calls from an OAuth device or through /mcp are audited with via 'mcp'.
 */
function requireBankingDevice(string $action = 'banking'): object {
    $device = checkAuthAndGetDevice();
    $call = $GLOBALS['pdApiCall'] ?? null;
    $oauth = isOAuthDevice($device);
    if ($oauth || ($call['viaMcp'] ?? false) === true) {
        $GLOBALS['pdBankVia'] = 'mcp';
    }
    $refusal = null;
    if ($oauth) {
        if (($call['route']['tool']['unlock'] ?? null) !== 'bank-mcp') {
            $refusal = 'Banking is only available in the Personal Dashboard app.';
        } elseif (!unlockState('bank-mcp', time())['unlocked']) {
            $refusal = 'Bank over MCP is locked. Unlock it in the Personal Dashboard app.';
        }
    } elseif (!deviceHas($device, 'banking')) {
        $refusal = devicePermissionRefusal($device, 'banking');
    }
    if ($refusal !== null) {
        bankAudit(array('action' => $action, 'device' => bankDeviceLabel($device), 'outcome' => 'denied', 'details' => array('message' => $refusal)));
        throw new HttpException($refusal, 403);
    }
    return $device;
}

/** Audit a request that ends in an error, then throw it. $details never holds typed input or request values. */
function bankRefuse(object $device, string $action, string $outcome, array $details, string $message, int $code, ?string $connection = null): never {
    bankAudit(array('connection' => $connection, 'action' => $action, 'device' => bankDeviceLabel($device), 'outcome' => $outcome, 'details' => $details));
    throw new HttpException($message, $code);
}

/** "<device name> (<first 8 of the id>)" for the audit log. */
function bankDeviceLabel(object $device): string {
    return unlockDeviceLabel($device);
}

function bankWorkerUrl(): string {
    $url = getenv('PD_BANK_WORKER_URL');
    return rtrim(is_string($url) && $url !== '' ? $url : 'http://bank-worker-ctl:8080', '/');
}

function bankWorkerSecret(): ?string {
    $file = getenv('PD_BANK_WORKER_SECRET_FILE');
    $file = is_string($file) && $file !== '' ? $file : '/secrets/bank-worker-secret';
    if (!is_file($file) || !is_readable($file)) {
        $secret = '';
    } else {
        $secret = trim((string)file_get_contents($file));
    }
    if ($secret === '') {
        if (function_exists('logPerm')) {
            logPerm('BANK', 'ERROR', 'Bank worker secret missing.');
        }
        return null;
    }
    return $secret;
}

/**
 * Call the worker. Returns ['code' => ?int, 'json' => mixed, 'body' => string].
 * code null = unreachable (or no secret): never throws on network errors.
 * The request body is only sent, never kept in a message.
 */
function bankWorker(string $method, string $path, ?array $body = null, int $timeout = 20): array {
    $none = array('code' => null, 'json' => null, 'body' => '');
    try {
        $secret = bankWorkerSecret();
        if ($secret === null) {
            return $none;
        }
        $headers = "Authorization: Bearer $secret\r\n";
        $http = array('method' => $method, 'ignore_errors' => true, 'follow_location' => 0, 'timeout' => $timeout);
        if ($body !== null) {
            $headers .= "Content-Type: application/json\r\n";
            $http['content'] = json_encode($body === array() ? new stdClass() : $body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        }
        $http['header'] = $headers;
        $context = stream_context_create(array('http' => $http));
        set_error_handler(function () {
            return true;
        });
        // Connect and read both wait at most $timeout seconds (the context timeout; the ini value is the fallback).
        $oldTimeout = ini_set('default_socket_timeout', (string)$timeout);
        try {
            $response = file_get_contents(bankWorkerUrl() . $path, false, $context);
            $responseHeaders = http_get_last_response_headers();
        } finally {
            ini_set('default_socket_timeout', $oldTimeout === false ? '60' : $oldTimeout);
            restore_error_handler();
        }
        if ($response === false || !is_array($responseHeaders)) {
            return $none;
        }
        $code = null;
        foreach ($responseHeaders as $line) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $m)) {
                $code = (int)$m[1];
            }
        }
        if ($code === null) {
            return $none;
        }
        return array('code' => $code, 'json' => json_decode($response, true), 'body' => $response);
    } catch (Throwable $e) {
        return $none;
    }
}

/** Throws the HttpException for a worker answer that is not what the endpoint wanted. */
function bankWorkerFail(array $res): never {
    $code = $res['code'];
    if ($code === null) {
        throw new HttpException('Bank worker unreachable.', 503);
    }
    $message = is_array($res['json']) && is_string($res['json']['error'] ?? null) ? $res['json']['error'] : null;
    if (in_array($code, array(400, 404, 409, 413), true) && $message !== null) {
        throw new HttpException($message, $code);
    }
    throw new HttpException('Bank worker error.', 502);
}

function bankAuditDir(): string {
    return bankDataDir() . '/audit';
}

/**
 * Append one line to audit/app-YYYY-MM.jsonl: {time, source:'app', connection?, action,
 * jobId?, device?, outcome, via?, details}. via 'mcp' (from $entry, or set by
 * requireBankingDevice() for this request) marks a call by an MCP client.
 */
function bankAudit(array $entry): void {
    $micro = microtime(true);
    $time = gmdate('Y-m-d\TH:i:s', (int)$micro) . sprintf('.%03dZ', (int)(($micro - floor($micro)) * 1000));
    $line = array('time' => $time, 'source' => 'app');
    $entry['via'] = $entry['via'] ?? $GLOBALS['pdBankVia'] ?? null;
    foreach (array('connection', 'action', 'jobId', 'device', 'outcome', 'via') as $key) {
        if (isset($entry[$key])) {
            $line[$key] = $entry[$key];
        }
    }
    $line['details'] = $entry['details'] ?? new stdClass();
    bankMkdir(bankAuditDir());
    file_put_contents(
        bankAuditDir() . '/app-' . gmdate('Y-m', (int)$micro) . '.jsonl',
        json_encode($line, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n",
        FILE_APPEND | LOCK_EX
    );
}

/** The newest $limit matching entries of one audit file, newest first, read backwards in chunks. */
function bankAuditFileTail(string $file, int $limit, ?string $connection): array {
    $handle = fopen($file, 'rb');
    if ($handle === false) {
        return array();
    }
    try {
        fseek($handle, 0, SEEK_END);
        $pos = ftell($handle);
        $carry = '';
        $out = array();
        while ($pos > 0 && count($out) < $limit) {
            $size = min(65536, $pos);
            $pos -= $size;
            fseek($handle, $pos);
            $lines = explode("\n", fread($handle, $size) . $carry);
            // The first piece may be the end of a line that starts in an earlier chunk.
            $carry = $pos > 0 ? array_shift($lines) : '';
            for ($i = count($lines) - 1; $i >= 0 && count($out) < $limit; $i--) {
                $entry = $lines[$i] === '' ? null : json_decode($lines[$i], true);
                if (!is_array($entry) || !is_string($entry['time'] ?? null)) {
                    continue;
                }
                if ($connection !== null && ($entry['connection'] ?? null) !== $connection) {
                    continue;
                }
                $out[] = $entry;
            }
        }
        return $out;
    } finally {
        fclose($handle);
    }
}

/** Newest first, from the app and worker files of this and last month (at most $limit per file are read). */
function bankAuditRead(int $limit, ?string $connection): array {
    $limit = max(1, $limit);
    $now = time();
    $months = array(gmdate('Y-m', $now), gmdate('Y-m', strtotime('first day of last month', $now)));
    $entries = array();
    foreach ($months as $month) {
        foreach (array('app', 'worker') as $source) {
            $file = bankAuditDir() . "/$source-$month.jsonl";
            if (is_file($file)) {
                array_push($entries, ...bankAuditFileTail($file, $limit, $connection));
            }
        }
    }
    usort($entries, fn($a, $b) => strcmp($b['time'], $a['time']));
    return array_slice($entries, 0, $limit);
}

function bankStateFile(): string {
    return bankDataDir() . '/state/connections.json';
}

function bankStateSave(array $connections): void {
    bankMkdir(dirname(bankStateFile()));
    $tmp = bankStateFile() . '.' . getmypid() . '.tmp';
    file_put_contents($tmp, json_encode(array('savedAt' => gmdate('Y-m-d\TH:i:s\Z'), 'connections' => $connections), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    rename($tmp, bankStateFile());
}

/** {savedAt, connections} or null. */
function bankStateLoad(): ?array {
    if (!is_file(bankStateFile())) {
        return null;
    }
    $data = json_decode((string)file_get_contents(bankStateFile()), true);
    return is_array($data) && is_array($data['connections'] ?? null) ? $data : null;
}

function bankRequireMethod(string $method): void {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== $method) {
        throw new HttpException('Method not allowed.', 405);
    }
}

function bankValidSegment(string $value): bool {
    return preg_match('/^[A-Za-z0-9._-]+$/', $value) === 1 && $value[0] !== '.';
}

/**
 * Mirror a bank-mcp unlock event (from unlockLog) to the bank audit log. mcp-call and
 * mcp-refused are MCP client calls (via 'mcp'); their transport (/mcp or /api) is in
 * details.transport.
 */
function bankAuditUnlockEvent(array $entry): void {
    $details = $entry;
    unset($details['event'], $details['unlock'], $details['by'], $details['device'], $details['via']);
    if (isset($entry['via'])) {
        $details['transport'] = $entry['via'];
    }
    $event = (string)($entry['event'] ?? '');
    bankAudit(array(
        'action' => 'unlock',
        'device' => isset($entry['device']) ? (string)$entry['device'] : (isset($entry['by']) ? (string)$entry['by'] : null),
        'outcome' => $event,
        'via' => in_array($event, array('mcp-call', 'mcp-refused'), true) ? 'mcp' : null,
        'details' => $details === array() ? new stdClass() : $details,
    ));
}

// --- saved transactions (files written by the worker, one per fetch) ----------
// transactions/<connection>/<account>/<from>_<to>.json = {connection, account, from,
// to, fetchedAt, transactions}. Only real files and directories below
// <data>/transactions are read: symlinks are skipped.

const BANK_HISTORY_FROM = '2000-01-01'; // same as the worker's HISTORY_FROM (sync.ts)
const BANK_SETTLE_DAYS = 30;            // same as SETTLE_DAYS: refetched by every sync

function bankTransactionsBase(): ?string {
    $base = realpath(bankDataDir() . '/transactions');
    return $base === false ? null : $base;
}

/** The account directories of a connection that hold fetch files (names, sorted). */
function bankFetchAccounts(string $connection): array {
    $base = bankTransactionsBase();
    if ($base === null || !bankValidSegment($connection)) {
        return array();
    }
    $dir = $base . '/' . $connection;
    if (is_link($dir) || !is_dir($dir)) {
        return array();
    }
    $out = array();
    foreach (scandir($dir) ?: array() as $name) {
        $path = $dir . '/' . $name;
        if (!bankValidSegment($name) || is_link($path) || !is_dir($path)) {
            continue;
        }
        $out[] = $name;
    }
    sort($out);
    return $out;
}

/**
 * The fetch files of one account, newest fetch first (fetchedAt, else the file's
 * mtime): [{name, from, to, fetchedAt, time, rows, account}]. from/to come from
 * the file, else its name. Unreadable files are skipped.
 */
function bankTransactionFiles(string $connection, string $account): array {
    // Every directory of the same account (1234.56.78901 and 12345678901: one account).
    $key = bankAccountKey($account);
    $found = array();
    foreach (bankFetchAccounts($connection) as $dirName) {
        if ($dirName === $account || bankAccountKey($dirName) === $key) {
            $found = array_merge($found, bankTransactionFilesIn($connection, $dirName));
        }
    }
    usort($found, fn($a, $b) => $b['time'] <=> $a['time'] ?: strcmp($b['name'], $a['name']));
    return $found;
}

/** The fetch files of one account directory (bankTransactionFiles() for one spelling). */
function bankTransactionFilesIn(string $connection, string $account): array {
    $base = bankTransactionsBase();
    if ($base === null || !bankValidSegment($connection) || !bankValidSegment($account)) {
        return array();
    }
    $dir = realpath($base . '/' . $connection . '/' . $account);
    if ($dir === false || !str_starts_with($dir . '/', $base . '/') || !is_dir($dir)
        || is_link($base . '/' . $connection) || is_link($base . '/' . $connection . '/' . $account)) {
        return array();
    }
    $found = array();
    foreach (glob($dir . '/*.json') ?: array() as $file) {
        try {
            if (is_link($file)) {
                continue;
            }
            $real = realpath($file);
            if ($real === false || !str_starts_with($real, $base . '/') || !is_file($real)) {
                continue;
            }
            $mtime = filemtime($real);
            $data = json_decode((string)file_get_contents($real), true);
        } catch (Throwable $e) {
            continue; // vanished or unreadable: skip it
        }
        $name = basename($real);
        $period = preg_match('/^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/', $name, $m) === 1 ? array($m[1], $m[2]) : array(null, null);
        $data = is_array($data) ? $data : array();
        $fetchedAt = is_string($data['fetchedAt'] ?? null) ? $data['fetchedAt'] : gmdate('Y-m-d\TH:i:s\Z', $mtime);
        $time = strtotime($fetchedAt);
        $found[] = array(
            'name' => $name,
            'from' => is_string($data['from'] ?? null) ? $data['from'] : $period[0],
            'to' => is_string($data['to'] ?? null) ? $data['to'] : $period[1],
            'fetchedAt' => $fetchedAt,
            'time' => $time === false ? $mtime : $time,
            'rows' => is_array($data['transactions'] ?? null) ? $data['transactions'] : array(),
            'account' => is_string($data['account'] ?? null) ? $data['account'] : $account,
        );
    }
    usort($found, fn($a, $b) => $b['time'] <=> $a['time'] ?: strcmp($b['name'], $a['name']));
    return $found;
}

/**
 * The saved transactions of one account from its files (bankTransactionFiles(),
 * newest first). Superseding: a row from an older file is dropped when a newer
 * file covers its date (the newer fetch of that day is the truth: reservations
 * settle or vanish). A file covers [max(from, its earliest row date), to] only,
 * and a file without rows covers nothing: a short or capped newer fetch (the
 * bank keeps N years, paging stopped early) never hides older real rows. The
 * rest is deduped on (account, id), the newest copy kept; a row without an id
 * on the row minus sourceFile.
 */
function bankMergedTransactions(array $files): array {
    $transactions = array();
    $seen = array();
    $newer = array(); // merged coverage of the files already read (all newer)
    foreach ($files as $f) {
        foreach ($f['rows'] as $t) {
            if (!is_array($t)) {
                continue;
            }
            $date = is_string($t['date'] ?? null) ? substr($t['date'], 0, 10) : '';
            if (preg_match('/^\d{4}-\d{2}-\d{2}$/', $date) === 1) {
                foreach ($newer as $p) {
                    if ($p['from'] <= $date && $date <= $p['to']) {
                        continue 2;
                    }
                }
            }
            $id = $t['id'] ?? null;
            if (is_string($id) || is_int($id)) {
                $key = 'id ' . json_encode(array((string)($t['account'] ?? $f['account']), (string)$id));
            } else {
                $rest = $t;
                unset($rest['sourceFile']);
                $key = 'row ' . json_encode($rest);
            }
            if (!isset($seen[$key])) {
                $seen[$key] = true;
                $transactions[] = $t;
            }
        }
        $earliest = null;
        foreach ($f['rows'] as $t) {
            $d = is_array($t) && is_string($t['date'] ?? null) ? substr($t['date'], 0, 10) : '';
            if (bankValidDay($d) && ($earliest === null || $d < $earliest)) {
                $earliest = $d;
            }
        }
        if ($earliest !== null && bankValidDay($f['from']) && bankValidDay($f['to'])) {
            $newer = bankMergePeriods(array_merge($newer, array(array('from' => max($f['from'], $earliest), 'to' => $f['to']))));
        }
    }
    return $transactions;
}

function bankAddDays(string $day, int $n): string {
    return gmdate('Y-m-d', strtotime($day . 'T00:00:00Z') + $n * 86400);
}

function bankValidDay($s): bool {
    return is_string($s) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $s) === 1
        && checkdate((int)substr($s, 5, 2), (int)substr($s, 8, 2), (int)substr($s, 0, 4));
}

/** Periods [{from, to}] -> merged, oldest first (overlapping and back-to-back join). */
function bankMergePeriods(array $periods): array {
    $ps = array_values(array_filter($periods, fn($p) => bankValidDay($p['from'] ?? null) && bankValidDay($p['to'] ?? null) && $p['from'] <= $p['to']));
    usort($ps, fn($a, $b) => strcmp($a['from'], $b['from']));
    $out = array();
    foreach ($ps as $p) {
        $n = count($out);
        if ($n > 0 && $p['from'] <= bankAddDays($out[$n - 1]['to'], 1)) {
            if ($p['to'] > $out[$n - 1]['to']) {
                $out[$n - 1]['to'] = $p['to'];
            }
        } else {
            $out[] = array('from' => $p['from'], 'to' => $p['to']);
        }
    }
    return $out;
}

/**
 * What is really missing (merged coverage in, oldest first): history before the
 * first fetched day, the gaps between fetched periods and after the last one, but
 * not the last BANK_SETTLE_DAYS days (refetched by every sync). Same rule as
 * missing() in the worker's sync.ts: keep the two in step. (The plan's longer
 * settle window after a pause does not change this: the days after the last
 * covered day are missing however the plan fetches them.)
 */
function bankFetchMissing(array $coverage, string $today): array {
    $cov = array_values(array_filter($coverage, fn($p) => $p['from'] <= $today));
    $gaps = array();
    if (count($cov) === 0) {
        $gaps[] = array('from' => BANK_HISTORY_FROM, 'to' => $today);
    } else {
        if ($cov[0]['from'] > BANK_HISTORY_FROM) {
            $gaps[] = array('from' => BANK_HISTORY_FROM, 'to' => bankAddDays($cov[0]['from'], -1));
        }
        for ($i = 0; $i + 1 < count($cov); $i++) {
            $gaps[] = array('from' => bankAddDays($cov[$i]['to'], 1), 'to' => bankAddDays($cov[$i + 1]['from'], -1));
        }
        $end = $cov[count($cov) - 1]['to'];
        if ($end < $today) {
            $gaps[] = array('from' => bankAddDays($end, 1), 'to' => $today);
        }
    }
    $settleFrom = bankAddDays($today, -BANK_SETTLE_DAYS);
    $out = array();
    foreach ($gaps as $g) {
        if ($g['from'] < $settleFrom) {
            $out[] = array('from' => $g['from'], 'to' => $g['to'] < $settleFrom ? $g['to'] : bankAddDays($settleFrom, -1));
        }
    }
    return $out;
}

/** One account's fetches from its files (newest first) -> the GET /api/bank/fetches entry. */
function bankFetchSummary(array $files, string $today): array {
    $fetches = array();
    foreach ($files as $f) {
        $fetches[] = array('from' => $f['from'], 'to' => $f['to'], 'fetchedAt' => $f['fetchedAt'], 'count' => count($f['rows']));
    }
    $coverage = bankMergePeriods($fetches);
    return array(
        'fetches' => $fetches,
        'coverage' => $coverage,
        'historyComplete' => count($coverage) > 0 && $coverage[0]['from'] <= BANK_HISTORY_FROM,
        'lastFetchedAt' => count($fetches) > 0 ? $fetches[0]['fetchedAt'] : null,
        'missing' => bankFetchMissing($coverage, $today),
    );
}

// --- eFaktura: the worker saves into the inbox, PHP files by subject ----------
// Inbox (worker): invoices/inbox/<connection>/<eInvoiceId>.{pdf,png,html,mhtml,json};
// the JSON is written last (under the filing lock), so an invoice is there once its JSON
// is. Filed (here): invoices/<subject>/<yyyy>/<dueDate>_<sender-slug>_<connection>_<eInvoiceId>.{…,json},
// yyyy from dueDate. An inbox copy whose document is missing is never filed and never
// replaces a filed copy (bankEfakturaIncomplete). Only real files and directories are read (no symlinks). Subjects come
// from rules (bank/efaktura-rules.md in the data repo) or are picked in the app; a
// picked subject is never overridden by a rule. Amounts and KID never go to git or
// the audit log.

const BANK_SUBJECTS = array('privat', 'firma', 'firma2');
const BANK_EFAKTURA_RULES_FILE = 'bank/efaktura-rules.md';
const BANK_EFAKTURA_DOC_EXTS = array('pdf', 'png', 'jpg', 'html', 'mhtml'); // preference order for "the document" (jpg: manual invoices)
const BANK_EFAKTURA_RULES_TEMPLATE = "# eFaktura rules\n\n"
    . "Accounting subject per eFaktura sender (privat, firma or firma2). Org no matches first, else the exact sender name (any case).\n"
    . "Folder (optional, a-z 0-9 -): a category folder the invoices are filed under (e.g. kredittkort).\n\n"
    . "| Sender org no | Sender name | Subject | Folder |\n"
    . "|---|---|---|---|\n";
const BANK_EFAKTURA_CORRUPT = 'The saved metadata cannot be read: check it by hand.';

function bankValidConnectionId($value): bool {
    return is_string($value) && strlen($value) <= 64 && preg_match('/^[a-z0-9][a-z0-9-]*$/D', $value) === 1;
}

/** Same rule as the worker's EINVOICE_ID_RE. */
function bankValidEInvoiceId($value): bool {
    return is_string($value) && preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $value) === 1;
}

function bankValidSubject($value): bool {
    return is_string($value) && in_array($value, BANK_SUBJECTS, true);
}

/** A category folder (rules file, 4th column): a-z0-9 and dashes, never a subject or "inbox". */
function bankValidFolder($value): bool {
    return is_string($value) && preg_match('/^[a-z0-9][a-z0-9-]{0,39}$/D', $value) === 1
        && !in_array($value, BANK_SUBJECTS, true) && $value !== 'inbox';
}

/** An org no as digits only (spaces, dots and dashes dropped), or null. */
function bankEfakturaOrgNo($value): ?string {
    if (!is_string($value) && !is_int($value)) {
        return null;
    }
    $digits = preg_replace('/[\s.\-]/u', '', (string)$value);
    return is_string($digits) && preg_match('/^[0-9]{1,20}$/D', $digits) === 1 ? $digits : null;
}

/** A sender name for matching: cleaned as when written to the rules file (bankEfakturaCleanName), any case. */
function bankEfakturaNameKey($name): string {
    return mb_strtolower(bankEfakturaCleanName($name), 'UTF-8');
}

/** The cells of a markdown table line (trimmed, "\|" unescaped), or null for any other line. */
function bankEfakturaRuleCells(string $line): ?array {
    $t = trim($line);
    if (!str_starts_with($t, '|')) {
        return null;
    }
    $t = substr($t, 1);
    if (str_ends_with($t, '|') && !str_ends_with($t, '\\|')) {
        $t = substr($t, 0, -1);
    }
    return array_map(fn($c) => trim(str_replace('\\|', '|', $c)), preg_split('/(?<!\\\\)\|/', $t));
}

/**
 * The rules from bank/efaktura-rules.md: rows of `| Sender org no | Sender name | Subject |`
 * with an optional 4th column `Folder` (a category folder; anything else there = none).
 * Tolerant: other lines, the header, the separator and rows with an unknown subject are
 * skipped. -> [{orgNo: ?string, name: string, subject, folder: ?string}]
 */
function bankEfakturaRulesParse(?string $md): array {
    $rules = array();
    foreach (preg_split('/\r?\n/', (string)$md) as $line) {
        $cells = bankEfakturaRuleCells($line);
        if ($cells === null || count($cells) < 3) {
            continue;
        }
        $subject = strtolower($cells[2]);
        if (!bankValidSubject($subject)) {
            continue;
        }
        $orgNo = bankEfakturaOrgNo($cells[0]);
        if ($orgNo === null && $cells[1] === '') {
            continue;
        }
        $folder = strtolower($cells[3] ?? '');
        $rules[] = array('orgNo' => $orgNo, 'name' => $cells[1], 'subject' => $subject, 'folder' => bankValidFolder($folder) ? $folder : null);
    }
    return $rules;
}

/**
 * The rule for a sender {name, orgNo}: a rule with its org no first, else a rule with the
 * exact name (any case). A name rule that names another org no does not match a sender
 * whose org no is known (a different company with the same name).
 */
function bankEfakturaRuleFor(array $rules, $sender): ?array {
    $sender = is_array($sender) ? $sender : array();
    $orgNo = bankEfakturaOrgNo($sender['orgNo'] ?? null);
    if ($orgNo !== null) {
        foreach ($rules as $r) {
            if ($r['orgNo'] === $orgNo) {
                return $r;
            }
        }
    }
    $name = bankEfakturaNameKey($sender['name'] ?? null);
    if ($name === '') {
        return null;
    }
    foreach ($rules as $r) {
        if (($r['orgNo'] === null || $orgNo === null) && bankEfakturaNameKey($r['name']) === $name) {
            return $r;
        }
    }
    return null;
}

/** A sender name fit for one table cell and a commit message (one line, no pipes). */
function bankEfakturaCleanName($name): string {
    $name = is_string($name) ? $name : '';
    return trim(preg_replace('/[\s\x00-\x1F\x7F|]+/u', ' ', $name) ?? '');
}

/**
 * The rules file with a row for this sender added or replaced (by org no if known: the
 * row with that org no, else a name-only row with the same name; without an org no: the
 * name-only row with that name). Everything else in the file stays as it is; a replaced
 * row keeps its Folder cell. A new row gets an empty Folder cell when the table has that
 * column. Only the sender and the subject are written, never invoice data. $md null/empty
 * = new file.
 */
function bankEfakturaRulesRemember(?string $md, $sender, string $subject): string {
    $sender = is_array($sender) ? $sender : array();
    $orgNo = bankEfakturaOrgNo($sender['orgNo'] ?? null);
    $name = bankEfakturaCleanName($sender['name'] ?? null);
    $row = '| ' . ($orgNo ?? '') . ' | ' . $name . ' | ' . $subject . ' |';
    $folderColumn = false;
    if ($md === null || trim($md) === '') {
        $md = BANK_EFAKTURA_RULES_TEMPLATE;
    }
    $lines = explode("\n", $md);
    $lastTable = null;
    $byOrg = null;
    $byName = null;
    foreach ($lines as $i => $line) {
        $cells = bankEfakturaRuleCells($line);
        if ($cells === null) {
            continue;
        }
        $lastTable = $i;
        if (count($cells) >= 4 && strtolower($cells[3]) === 'folder') {
            $folderColumn = true;
        }
        if (count($cells) < 3 || !bankValidSubject(strtolower($cells[2]))) {
            continue;
        }
        $rowOrg = bankEfakturaOrgNo($cells[0]);
        if ($orgNo !== null && $rowOrg === $orgNo && $byOrg === null) {
            $byOrg = $i;
        }
        if ($rowOrg === null && $name !== '' && bankEfakturaNameKey($cells[1]) === bankEfakturaNameKey($name) && $byName === null) {
            $byName = $i;
        }
    }
    $replace = $byOrg ?? $byName;
    if ($replace !== null) {
        $old = bankEfakturaRuleCells($lines[$replace]);
        $folder = count($old) >= 4 ? $old[3] : null;
        $lines[$replace] = $row . ($folder !== null ? ' ' . str_replace('|', '\\|', $folder) . ($folder === '' ? '|' : ' |') : '');
    } elseif ($lastTable !== null) {
        array_splice($lines, $lastTable + 1, 0, array($row . ($folderColumn ? ' |' : '')));
    } else {
        if (end($lines) !== '') {
            $lines[] = '';
        }
        array_splice($lines, count($lines) - 1, 0, array('', '| Sender org no | Sender name | Subject | Folder |', '|---|---|---|---|', $row . ' |'));
    }
    $out = implode("\n", $lines);
    return str_ends_with($out, "\n") ? $out : $out . "\n";
}

/**
 * Text fit for a file name (the worker's safeText()): whitespace (newlines too) as one
 * space, the characters file systems refuse (/ \ : * ? " < > | and other control
 * characters) as '-', trimmed, at most $max characters, no leading dot, no trailing dot or
 * space. Letters (æøå), case and inner spaces are kept.
 */
function bankEfakturaSafeText($text, int $max): string {
    $s = is_string($text) ? $text : '';
    if (!mb_check_encoding($s, 'UTF-8')) {
        $s = mb_convert_encoding($s, 'UTF-8', 'UTF-8');
    }
    $s = (string)preg_replace('/\s+/u', ' ', $s);
    $s = trim((string)preg_replace('/[\x00-\x1f\x7f\/\\\\:*?"<>|]/u', '-', $s));
    $s = mb_substr($s, 0, $max, 'UTF-8');
    return (string)preg_replace(array('/^[.\s]+/u', '/[.\s]+$/u'), '', $s);
}

/**
 * An amount the Norwegian way: thousands split by a space, decimal comma, ",00" dropped
 * (303.16 -> "303,16", 2412 -> "2 412", -50 -> "-50"); "?" when unknown.
 */
function bankEfakturaAmountText($amount): string {
    if (is_string($amount) && is_numeric(trim($amount))) {
        $amount = (float)trim($amount);
    }
    if ((!is_int($amount) && !is_float($amount)) || !is_finite((float)$amount) || abs((float)$amount) >= 1e15) {
        return '?';
    }
    $cents = (int)round(abs((float)$amount) * 100);
    $text = number_format(intdiv($cents, 100), 0, ',', ' ') . ($cents % 100 !== 0 ? sprintf(',%02d', $cents % 100) : '');
    return ($amount < 0 && $cents > 0 ? '-' : '') . $text;
}

/** The filed folder name's prefix while an invoice is not paid. */
const BANK_EFAKTURA_NOT_PAID = 'NOT-PAID - ';
/** metadata paidBy of an invoice our own payment (the worker's pay job) paid. */
const BANK_EFAKTURA_PAID_BY = 'personal-dashboard';
/** Inside an invoice's folder: its metadata, and the single document's name (faktura.<ext>). */
const BANK_EFAKTURA_META = 'metadata.json';
const BANK_EFAKTURA_DOC_STEM = 'faktura';
const BANK_EFAKTURA_OLD_LAYOUT = 'old layout: delete and fetch again';

/**
 * Paid: only when our own payment paid it (metadata paidBy "personal-dashboard"). The bank's
 * eFaktura list is its unpaid list, and an invoice gone from it is not taken as paid, so
 * the bank's status word alone never makes it paid.
 */
function bankEfakturaPaid(?array $meta): bool {
    return is_array($meta) && ($meta['paidBy'] ?? null) === BANK_EFAKTURA_PAID_BY;
}

/**
 * A filed invoice's folder name: "[NOT-PAID - ]<dueDate> - <amount> kr - <sender>"
 * (no valid dueDate: "no-due-date"; amount bankEfakturaAmountText(); sender the bank's
 * name through bankEfakturaSafeText(.., 80), "Unknown sender" when empty). A clash with
 * another invoice in the same dir gets " (2)", " (3)", ... (bankEfakturaFreeName()).
 */
function bankEfakturaName(array $meta): string {
    $due = bankValidDay($meta['dueDate'] ?? null) ? $meta['dueDate'] : 'no-due-date';
    $sender = bankEfakturaSafeText(is_array($meta['sender'] ?? null) ? ($meta['sender']['name'] ?? null) : null, 80);
    return (bankEfakturaPaid($meta) ? '' : BANK_EFAKTURA_NOT_PAID) . $due . ' - ' . bankEfakturaAmountText($meta['amount'] ?? null) . ' kr - '
        . ($sender === '' ? 'Unknown sender' : $sender);
}

/**
 * Where a filed invoice goes: {dir: "[<folder>/]<subject>/<yyyy>", name: bankEfakturaName()}
 * (<folder>: the category folder of the sender's rule, if any). yyyy from dueDate; no
 * valid dueDate: the year of savedAt (else now).
 */
function bankEfakturaTarget(array $meta, string $subject, ?string $folder = null): array {
    if (!bankValidSubject($subject) || !bankValidEInvoiceId($meta['eInvoiceId'] ?? null) || !(bankValidConnectionId($meta['connection'] ?? null) || bankIsManual($meta))
        || ($folder !== null && !bankValidFolder($folder))) {
        throw new RuntimeException('Bad subject, folder, connection or eInvoiceId.');
    }
    $due = bankValidDay($meta['dueDate'] ?? null) ? $meta['dueDate'] : null;
    $savedAt = is_string($meta['savedAt'] ?? null) ? $meta['savedAt'] : '';
    $year = $due !== null ? substr($due, 0, 4) : (preg_match('/^\d{4}-/', $savedAt) === 1 ? substr($savedAt, 0, 4) : gmdate('Y'));
    return array('dir' => ($folder !== null ? $folder . '/' : '') . $subject . '/' . $year, 'name' => bankEfakturaName($meta));
}

/** Whether a folder name is $name or $name with a clash number (" (2)", ...). */
function bankEfakturaNameIs(string $current, string $name): bool {
    return $current === $name || preg_match('/^' . preg_quote($name, '/') . ' \((?:[2-9]|[1-9]\d+)\)$/uD', $current) === 1;
}

/** $name, else "$name (2)", "$name (3)", ...: the first that nothing in $dir has. */
function bankEfakturaFreeName(string $dir, string $name): string {
    for ($n = 1; $n < 1000; $n++) {
        $candidate = $n === 1 ? $name : "$name ($n)";
        if (!file_exists("$dir/$candidate") && !is_link("$dir/$candidate")) {
            return $candidate;
        }
    }
    throw new RuntimeException('No free name for ' . $name . '.');
}

/** {connection, eInvoiceId} from an old-layout file stem "[NOT-PAID_]<due>_<slug>_<connection>_<id>", or null. */
function bankEfakturaOldStemIds(string $stem): ?array {
    if (str_starts_with($stem, 'NOT-PAID_')) {
        $stem = substr($stem, strlen('NOT-PAID_'));
    }
    $parts = explode('_', $stem, 4);
    if (count($parts) !== 4 || !bankValidConnectionId($parts[2]) || !bankValidEInvoiceId($parts[3])) {
        return null;
    }
    return array('connection' => $parts[2], 'eInvoiceId' => $parts[3]);
}

/** realpath of <bank data>/invoices, or null when there is none. */
function bankInvoicesBase(): ?string {
    $base = realpath(bankDataDir() . '/invoices');
    return $base === false || !is_dir($base) ? null : $base;
}

/** A real directory (not a symlink) at $path. */
function bankRealDir(string $path): bool {
    return !is_link($path) && is_dir($path);
}

function bankRealFile(string $path): bool {
    return !is_link($path) && is_file($path);
}

/** The JSON object in $file, or null when it cannot be read or is not an object. */
function bankEfakturaReadMeta(string $file): ?array {
    try {
        $raw = file_get_contents($file);
    } catch (Throwable $e) {
        return null;
    }
    if (!is_string($raw) || !str_starts_with(ltrim($raw), '{')) {
        return null;
    }
    $data = json_decode($raw, true);
    return is_array($data) ? $data : null;
}

/** The single documents in an invoice's folder: [ext => path] for the real files faktura.<ext>. */
function bankEfakturaDocs(string $dir): array {
    $docs = array();
    foreach (BANK_EFAKTURA_DOC_EXTS as $ext) {
        $p = "$dir/" . BANK_EFAKTURA_DOC_STEM . ".$ext";
        if (bankRealFile($p)) {
            $docs[$ext] = $p;
        }
    }
    return $docs;
}

/** A document file of a multi-document invoice, "NN <title>.pdf" (the worker's DOC_FILE_RE). */
const BANK_EFAKTURA_DOC_FILE_RE = '/^\d{2} [^\x00-\x1f\x7f\/\\\\:*?"<>|]{1,60}\.pdf$/uD';

/**
 * The documents of a multi-document invoice (metadata `documents`, in order), each
 * {file, title, kind}; entries with a bad file name are dropped. [] for any other invoice.
 */
function bankEfakturaDocList(?array $meta): array {
    $out = array();
    foreach (is_array($meta['documents'] ?? null) ? $meta['documents'] : array() as $d) {
        if (is_array($d) && is_string($d['file'] ?? null) && preg_match(BANK_EFAKTURA_DOC_FILE_RE, $d['file']) === 1) {
            $out[] = array('file' => $d['file'], 'title' => is_string($d['title'] ?? null) ? $d['title'] : $d['file'],
                'kind' => in_array($d['kind'] ?? null, array('pdf', 'html-print'), true) ? $d['kind'] : 'pdf');
        }
    }
    return $out;
}

/** The path of the n-th document (0-based) of a multi-document invoice, or null when it is not a real file in its folder. */
function bankEfakturaDocPath(array $item, int $n): ?string {
    $list = bankEfakturaDocList($item['meta']);
    if (!isset($list[$n]) || !bankRealDir($item['dir']) || !bankRealFile("{$item['dir']}/{$list[$n]['file']}")) {
        return null;
    }
    return "{$item['dir']}/{$list[$n]['file']}";
}

/** "The document" of an invoice by ext: a multi-document one's first document as its pdf, else bankEfakturaDocs(). */
function bankEfakturaItemDocs(array $item): array {
    if (count(bankEfakturaDocList($item['meta'])) > 0) {
        $first = bankEfakturaDocPath($item, 0);
        return $first === null ? array() : array('pdf' => $first);
    }
    return bankEfakturaDocs($item['dir']);
}

/** Remove a file, or a directory with all in it (never following a symlink). */
function bankRmTree(string $path): void {
    if (is_link($path) || is_file($path)) {
        unlink($path);
        return;
    }
    if (!is_dir($path)) {
        return;
    }
    foreach (scandir($path) ?: array() as $name) {
        if ($name !== '.' && $name !== '..') {
            bankRmTree("$path/$name");
        }
    }
    rmdir($path);
}

/**
 * The inbox of one connection: [eInvoiceId => {dir (the folder inbox/<c>/<id>), json, meta
 * (null = corrupt), where: 'inbox', rel, subject: null, folder: null, connection (the inbox
 * dir's)}]. A folder without metadata.json is not an invoice (yet).
 */
function bankEfakturaInbox(string $base, string $connection): array {
    $out = array();
    if (!bankValidConnectionId($connection) || !bankRealDir("$base/inbox") || !bankRealDir("$base/inbox/$connection")) {
        return $out;
    }
    foreach (scandir("$base/inbox/$connection") ?: array() as $id) {
        $dir = "$base/inbox/$connection/$id";
        if (!bankValidEInvoiceId($id) || !bankRealDir($dir) || !bankRealFile("$dir/" . BANK_EFAKTURA_META)) {
            continue;
        }
        $out[$id] = array('dir' => $dir, 'json' => "$dir/" . BANK_EFAKTURA_META, 'meta' => bankEfakturaReadMeta("$dir/" . BANK_EFAKTURA_META),
            'where' => 'inbox', 'rel' => "inbox/$connection/$id", 'subject' => null, 'folder' => null, 'connection' => $connection);
    }
    ksort($out);
    return $out;
}

/** The connection dirs of the inbox (real dirs with a valid connection name), sorted. */
function bankEfakturaInboxConnections(string $base): array {
    if (!bankRealDir("$base/inbox")) {
        return array();
    }
    return array_values(array_filter(scandir("$base/inbox") ?: array(), fn($c) => bankValidConnectionId($c) && bankRealDir("$base/inbox/$c")));
}

/**
 * The inbox of every connection: {items: [eInvoiceId => item (bankEfakturaInbox(), with its
 * connection)], twice: [eInvoiceId => [rel, …]]}. An id in two inbox dirs (the worker saves
 * an id once across banks, so it should not happen) goes only to twice.
 */
function bankEfakturaInboxAll(string $base): array {
    $byId = array();
    foreach (bankEfakturaInboxConnections($base) as $c) {
        foreach (bankEfakturaInbox($base, $c) as $id => $item) {
            $byId[(string)$id][] = $item;
        }
    }
    ksort($byId, SORT_STRING);
    $out = array('items' => array(), 'twice' => array());
    foreach ($byId as $id => $copies) {
        if (count($copies) === 1) {
            $out['items'][$id] = $copies[0];
        } else {
            $out['twice'][$id] = array_column($copies, 'rel');
        }
    }
    return $out;
}

/**
 * Every filed invoice folder (one with metadata.json) under [<folder>/]<subject>/<yyyy>/, as
 * a generator (a lookup stops at its match): {dir, json, meta (null = corrupt), where:
 * 'filed', rel, subject, folder (null = none)}. Old-layout leftovers (a <stem>.json file in
 * a year dir) come as {old: true, rel, ids: bankEfakturaOldStemIds() | null}. Dot
 * entries and symlinks are skipped.
 */
function bankEfakturaFiledAll(string $base): Generator {
    $roots = array(array(null, ''));
    foreach (scandir($base) ?: array() as $folder) {
        if (bankValidFolder($folder) && bankRealDir("$base/$folder")) {
            $roots[] = array($folder, "$folder/");
        }
    }
    foreach ($roots as [$folder, $prefix]) {
        foreach (BANK_SUBJECTS as $subject) {
            if (!bankRealDir("$base/$prefix$subject")) {
                continue;
            }
            foreach (scandir("$base/$prefix$subject") ?: array() as $year) {
                $yearDir = "$base/$prefix$subject/$year";
                if (preg_match('/^\d{4}$/D', $year) !== 1 || !bankRealDir($yearDir)) {
                    continue;
                }
                foreach (scandir($yearDir) ?: array() as $name) {
                    $dir = "$yearDir/$name";
                    $rel = "$prefix$subject/$year/$name";
                    if ($name[0] === '.') {
                        continue;
                    }
                    if (str_ends_with($name, '.json') && bankRealFile($dir)) {
                        yield array('old' => true, 'rel' => $rel, 'ids' => bankEfakturaOldStemIds(substr($name, 0, -5)));
                        continue;
                    }
                    if (!bankRealDir($dir) || !bankRealFile("$dir/" . BANK_EFAKTURA_META)) {
                        continue;
                    }
                    yield array('dir' => $dir, 'json' => "$dir/" . BANK_EFAKTURA_META, 'meta' => bankEfakturaReadMeta("$dir/" . BANK_EFAKTURA_META),
                        'where' => 'filed', 'rel' => $rel, 'subject' => $subject, 'folder' => $folder);
                }
            }
        }
    }
}

/** Old-layout files in the inbox of one connection (inbox/<c>/<id>.json): their rel paths. */
function bankEfakturaOldInbox(string $base, string $connection): array {
    $out = array();
    if (!bankValidConnectionId($connection) || !bankRealDir("$base/inbox/$connection")) {
        return $out;
    }
    foreach (scandir("$base/inbox/$connection") ?: array() as $name) {
        if ($name[0] !== '.' && str_ends_with($name, '.json') && bankRealFile("$base/inbox/$connection/$name")) {
            $out[] = "inbox/$connection/$name";
        }
    }
    return $out;
}

/** The kind of a saved invoice (source.kind), '' when missing. */
function bankEfakturaKind(?array $meta): string {
    $kind = is_array($meta) && is_array($meta['source'] ?? null) ? ($meta['source']['kind'] ?? '') : '';
    return is_string($kind) ? $kind : '';
}

/** The document each saved kind must have; none (and unknown kinds) need none. */
const BANK_EFAKTURA_KIND_DOC = array('pdf' => 'pdf', 'html-print' => 'pdf', 'html-snapshot' => 'mhtml');
const BANK_EFAKTURA_INCOMPLETE = 'The inbox copy has no document (saved while it was being filed?): left in the inbox, check it by hand.';

/**
 * An inbox copy whose kind needs a document that is not there. It is never filed and never
 * replaces a filed copy (that would set the filed documents aside and delete them).
 */
function bankEfakturaIncomplete(array $item): bool {
    $list = bankEfakturaDocList($item['meta']);
    if (count($list) > 0 || is_array($item['meta']['documents'] ?? null)) {
        // Several documents: every listed one (and no bad entry).
        if (count($list) === 0 || count($list) !== count($item['meta']['documents'])) {
            return true;
        }
        foreach (array_keys($list) as $n) {
            if (bankEfakturaDocPath($item, $n) === null) {
                return true;
            }
        }
        return false;
    }
    $need = BANK_EFAKTURA_KIND_DOC[bankEfakturaKind($item['meta'])] ?? null;
    return $need !== null && !bankRealFile("{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$need");
}

/** The filed copy of (connection, id) with readable metadata, or null: reads metadata.json files until it is found. */
function bankEfakturaFiledOne(string $base, string $connection, string $id): ?array {
    foreach (bankEfakturaFiledAll($base) as $f) {
        $mine = $connection === BANK_MANUAL_SEGMENT ? bankIsManual($f['meta']) : ($f['meta']['connection'] ?? null) === $connection && !bankIsManual($f['meta']);
        if (empty($f['old']) && $f['meta'] !== null && $mine && ($f['meta']['eInvoiceId'] ?? null) === $id) {
            return $f;
        }
    }
    return null;
}

/**
 * Whether an eInvoiceId is filed more than once (by one bank or two; the walk stops at the
 * second copy). The worker's filedForPayment refuses such an id ("filed twice"), never
 * picking one; bankEfakturaCollect() sets filedTwice on its items instead of walking again.
 */
function bankEfakturaFiledTwice(string $base, string $id): bool {
    $n = 0;
    foreach (bankEfakturaFiledAll($base) as $f) {
        if (empty($f['old']) && $f['meta'] !== null && ($f['meta']['eInvoiceId'] ?? null) === $id && ++$n > 1) {
            return true;
        }
    }
    return false;
}

/** Whether a filed invoice already has the place and name its metadata gives (under $folder; null = none). */
function bankEfakturaInPlace(string $base, array $f, ?string $folder): bool {
    $target = bankEfakturaTarget($f['meta'], $f['subject'], $folder);
    return dirname($f['dir']) === "$base/{$target['dir']}" && bankEfakturaNameIs(basename($f['dir']), $target['name']);
}

/**
 * Move one saved invoice ($src: inbox or filed item) to [<folder>/]<subject>/<yyyy>/<name>/
 * (bankEfakturaTarget(); a clash gets " (n)"), its metadata with subject + subjectBy. The
 * folder moves as one rename, then metadata.json is rewritten in it (tmp + rename). An
 * invoice already at its place and name is only rewritten. $replace (an older filed copy,
 * kind none) is put aside first and deleted once the new copy is in place. Any failure
 * puts everything back where it was and throws RuntimeException. Returns the new filed item.
 */
function bankEfakturaMove(string $base, array $src, string $subject, string $by, ?array $replace = null, ?string $folder = null): array {
    $meta = $src['meta'];
    // The owner's pay-from choice (payFromAccount) holds for the subject it was made for: a
    // new subject drops it; a replaced filed copy's choice goes on with its subject.
    $chose = $replace !== null ? ($replace['meta'] ?? array()) : $meta;
    unset($meta['payFromAccount']);
    if (isset($chose['payFromAccount']) && ($chose['subject'] ?? null) === $subject) {
        $meta['payFromAccount'] = $chose['payFromAccount'];
    }
    // A replaced filed copy's other banks' listings (banks.<c>) go on (decision 2 / R2); the
    // new copy's own entries win for its banks.
    $old = $replace['meta']['banks'] ?? null;
    if (is_array($old)) {
        $meta['banks'] = (is_array($meta['banks'] ?? null) ? $meta['banks'] : array()) + $old;
    }
    $meta['subject'] = $subject;
    $meta['subjectBy'] = $by;
    $target = bankEfakturaTarget($meta, $subject, $folder);
    $parent = $base . '/' . $target['dir'];
    $json = json_encode($meta, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
    $done = array(); // renames done, [from, to]
    $aside = null;
    $tmp = null;
    try {
        $dirs = $folder !== null ? array("$base/$folder", "$base/$folder/$subject", $parent) : array("$base/$subject", $parent);
        foreach ($dirs as $d) {
            if (is_link($d) || (file_exists($d) && !is_dir($d))) {
                throw new RuntimeException('Not a directory: ' . substr($d, strlen($base) + 1) . '.');
            }
            bankMkdir($d);
        }
        if ($replace !== null) {
            $aside = dirname($replace['dir']) . '/.' . basename($replace['dir']) . '.replaced';
            rename($replace['dir'], $aside);
            $done[] = array($replace['dir'], $aside);
        }
        $same = $src['where'] === 'filed' && dirname($src['dir']) === $parent && bankEfakturaNameIs(basename($src['dir']), $target['name']);
        $dest = $same ? $src['dir'] : "$parent/" . bankEfakturaFreeName($parent, $target['name']);
        if (!$same) {
            rename($src['dir'], $dest);
            $done[] = array($src['dir'], $dest);
        }
        $tmp = "$dest/." . BANK_EFAKTURA_META . '.' . getmypid() . '.tmp';
        file_put_contents($tmp, $json);
        rename($tmp, "$dest/" . BANK_EFAKTURA_META);
        $tmp = null;
    } catch (Throwable $e) {
        try {
            if ($tmp !== null && is_file($tmp)) {
                unlink($tmp);
            }
        } catch (Throwable $ignored) {
        }
        foreach (array_reverse($done) as [$from, $to]) {
            try {
                rename($to, $from);
            } catch (Throwable $ignored) {
            }
        }
        throw new RuntimeException('Filing ' . $meta['eInvoiceId'] . ' failed: ' . $e->getMessage(), 0, $e);
    }
    if ($aside !== null) {
        try {
            bankRmTree($aside);
        } catch (Throwable $ignored) {
        }
    }
    return array('dir' => $dest, 'json' => "$dest/" . BANK_EFAKTURA_META, 'meta' => $meta, 'where' => 'filed',
        'rel' => $target['dir'] . '/' . basename($dest), 'subject' => $subject, 'folder' => $folder);
}

/**
 * Rename a filed invoice's folder to the name its metadata gives now (the NOT-PAID - prefix
 * follows the status) under the category $folder (null = none), keeping its subject (the
 * directory's) and subjectBy. Same all-or-nothing move as bankEfakturaMove(). Call under
 * the filing lock.
 */
function bankEfakturaRename(string $base, array $f, ?string $folder): array {
    $by = $f['meta']['subjectBy'] ?? null;
    return bankEfakturaMove($base, $f, $f['subject'], is_string($by) && $by !== '' ? $by : 'rule', null, $folder);
}

/**
 * A folder's fingerprint for pull.sh: sha256 over its sorted entries' "name size sha256";
 * null when it holds anything but regular files (a subfolder, a symlink).
 */
function bankEfakturaFingerprint(string $dir): ?string {
    $lines = array();
    foreach (scandir($dir) ?: array() as $name) {
        if ($name === '.' || $name === '..') {
            continue;
        }
        if (!bankRealFile("$dir/$name")) {
            return null;
        }
        $lines[] = $name . "\0" . filesize("$dir/$name") . "\0" . hash_file('sha256', "$dir/$name");
    }
    sort($lines, SORT_STRING);
    return hash('sha256', implode("\n", $lines));
}

/** A filed invoice pull.sh may move to the laptop: readable metadata, paid, and named so (no NOT-PAID - prefix). */
function bankEfakturaPullable(array $f): bool {
    return empty($f['old']) && $f['meta'] !== null && bankEfakturaPaid($f['meta']) && !str_starts_with(basename($f['dir']), BANK_EFAKTURA_NOT_PAID);
}

/** pull.sh step 1: the paid filed invoice folders, [{rel, fingerprint}] (rel below invoices/). Never the inbox. */
function bankEfakturaPullList(string $base): array {
    $out = array();
    foreach (bankEfakturaFiledAll($base) as $f) {
        $fp = bankEfakturaPullable($f) ? bankEfakturaFingerprint($f['dir']) : null;
        if ($fp !== null) {
            $out[] = array('rel' => $f['rel'], 'fingerprint' => $fp);
        }
    }
    return $out;
}

/**
 * The filed item at $rel ("[<folder>/]<subject>/<yyyy>/<name>", below invoices/), or a
 * problem text: every part checked (no dot parts, no inbox, real dirs, no symlinks).
 */
function bankEfakturaFiledAt(string $base, $rel) {
    $parts = is_string($rel) && !str_contains($rel, "\0") ? explode('/', $rel) : array();
    if (count($parts) === 3) {
        array_unshift($parts, null);
    }
    if (count($parts) !== 4) {
        return 'not a filed invoice folder';
    }
    [$folder, $subject, $year, $name] = $parts;
    if (($folder !== null && !bankValidFolder($folder)) || !bankValidSubject($subject) || preg_match('/^\d{4}$/D', $year) !== 1
        || $name === '' || $name[0] === '.' || str_contains($name, '\\')) {
        return 'not a filed invoice folder';
    }
    $path = $base;
    foreach (array_filter(array($folder, $subject, $year, $name), fn($p) => $p !== null) as $p) {
        $path .= "/$p";
        if (!bankRealDir($path)) {
            return 'no such folder';
        }
    }
    $json = "$path/" . BANK_EFAKTURA_META;
    return array('dir' => $path, 'json' => $json, 'meta' => bankRealFile($json) ? bankEfakturaReadMeta($json) : null, 'where' => 'filed',
        'rel' => $rel, 'subject' => $subject, 'folder' => $folder);
}

/**
 * pull.sh's last step, under the filing lock: each [fingerprint, rel] the laptop has a
 * verified copy of is deleted here when it is still pullable and unchanged since it was
 * listed (same fingerprint); then its empty year, subject and category dirs go too.
 * Returns [rel => null (deleted) | problem (kept)].
 */
function bankEfakturaPullDone(string $base, array $pairs): array {
    return bankEfakturaLocked($base, function () use ($base, $pairs) {
        $out = array();
        foreach ($pairs as [$fingerprint, $rel]) {
            $f = bankEfakturaFiledAt($base, $rel);
            if (is_string($f)) {
                $out[(string)$rel] = $f;
                continue;
            }
            if (!bankEfakturaPullable($f)) {
                $out[$rel] = 'not paid (or no readable metadata)';
                continue;
            }
            if (bankEfakturaFingerprint($f['dir']) !== $fingerprint) {
                $out[$rel] = 'changed since it was listed';
                continue;
            }
            try {
                bankRmTree($f['dir']);
                for ($d = dirname($f['dir']); $d !== $base && str_starts_with($d, "$base/"); $d = dirname($d)) {
                    if (count(scandir($d) ?: array('x', 'y', 'z')) > 2) {
                        break;
                    }
                    rmdir($d);
                }
                $out[$rel] = null;
            } catch (Throwable $e) {
                $out[$rel] = 'could not be deleted';
            }
        }
        return $out;
    });
}

/** Run $fn under the filing lock (invoices/.filing.lock): one filer at a time. */
function bankEfakturaLocked(string $base, callable $fn) {
    $lock = fopen("$base/.filing.lock", 'c');
    flock($lock, LOCK_EX);
    try {
        return $fn();
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/**
 * The subject for an inbox invoice: [subject, subjectBy] or [null, null]. A picked subject
 * of the filed copy it replaces wins, then the rule, then the replaced copy's own subject.
 */
function bankEfakturaSubjectFor(array $meta, ?array $old, array $rules): array {
    if ($old !== null && ($old['subjectBy'] ?? null) === 'picked' && bankValidSubject($old['subject'] ?? null)) {
        return array($old['subject'], 'picked');
    }
    $rule = bankEfakturaRuleFor($rules, $meta['sender'] ?? null);
    if ($rule !== null) {
        return array($rule['subject'], 'rule');
    }
    if ($old !== null && bankValidSubject($old['subject'] ?? null)) {
        return array($old['subject'], 'rule');
    }
    return array(null, null);
}

/**
 * The saved invoices of every connection, filing on the way (call under bankEfakturaLocked):
 * an inbox invoice whose sender has a rule is moved to <subject>/<yyyy>/ (subjectBy
 * 'rule'). An inbox copy of an invoice filed as kind none (the worker saved it again,
 * better) replaces the filed one and keeps its subject; a picked subject always wins over
 * a rule. Filed copies are matched by eInvoiceId only, whatever connection saved them (an
 * id filed twice, by one bank or two: attention "Filed twice"); an id in two inbox dirs is
 * filed from neither (attention "Saved twice"). A filed invoice whose folder name is not
 * the one its metadata gives (the
 * NOT-PAID - prefix no longer matches bankEfakturaPaid()), or whose category folder is not
 * its sender's rule's Folder (the rule changed), is renamed (bankEfakturaRename; a failure
 * leaves it and goes to attention). Old-layout leftovers (a JSON per invoice, before every
 * invoice was a folder) are left alone and listed once under attention
 * (BANK_EFAKTURA_OLD_LAYOUT); a filed metadata.json that cannot be read is listed too.
 * -> {items (one per eInvoiceId, inbox or filed), attention: [{eInvoiceId, file,
 * problem}], filed: how many were filed now, renamed: how many renamed (paid state or folder)}.
 * $rules: the parsed rules, or a Closure(bool $fresh): ?array that gives them (null: could
 * not be read; then nothing is filed by rule and no folder changes). $fresh = true only
 * when an inbox invoice needs a rule (a git fetch); the folder check of filed invoices
 * asks with false (the local checkout: no fetch for an empty inbox).
 */
function bankEfakturaCollect(string $base, array|Closure $rules): array {
    // Each kind read at most once; fresh ones also serve the folder check.
    $cache = array();
    $getRules = function (bool $fresh) use ($rules, &$cache): ?array {
        if (!$rules instanceof Closure) {
            return $rules;
        }
        foreach ($fresh ? array('fresh') : array('fresh', 'local') as $k) {
            if (array_key_exists($k, $cache)) {
                return $cache[$k];
            }
        }
        return $cache[$fresh ? 'fresh' : 'local'] = $rules($fresh);
    };
    $attention = array();
    $filedNow = 0;
    $renamed = 0;
    $filed = array();
    $twice = array(); // ids filed more than once: the listed copy is never payable
    // Read whole first: renames below must not show up again later in the walk.
    foreach (iterator_to_array(bankEfakturaFiledAll($base), false) as $f) {
        if (!empty($f['old'])) {
            // Its id comes from the old file name (null: a name not ours).
            $attention[] = array('eInvoiceId' => $f['ids']['eInvoiceId'] ?? null, 'file' => $f['rel'], 'problem' => BANK_EFAKTURA_OLD_LAYOUT);
            continue;
        }
        if ($f['meta'] === null) {
            $attention[] = array('eInvoiceId' => null, 'file' => $f['rel'] . '/' . BANK_EFAKTURA_META, 'problem' => BANK_EFAKTURA_CORRUPT);
            continue;
        }
        $id = $f['meta']['eInvoiceId'] ?? null;
        if (!bankValidEInvoiceId($id)) {
            continue;
        }
        if (isset($filed[$id])) {
            $attention[] = array('eInvoiceId' => $id, 'file' => $f['rel'], 'problem' => 'Filed twice (also ' . $filed[$id]['rel'] . '): check it by hand.');
            $twice[$id] = true;
            continue;
        }
        // The category folder its sender's rule names now (rules unreadable: left as it is).
        $known = $getRules(false);
        $folder = $known === null ? $f['folder'] : (bankEfakturaRuleFor($known, $f['meta']['sender'] ?? null)['folder'] ?? null);
        // Paid state changed (NOT-PAID - added or dropped), or the rule's folder changed.
        if ($folder !== $f['folder'] || !bankEfakturaInPlace($base, $f, $f['folder'])) {
            try {
                $f = bankEfakturaRename($base, $f, $folder);
                $renamed++;
            } catch (RuntimeException $e) {
                $attention[] = array('eInvoiceId' => $id, 'file' => $f['rel'], 'problem' => $e->getMessage());
            }
        }
        $filed[$id] = $f;
    }
    foreach (bankEfakturaInboxConnections($base) as $c) {
        foreach (bankEfakturaOldInbox($base, $c) as $rel) {
            $attention[] = array('eInvoiceId' => bankValidEInvoiceId(basename($rel, '.json')) ? basename($rel, '.json') : null, 'file' => $rel, 'problem' => BANK_EFAKTURA_OLD_LAYOUT);
        }
    }
    $inboxAll = bankEfakturaInboxAll($base);
    foreach ($inboxAll['twice'] as $id => $rels) {
        foreach ($rels as $rel) {
            $others = implode(', ', array_values(array_diff($rels, array($rel))));
            $attention[] = array('eInvoiceId' => (string)$id, 'file' => $rel, 'problem' => "Saved twice (also $others): check it by hand.");
        }
    }
    $inbox = array();
    foreach ($inboxAll['items'] as $id => $item) {
        $id = (string)$id;
        $connection = $item['connection'];
        if ($item['meta'] === null) {
            $attention[] = array('eInvoiceId' => $id, 'file' => $item['rel'] . '/' . BANK_EFAKTURA_META, 'problem' => BANK_EFAKTURA_CORRUPT);
            continue;
        }
        if (($item['meta']['eInvoiceId'] ?? null) !== $id || ($item['meta']['connection'] ?? null) !== $connection) {
            $attention[] = array('eInvoiceId' => $id, 'file' => $item['rel'], 'problem' => 'The metadata does not match its folder name: check it by hand.');
            continue;
        }
        $old = $filed[$id] ?? null;
        if (bankEfakturaIncomplete($item)) {
            $attention[] = array('eInvoiceId' => $id, 'file' => $item['rel'], 'problem' => BANK_EFAKTURA_INCOMPLETE);
            if ($old === null) {
                $inbox[$id] = $item;
            }
            continue;
        }
        if ($old !== null && bankEfakturaKind($old['meta']) !== 'none') {
            $attention[] = array('eInvoiceId' => $id, 'file' => $item['rel'], 'problem' => 'Saved twice (also ' . $old['rel'] . '): the inbox copy is left for a check by hand.');
            continue;
        }
        $picked = $old !== null && ($old['meta']['subjectBy'] ?? null) === 'picked' && bankValidSubject($old['meta']['subject'] ?? null);
        $fresh = $picked ? array() : ($getRules(true) ?? array());
        [$subject, $by] = bankEfakturaSubjectFor($item['meta'], $old['meta'] ?? null, $fresh);
        $rule = bankEfakturaRuleFor($fresh, $item['meta']['sender'] ?? null);
        $folder = $rule !== null ? $rule['folder'] ?? null : ($old['folder'] ?? null);
        if ($subject !== null) {
            try {
                $filed[$id] = bankEfakturaMove($base, $item, $subject, $by, $old, $folder);
                $filedNow++;
                continue;
            } catch (RuntimeException $e) {
                $attention[] = array('eInvoiceId' => $id, 'file' => $item['rel'], 'problem' => $e->getMessage());
            }
        }
        $inbox[$id] = $item;
    }
    $items = array_values($inbox);
    foreach ($filed as $id => $item) {
        if (!isset($inbox[$id])) {
            $item['filedTwice'] = isset($twice[$id]);
            $items[] = $item;
        }
    }
    return array('items' => $items, 'attention' => $attention, 'filed' => $filedNow, 'renamed' => $renamed);
}

/**
 * One invoice for the API: its metadata fields plus paid, filed (bools), folder (category
 * folder or null), documents (exts, best first; a multi-document invoice: pdf),
 * documentList ([{index, title, kind}] of a multi-document invoice, else []; no paths),
 * banks (bankEfakturaBanks()) and bankMismatch (bankEfakturaMismatch()).
 */
function bankEfakturaListItem(array $item): array {
    $m = $item['meta'];
    $out = array();
    $out['kind'] = bankIsManual($m) ? 'manual' : 'efaktura';
    foreach (array('connection', 'eInvoiceId', 'sender', 'amount', 'currency', 'dueDate', 'kid', 'creditAccount', 'status', 'statusAt', 'documentType', 'source', 'savedAt', 'subject', 'subjectBy', 'paidAt', 'payment') as $key) {
        $out[$key] = $m[$key] ?? null;
    }
    if ($out['kind'] === 'manual') {
        $out['connection'] = null; // no bank delivered it (URLs use the segment "manual")
        $out['message'] = $m['message'] ?? null;
        $out['createdAt'] = $m['createdAt'] ?? null;
        $out['editable'] = bankManualEditable($m);
        $out['noDocument'] = bankManualNoDocument($m);
    }
    $out['paid'] = bankEfakturaPaid($m);
    $out['filed'] = $item['where'] === 'filed';
    $out['folder'] = $item['folder'] ?? null;
    $out['documents'] = array_keys(bankEfakturaItemDocs($item));
    $out['documentList'] = array();
    foreach (bankEfakturaDocList($m) as $n => $d) {
        $out['documentList'][] = array('index' => $n, 'title' => $d['title'], 'kind' => $d['kind']);
    }
    $out['banks'] = bankEfakturaBanks($m) ?: new stdClass();
    $out['bankMismatch'] = bankEfakturaMismatch($m);
    return $out;
}

/** The fields of a bank's listing (the worker's BankListing) other than seenAt/changedAt. */
const BANK_EFAKTURA_LISTING_FIELDS = array('status', 'sender', 'amount', 'currency', 'dueDate', 'kid', 'creditAccount', 'documentType');

/**
 * The banks that listed an invoice (metadata banks: {<c>: {seenAt, changedAt?, status, sender,
 * amount, currency, dueDate, kid, creditAccount, documentType}}). The saving bank's entry
 * (metadata connection) is made from the top-level fields when it is missing (an invoice saved
 * before banks existed; seenAt = savedAt); it always comes first. banks that is not an object
 * counts as none; an entry that is not an object as [] (all values missing).
 */
function bankEfakturaBanks(array $meta): array {
    $raw = $meta['banks'] ?? null;
    if (!is_array($raw) || ($raw !== array() && array_is_list($raw))) {
        $raw = array();
    }
    $out = array();
    $c = $meta['connection'] ?? null;
    if (is_string($c) && !array_key_exists($c, $raw)) {
        $out[$c] = array('seenAt' => $meta['savedAt'] ?? null);
        foreach (BANK_EFAKTURA_LISTING_FIELDS as $f) {
            $out[$c][$f] = $meta[$f] ?? null;
        }
    } elseif (is_string($c)) {
        $out[$c] = is_array($raw[$c]) ? $raw[$c] : array();
    }
    foreach ($raw as $k => $e) {
        if ((string)$k !== $c) {
            $out[(string)$k] = is_array($e) ? $e : array();
        }
    }
    return $out;
}

/** The fields the banks must agree on (the worker's payments.ts MISMATCH_FIELDS), in this order. */
const BANK_EFAKTURA_MISMATCH_FIELDS = array('amount', 'currency', 'dueDate', 'kid', 'creditAccount');

/**
 * A listing value as compared (payments.ts listingValue): amount in øre, kid and
 * creditAccount as digits (dots and spaces dropped); a value that does not normalise is
 * compared as it is ('' = missing), so it never equals a real one.
 */
function bankEfakturaListingValue(string $field, $v): string {
    if ($v === '') {
        $v = null;
    }
    if ($field === 'amount') {
        $ore = bankToOre($v);
        if ($ore !== null) {
            return "ore:$ore";
        }
    }
    if (($field === 'kid' || $field === 'creditAccount') && is_string($v) && preg_match('/^[0-9. ]+$/D', trim($v)) === 1) {
        return 'digits:' . str_replace(array('.', ' '), '', $v);
    }
    return 'raw:' . json_encode($v);
}

/**
 * Where the banks that listed an invoice disagree (R3; the same rule as the worker's
 * payments.ts listingMismatch, which refuses to pay it): [{field, values: {<c>: value}}] in
 * BANK_EFAKTURA_MISMATCH_FIELDS order, over bankEfakturaBanks(). Status, sender and document
 * type are not compared. [] with fewer than two banks.
 */
function bankEfakturaMismatch(array $meta): array {
    $banks = bankEfakturaBanks($meta);
    if (count($banks) < 2) {
        return array();
    }
    $out = array();
    foreach (BANK_EFAKTURA_MISMATCH_FIELDS as $f) {
        $values = array();
        $seen = array();
        foreach ($banks as $c => $e) {
            $values[$c] = $e[$f] ?? null;
            $seen[bankEfakturaListingValue($f, $e[$f] ?? null)] = true;
        }
        if (count($seen) > 1) {
            $out[] = array('field' => $f, 'values' => $values);
        }
    }
    return $out;
}

/** Whether a bank listed an invoice: it saved it (metadata connection) or has an entry in banks. */
function bankEfakturaListedBy(array $meta, string $connection): bool {
    return array_key_exists($connection, bankEfakturaBanks($meta));
}

/** Newest due date first; no due date last; then by eInvoiceId. */
function bankEfakturaSort(array $invoices): array {
    usort($invoices, function ($a, $b) {
        $da = is_string($a['dueDate']) ? $a['dueDate'] : '';
        $db = is_string($b['dueDate']) ? $b['dueDate'] : '';
        return strcmp($db, $da) ?: strcmp((string)$a['eInvoiceId'], (string)$b['eInvoiceId']);
    });
    return $invoices;
}

/**
 * The saved copy of one invoice to show (inbox first, else filed), or null. HttpException
 * 409 when its inbox metadata cannot be read.
 */
function bankEfakturaFind(string $base, string $connection, string $id): ?array {
    $inbox = bankEfakturaInbox($base, $connection)[$id] ?? null;
    if ($inbox !== null) {
        if ($inbox['meta'] === null) {
            throw new HttpException(BANK_EFAKTURA_CORRUPT, 409);
        }
        if (!bankEfakturaIncomplete($inbox)) {
            return $inbox;
        }
        return bankEfakturaFiledOne($base, $connection, $id) ?? $inbox;
    }
    return bankEfakturaFiledOne($base, $connection, $id);
}

/**
 * Set a picked subject (under the filing lock): the inbox copy is filed (replacing a filed
 * kind-none copy), a filed copy is moved to the new subject. -> {item, changed}.
 * An inbox copy without its document is left alone (the filed copy is moved; none: 409).
 * HttpException 404 (not saved) or 409 (metadata unreadable, saved twice, no document);
 * RuntimeException when the move fails (then nothing has moved).
 */
function bankEfakturaPick(string $base, string $connection, string $id, string $subject): array {
    return bankEfakturaLocked($base, function () use ($base, $connection, $id, $subject) {
        $inbox = bankEfakturaInbox($base, $connection)[$id] ?? null;
        $filed = bankEfakturaFiledOne($base, $connection, $id);
        if ($inbox !== null && $inbox['meta'] !== null && bankEfakturaIncomplete($inbox)) {
            if ($filed === null) {
                throw new HttpException(BANK_EFAKTURA_INCOMPLETE, 409);
            }
            $inbox = null; // left alone; the pick applies to the filed copy
        }
        if ($inbox !== null) {
            if ($inbox['meta'] === null) {
                throw new HttpException(BANK_EFAKTURA_CORRUPT, 409);
            }
            if (($inbox['meta']['eInvoiceId'] ?? null) !== $id || ($inbox['meta']['connection'] ?? null) !== $connection) {
                throw new HttpException('The metadata does not match its folder name: check it by hand.', 409);
            }
            if ($filed !== null && bankEfakturaKind($filed['meta']) !== 'none') {
                throw new HttpException('Saved twice (also ' . $filed['rel'] . '): check it by hand.', 409);
            }
            return array('item' => bankEfakturaMove($base, $inbox, $subject, 'picked', $filed, $filed['folder'] ?? null), 'changed' => true);
        }
        if ($filed === null) {
            throw new HttpException('No saved eFaktura ' . $id . ' at ' . $connection . '.', 404);
        }
        if (($filed['meta']['subject'] ?? null) === $subject && ($filed['meta']['subjectBy'] ?? null) === 'picked') {
            return array('item' => $filed, 'changed' => false);
        }
        return array('item' => bankEfakturaMove($base, $filed, $subject, 'picked', null, $filed['folder']), 'changed' => true);
    });
}

/**
 * Every configured account of every connection (bankWorkerConnections(); config order:
 * connections, then accounts), with the connection it is in: [{connection, number, name,
 * subject, paysEfaktura}] (payments.ts allPayAccounts). null when the worker was unreachable.
 * Config order holds: the worker's GET /connections (api.ts) maps config.connections in
 * order and each connection's accounts in order (config.ts loadConfig keeps both arrays as
 * written), and bankWorkerConnections() keeps that order.
 */
function bankPayAccounts(?array $conns): ?array {
    if ($conns === null) {
        return null;
    }
    $out = array();
    foreach ($conns as $id => $c) {
        foreach (is_array($c['accounts'] ?? null) ? $c['accounts'] : array() as $a) {
            // Only accounts with a subject pay (never an ignored one: the worker's allPayAccounts).
            if (is_array($a) && is_string($a['number'] ?? null) && bankValidSubject($a['subject'] ?? null) && ($a['ignore'] ?? false) !== true) {
                $out[] = array(
                    'connection' => (string)$id, 'number' => $a['number'], 'name' => is_string($a['name'] ?? null) ? $a['name'] : null,
                    'subject' => $a['subject'] ?? null, 'paysEfaktura' => ($a['paysEfaktura'] ?? false) === true,
                );
            }
        }
    }
    return $out;
}

/**
 * The account that pays an invoice (R4; the worker's payments.ts payFromAccount, same order
 * and texts): the candidates are the accounts with the invoice's subject across every bank,
 * config order. (a) $chosen (metadata payFromAccount {connection, number}, set by the owner;
 * null = none) -> that account while it is still a candidate, else a problem, never another
 * account; (b) exactly one candidate with paysEfaktura -> it, two or more -> a problem; (c)
 * none flagged -> the first candidate; none -> a problem. $payAccounts: bankPayAccounts()
 * (null = the worker could not be asked).
 * -> [payFrom {connection, number (the config's text), name, chosen} | null, problem | null].
 */
function bankEfakturaPayFrom(?array $payAccounts, $subject, $chosen): array {
    if (!bankValidSubject($subject)) {
        return array(null, 'No subject yet');
    }
    if ($payAccounts === null) {
        return array(null, 'Bank worker unreachable');
    }
    $out = fn(array $a, bool $isChosen) => array(array('connection' => $a['connection'], 'number' => $a['number'], 'name' => $a['name'], 'chosen' => $isChosen), null);
    $candidates = array_values(array_filter($payAccounts, fn($a) => $a['subject'] === $subject));
    if ($chosen !== null) {
        $c = is_array($chosen) ? $chosen : array();
        foreach ($candidates as $a) {
            if (is_string($c['connection'] ?? null) && is_string($c['number'] ?? null) && $a['connection'] === $c['connection'] && $a['number'] === $c['number']) {
                return $out($a, true);
            }
        }
        return array(null, "The chosen account is no longer set up for $subject: choose again");
    }
    $flagged = array_values(array_filter($candidates, fn($a) => $a['paysEfaktura']));
    if (count($flagged) === 1) {
        return $out($flagged[0], false);
    }
    if (count($flagged) > 1) {
        return array(null, count($flagged) . " accounts pay $subject eFakturas (paysEfaktura): fix the bank config");
    }
    if (count($candidates) > 0) {
        return $out($candidates[0], false);
    }
    return array(null, "No account for $subject in any bank");
}

/**
 * The accounts an invoice may be paid from (the owner's choice, bank_invoice_pay_from): every
 * account with its subject in every bank, config order; default = the one paying it without
 * a choice (none when the config has two paysEfaktura ones). [] without a subject or when
 * the worker could not be asked. -> [{connection, number, name, default}].
 */
function bankEfakturaPayFromOptions(?array $payAccounts, $subject): array {
    if ($payAccounts === null || !bankValidSubject($subject)) {
        return array();
    }
    $default = bankEfakturaPayFrom($payAccounts, $subject, null)[0];
    $out = array();
    foreach ($payAccounts as $a) {
        if ($a['subject'] === $subject) {
            $out[] = array('connection' => $a['connection'], 'number' => $a['number'], 'name' => $a['name'],
                'default' => $default !== null && $default['connection'] === $a['connection'] && $default['number'] === $a['number']);
        }
    }
    return $out;
}

/** An API invoice with payFrom, payFromProblem and payFromOptions added ($chosen: metadata payFromAccount). */
function bankEfakturaWithPayFrom(array $invoice, ?array $payAccounts, $chosen): array {
    [$invoice['payFrom'], $invoice['payFromProblem']] = bankEfakturaPayFrom($payAccounts, $invoice['subject'], $chosen);
    $invoice['payFromOptions'] = bankEfakturaPayFromOptions($payAccounts, $invoice['subject']);
    return $invoice;
}

/**
 * Set (or with $account null remove) the owner's choice of the account that pays a filed
 * invoice: metadata payFromAccount {connection, number}, under the filing lock, the
 * metadata only (the folder name does not change). $connection = the invoice's connection
 * (the bank that saved it). The account must be a candidate (bankEfakturaPayFrom()); the
 * number is stored as the config writes it (the worker compares it as text), matched by
 * its text or its digits. -> the filed item. HttpException 404 (not saved), 409 (not filed,
 * paid, a payment with an unknown result), 400 (not a candidate), 503 (worker unreachable);
 * RuntimeException when the write fails.
 */
function bankEfakturaSetPayFrom(string $base, string $connection, string $id, ?array $account, ?array $payAccounts): array {
    return bankEfakturaLocked($base, function () use ($base, $connection, $id, $account, $payAccounts) {
        $f = bankEfakturaFiledOne($base, $connection, $id);
        if ($f === null) {
            if (isset(bankEfakturaInbox($base, $connection)[$id])) {
                throw new HttpException('Pick a subject first.', 409);
            }
            throw new HttpException('No saved eFaktura ' . $id . ' at ' . $connection . '.', 404);
        }
        $m = $f['meta'];
        if (($m['paidBy'] ?? null) !== null) {
            throw new HttpException('This invoice is paid.', 409);
        }
        if (bankPaymentUnresolved($m) !== null) {
            throw new HttpException('A payment of this invoice has an unknown result: check the bank first.', 409);
        }
        if ($account === null) {
            if (!array_key_exists('payFromAccount', $m)) {
                return $f;
            }
            unset($m['payFromAccount']);
        } else {
            if ($payAccounts === null) {
                throw new HttpException('Bank worker unreachable.', 503);
            }
            $digits = bankAccountDigits($account['number'] ?? null);
            $hit = null;
            foreach ($payAccounts as $a) {
                if ($a['subject'] === ($m['subject'] ?? null) && $a['connection'] === ($account['connection'] ?? null)
                    && ($a['number'] === ($account['number'] ?? null) || ($digits !== null && bankAccountDigits($a['number']) === $digits))) {
                    $hit = $a;
                    break;
                }
            }
            if ($hit === null) {
                throw new HttpException('That account is not set up for ' . ($m['subject'] ?? '?') . ': choose one of the payFromOptions.', 400);
            }
            $m['payFromAccount'] = array('connection' => $hit['connection'], 'number' => $hit['number']);
        }
        bankEfakturaWriteMeta($f['dir'], $m);
        $f['meta'] = $m;
        return $f;
    });
}

/** The worker's /connections entries by id (one call; worker order), null when unreachable. */
function bankWorkerConnections(): ?array {
    $res = bankWorker('GET', '/connections');
    if ($res['code'] !== 200 || !is_array($res['json'])) {
        return null;
    }
    $out = array();
    foreach ($res['json'] as $c) {
        if (is_array($c) && bankValidConnectionId($c['id'] ?? null) && !isset($out[$c['id']])) {
            $out[$c['id']] = $c;
        }
    }
    return $out;
}

/** The entry of a connection in bankWorkerConnections() (array() if not listed), null when unreachable ($conns null). */
function bankConnectionIn(?array $conns, string $connection): ?array {
    return $conns === null ? null : ($conns[$connection] ?? array());
}

/** The worker's /connections entry of a connection (array() if not listed), null when unreachable. */
function bankWorkerConnection(string $connection): ?array {
    return bankConnectionIn(bankWorkerConnections(), $connection);
}

/** The configured accounts of a /connections entry ([] if none), null when the worker was unreachable (entry null). */
function bankConnectionAccounts(?array $conn): ?array {
    return $conn === null ? null : (is_array($conn['accounts'] ?? null) ? $conn['accounts'] : array());
}

/** The configured accounts of a connection from the worker's /connections ([] if not listed), null when unreachable. */
function bankWorkerAccounts(string $connection): ?array {
    return bankConnectionAccounts(bankWorkerConnection($connection));
}

// --- the account list of a connection (GET accounts) -------------------------
// accounts/<connection>.json = {connection, fetchedAt, accounts} is written by the
// worker after each accounts job (store.ts saveAccounts()), so the list is there
// while signed out or with the worker down.

/** The saved accounts file of a connection: {fetchedAt, accounts}, null when there is none (or not a real file, or unreadable). */
function bankSavedAccounts(string $connection): ?array {
    if (!bankValidConnectionId($connection)) {
        return null;
    }
    $dir = bankDataDir() . '/accounts';
    $file = $dir . '/' . $connection . '.json';
    if (!bankRealDir($dir) || !bankRealFile($file)) {
        return null;
    }
    try {
        $data = json_decode((string)file_get_contents($file), true);
    } catch (Throwable $e) {
        return null;
    }
    if (!is_array($data) || !is_array($data['accounts'] ?? null)) {
        return null;
    }
    return array(
        'fetchedAt' => is_string($data['fetchedAt'] ?? null) ? $data['fetchedAt'] : null,
        'accounts' => array_values(array_filter($data['accounts'], fn($a) => is_array($a) && is_string($a['number'] ?? null) && $a['number'] !== '')),
    );
}

/** An account number: digits in groups split by single dots or spaces (1234.56.78901, 12345678901, 1234 56 78901). */
function bankIsAccountNumber(string $number): bool {
    return preg_match('/^\d+(?:[. ]\d+)*$/', trim($number)) === 1;
}

/**
 * The key account numbers are matched on: an account number's digits (1234.56.78901 =
 * 12345678901); anything else only as itself, lowercased. The worker's accounts.ts
 * accountKeyOf, the same rule.
 */
function bankAccountKey(string $number): string {
    return bankIsAccountNumber($number) ? (string)preg_replace('/\D/', '', $number) : strtolower(trim($number));
}

/** 11 digits -> NNNN.NN.NNNNN (how the worker writes account numbers); anything else as given. */
function bankFormatAccountNumber(string $number): string {
    $d = (string)preg_replace('/\s/', '', $number);
    return preg_match('/^\d{11}$/', $d) === 1 ? substr($d, 0, 4) . '.' . substr($d, 4, 2) . '.' . substr($d, 6) : trim($number);
}

/**
 * The account list of a connection: the saved accounts job result (fetched: true;
 * numbers as saved; configured ones written NNNN.NN.NNNNN for 11 digits;
 * the worker lists every account the bank reports, not only configured ones) in its
 * order, then configured accounts not in it, then account numbers that only have
 * transaction files (name null). configured: in the worker's config ($configured
 * null = unknown: the worker was unreachable, none is configured), matched on
 * bankAccountKey(). An account the config marks `ignore: true` is left out of all
 * three. Config fills in name (over the bank's), subject and paysEfaktura (a
 * configured account's subject only from the config; none = "no subject" in the
 * app, never a pay-from account); balance and currency come only from the saved fetch.
 */
function bankAccountList(?array $saved, ?array $configured, array $fileAccounts): array {
    $config = array();
    $ignored = array();
    foreach ($configured ?? array() as $c) {
        if (!is_array($c) || !is_string($c['number'] ?? null) || $c['number'] === '') {
            continue;
        }
        $k = bankAccountKey($c['number']);
        if (($c['ignore'] ?? false) === true) {
            $ignored[$k] = true;
        } elseif (!isset($config[$k])) {
            $config[$k] = $c;
        }
    }
    $row = function (string $number, ?array $fetched) use ($config): array {
        $c = $config[bankAccountKey($number)] ?? null;
        $r = array('number' => $number, 'name' => null);
        foreach (array($c, $fetched) as $src) {
            if ($r['name'] === null && is_string($src['name'] ?? null) && $src['name'] !== '') {
                $r['name'] = $src['name'];
            }
        }
        $balance = $fetched['balance'] ?? null;
        if (is_int($balance) || is_float($balance)) {
            $r['balance'] = $balance;
        }
        if (is_string($fetched['currency'] ?? null)) {
            $r['currency'] = $fetched['currency'];
        }
        $subject = $c !== null ? ($c['subject'] ?? null) : ($fetched['subject'] ?? null);
        if (bankValidSubject($subject)) {
            $r['subject'] = $subject;
        }
        if (is_bool($c['paysEfaktura'] ?? null)) {
            $r['paysEfaktura'] = $c['paysEfaktura'];
        }
        $r['configured'] = $c !== null;
        $r['fetched'] = $fetched !== null;
        return $r;
    };
    $out = array();
    $listed = array(); // bankAccountKey => true
    $add = function (string $number, ?array $fetched, bool $byKey) use (&$out, &$listed, $ignored, $row): void {
        $k = bankAccountKey($number);
        if (isset($ignored[$k]) || isset($out[$number]) || ($byKey && isset($listed[$k]))) {
            return;
        }
        $out[$number] = $row($number, $fetched);
        $listed[$k] = true;
    };
    foreach ($saved['accounts'] ?? array() as $a) {
        $add($a['number'], $a, false);
    }
    foreach ($config as $c) {
        $add(bankFormatAccountNumber($c['number']), null, true);
    }
    foreach ($fileAccounts as $number) {
        $add((string)$number, null, true); // a directory of an account already listed (another spelling) is that account
    }
    return array_values($out);
}

// --- paying eFakturas (the pay job runs in the worker; the same rules here, for the app) ---

/** Input kinds of the pay job's own questions: their data (answer token, signing text) is for the app only. */
const BANK_PAY_INPUT_KINDS = array('approve-payment', 'confirm-duplicate');

/**
 * A job as shown over MCP: the data of every input-needed event (the pay job's questions:
 * approve-payment, confirm-duplicate) replaced by {redacted: true}: its answer token is for
 * the app only, and the signing text holds accounts and amounts. Kind and prompt stay, so
 * MCP sees that the app must answer.
 */
function bankJobForMcp(array $job): array {
    if (is_array($job['events'] ?? null)) {
        foreach ($job['events'] as $i => $e) {
            if (is_array($e) && ($e['type'] ?? null) === 'input-needed' && array_key_exists('data', $e)) {
                $job['events'][$i]['data'] = array('redacted' => true);
            }
        }
    }
    return $job;
}

/** The worker's payments.ts MAX_BATCH, DEFAULT_MAX_PAYMENT_NOK, DEFAULT_MAX_BATCH_NOK. */
const BANK_PAY_MAX_BATCH = 20;
const BANK_PAY_DEFAULT_MAX_PAYMENT_NOK = 50000;
const BANK_PAY_DEFAULT_MAX_BATCH_NOK = 100000;
/** Marker states that are resolved (payments.ts unresolvedMarker): payable again. */
const BANK_PAY_RESOLVED = array('failed', 'cleared');

/**
 * The pay limits of a /connections entry (null = worker unreachable): {canPay (feature
 * payments), maxPaymentNok, maxBatchNok (the worker's, else the defaults), maxBatch,
 * canPayManual (feature manualPayments), canPayMessage (feature manualPaymentsMessage)}.
 */
function bankPayLimits(?array $conn): array {
    $num = fn($v, $d) => (is_int($v) || is_float($v)) && $v > 0 ? $v : $d;
    return array(
        'canPay' => is_array($conn) && in_array('payments', is_array($conn['features'] ?? null) ? $conn['features'] : array(), true),
        'maxPaymentNok' => $num($conn['maxPaymentNok'] ?? null, BANK_PAY_DEFAULT_MAX_PAYMENT_NOK),
        'maxBatchNok' => $num($conn['maxBatchNok'] ?? null, BANK_PAY_DEFAULT_MAX_BATCH_NOK),
        'maxBatch' => BANK_PAY_MAX_BATCH,
        // Manual invoices (job payManual): feature manualPayments; with a message instead of a KID also manualPaymentsMessage.
        'canPayManual' => is_array($conn) && in_array('manualPayments', is_array($conn['features'] ?? null) ? $conn['features'] : array(), true),
        'canPayMessage' => is_array($conn) && in_array('manualPaymentsMessage', is_array($conn['features'] ?? null) ? $conn['features'] : array(), true),
    );
}

/** A Norwegian account number (11 digits, maybe split by dots or spaces) -> its digits, else null (payments.ts accountDigits). */
function bankAccountDigits($text): ?string {
    if (!is_string($text) || preg_match('/^[0-9. ]+$/D', trim($text)) !== 1) {
        return null;
    }
    $d = str_replace(array('.', ' '), '', trim($text));
    return preg_match('/^\d{11}$/D', $d) === 1 ? $d : null;
}

/** A NOK amount in whole øre, or null (1.005, not a number). */
function bankToOre($amount): ?int {
    if ((!is_int($amount) && !is_float($amount)) || !is_finite((float)$amount)) {
        return null;
    }
    $ore = (int)round($amount * 100);
    return abs($amount * 100 - $ore) < 1e-6 ? $ore : null;
}

/**
 * The payment marker of an invoice's metadata when its outcome is not resolved (state not
 * failed/cleared, also one without a state: payments.ts unresolvedMarker): the worker
 * refuses to pay it again. Else null.
 */
function bankPaymentUnresolved(?array $meta): ?array {
    $mk = is_array($meta) ? ($meta['payment'] ?? null) : null;
    if ($mk === null) {
        return null;
    }
    if (!is_array($mk)) {
        return array();
    }
    return in_array($mk['state'] ?? null, BANK_PAY_RESOLVED, true) ? null : $mk;
}

/**
 * A filed invoice's document for paying (invoices.ts filedForPayment): every listed
 * "NN <title>.pdf" of a multi-document invoice, else faktura.pdf of kind pdf/html-print.
 */
function bankEfakturaHasPayDocument(array $item): bool {
    $meta = $item['meta'];
    if (bankIsManual($meta)) {
        // A manual invoice: its one document as the form stored it (invoices.ts MANUAL_DOC_EXTS).
        foreach (BANK_MANUAL_DOC_EXTS as $ext) {
            if (bankRealFile("{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$ext")) {
                return true;
            }
        }
        return false;
    }
    if (is_array($meta) && array_key_exists('documents', $meta)) {
        $docs = $meta['documents'];
        if (!is_array($docs) || count($docs) === 0) {
            return false;
        }
        foreach ($docs as $d) {
            if (!is_array($d) || !is_string($d['file'] ?? null) || preg_match(BANK_EFAKTURA_DOC_FILE_RE, $d['file']) !== 1 || !bankRealFile("{$item['dir']}/{$d['file']}")) {
                return false;
            }
        }
        return true;
    }
    return in_array(bankEfakturaKind($meta), array('pdf', 'html-print'), true) && bankRealFile("{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . '.pdf');
}

/**
 * Whether one invoice may go in a pay batch, by the worker's rules (payments.ts buildBatch):
 * filed (subject), not paid, no unresolved payment marker, not filed twice ($item filedTwice),
 * not also in any bank's inbox, its document, the banks agree on it (bankMismatch), an account to pay from, whose bank
 * can pay (feature payments), with 11 digits, NOK, amount > 0 in whole øre and at most that
 * bank's maxPaymentNok, a due date, a KID, an 11-digit account to pay to. $invoice is the API
 * item (bankMismatch, payFrom/payFromProblem); $limitsByConn: bankPayLimits() per connection;
 * $inInbox: an inbox copy of it exists. -> [payable, reason | null]. The worker checks all of
 * it again when it pays: this only decides what the app offers.
 */
function bankEfakturaPayable(array $item, array $invoice, array $limitsByConn, bool $inInbox): array {
    $m = $item['meta'];
    $no = fn(string $why) => array(false, $why);
    if (!is_array($m)) {
        return $no('The saved metadata cannot be read.');
    }
    if (($m['paidBy'] ?? null) !== null) {
        return $no('Already paid.');
    }
    if ($item['where'] !== 'filed' || !bankValidSubject($m['subject'] ?? null)) {
        return $no('Not filed yet: pick a subject first.');
    }
    $open = bankPaymentUnresolved($m);
    if ($open !== null) {
        $at = is_string($open['startedAt'] ?? null) ? $open['startedAt'] : '(time unknown)';
        return $no("A payment of this invoice was started $at and its result is unknown: check the bank's outgoing payments.");
    }
    if (!empty($item['filedTwice'])) {
        return $no('Filed twice: check it by hand.');
    }
    if ($inInbox) {
        return $no('Also in the inbox: check it by hand.');
    }
    if (!bankEfakturaHasPayDocument($item)) {
        return $no('No saved document (PDF): only invoices with their document are paid.');
    }
    $differ = array_column(is_array($invoice['bankMismatch'] ?? null) ? $invoice['bankMismatch'] : array(), 'field');
    if (count($differ) > 0) {
        return $no('The banks disagree on ' . implode(', ', $differ) . ': check the invoice in each bank.');
    }
    $from = $invoice['payFrom'] ?? null;
    if (!is_array($from)) {
        return $no(is_string($invoice['payFromProblem'] ?? null) ? $invoice['payFromProblem'] . '.' : 'No account to pay from.');
    }
    $limits = $limitsByConn[$from['connection'] ?? ''] ?? null;
    if (!is_array($limits) || $limits['canPay'] !== true) {
        return $no(($from['connection'] ?? '?') . ' cannot pay eFakturas from Personal Dashboard yet.');
    }
    if (bankAccountDigits($from['number'] ?? null) === null) {
        return $no('Bad account to pay from (' . ($from['name'] ?? 'the config') . ').');
    }
    if (($m['currency'] ?? null) !== 'NOK') {
        return $no('Not in NOK.');
    }
    $ore = bankToOre($m['amount'] ?? null);
    if ($ore === null || $ore <= 0) {
        return $no('No amount to pay.');
    }
    if ($ore > $limits['maxPaymentNok'] * 100) {
        return $no('Over the limit of ' . bankEfakturaAmountText($limits['maxPaymentNok']) . ' kr per payment.');
    }
    if (!bankValidDay($m['dueDate'] ?? null)) {
        return $no('No due date.');
    }
    $kid = $m['kid'] ?? null;
    if ($kid === null || $kid === '') {
        return $no('No KID: only payments with a KID can be made here.');
    }
    if (!is_string($kid) || preg_match('/^\d{1,25}$/D', $kid) !== 1) {
        return $no('Bad KID.');
    }
    if (bankAccountDigits($m['creditAccount'] ?? null) === null) {
        return $no('No account to pay to.');
    }
    return array(true, null);
}

/**
 * One invoice for the API: the list item, payFrom/payFromProblem/payFromOptions (across
 * every bank, R4), payable/notPayableReason (the pay-from bank's limits and feature
 * payments; the inbox of every bank). $conns: bankWorkerConnections() (null = unreachable).
 */
function bankEfakturaApiItem(string $base, array $item, ?array $conns, ?array $paidAccounts = null): array {
    $invoice = bankEfakturaWithPayFrom(bankEfakturaListItem($item), bankPayAccounts($conns), is_array($item['meta']) ? ($item['meta']['payFromAccount'] ?? null) : null);
    $id = (string)($item['meta']['eInvoiceId'] ?? '');
    $inInbox = false;
    if ($item['where'] === 'filed' && bankValidEInvoiceId($id)) {
        foreach (bankEfakturaInboxConnections($base) as $c) {
            $inInbox = $inInbox || file_exists("$base/inbox/$c/$id/" . BANK_EFAKTURA_META);
        }
    }
    if ($item['where'] === 'filed' && !array_key_exists('filedTwice', $item)) {
        $item['filedTwice'] = bankValidEInvoiceId($id) && bankEfakturaFiledTwice($base, $id);
    }
    $limitsByConn = array();
    foreach ($conns ?? array() as $c => $conn) {
        $limitsByConn[$c] = bankPayLimits($conn);
    }
    if (bankIsManual($item['meta'])) {
        [$invoice['payable'], $invoice['notPayableReason']] = bankManualPayable($item, $invoice, $limitsByConn);
        // Informational (call 3): no paid filed invoice went to this account yet.
        $to = bankAccountDigits($item['meta']['creditAccount'] ?? null);
        $paidAccounts ??= bankPaidAccounts(iterator_to_array(bankEfakturaFiledAll($base), false));
        $invoice['firstToAccount'] = $to !== null && !isset($paidAccounts[$to]);
        return $invoice;
    }
    [$invoice['payable'], $invoice['notPayableReason']] = bankEfakturaPayable($item, $invoice, $limitsByConn, $inInbox);
    return $invoice;
}

// --- manual invoices -----------------------------------------------------------------
//
// Invoices that are not eFaktura (paper, email, EHF), entered in the app's form: filed like
// eFakturas (same folders, names, NOT-PAID - prefix, pull) with metadata kind "manual", no
// connection and one document faktura.pdf|jpg|png, or none (metadata noDocument: true;
// e.g. an account transfer has no invoice document). Paid by the job payManual (the worker's
// buildManualBatch; bankManualPayable() shows the same rules).

/** The URL segment of manual invoices in invoice/<c>/<id>/... (no bank; the worker refuses a connection named so). */
const BANK_MANUAL_SEGMENT = 'manual';
const BANK_MANUAL_DOC_EXTS = array('pdf', 'jpg', 'png');
const BANK_MANUAL_MAX_BYTES = 20 * 1024 * 1024;
const BANK_MANUAL_MAX_MESSAGE = 140;
const BANK_MANUAL_MAX_SENDER = 120;
const BANK_MANUAL_ID_RE = '/^m-[a-z2-7]{12}$/D';

function bankIsManual($meta): bool {
    return is_array($meta) && ($meta['kind'] ?? null) === 'manual';
}

/**
 * A manual invoice saved without a document on purpose ("No document";
 * e.g. an account transfer): metadata noDocument true. Such a folder holds only
 * metadata.json; it is payable without a document (payments.ts buildManualBatch the same).
 */
function bankManualNoDocument($meta): bool {
    return bankIsManual($meta) && ($meta['noDocument'] ?? false) === true;
}

/** A Norwegian account number with a right mod 11 check digit (payments.ts accountCheckOk). */
function bankAccountCheckOk($text): bool {
    $d = bankAccountDigits($text);
    if ($d === null) {
        return false;
    }
    $sum = 0;
    foreach (array(5, 4, 3, 2, 7, 6, 5, 4, 3, 2) as $i => $w) {
        $sum += $w * (int)$d[$i];
    }
    $r = $sum % 11;
    $check = $r === 0 ? 0 : 11 - $r;
    return $check !== 10 && $check === (int)$d[10];
}

/** A KID of 2-25 digits whose last digit is a mod 10 (Luhn) or mod 11 check digit (payments.ts kidCheckOk). */
function bankKidCheckOk($text): bool {
    if (!is_string($text) || preg_match('/^\d{2,25}$/D', $text) !== 1) {
        return false;
    }
    $body = substr($text, 0, -1);
    $last = (int)substr($text, -1);
    $luhn = 0;
    $m11 = 0;
    for ($i = strlen($body) - 1, $k = 0; $i >= 0; $i--, $k++) {
        $x = (int)$body[$i];
        $m11 += $x * (2 + ($k % 6));
        if ($k % 2 === 0) {
            $x *= 2;
            if ($x > 9) {
                $x -= 9;
            }
        }
        $luhn += $x;
    }
    $c10 = (10 - ($luhn % 10)) % 10;
    $r = $m11 % 11;
    $c11 = $r === 0 ? 0 : 11 - $r;
    return $last === $c10 || ($c11 !== 10 && $last === $c11);
}

/** A message as compared (payments.ts messageText): whitespace runs collapsed, trimmed; null when empty. */
function bankManualMessageText($text): ?string {
    if (!is_string($text)) {
        return null;
    }
    $t = trim((string)preg_replace('/\s+/u', ' ', $text));
    return $t === '' ? null : $t;
}

/** A message the form accepts (payments.ts messageOk): 1-140 characters, no control characters. */
function bankManualMessageOk($text): bool {
    $t = bankManualMessageText($text);
    return $t !== null && mb_check_encoding($t, 'UTF-8') && mb_strlen($t, 'UTF-8') <= BANK_MANUAL_MAX_MESSAGE
        && preg_match('/[\x00-\x1f\x7f]/', (string)$text) !== 1;
}

/** An amount from the form: a number, or a text "1 234,50" / "1234.50"; -> øre or null. */
function bankManualAmountOre($v): ?int {
    if (is_string($v)) {
        $t = str_replace(array(' ', "\u{a0}"), '', trim($v));
        if (preg_match('/^\d+(?:[.,]\d{1,2})?$/D', $t) !== 1) {
            return null;
        }
        $v = (float)str_replace(',', '.', $t);
    }
    return bankToOre($v);
}

/**
 * The form's fields (an array, from JSON) -> {fields, errors}. fields: {sender {name, orgNo},
 * amount (NOK), dueDate, kid|null, message|null, creditAccount (11 digits), subject}; errors:
 * [field => text] (empty = valid). Rules (the app's efManualErrors() the same): sender name
 * required (max 120, one line); org no optional, 9 digits; account to pay to 11 digits
 * (dots/spaces allowed) with a right mod 11 check digit; exactly one of a KID (2-25 digits,
 * spaces allowed, mod 10 or mod 11) or a message (max 140); amount > 0 in whole øre, at most
 * 10 000 000; a due date; a subject.
 */
function bankManualValidate($in): array {
    $in = is_array($in) ? $in : array();
    $errors = array();
    $name = is_string($in['senderName'] ?? null) ? trim((string)preg_replace('/\s+/u', ' ', $in['senderName'])) : '';
    if ($name === '' || !mb_check_encoding($name, 'UTF-8') || preg_match('/[\x00-\x1f\x7f]/', $name) === 1) {
        $errors['senderName'] = 'Sender name is required.';
    } elseif (mb_strlen($name, 'UTF-8') > BANK_MANUAL_MAX_SENDER) {
        $errors['senderName'] = 'Sender name is at most ' . BANK_MANUAL_MAX_SENDER . ' characters.';
    }
    $org = $in['senderOrgNo'] ?? null;
    $org = is_string($org) ? str_replace(' ', '', trim($org)) : $org;
    if ($org === '' || $org === null) {
        $org = null;
    } elseif (!is_string($org) || preg_match('/^\d{9}$/D', $org) !== 1) {
        $errors['senderOrgNo'] = 'Org no is 9 digits.';
    }
    $account = bankAccountDigits($in['creditAccount'] ?? null);
    if ($account === null) {
        $errors['creditAccount'] = 'Account to pay to is 11 digits.';
    } elseif (!bankAccountCheckOk($account)) {
        $errors['creditAccount'] = 'Account to pay to: the check digit is wrong (a typo?).';
    }
    $kid = $in['kid'] ?? null;
    $kid = is_string($kid) ? str_replace(' ', '', trim($kid)) : $kid;
    $kid = $kid === '' ? null : $kid;
    $msg = $in['message'] ?? null;
    $msg = is_string($msg) ? bankManualMessageText($msg) : $msg;
    if ($kid !== null && $msg !== null) {
        $errors['kid'] = 'Give a KID or a message, not both.';
    } elseif ($kid === null && $msg === null) {
        $errors['kid'] = 'Give a KID or a message.';
    } elseif ($kid !== null && (!is_string($kid) || preg_match('/^\d{2,25}$/D', $kid) !== 1)) {
        $errors['kid'] = 'KID is 2 to 25 digits.';
    } elseif ($kid !== null && !bankKidCheckOk($kid)) {
        $errors['kid'] = 'KID: the check digit is wrong (a typo?).';
    } elseif ($msg !== null && !bankManualMessageOk($in['message'])) {
        $errors['message'] = 'Message is at most ' . BANK_MANUAL_MAX_MESSAGE . ' characters, one line.';
    }
    $ore = bankManualAmountOre($in['amount'] ?? null);
    if ($ore === null || $ore <= 0) {
        $errors['amount'] = 'Amount is a number of kroner above 0 (at most two decimals).';
    } elseif ($ore > 1000000000) {
        $errors['amount'] = 'Amount is too large.';
    }
    $due = $in['dueDate'] ?? null;
    if (!bankValidDay($due)) {
        $errors['dueDate'] = 'Due date is required (YYYY-MM-DD).';
    }
    $subject = $in['subject'] ?? null;
    if (!bankValidSubject($subject)) {
        $errors['subject'] = 'Pick a subject.';
    }
    $fields = array(
        'sender' => array('name' => $name, 'orgNo' => $org),
        'amount' => $ore === null ? null : ($ore % 100 === 0 ? intdiv($ore, 100) : $ore / 100),
        'currency' => 'NOK',
        'dueDate' => $due,
        'kid' => $kid,
        'message' => $msg,
        'creditAccount' => $account,
        'subject' => $subject,
    );
    return array('fields' => $fields, 'errors' => $errors);
}

/** The document's type by its first bytes (never its name): pdf, jpg or png; null otherwise. */
function bankManualDocType(string $file): ?string {
    try {
        $h = fopen($file, 'rb');
        $head = (string)fread($h, 8);
        fclose($h);
    } catch (Throwable $e) {
        return null;
    }
    if (str_starts_with($head, '%PDF-')) {
        return 'pdf';
    }
    if (str_starts_with($head, "\xFF\xD8\xFF")) {
        return 'jpg';
    }
    if ($head === "\x89PNG\r\n\x1a\n") {
        return 'png';
    }
    return null;
}

/** A new manual invoice id: m- and 12 random base32 characters (a-z, 2-7). */
function bankManualNewId(): string {
    $abc = 'abcdefghijklmnopqrstuvwxyz234567';
    $id = 'm-';
    foreach (str_split(random_bytes(12)) as $b) {
        $id .= $abc[ord($b) % 32];
    }
    return $id;
}

/** Whether a manual invoice may be edited or deleted: not paid, and no payment marker or one that is failed / cleared (payable again). */
function bankManualEditable($meta): bool {
    if (!bankIsManual($meta) || ($meta['paidBy'] ?? null) !== null) {
        return false;
    }
    // A payment marker: only one that left it payable again (failed, cleared) allows a change.
    $mk = $meta['payment'] ?? null;
    return $mk === null || (is_array($mk) && in_array($mk['state'] ?? null, BANK_PAY_RESOLVED, true));
}

/**
 * Filed invoices (paid or not, either kind) with the same account to pay to, amount and KID
 * (or message, compared as bankManualMessageText(), any case) as $fields, other than $exceptId:
 * [{eInvoiceId, kind, sender, dueDate, paid}]. The form warns about them first (call 6).
 */
function bankManualDuplicates(string $base, array $fields, ?string $exceptId = null): array {
    $out = array();
    $ore = bankToOre($fields['amount'] ?? null);
    foreach (bankEfakturaFiledAll($base) as $f) {
        $m = $f['meta'] ?? null;
        if (!empty($f['old']) || !is_array($m) || ($m['eInvoiceId'] ?? null) === $exceptId) {
            continue;
        }
        if (bankAccountDigits($m['creditAccount'] ?? null) !== $fields['creditAccount'] || bankToOre($m['amount'] ?? null) !== $ore) {
            continue;
        }
        $kid = is_string($m['kid'] ?? null) ? str_replace(' ', '', $m['kid']) : null;
        $msg = bankManualMessageText($m['message'] ?? null);
        $same = $fields['kid'] !== null
            ? $kid === $fields['kid']
            : $msg !== null && mb_strtolower($msg, 'UTF-8') === mb_strtolower((string)$fields['message'], 'UTF-8');
        if ($same) {
            $out[] = array('eInvoiceId' => $m['eInvoiceId'] ?? null, 'kind' => bankIsManual($m) ? 'manual' : 'efaktura',
                'sender' => is_array($m['sender'] ?? null) ? ($m['sender']['name'] ?? null) : null, 'dueDate' => $m['dueDate'] ?? null, 'paid' => bankEfakturaPaid($m));
        }
    }
    return $out;
}

/** The accounts paid to (digits => true) among filed items: their paid ones' creditAccount. */
function bankPaidAccounts(array $items): array {
    $out = array();
    foreach ($items as $f) {
        $m = $f['meta'] ?? null;
        if (empty($f['old']) && is_array($m) && bankEfakturaPaid($m) && ($d = bankAccountDigits($m['creditAccount'] ?? null)) !== null) {
            $out[$d] = true;
        }
    }
    return $out;
}

/** The category folder of the sender's rule; $rules null (unreadable) -> $keep. */
function bankManualFolder(?array $rules, array $sender, ?string $keep): ?string {
    return $rules === null ? $keep : (bankEfakturaRuleFor($rules, $sender)['folder'] ?? null);
}

/**
 * Save a new manual invoice (under the filing lock): the document ($doc, a file of type
 * $docType: pdf|jpg|png; null: none, metadata noDocument true) and metadata.json go into a
 * hidden folder in invoices/, which is then filed in one rename (bankEfakturaMove:
 * [<folder>/]<subject>/<yyyy>/NOT-PAID - ...).
 * -> {item} or, when a filed invoice looks the same and $allowDuplicate is false,
 * {duplicates} (nothing saved). RuntimeException when it cannot be filed (nothing left).
 */
function bankManualCreate(string $invoices, array $fields, ?string $doc, ?string $docType, string $device, ?array $rules, bool $allowDuplicate, ?string $now = null): array {
    if ($doc !== null && !in_array($docType, BANK_MANUAL_DOC_EXTS, true)) {
        throw new RuntimeException('Bad document type.');
    }
    bankMkdir($invoices);
    $base = realpath($invoices);
    return bankEfakturaLocked($base, function () use ($base, $fields, $doc, $docType, $device, $rules, $allowDuplicate, $now) {
        if (!$allowDuplicate && ($dups = bankManualDuplicates($base, $fields)) !== array()) {
            return array('duplicates' => $dups);
        }
        $id = bankManualNewId();
        $meta = array('kind' => 'manual', 'eInvoiceId' => $id, 'sender' => $fields['sender'], 'amount' => $fields['amount'], 'currency' => 'NOK',
            'dueDate' => $fields['dueDate'], 'kid' => $fields['kid'], 'message' => $fields['message'], 'creditAccount' => $fields['creditAccount'],
            'subject' => $fields['subject'], 'subjectBy' => 'picked', 'createdAt' => $now ?? gmdate('Y-m-d\TH:i:s\Z'), 'createdByDevice' => $device);
        if ($doc === null) {
            $meta['noDocument'] = true;
        }
        $tmp = "$base/.manual-$id.tmp";
        try {
            bankMkdir($tmp);
            if ($doc !== null && !copy($doc, "$tmp/" . BANK_EFAKTURA_DOC_STEM . ".$docType")) {
                throw new RuntimeException('Cannot store the document.');
            }
            $item = bankEfakturaMove($base, array('dir' => $tmp, 'meta' => $meta, 'where' => 'inbox'), $fields['subject'], 'picked', null,
                bankManualFolder($rules, $fields['sender'], null));
        } catch (Throwable $e) {
            if (is_dir($tmp)) {
                bankRmTree($tmp);
            }
            throw $e instanceof RuntimeException ? $e : new RuntimeException('Cannot save the manual invoice: ' . $e->getMessage(), 0, $e);
        }
        return array('item' => $item);
    });
}

/** The filed manual invoice with this id, or null (call under the lock). */
function bankManualFind(string $base, string $id): ?array {
    return preg_match(BANK_MANUAL_ID_RE, $id) === 1 ? bankEfakturaFiledOne($base, BANK_MANUAL_SEGMENT, $id) : null;
}

/** HttpException unless the manual invoice may be changed (404 none, 409 paid or a payment started). */
function bankManualRequireEditable(?array $f, string $id): array {
    if ($f === null || !bankIsManual($f['meta'])) {
        throw new HttpException('No manual invoice ' . $id . '.', 404);
    }
    if (!bankManualEditable($f['meta'])) {
        throw new HttpException('This invoice is paid or a payment of it was started: it can no longer be changed.', 409);
    }
    return $f;
}

/**
 * Edit a manual invoice (under the filing lock): new fields (and a new document when $doc is
 * given; $removeDocument: no document any more, noDocument true and its file removed; neither:
 * the document, or having none, is kept), moved/renamed with bankEfakturaMove (all or nothing;
 * a new subject drops the pay-from choice). Only while unpaid and without a payment marker.
 * -> {item} or {duplicates}.
 */
function bankManualEdit(string $base, string $id, array $fields, ?string $doc, ?string $docType, string $device, ?array $rules, bool $allowDuplicate, ?string $now = null, bool $keepSubject = false, bool $removeDocument = false): array {
    if ($doc !== null && !in_array($docType, BANK_MANUAL_DOC_EXTS, true)) {
        throw new RuntimeException('Bad document type.');
    }
    if ($doc !== null && $removeDocument) {
        throw new RuntimeException('A new document or none, not both.');
    }
    return bankEfakturaLocked($base, function () use ($base, $id, $fields, $doc, $docType, $device, $rules, $allowDuplicate, $now, $keepSubject, $removeDocument) {
        $f = bankManualRequireEditable(bankManualFind($base, $id), $id);
        // Over MCP the subject (it decides the paying account) stays: only the app changes it.
        if ($keepSubject && $fields['subject'] !== ($f['meta']['subject'] ?? null)) {
            throw new HttpException('The subject of a manual invoice (it decides the account that pays it) is changed only in the Personal Dashboard app: send its current subject.', 400,
                array('errors' => array('subject' => 'Changed only in the Personal Dashboard app.')));
        }
        if (!$allowDuplicate && ($dups = bankManualDuplicates($base, $fields, $id)) !== array()) {
            return array('duplicates' => $dups);
        }
        $meta = $f['meta'];
        foreach (array('sender', 'amount', 'currency', 'dueDate', 'kid', 'message', 'creditAccount') as $k) {
            $meta[$k] = $fields[$k];
        }
        $meta['editedAt'] = $now ?? gmdate('Y-m-d\TH:i:s\Z');
        $meta['editedByDevice'] = $device;
        if ($doc !== null) {
            unset($meta['noDocument']);
        } elseif ($removeDocument) {
            $meta['noDocument'] = true;
        }
        $newDoc = $doc === null ? null : '.' . BANK_EFAKTURA_DOC_STEM . ".new.$docType";
        if ($newDoc !== null && !copy($doc, "{$f['dir']}/$newDoc")) {
            throw new RuntimeException('Cannot store the document.');
        }
        try {
            $item = bankEfakturaMove($base, array('dir' => $f['dir'], 'meta' => $meta, 'where' => 'filed'), $fields['subject'], 'picked', null,
                bankManualFolder($rules, $fields['sender'], $f['folder']));
        } catch (Throwable $e) {
            if ($newDoc !== null && is_file("{$f['dir']}/$newDoc")) {
                unlink("{$f['dir']}/$newDoc");
            }
            throw $e;
        }
        if ($newDoc !== null) {
            $ok = false;
            try {
                $ok = !file_exists("{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$docType") || bankRealFile("{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$docType");
                $ok = $ok && rename("{$item['dir']}/$newDoc", "{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$docType");
            } catch (Throwable $e) {
                $ok = false;
            }
            if (!$ok) {
                // The new document could not take its place: undo the whole edit (old place, old metadata).
                try {
                    if (is_file("{$item['dir']}/$newDoc")) {
                        unlink("{$item['dir']}/$newDoc");
                    }
                    $by = $f['meta']['subjectBy'] ?? null;
                    bankEfakturaMove($base, array('dir' => $item['dir'], 'meta' => $f['meta'], 'where' => 'filed'), $f['subject'],
                        is_string($by) && $by !== '' ? $by : 'picked', null, $f['folder']);
                } catch (Throwable $ignored) {
                    throw new RuntimeException('Editing ' . $id . ' failed and could not be undone: check its folder by hand.');
                }
                throw new RuntimeException('Editing ' . $id . ' failed: the new document could not be stored. Nothing was changed.');
            }
            foreach (BANK_MANUAL_DOC_EXTS as $ext) {
                $old = "{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$ext";
                if ($ext !== $docType && bankRealFile($old)) {
                    unlink($old);
                }
            }
        }
        if ($removeDocument) {
            // The metadata already says "No document": a file left behind is only an extra.
            try {
                foreach (BANK_MANUAL_DOC_EXTS as $ext) {
                    $old = "{$item['dir']}/" . BANK_EFAKTURA_DOC_STEM . ".$ext";
                    if (bankRealFile($old)) {
                        unlink($old);
                    }
                }
            } catch (Throwable $e) {
                throw new RuntimeException('Edited ' . $id . ', but its document could not be removed: check its folder by hand.');
            }
        }
        return array('item' => $item);
    });
}

/** Delete a manual invoice's folder (under the filing lock), only while it may be edited. */
function bankManualDelete(string $base, string $id): array {
    return bankEfakturaLocked($base, function () use ($base, $id) {
        $f = bankManualRequireEditable(bankManualFind($base, $id), $id);
        bankRmTree($f['dir']);
        return $f;
    });
}

/**
 * Whether a manual invoice may go in a payManual batch, by the worker's buildManualBatch
 * rules in its order: filed, not paid, no unresolved marker, not filed twice, its document
 * (faktura.pdf|jpg|png) unless saved with none (noDocument), a pay-from account whose bank has feature manualPayments, with 11
 * digits, NOK, amount > 0 in whole øre and at most that bank's maxPaymentNok, a due date,
 * exactly one of a KID (check digit) or a message (and the bank can pay with one: feature
 * manualPaymentsMessage), an account to pay to with a right check digit. -> [payable, reason].
 */
function bankManualPayable(array $item, array $invoice, array $limitsByConn): array {
    $m = $item['meta'];
    $no = fn(string $why) => array(false, $why);
    if (!bankIsManual($m)) {
        return $no('Not a manual invoice.');
    }
    if (($m['paidBy'] ?? null) !== null) {
        return $no('Already paid.');
    }
    if ($item['where'] !== 'filed' || !bankValidSubject($m['subject'] ?? null)) {
        return $no('Not filed yet: pick a subject first.');
    }
    $open = bankPaymentUnresolved($m);
    if ($open !== null) {
        $at = is_string($open['startedAt'] ?? null) ? $open['startedAt'] : '(time unknown)';
        return $no("A payment of this invoice was started $at and its result is unknown: check the bank's outgoing payments.");
    }
    if (!empty($item['filedTwice'])) {
        return $no('Filed twice: check it by hand.');
    }
    if (!bankManualNoDocument($m) && !bankEfakturaHasPayDocument($item)) {
        return $no('No saved document: add the invoice document (PDF or picture), or Edit it and choose No document.');
    }
    $from = $invoice['payFrom'] ?? null;
    if (!is_array($from)) {
        return $no(is_string($invoice['payFromProblem'] ?? null) ? $invoice['payFromProblem'] . '.' : 'No account to pay from.');
    }
    $limits = $limitsByConn[$from['connection'] ?? ''] ?? null;
    if (!is_array($limits) || ($limits['canPayManual'] ?? false) !== true) {
        return $no(($from['connection'] ?? '?') . ' cannot pay manual invoices from Personal Dashboard yet.');
    }
    if (bankAccountDigits($from['number'] ?? null) === null) {
        return $no('Bad account to pay from (' . ($from['name'] ?? 'the config') . ').');
    }
    if (($m['currency'] ?? null) !== 'NOK') {
        return $no('Not in NOK.');
    }
    $ore = bankToOre($m['amount'] ?? null);
    if ($ore === null || $ore <= 0) {
        return $no('No amount to pay.');
    }
    if ($ore > $limits['maxPaymentNok'] * 100) {
        return $no('Over the limit of ' . bankEfakturaAmountText($limits['maxPaymentNok']) . ' kr per payment.');
    }
    if (!bankValidDay($m['dueDate'] ?? null)) {
        return $no('No due date.');
    }
    $kid = $m['kid'] ?? null;
    $msg = $m['message'] ?? null;
    $hasKid = $kid !== null && $kid !== '';
    $hasMsg = $msg !== null && $msg !== '';
    if ($hasKid === $hasMsg) {
        return $no($hasKid ? 'Both a KID and a message.' : 'No KID or message.');
    }
    if ($hasKid && !bankKidCheckOk($kid)) {
        return $no('Bad KID (check digit).');
    }
    if ($hasMsg && !bankManualMessageOk($msg)) {
        return $no('Bad message.');
    }
    if ($hasMsg && ($limits['canPayMessage'] ?? false) !== true) {
        return $no(($from['connection'] ?? '?') . ' cannot pay manual invoices with a message yet.');
    }
    if (!bankAccountCheckOk($m['creditAccount'] ?? null)) {
        return $no('Bad account to pay to (check digit).');
    }
    return array(true, null);
}

/**
 * The manual invoice form's request (multipart: "fields" = a JSON object, "document" = the
 * file, optional: none = "No document" on create, the document kept on an edit): -> {fields
 * (bankManualValidate), allowDuplicate, doc (the uploaded file's path or null), docType,
 * removeDocument (an edit's fields.removeDocument: true = no document any more)}. Refuses
 * (audited manual-invoice, never the values) bad JSON (400), invalid fields (400,
 * details.errors via the message), removeDocument on create, not a bool or with a document
 * (400), a document over 20 MB (413) or not a PDF, JPEG or PNG by its bytes (415).
 */
function bankManualRequest(object $device, bool $create, ?string $id = null): array {
    $audit = $id === null ? array() : array('eInvoiceId' => $id);
    $raw = $_POST['fields'] ?? null;
    $in = is_string($raw) ? json_decode($raw, true) : null;
    if (!is_array($in) || array_is_list($in)) {
        $big = ($_SERVER['CONTENT_LENGTH'] ?? 0) > BANK_MANUAL_MAX_BYTES;
        bankRefuse($device, 'manual-invoice', 'invalid', $audit + array('field' => 'fields'),
            $big ? 'The document is over 20 MB.' : 'fields must be a JSON object (multipart field "fields").', $big ? 413 : 400);
    }
    $v = bankManualValidate($in);
    if ($v['errors'] !== array()) {
        bankAudit(array('action' => 'manual-invoice', 'device' => bankDeviceLabel($device), 'outcome' => 'invalid', 'details' => $audit + array('fields' => array_keys($v['errors']))));
        throw new HttpException(implode(' ', $v['errors']), 400, array('errors' => $v['errors']));
    }
    $allow = ($in['allowDuplicate'] ?? false) === true;
    $remove = $in['removeDocument'] ?? false;
    if (!is_bool($remove) || ($create && $remove)) {
        bankRefuse($device, 'manual-invoice', 'invalid', $audit + array('field' => 'removeDocument'),
            $create ? 'removeDocument is only for an edit.' : 'removeDocument must be true or false.', 400);
    }
    $file = $_FILES['document'] ?? null;
    $err = is_array($file) ? ($file['error'] ?? UPLOAD_ERR_NO_FILE) : UPLOAD_ERR_NO_FILE;
    if ($err === UPLOAD_ERR_NO_FILE) {
        return array('fields' => $v['fields'], 'allowDuplicate' => $allow, 'doc' => null, 'docType' => null, 'removeDocument' => $remove);
    }
    if ($remove) {
        bankRefuse($device, 'manual-invoice', 'invalid', $audit + array('field' => 'document'), 'Add a new document or remove it, not both.', 400);
    }
    if (in_array($err, array(UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE), true) || ($err === UPLOAD_ERR_OK && (int)$file['size'] > BANK_MANUAL_MAX_BYTES)) {
        bankRefuse($device, 'manual-invoice', 'invalid', $audit + array('field' => 'document'), 'The document is over 20 MB.', 413);
    }
    if ($err !== UPLOAD_ERR_OK || !is_uploaded_file($file['tmp_name']) || (int)$file['size'] <= 0) {
        bankRefuse($device, 'manual-invoice', 'invalid', $audit + array('field' => 'document'), 'The document did not arrive: try again.', 400);
    }
    $type = bankManualDocType($file['tmp_name']);
    if ($type === null) {
        bankRefuse($device, 'manual-invoice', 'invalid', $audit + array('field' => 'document'), 'The document must be a PDF, JPEG or PNG.', 415);
    }
    return array('fields' => $v['fields'], 'allowDuplicate' => $allow, 'doc' => $file['tmp_name'], 'docType' => $type, 'removeDocument' => false);
}

/** The eFaktura rules of the local checkout (no fetch: the same as the list's folder check), null when unreadable. Needs git.php. */
function bankManualRules(): ?array {
    try {
        return bankEfakturaRulesParse(bankEfakturaRulesReadLocal());
    } catch (Throwable $e) {
        logPerm('BANK', 'WARN', 'eFaktura rules unreadable: ' . $e->getMessage());
        return null;
    }
}

/** 409 "looks like an invoice already filed" with details.duplicates (audited duplicate-warned). */
function bankManualDuplicateRefuse(object $device, array $dups, ?string $id): never {
    bankAudit(array('action' => 'manual-invoice', 'device' => bankDeviceLabel($device), 'outcome' => 'duplicate-warned',
        'details' => ($id === null ? array() : array('eInvoiceId' => $id)) + array('duplicates' => array_column($dups, 'eInvoiceId'))));
    throw new HttpException('An invoice with the same account, amount and KID or message is already filed: save anyway?', 409, array('duplicates' => $dups));
}

// --- manual invoices and payments over MCP--------------------
//
// bank_manual_invoice_create / _edit / _delete: the form's rules on a JSON input (the document
// as base64). bank_manual_pay / bank_efaktura_pay: a pay job with params origin 'mcp', which the
// worker takes as "no approve-payment question in the app": the owner approves each payment in
// BankID only. Guardrails (PHP here, the worker again): manual only on a connection with
// feature bankIdPerPayment; every payment and the batch at most maxMcpPaymentNok (default
// 10 000); only through /mcp or by an OAuth device (never the app's own POST job).

const BANK_MCP_DEFAULT_MAX_PAYMENT_NOK = 10000; // payments.ts DEFAULT_MAX_MCP_PAYMENT_NOK
const BANK_MCP_DEFAULT_MAX_DAILY_NOK = 20000;   // payments.ts DEFAULT_MAX_MCP_DAILY_NOK
const BANK_MANUAL_DOC_TYPES = array('application/pdf' => 'pdf', 'image/jpeg' => 'jpg', 'image/png' => 'png');
const BANK_MANUAL_TOOL_KEYS = array('eInvoiceId', 'sender', 'creditAccount', 'kid', 'message', 'amount', 'dueDate', 'subject', 'document', 'removeDocument', 'saveAnyway');

/** The document type by its first bytes (bankManualDocType() on a string): pdf, jpg, png or null. */
function bankManualDocTypeBytes(string $bytes): ?string {
    $head = substr($bytes, 0, 8);
    if (str_starts_with($head, '%PDF-')) {
        return 'pdf';
    }
    if (str_starts_with($head, "\xFF\xD8\xFF")) {
        return 'jpg';
    }
    if ($head === "\x89PNG\r\n\x1a\n") {
        return 'png';
    }
    return null;
}

/**
 * The input of bank_manual_invoice_create ($create) / _edit (a JSON object: sender {name,
 * orgNo?}, creditAccount, kid | message, amount, dueDate, subject, document? {filename,
 * contentType, base64}, removeDocument? (edit only), saveAnyway?) -> {fields
 * (bankManualValidate), allowDuplicate, doc (the document's bytes, or null when not given:
 * "No document" on create, kept on an edit), docType, removeDocument}. The form's rules: 400
 * with details.errors for invalid fields (also an unknown key: field "input"), 400 for a bad
 * document or removeDocument (on create, not a bool, or with a document), 413 over 20 MB
 * decoded, 415 when its bytes are not a PDF, JPEG or PNG or not the contentType given. Never
 * echoes a value.
 */
function bankManualToolInput($in, bool $create): array {
    $in = is_object($in) ? json_decode(json_encode($in), true) : null;
    if (!is_array($in) || ($in !== array() && array_is_list($in))) {
        throw new HttpException('The input must be an object.', 400, array('errors' => array('input' => 'The input must be an object.')));
    }
    $unknown = array_diff(array_keys($in), BANK_MANUAL_TOOL_KEYS);
    if ($unknown !== array()) {
        $msg = 'Unknown field: ' . implode(', ', array_map(fn($k) => preg_replace('/[^A-Za-z0-9_]/', '?', substr((string)$k, 0, 40)), $unknown)) . '.';
        throw new HttpException($msg, 400, array('errors' => array('input' => $msg)));
    }
    $sender = $in['sender'] ?? null;
    if (!is_array($sender) || ($sender !== array() && array_is_list($sender)) || array_diff(array_keys($sender), array('name', 'orgNo')) !== array()) {
        throw new HttpException('sender must be {name, orgNo?}.', 400, array('errors' => array('senderName' => 'sender must be {name, orgNo?}.')));
    }
    $form = array(
        'senderName' => $sender['name'] ?? null, 'senderOrgNo' => $sender['orgNo'] ?? null,
        'creditAccount' => $in['creditAccount'] ?? null, 'kid' => $in['kid'] ?? null, 'message' => $in['message'] ?? null,
        'amount' => $in['amount'] ?? null, 'dueDate' => $in['dueDate'] ?? null, 'subject' => $in['subject'] ?? null,
    );
    $v = bankManualValidate($form);
    if ($v['errors'] !== array()) {
        throw new HttpException(implode(' ', $v['errors']), 400, array('errors' => $v['errors']));
    }
    $save = $in['saveAnyway'] ?? false;
    if (!is_bool($save)) {
        throw new HttpException('saveAnyway must be true or false.', 400, array('errors' => array('saveAnyway' => 'saveAnyway must be true or false.')));
    }
    $remove = $in['removeDocument'] ?? false;
    if (!is_bool($remove) || ($create && $remove)) {
        $m = $create ? 'removeDocument is only for an edit.' : 'removeDocument must be true or false.';
        throw new HttpException($m, 400, array('errors' => array('removeDocument' => $m)));
    }
    $doc = $in['document'] ?? null;
    if ($doc === null) {
        return array('fields' => $v['fields'], 'allowDuplicate' => $save, 'doc' => null, 'docType' => null, 'removeDocument' => $remove);
    }
    $bad = fn(string $m, int $code = 400) => new HttpException($m, $code, array('errors' => array('document' => $m)));
    if ($remove) {
        throw $bad('Send a new document or removeDocument, not both.');
    }
    if (!is_array($doc) || array_diff(array_keys($doc), array('filename', 'contentType', 'base64')) !== array()) {
        throw $bad('document must be {filename, contentType, base64}.');
    }
    $name = $doc['filename'] ?? null;
    if (!is_string($name) || $name === '' || strlen($name) > 200 || !mb_check_encoding($name, 'UTF-8') || preg_match('/[\x00-\x1f\x7f]/', $name) === 1) {
        throw $bad('document.filename must be a file name (1 to 200 characters, one line).');
    }
    $ctype = $doc['contentType'] ?? null;
    if (!is_string($ctype) || !isset(BANK_MANUAL_DOC_TYPES[$ctype])) {
        throw $bad('document.contentType must be application/pdf, image/jpeg or image/png.', 415);
    }
    $b64 = $doc['base64'] ?? null;
    if (!is_string($b64) || $b64 === '') {
        throw $bad('document.base64 must be the file as base64.');
    }
    // 20 MB decoded is at most ceil(20 MB / 3) * 4 base64 characters (whitespace aside).
    if (strlen($b64) > (int)ceil(BANK_MANUAL_MAX_BYTES / 3) * 4 + 1024 * 1024) {
        throw $bad('The document is over 20 MB.', 413);
    }
    $bytes = base64_decode($b64, true);
    if (!is_string($bytes) || $bytes === '') {
        throw $bad('document.base64 is not valid base64.');
    }
    if (strlen($bytes) > BANK_MANUAL_MAX_BYTES) {
        throw $bad('The document is over 20 MB.', 413);
    }
    $type = bankManualDocTypeBytes($bytes);
    if ($type === null) {
        throw $bad('The document must be a PDF, JPEG or PNG.', 415);
    }
    if ($type !== BANK_MANUAL_DOC_TYPES[$ctype]) {
        throw $bad('The document is not the contentType given (its bytes are ' . $type . ').', 415);
    }
    return array('fields' => $v['fields'], 'allowDuplicate' => $save, 'doc' => $bytes, 'docType' => $type, 'removeDocument' => false);
}

/** bankManualToolInput() for an endpoint: an invalid input is audited (manual-invoice invalid, field names only), then thrown. */
function bankManualToolRequest(object $device, bool $create, ?string $id = null): array {
    try {
        return bankManualToolInput(readJsonBody(), $create);
    } catch (HttpException $e) {
        $fields = is_array($e->details['errors'] ?? null) ? array_keys($e->details['errors']) : array();
        bankAudit(array('action' => 'manual-invoice', 'device' => bankDeviceLabel($device), 'outcome' => 'invalid',
            'details' => ($id === null ? array() : array('eInvoiceId' => $id)) + array('fields' => $fields)));
        throw $e;
    }
}

/** The document bytes of a tool request in a temporary file (removed by the caller), or null. */
function bankManualTempDoc(?string $bytes): ?string {
    if ($bytes === null) {
        return null;
    }
    $tmp = tempnam(sys_get_temp_dir(), 'pd-manual-');
    if ($tmp === false || file_put_contents($tmp, $bytes) !== strlen($bytes)) {
        if (is_string($tmp) && is_file($tmp)) {
            unlink($tmp);
        }
        throw new RuntimeException('Cannot store the document for a moment.');
    }
    return $tmp;
}

/**
 * Edit / delete only while no pay or payManual job holds the invoice (the worker's
 * /active-payments; it cannot say -> 503; held -> 409). Audited refusals.
 */
function bankManualRequireNoPayment(object $device, string $id): void {
    $active = bankWorker('GET', '/active-payments');
    if ($active['code'] !== 200 || !is_array($active['json'])) {
        bankRefuse($device, 'manual-invoice', 'refused', array('eInvoiceId' => $id, 'code' => $active['code']),
            'The bank worker could not say whether a payment of this invoice is running: try again later.', 503);
    }
    foreach ($active['json'] as $p) {
        if (is_array($p) && in_array($id, is_array($p['invoices'] ?? null) ? $p['invoices'] : array(), true)) {
            bankRefuse($device, 'manual-invoice', 'refused', array('eInvoiceId' => $id, 'jobId' => $p['id'] ?? null),
                'A payment of this invoice is running: wait for it to end.', 409);
        }
    }
}

/** Whether this request came over MCP: through /mcp, or by an OAuth device. */
function bankViaMcp(object $device): bool {
    return ($GLOBALS['pdBankVia'] ?? null) === 'mcp' || isOAuthDevice($device) || (($GLOBALS['pdApiCall']['viaMcp'] ?? false) === true);
}

/** The MCP per-payment and per-batch cap of a /connections entry (maxMcpPaymentNok, else 10 000). */
function bankMcpMaxPaymentNok(?array $conn): float|int {
    $v = is_array($conn) ? ($conn['maxMcpPaymentNok'] ?? null) : null;
    return (is_int($v) || is_float($v)) && $v > 0 ? $v : BANK_MCP_DEFAULT_MAX_PAYMENT_NOK;
}

/**
 * The plan of a pay job started over MCP, from the API items of the asked invoices (in order;
 * null = not found) and the worker's connections: -> the paying connection, or an
 * HttpException (409 not payable / mixed banks / over the MCP cap, 403 a bank without
 * bankIdPerPayment for manual, 503 worker unreachable). $kind 'efaktura' (job pay) or
 * 'manual' (job payManual). The worker checks every rule again.
 */
function bankMcpPayPlan(array $ids, array $items, ?array $conns, string $kind, ?callable $spentOre = null): string {
    if ($conns === null) {
        throw new HttpException('Bank worker unreachable.', 503);
    }
    $conn = null;
    $sumOre = 0;
    foreach ($ids as $i => $id) {
        $inv = $items[$i] ?? null;
        if (!is_array($inv)) {
            throw new HttpException("$id: no filed invoice with this id.", 409);
        }
        if (($inv['kind'] ?? null) !== $kind) {
            throw new HttpException($kind === 'manual' ? "$id: not a manual invoice (pay eFakturas with bank_efaktura_pay)."
                : "$id: a manual invoice (pay it with bank_manual_pay).", 409);
        }
        if (($inv['payable'] ?? false) !== true) {
            throw new HttpException("$id: not payable: " . ($inv['notPayableReason'] ?? 'unknown reason'), 409);
        }
        $c = $inv['payFrom']['connection'] ?? null;
        if (!is_string($c)) {
            throw new HttpException("$id: no account to pay from.", 409);
        }
        if ($conn !== null && $c !== $conn) {
            throw new HttpException("One bank per payment: $id pays from $c, the others from $conn.", 409);
        }
        $conn = $c;
        $ore = bankToOre($inv['amount'] ?? null);
        if ($ore === null || $ore <= 0) {
            throw new HttpException("$id: no amount to pay.", 409);
        }
        $sumOre += $ore;
    }
    $entry = $conns[$conn] ?? null;
    $features = is_array($entry['features'] ?? null) ? $entry['features'] : array();
    if ($kind === 'manual' && !in_array('bankIdPerPayment', $features, true)) {
        throw new HttpException("$conn does not sign each payment with its own BankID showing it, so manual payments over MCP are not allowed there: pay them in the Personal Dashboard app.", 403);
    }
    $cap = bankMcpMaxPaymentNok($entry);
    foreach ($ids as $i => $id) {
        if (bankToOre($items[$i]['amount'] ?? null) > $cap * 100) {
            throw new HttpException("$id: over the limit of " . bankEfakturaAmountText($cap) . ' kr per payment over MCP: pay it in the Personal Dashboard app.', 409);
        }
    }
    if ($sumOre > $cap * 100) {
        throw new HttpException('The payments are over the limit of ' . bankEfakturaAmountText($cap) . ' kr in all over MCP: pay fewer at a time, or in the Personal Dashboard app.', 409);
    }
    // The daily MCP total: MCP payments of this bank in the last 24 hours (paid or unknown) + these.
    $daily = bankMcpMaxDailyNok($entry);
    $spent = $spentOre === null ? 0 : (int)$spentOre($conn);
    if ($spent + $sumOre > $daily * 100) {
        throw new HttpException('Over the limit of ' . bankEfakturaAmountText($daily) . ' kr per 24 hours for payments started over MCP ('
            . bankEfakturaAmountText($spent / 100) . ' kr already): pay it in the Personal Dashboard app.', 409);
    }
    return $conn;
}

/** The MCP daily total of a /connections entry (maxMcpDailyNok, else 20 000). */
function bankMcpMaxDailyNok(?array $conn): float|int {
    $v = is_array($conn) ? ($conn['maxMcpDailyNok'] ?? null) : null;
    return (is_int($v) || is_float($v)) && $v > 0 ? $v : BANK_MCP_DEFAULT_MAX_DAILY_NOK;
}

/**
 * The øre of payments started over MCP (marker origin mcp) paid from $connection whose marker
 * started in the 24 hours before $now and is not failed / cleared (paid and unknown count):
 * the worker's mcpSpentOre(). Paid invoices that pull.sh moved away are no longer counted.
 */
function bankMcpSpentOre(string $base, string $connection, int $now): int {
    $sum = 0;
    foreach (bankEfakturaFiledAll($base) as $f) {
        $mk = is_array($f['meta'] ?? null) ? ($f['meta']['payment'] ?? null) : null;
        if (!is_array($mk) || ($mk['origin'] ?? null) !== 'mcp' || ($mk['connection'] ?? null) !== $connection
            || in_array($mk['state'] ?? null, BANK_PAY_RESOLVED, true)) {
            continue;
        }
        $at = is_string($mk['startedAt'] ?? null) ? strtotime($mk['startedAt']) : false;
        $ore = bankToOre($mk['amount'] ?? null);
        if ($at !== false && $at > $now - 86400 && $ore !== null) {
            $sum += $ore;
        }
    }
    return $sum;
}

/**
 * bank_efaktura_pay / bank_manual_pay: start a pay ($kind efaktura) or payManual (manual) job
 * with params {invoices, origin: 'mcp'} on the invoices' paying connection. Only over MCP
 * (else 403: the app pays through POST job with its own approval). Body {invoices: [1-20
 * different ids]}. Audited job-request (via mcp, ids only; refusals too). -> {job}.
 */
function bankMcpPay(object $device, string $kind): array {
    $action = $kind === 'manual' ? 'payManual' : 'pay';
    $details = array('job' => $action, 'origin' => 'mcp');
    if (!bankViaMcp($device)) {
        bankRefuse($device, 'job-request', 'denied', $details + array('message' => 'MCP only'),
            'This starts a payment approved only in BankID, for MCP: in the app, pay from the invoice list.', 403);
    }
    $data = readJsonBody();
    $extra = array_diff(array_keys((array)$data), array('invoices'));
    $ids = $data->invoices ?? null;
    if ($extra !== array() || !is_array($ids) || count($ids) < 1 || count($ids) > BANK_PAY_MAX_BATCH
        || count(array_filter($ids, fn($id) => bankValidEInvoiceId($id))) !== count($ids) || count(array_unique($ids)) !== count($ids)) {
        bankRefuse($device, 'job-request', 'invalid', $details + array('field' => 'invoices'),
            'invoices must be 1 to ' . BANK_PAY_MAX_BATCH . ' different invoice ids (and nothing else).', 400);
    }
    $ids = array_values($ids);
    $details['invoices'] = $ids;
    $base = bankInvoicesBase();
    $conns = bankWorkerConnections();
    $found = array();
    if ($base !== null) {
        $byId = array();
        foreach (bankEfakturaFiledAll($base) as $f) {
            $id = is_array($f['meta'] ?? null) ? ($f['meta']['eInvoiceId'] ?? null) : null;
            if (empty($f['old']) && is_string($id) && in_array($id, $ids, true)) {
                $f['filedTwice'] = isset($byId[$id]);
                $byId[$id] = $f;
            }
        }
        foreach ($ids as $i => $id) {
            $found[$i] = isset($byId[$id]) ? bankEfakturaApiItem($base, $byId[$id], $conns) : null;
        }
    }
    try {
        $connection = bankMcpPayPlan($ids, $found, $conns, $kind, fn(string $c) => $base === null ? 0 : bankMcpSpentOre($base, $c, time()));
    } catch (HttpException $e) {
        // The message names ids and limits only; the audit keeps ids and the code.
        bankRefuse($device, 'job-request', $e->getCode() === 403 ? 'denied' : 'refused', $details + array('code' => $e->getCode()), $e->getMessage(), $e->getCode());
    }
    $res = bankWorker('POST', '/jobs', array('connection' => $connection, 'action' => $action, 'params' => array('invoices' => $ids, 'origin' => 'mcp')));
    $ok = $res['code'] === 200 && is_array($res['json']);
    bankAudit(array(
        'connection' => $connection, 'action' => 'job-request', 'jobId' => $ok && is_string($res['json']['id'] ?? null) ? $res['json']['id'] : null,
        'device' => bankDeviceLabel($device), 'outcome' => $ok ? 'ok' : 'failed', 'details' => $details,
    ));
    if (!$ok) {
        bankWorkerFail($res);
    }
    return array('job' => bankJobForMcp($res['json']));
}

/** How long after a payment started its signing may still complete (the bank's 260 s page, BankID, margin). */
const BANK_PAY_SETTLE_SECONDS = 900;

/**
 * Whether an unknown payment may be released yet -> null (yes) or why not. A job that is no
 * longer running (worker restart, browser lost, sign-out abandon) may have left the bank tab
 * in BankID, where the signing can still complete. So: the payment started at least
 * BANK_PAY_SETTLE_SECONDS ago, and a receipt read of its bundle was attempted
 * (receiptCheckedAt, the worker's markChecked) after both the job's end ($jobEnd: the time of
 * its last event; null when the worker no longer knows the job) and that settle time.
 */
function bankPaymentReleaseWait(array $marker, ?string $jobEnd, int $now): ?string {
    $then = ' Run Fetch eFaktura (it checks open payments), then check the bank\'s outgoing payments.';
    $started = is_string($marker['startedAt'] ?? null) ? strtotime($marker['startedAt']) : false;
    if ($started !== false && $now - $started < BANK_PAY_SETTLE_SECONDS) {
        $min = intdiv(max(0, $now - $started), 60);
        return "Wait: the payment started $min min ago and its signing can still complete for "
            . intdiv(BANK_PAY_SETTLE_SECONDS, 60) . ' minutes.' . $then;
    }
    $cutoff = max($started === false ? 0 : $started + BANK_PAY_SETTLE_SECONDS, $jobEnd !== null && strtotime($jobEnd) !== false ? strtotime($jobEnd) : 0);
    $checked = is_string($marker['receiptCheckedAt'] ?? null) ? strtotime($marker['receiptCheckedAt']) : false;
    if ($checked === false || $checked <= $cutoff) {
        return 'Wait: the bank\'s receipt has not been checked since the payment could have completed.' . $then;
    }
    return null;
}

/** Write a filed invoice's metadata.json in place (tmp + rename). Call under the filing lock. */
function bankEfakturaWriteMeta(string $dir, array $meta): void {
    $tmp = "$dir/." . BANK_EFAKTURA_META . '.' . getmypid() . '.tmp';
    try {
        file_put_contents($tmp, json_encode($meta, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n");
        rename($tmp, "$dir/" . BANK_EFAKTURA_META);
    } catch (Throwable $e) {
        try {
            if (is_file($tmp)) {
                unlink($tmp);
            }
        } catch (Throwable $ignored) {
        }
        throw new RuntimeException('The metadata could not be written.', 0, $e);
    }
}

/**
 * The owner checked the bank and releases a payment whose outcome was unknown: the marker of
 * the filed invoice gets state "cleared" (+ clearedFrom, clearedAt, clearedBy = device
 * label), so it can be paid again. Under the filing lock. Only an unresolved marker (not
 * failed, cleared or completed) of an unpaid invoice; $expect {bundleId, startedAt} (read
 * before, while checking the job is over) must still be the marker. -> the filed item.
 * HttpException 404 (not filed) / 409; RuntimeException when the write fails.
 */
function bankEfakturaPaymentClear(string $base, string $connection, string $id, string $device, ?array $expect, ?string $now = null): array {
    return bankEfakturaLocked($base, function () use ($base, $connection, $id, $device, $expect, $now) {
        $f = bankEfakturaFiledOne($base, $connection, $id);
        if ($f === null) {
            throw new HttpException('No filed eFaktura ' . $id . ' at ' . $connection . '.', 404);
        }
        $m = $f['meta'];
        if (($m['paidBy'] ?? null) !== null) {
            throw new HttpException('This invoice is paid: nothing to release.', 409);
        }
        $mk = bankPaymentUnresolved($m);
        if ($mk === null) {
            throw new HttpException('This invoice has no payment with an unknown result.', 409);
        }
        if (($mk['state'] ?? null) === 'completed') {
            throw new HttpException('The bank\'s receipt said this payment was completed: not released.', 409);
        }
        if ($expect !== null && (($mk['bundleId'] ?? null) !== ($expect['bundleId'] ?? null) || ($mk['startedAt'] ?? null) !== ($expect['startedAt'] ?? null))) {
            throw new HttpException('The payment record changed meanwhile: look again.', 409);
        }
        $m['payment'] = array_merge($mk, array(
            'state' => 'cleared',
            'clearedFrom' => $mk['state'] ?? null,
            'clearedAt' => $now ?? gmdate('Y-m-d\TH:i:s.000\Z'),
            'clearedBy' => $device,
        ));
        bankEfakturaWriteMeta($f['dir'], $m);
        $f['meta'] = $m;
        return $f;
    });
}

/**
 * The owner checked the bank and the payment whose outcome was unknown WAS made: the filed
 * invoice gets paidBy "personal-dashboard" + paidAt (so the next list drops NOT-PAID), its
 * marker state "completed" with resolvedBy "owner", resolvedAt, resolvedByDevice (device
 * label) and markedPaidFrom (the state before). Under the filing lock. Only an unresolved
 * marker (state not failed, cleared or completed) of an unpaid invoice; $expect {bundleId,
 * startedAt} must still be the marker. No settle wait: marking paid never enables a second
 * payment. -> the filed item. HttpException 404 / 409; RuntimeException when the write fails.
 */
function bankEfakturaPaymentPaid(string $base, string $connection, string $id, string $device, ?array $expect, ?string $now = null): array {
    return bankEfakturaLocked($base, function () use ($base, $connection, $id, $device, $expect, $now) {
        $f = bankEfakturaFiledOne($base, $connection, $id);
        if ($f === null) {
            throw new HttpException('No filed eFaktura ' . $id . ' at ' . $connection . '.', 404);
        }
        $m = $f['meta'];
        if (($m['paidBy'] ?? null) !== null) {
            throw new HttpException('This invoice is already marked paid.', 409);
        }
        $mk = bankPaymentUnresolved($m);
        if ($mk === null) {
            throw new HttpException('This invoice has no payment with an unknown result.', 409);
        }
        if (($mk['state'] ?? null) === 'completed') {
            throw new HttpException('This payment is already completed.', 409);
        }
        if ($expect !== null && (($mk['bundleId'] ?? null) !== ($expect['bundleId'] ?? null) || ($mk['startedAt'] ?? null) !== ($expect['startedAt'] ?? null))) {
            throw new HttpException('The payment record changed meanwhile: look again.', 409);
        }
        $at = $now ?? gmdate('Y-m-d\TH:i:s.000\Z');
        $m['paidBy'] = BANK_EFAKTURA_PAID_BY;
        $m['paidAt'] = $at;
        $m['payment'] = array_merge($mk, array(
            'state' => 'completed',
            'markedPaidFrom' => $mk['state'] ?? null,
            'resolvedBy' => 'owner',
            'resolvedAt' => $at,
            'resolvedByDevice' => $device,
        ));
        bankEfakturaWriteMeta($f['dir'], $m);
        $f['meta'] = $m;
        return $f;
    });
}

/**
 * payment-clear / payment-paid: the job in the marker's jobId must be over (a signing in
 * progress may still complete). Asks the worker; it cannot say -> refused 503; queued or
 * running -> refused 409 (both audited as $action). -> the job's end time (its last event),
 * null when unknown (no or unknown job).
 */
function bankPaymentJobEnded(object $device, string $action, array $audit, array $marker, string $connection): ?string {
    $jobId = $marker['jobId'] ?? null;
    if (!is_string($jobId) || preg_match('/^[a-z0-9-]+$/D', $jobId) !== 1) {
        return null;
    }
    $job = bankWorker('GET', '/jobs/' . $jobId);
    if ($job['code'] === null || ($job['code'] !== 200 && $job['code'] !== 404)) {
        bankRefuse($device, $action, 'refused', $audit + array('code' => $job['code']),
            'The bank worker could not say whether the payment job has ended: try again later.', 503, $connection);
    }
    if ($job['code'] !== 200) {
        return null;
    }
    if (in_array($job['json']['state'] ?? null, array('queued', 'running'), true)) {
        bankRefuse($device, $action, 'refused', $audit, 'The payment job is still running: wait for it to end.', 409, $connection);
    }
    $events = is_array($job['json']['events'] ?? null) ? $job['json']['events'] : array();
    $last = end($events);
    return is_array($last) && is_string($last['time'] ?? null) ? $last['time'] : null;
}

/** The rules file from the data repo: {sha, content (null = no file)}. Needs git.php. */
function bankEfakturaRulesRead(): array {
    return withRepoLock(function () {
        repoSync();
        $exists = in_array(BANK_EFAKTURA_RULES_FILE, mdFiles(), true);
        return array('sha' => repoHeadSha(), 'content' => $exists ? file_get_contents(repoDir() . '/' . BANK_EFAKTURA_RULES_FILE) : null);
    });
}

/** The rules file as the local checkout has it (no fetch), null when there is none. Needs git.php. */
function bankEfakturaRulesReadLocal(): ?string {
    return withRepoLock(function () {
        return in_array(BANK_EFAKTURA_RULES_FILE, mdFiles(), true) ? file_get_contents(repoDir() . '/' . BANK_EFAKTURA_RULES_FILE) : null;
    });
}

/** Add or replace this sender's rule in the data repo (one commit, or none if already so). Needs git.php. */
function bankEfakturaRemember($sender, string $subject): array {
    $sender = is_array($sender) ? $sender : array();
    $label = bankEfakturaCleanName($sender['name'] ?? null);
    if ($label === '') {
        $label = (string)bankEfakturaOrgNo($sender['orgNo'] ?? null);
    }
    if ($label === '') {
        throw new HttpException('This sender has no name or org no to remember.', 400);
    }
    $message = 'eFaktura rule: ' . $label . ' → ' . $subject;
    for ($attempt = 1; ; $attempt++) {
        $read = bankEfakturaRulesRead();
        $content = bankEfakturaRulesRemember($read['content'], $sender, $subject);
        if ($read['content'] !== null) {
            return repoSaveFile(BANK_EFAKTURA_RULES_FILE, $read['sha'], $content, $message);
        }
        try {
            return repoCreateFile(BANK_EFAKTURA_RULES_FILE, $content, $message);
        } catch (HttpException $e) {
            // Created elsewhere meanwhile: read it again and save into it.
            if ($e->getCode() !== 409 || $attempt >= 2) {
                throw $e;
            }
        }
    }
}
