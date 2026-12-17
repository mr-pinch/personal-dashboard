<?php

// The monitored services, and the code that fetches and checks them.

require_once __DIR__ . '/checks.php';

/** Services to monitor. PD_STATUS_SERVICES may point at a PHP file returning a replacement list (tests). */
function statusServices() {
    $override = getenv('PD_STATUS_SERVICES');
    if (is_string($override) && $override !== '') {
        return require $override;
    }
    return array(
        // Examples: replace with your own sites and hosts.
        array(
            'id' => 'example',
            'short' => 'Ex',
            'name' => 'Example site',
            'site' => 'https://example.com/',
            'repo' => null,
            'endpoints' => array(
                array('id' => 'example-responds', 'url' => 'https://example.com/', 'kind' => 'responds', 'json' => false),
            ),
        ),
        // A host running your own health checker, which serves the JSON that
        // checksHostHealth() reads (CLAUDE.md, Service status):
        // array(
        //     'id' => 'servers', 'short' => 'Srv', 'name' => 'Servers', 'site' => null, 'repo' => null,
        //     'endpoints' => array(
        //         array('id' => 'server1', 'url' => 'http://192.0.2.10:9182/health', 'kind' => 'host-health', 'json' => true),
        //     ),
        // ),
        array(
            'id' => 'bank',
            'short' => 'Bank',
            'name' => 'Bank browser dependencies',
            'site' => null,
            'repo' => null,
            // app/bank/DEPENDENCIES.json, mounted by docker-compose.yml.
            'endpoints' => array(
                array('id' => 'bank-deps', 'file' => '/bank-deps.json', 'kind' => 'bank-deps', 'json' => true),
            ),
        ),
    );
}

/**
 * GET (or $method) $url without following redirects. Never throws or warns; failures come back
 * as httpResult with code null. $headers are "Name: value" lines; they never end up in the result.
 */
function httpFetch($url, $timeoutSeconds = 20, array $headers = array(), $method = 'GET') {
    $http = array(
        'method' => $method,
        'ignore_errors' => true,
        'follow_location' => 0,
        'timeout' => $timeoutSeconds,
    );
    if ($headers !== array()) {
        $http['header'] = implode("\r\n", $headers);
    }
    $context = stream_context_create(array('http' => $http));
    $start = microtime(true);
    $lastError = '';
    set_error_handler(function ($no, $str) use (&$lastError) {
        $lastError = $str;
        return true;
    });
    $body = file_get_contents($url, false, $context);
    $headers = function_exists('http_get_last_response_headers')
        ? http_get_last_response_headers()
        : ($http_response_header ?? null);
    restore_error_handler();
    $seconds = microtime(true) - $start;

    if ($body === false || !is_array($headers) || $headers === array()) {
        return httpResult(null, null, $lastError !== '' ? $lastError : 'No response', $seconds, null);
    }
    $code = null;
    $contentType = null;
    foreach ($headers as $line) {
        if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $m)) {
            // Last status line wins (proxies / 100-continue).
            $code = (int)$m[1];
            $contentType = null;
        } elseif (stripos($line, 'content-type:') === 0) {
            $contentType = trim(substr($line, strlen('content-type:')));
        }
    }
    return httpResult($code, $body, null, $seconds, $contentType);
}

// Check now on the servers: each host runs healthcheck again without its hourly
// cache (POST /refresh on the host), and we wait
// for the new result: at most HOST_FRESH_WAIT seconds for all hosts together.
// The host refuses more than one fresh run a minute (then the result is <60 s old).
// Fresh runs take ~5-30 s, longer on busy hosts;
// the app waits 90 s for one service and 120 s for all (index.html).
const HOST_FRESH_WAIT = 75;

