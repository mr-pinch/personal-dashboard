<?php

// POST /api/bank/job/<id>/input {value, kind} -> 204. $bankJobId is set by the router.
// The value is forwarded and dropped: never logged, audited or put in a message.
// Exception traces would show (the start of) string arguments, so they are off here.
// Every outcome is audited with fixed texts or codes only.
// App only (mcp => false; requireBankingDevice refuses OAuth devices here): this is where
// BankID passwords are typed and where a payment is approved (input kind approve-payment,
// value "approve:<token>") or a duplicate payment confirmed (confirm-duplicate,
// "yes:<token>"). For those two the device that answered is audited ("payment approved by
// <device>" / "payment cancelled by <device>"; the answer counts only with the question's
// token, so PHP compares it with the pending question's token; the token is never audited).
ini_set('zend.exception_ignore_args', '1');
$device = requireBankingDevice('input');
$data = readJsonBody();
if (!is_string($data->value ?? null)) {
    bankRefuse($device, 'input', 'invalid', array('field' => 'value'), 'value must be a string.', 400);
}
// The kind of question this answers (the app sends the kind it showed): another question
// pending -> 409, so an approve:<token> is never typed into BankID as the password and a stale
// Cancel never answers another question. The worker checks it again.
$askedKind = $data->kind ?? null;
if (!is_string($askedKind) || preg_match('/^[a-z][a-z-]{0,31}$/D', $askedKind) !== 1) {
    bankRefuse($device, 'input', 'invalid', array('field' => 'kind'), 'kind must be the kind of the question answered.', 400);
}

// The question being answered: the job's last input-needed event, read before the answer
// goes (after it, the job may already ask the next one). The job holds no value.
$kind = null;
$token = null;
$jobConnection = null;
$readKind = function () use ($bankJobId, &$kind, &$token, &$jobConnection): void {
    $job = bankWorker('GET', '/jobs/' . $bankJobId);
    if ($job['code'] !== 200 || !is_array($job['json'])) {
        return;
    }
    $jobConnection = is_string($job['json']['connection'] ?? null) ? $job['json']['connection'] : null;
    foreach (array_reverse(is_array($job['json']['events'] ?? null) ? $job['json']['events'] : array()) as $event) {
        if (is_array($event) && ($event['type'] ?? null) === 'input-needed' && is_string($event['kind'] ?? null)) {
            $kind = preg_replace('/[^a-z0-9-]/', '', strtolower($event['kind']));
            $t = is_array($event['data'] ?? null) ? ($event['data']['token'] ?? null) : null;
            $token = is_string($t) && preg_match('/^[0-9a-f]{32}$/D', $t) === 1 ? $t : null;
            return;
        }
    }
};
$readKind();
if ($kind !== null && $kind !== $askedKind) {
    bankRefuse($device, 'input', 'refused', array('code' => 409, 'kind' => $askedKind, 'pending' => $kind),
        'This job is not waiting for that input.', 409, $jobConnection);
}
// For the pay questions: did this answer say yes to this question (its token)? Only that
// bool is kept; the value itself goes to the worker and is dropped.
$yes = false;
if ($kind === 'approve-payment' && $token !== null) {
    $yes = hash_equals('approve:' . $token, $data->value);
} elseif ($kind === 'confirm-duplicate' && $token !== null) {
    $yes = hash_equals('yes:' . $token, $data->value);
}
$token = null;
$forward = array('value' => $data->value, 'kind' => $askedKind);
unset($data);

$res = bankWorker('POST', '/jobs/' . $bankJobId . '/input', $forward);
unset($forward);

if ($res['code'] === 204) {
    // The question was not readable before the answer went: never name one read afterwards
    // (the job may already ask the next one).
    $label = bankDeviceLabel($device);
    if ($kind === null) {
        $outcome = 'given';
        $message = 'answered (question unknown)';
    } elseif ($kind === 'approve-payment') {
        $outcome = $yes ? 'approved' : 'cancelled';
        $message = ($yes ? 'payment approved by ' : 'payment cancelled by ') . $label;
    } elseif ($kind === 'confirm-duplicate') {
        $outcome = $yes ? 'duplicate-confirmed' : 'duplicate-declined';
        $message = ($yes ? 'duplicate payment confirmed by ' : 'duplicate payment declined by ') . $label;
    } else {
        $outcome = 'given';
        $message = "input given ($kind)";
    }
    bankAudit(array(
        'connection' => $jobConnection, 'action' => 'input', 'jobId' => $bankJobId,
        'device' => $label, 'outcome' => $outcome, 'details' => array('message' => $message, 'kind' => $kind ?? 'unknown'),
    ));
    http_response_code(204);
} elseif ($res['code'] === 409) {
    bankRefuse($device, 'input', 'refused', array('code' => 409), 'This job is not waiting for input.', 409, null);
} elseif ($res['code'] === 404) {
    bankRefuse($device, 'input', 'unknown-job', array('code' => 404), 'Unknown job.', 404, null);
} else {
    // Fixed messages only: the worker's own error text is not passed on here.
    bankRefuse(
        $device, 'input', 'failed', array('code' => $res['code']),
        $res['code'] === null ? 'Bank worker unreachable.' : 'Bank worker error.', $res['code'] === null ? 503 : 502
    );
}
