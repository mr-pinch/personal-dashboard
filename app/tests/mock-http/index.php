<?php

// Mock of the monitored sites for the harness. Behaviour is switched through
// files in /mock-data (written by the smoke tests).
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);

function mockData($name, $default) {
    $file = '/mock-data/' . $name;
    $value = is_file($file) ? trim((string)file_get_contents($file)) : '';
    return $value !== '' ? $value : $default;
}

if ($path === '/ok') {
    header('Content-Type: text/html');
    echo '<html><body>OK</body></html>';
} elseif ($path === '/redirect') {
    header('Location: /ok', true, 302);
} elseif ($path === '/fail') {
    http_response_code(500);
    echo 'fail';
} elseif ($path === '/host/refresh') {
    // Check now asks for a fresh run; this one says the result is fresh.
    header('Content-Type: application/json');
    echo '{"queued":false,"reason":"fresh","age":1}';
} elseif ($path === '/host/health') {
    // A host's health result (kind host-health); /mock-data/host-mode: ok or warn.
    $mode = mockData('host-mode', 'ok') === 'warn' ? 'WARN' : 'OK';
    header('Content-Type: application/json');
    echo json_encode(array(
        'version' => 1, 'finishedAt' => gmdate('Y-m-d\TH:i:s\Z'),
        'hosts' => array(array('host' => 'host1', 'reachable' => true, 'hostStatus' => array(
            'hostname' => 'host1', 'cpus' => 4, 'load' => array(0.1, 0.2, 0.3),
            'disks' => array(array('mount' => '/', 'size' => 100, 'used' => 50, 'avail' => 50))))),
        'checks' => array(array('status' => $mode, 'host' => 'host1', 'check' => 'failed units', 'message' => $mode === 'OK' ? 'none' : '1 failed')),
    ));
} elseif ($path === '/flip') {
    if (mockData('flip', '') === 'up') {
        echo 'up';
    } else {
        http_response_code(500);
        echo 'down';
    }
} elseif (str_starts_with($path, '/worker/')) {
    // Mock of the bank worker API (made-up data only). Jobs live in /mock-data/worker-jobs.
    // Input bodies are never stored.
    $sub = substr($path, strlen('/worker'));
    $method = $_SERVER['REQUEST_METHOD'];
    $json = function ($data, $code = 200) {
        http_response_code($code);
        header('Content-Type: application/json');
        echo json_encode($data);
    };
    if (($_SERVER['HTTP_AUTHORIZATION'] ?? '') !== 'Bearer test-worker-secret') {
        $json(array('error' => 'Unauthorized.'), 401);
    } elseif ($sub === '/connections' && $method === 'GET') {
        // The smoke test can change examplebank's entry (features, maxMcpPaymentNok) with
        // /mock-data/examplebank.json (merged over the fixed one).
        $over = is_file('/mock-data/examplebank.json') ? json_decode(file_get_contents('/mock-data/examplebank.json'), true) : null;
        $json(array(array_merge(array(
            'id' => 'examplebank', 'implementation' => 'fakebank', 'features' => array('transactions', 'eFaktura', 'payments', 'manualPayments'),
            'session' => null, 'state' => 'logged-in', 'lastKeepalive' => null, 'deadline' => null,
            'accounts' => array(
                array('number' => '1234.56.78901', 'name' => 'Fake brukskonto', 'subject' => 'privat', 'paysEfaktura' => false),
                array('number' => '1234.56.78902', 'name' => 'Fake firma drift', 'subject' => 'firma', 'paysEfaktura' => false),
                array('number' => '1234.56.78903', 'name' => 'Fake firma regninger', 'subject' => 'firma', 'paysEfaktura' => true),
                // Listed by the bank only: no name or subject (never pays); and one ignored.
                array('number' => '1234.56.78904', 'paysEfaktura' => false),
                array('number' => '1234.56.7890z', 'paysEfaktura' => false, 'ignore' => true),
            ),
        ), is_array($over) ? $over : array()), array(
            // A second bank without feature payments (the cross-bank eFaktura list).
            'id' => 'otherbank', 'implementation' => 'fakebank', 'features' => array('transactions', 'eFaktura'),
            'session' => null, 'state' => 'logged-out', 'lastKeepalive' => null, 'deadline' => null,
            'accounts' => array(
                array('number' => '1234.56.78906', 'name' => 'Fake firma2', 'subject' => 'firma2', 'paysEfaktura' => true),
            ),
        )));
    } elseif ($sub === '/jobs' && $method === 'POST') {
        $body = json_decode(file_get_contents('php://input'), true);
        if (!is_array($body) || !in_array($body['action'] ?? null, array('login', 'status', 'logout', 'accounts', 'transactions', 'sync', 'efaktura', 'pay', 'payManual'), true)) {
            $json(array('error' => 'Unknown action.'), 400);
        } elseif (($body['connection'] ?? null) !== 'examplebank') {
            $json(array('error' => 'Unknown connection: ' . preg_replace('/[^a-z0-9-]/', '', (string)($body['connection'] ?? '')) . '.'), 404);
        } else {
            $id = 'job-' . bin2hex(random_bytes(4));
            $job = array(
                'id' => $id, 'connection' => $body['connection'], 'action' => $body['action'],
                'params' => $body['params'] ?? new stdClass(), 'state' => 'queued',
                // A pay job waits for the owner's approval (made-up data, a fixed fake token).
                'events' => $body['action'] === 'pay'
                    ? array(array('time' => gmdate('c'), 'type' => 'input-needed', 'kind' => 'approve-payment', 'prompt' => 'Approve and sign 1 payment, 1 234,50 kr in all, with BankID?',
                        'data' => array('token' => 'feedfacefeedfacefeedfacefeedface', 'expected' => array(array('eInvoiceId' => 'ef-5', 'amount' => 1234.5, 'toAccount' => '12345678990')),
                            'signing' => array(array('fromAccount' => '1234.56.78903', 'amount' => '1 234,50')), 'matches' => array(true), 'sumNok' => 1234.5, 'text' => 'Fra konto: 1234.56.78903', 'secondsLeft' => 110)))
                    : array(array('time' => gmdate('c'), 'type' => 'input-needed', 'kind' => 'bankid-pin', 'prompt' => 'PIN?')),
                'createdAt' => gmdate('c'),
            );
            @mkdir('/mock-data/worker-jobs');
            file_put_contents('/mock-data/worker-jobs/' . $id . '.json', json_encode($job));
            $json($job);
        }
    } elseif ($sub === '/active-payments' && $method === 'GET') {
        // The queued/running pay and payManual jobs (mock jobs stay queued).
        $out = array();
        foreach (glob('/mock-data/worker-jobs/*.json') ?: array() as $f) {
            $j = json_decode(file_get_contents($f), true);
            if (is_array($j) && in_array($j['action'] ?? null, array('pay', 'payManual'), true) && in_array($j['state'] ?? null, array('queued', 'running'), true)) {
                $out[] = array('id' => $j['id'], 'connection' => $j['connection'], 'action' => $j['action'], 'invoices' => $j['params']['invoices'] ?? array());
            }
        }
        $json($out);
    } elseif (preg_match('#^/jobs/([a-z0-9-]+)(/input)?$#', $sub, $m)) {
        $file = '/mock-data/worker-jobs/' . $m[1] . '.json';
        $job = is_file($file) ? json_decode(file_get_contents($file), true) : null;
        if ($job === null) {
            $json(array('error' => 'Unknown job.'), 404);
        } elseif (!isset($m[2]) && $method === 'GET') {
            $json($job);
        } elseif (isset($m[2]) && $method === 'POST') {
            // Only a login or pay job is "waiting for input"; the value is not read.
            if ($job['action'] === 'login' || $job['action'] === 'pay') {
                http_response_code(204);
            } else {
                $json(array('error' => 'Job is not waiting for input.'), 409);
            }
        } else {
            $json(array('error' => 'Not found.'), 404);
        }
    } elseif ($sub === '/signout-all' && $method === 'POST') {
        $json(array(array('connection' => 'examplebank', 'logout' => 'ok', 'cleared' => true, 'loggedIn' => null)));
    } elseif ($sub === '/screenshot/examplebank' && $method === 'GET') {
        header('Content-Type: image/png');
        echo base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');
    } else {
        $json(array('error' => 'Not found.'), 404);
    }
} else {
    http_response_code(404);
}