/** POST /refresh to every host-health endpoint. Returns id => array(state, note, askedAt). */
function hostFreshRequest(array $service, callable $fetch) {
    $out = array();
    foreach ($service['endpoints'] as $e) {
        if (($e['kind'] ?? '') !== 'host-health' || !preg_match('#/health$#', $e['url'] ?? '')) {
            continue;
        }
        $asked = time();
        $r = $fetch(preg_replace('#/health$#', '/refresh', $e['url']), 5, array('Content-Length: 0'), 'POST');
        $code = $r['code'] ?? null;
        $body = json_decode($r['body'] ?? '', true);
        if ($code === 202) {
            $out[$e['id']] = array('wait', null, $asked);
        } elseif ($code === 200 && ($body['reason'] ?? '') === 'pending') {
            $out[$e['id']] = array('wait', null, $asked);
        } elseif ($code === 200 && ($body['reason'] ?? '') === 'fresh') {
            $out[$e['id']] = array('done', 'result is under a minute old, no new run', $asked);
        } elseif ($code === 503 && ($body['error'] ?? '') === 'request_stuck') {
            $out[$e['id']] = array('done', 'the host never started the fresh run asked for ' . (int)floor(($body['age'] ?? 0) / 60)
                . ' min ago (look at the checker on the host)', $asked);
        } elseif ($code === 404 || $code === 405) {
            $out[$e['id']] = array('done', 'this host cannot run on request yet (update healthcheck)', $asked);
        } else {
            $out[$e['id']] = array('done', 'fresh run not requested (' . ($code === null ? noResponseMessage($r) : 'HTTP ' . $code) . ')', $asked);
        }
    }
    return $out;
}

/** Re-read /health until the fresh run has finished (finishedAt >= when we asked), or time is up. */
function hostFreshWait(array $endpoint, callable $fetch, array $http, array $req, array $opts) {
    list($state, $note, $asked) = $req;
    if ($state !== 'wait') {
        return array($http, $note);
    }
    $sleep = $opts['sleep'] ?? function ($s) { sleep($s); };
    $clock = $opts['clock'] ?? 'time';
    $deadline = $asked + ($opts['wait'] ?? HOST_FRESH_WAIT);
    while (true) {
        $data = json_decode($http['body'] ?? '', true);
        $fin = is_array($data) && is_string($data['finishedAt'] ?? null) ? strtotime($data['finishedAt']) : false;
        if ($fin !== false && $fin >= $asked - 1) {
            return array($http, 'fresh run done in ' . max(0, $fin - $asked) . ' s');
        }
        if ($clock() >= $deadline) {
            return array($http, 'fresh run asked, not finished within ' . ($deadline - $asked) . ' s (shows the previous result)');
        }
        $sleep(2);
        $http = $fetch($endpoint['url']);
    }
}

/**
 * Fetch every endpoint of $service via $fetch(url) and map to checks.
 * 'responses' holds the decoded JSON of JSON endpoints (null if not JSON).
 */
function statusRunService(array $service, callable $fetch, array $opts = array()) {
    $checks = array();
    $responses = array();
    // Check now ($opts['fresh']): ask each host-health host for a fresh run first.
    $fresh = !empty($opts['fresh']) ? hostFreshRequest($service, $fetch) : array();
    foreach ($service['endpoints'] as $endpoint) {
        if (isset($endpoint['file'])) {
            $body = is_readable($endpoint['file']) ? file_get_contents($endpoint['file']) : false;
            $http = $body === false ? httpResult(null, null, 'missing', 0, null) : httpResult(200, $body, null, 0, 'application/json');
        } else {
            $http = $fetch($endpoint['url']);
        }
        if ($endpoint['kind'] === 'bank-deps') {
            $checks = array_merge($checks, checksBankDeps($http, time()));
        } elseif ($endpoint['kind'] === 'host-health') {
            $note = null;
            if (isset($fresh[$endpoint['id']])) {
                list($http, $note) = hostFreshWait($endpoint, $fetch, $http, $fresh[$endpoint['id']], $opts);
            }
            $checks = array_merge($checks, checksHostHealth($endpoint['id'], $http, time(), $endpoint['diskMayBeFull'] ?? array(), $note));
        } else {
            $checks = array_merge($checks, checksResponds($endpoint['id'], $service['short'] . ' responds', $http));
        }
        if (!empty($endpoint['json'])) {
            $decoded = json_decode($http['body'] ?? '', true);
            $responses[$endpoint['id']] = is_array($decoded) ? $decoded : null;
        }
    }
    return array('checks' => $checks, 'responses' => $responses, 'checkedAt' => time());
}
