<?php

// GET /oauth/authorize. Without "request": checks the client, creates a pending
// connector device and a request, then redirects to itself with the request id.
// With "request": the page the user watches while approving. It reloads until
// the device is approved, then hands one code to the registered redirect URI.
// Nothing from the query goes in a page. The full device id never leaves here.

function oauthPageHeaders(): void {
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store');
    header("Content-Security-Policy: frame-ancestors 'none'");
}

// Never redirects: the redirect URI may be what is wrong.
function oauthErrorPage(string $message): void {
    http_response_code(400);
    oauthPageHeaders();
    echo '<!DOCTYPE html><title>personal-dashboard</title><p>' . htmlspecialchars($message) . "</p>\n";
}

// Only ever called with a URI that passed oauthRedirectAllowed().
function oauthRedirect(string $uri, array $params): void {
    header('Cache-Control: no-store');
    header('Location: ' . $uri . '?' . http_build_query($params), true, 302);
}

oauthCleanup();

if (array_key_exists('request', $_GET)) {
    $requestId = $_GET['request'];
    $request = is_string($requestId) ? oauthStoreRead('requests', $requestId) : null;
    if ($request === null || ($request['expiresAt'] ?? 0) <= time()) {
        oauthErrorPage('This login request is unknown or has expired. Start the connection again.');
        return;
    }
    $deviceId = $request['deviceId'];
    if (!is_file(getDeviceFile($deviceId))) {
        oauthErrorPage('This connector is gone. Start the connection again.');
        return;
    }
    if (oauthDeviceApproved($deviceId)) {
        // Of parallel reloads only the one that deletes the request gets a code.
        if (!oauthStoreDelete('requests', $requestId)) {
            oauthErrorPage('This login request is unknown or has expired. Start the connection again.');
            return;
        }
        $code = bin2hex(random_bytes(32));
        oauthStoreWrite('codes', hash('sha256', $code), array(
            'clientId' => $request['clientId'],
            'redirectUri' => $request['redirectUri'],
            'challenge' => $request['challenge'],
            'deviceId' => $deviceId,
            'expiresAt' => time() + OAUTH_CODE_LIFETIME,
        ));
        oauthRedirect($request['redirectUri'], array('code' => $code, 'state' => $request['state'] ?? null));
        return;
    }
    // Also lands here if devices.php is writing the file right now: the next reload sees it.
    oauthPageHeaders();
    echo '<!DOCTYPE html><meta http-equiv="refresh" content="3"><title>personal-dashboard</title>'
        . '<p>Approve on your laptop: <code>./approve-device.sh ' . substr($deviceId, 0, 8) . "</code></p>\n"
        . "<p>Only approve if you started this from claude.ai yourself, just now.</p>\n";
    return;
}

$clientId = $_GET['client_id'] ?? null;
$redirectUri = $_GET['redirect_uri'] ?? null;
$client = is_string($clientId) ? oauthStoreRead('clients', $clientId) : null;
if ($client === null || !oauthRedirectAllowed($redirectUri) || !in_array($redirectUri, $client['redirect_uris'] ?? array(), true)) {
    oauthErrorPage('Unknown client or redirect URI.');
    return;
}

// State goes back to the client as it came. JSON can't store what is not UTF-8.
$state = $_GET['state'] ?? null;
$stateOk = $state === null || (is_string($state) && mb_check_encoding($state, 'UTF-8'));
if (!$stateOk) {
    $state = null;
}
if (
    !$stateOk
    || ($_GET['response_type'] ?? null) !== 'code'
    || ($_GET['code_challenge_method'] ?? null) !== 'S256'
    || !is_string($_GET['code_challenge'] ?? null)
    || !preg_match('/^[A-Za-z0-9_-]{43}$/D', $_GET['code_challenge']) // an S256 challenge is always this
) {
    oauthRedirect($redirectUri, array('error' => 'invalid_request', 'state' => $state));
    return;
}
if (array_key_exists('resource', $_GET) && $_GET['resource'] !== oauthBase() . '/mcp') {
    oauthRedirect($redirectUri, array('error' => 'invalid_target', 'state' => $state));
    return;
}

$bytes = random_bytes(16);
$bytes[6] = chr(ord($bytes[6]) & 0x0f | 0x40);
$bytes[8] = chr(ord($bytes[8]) & 0x3f | 0x80);
$deviceId = vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));

if (!is_dir(deviceDir())) {
    mkdir(deviceDir(), 0777, true);
}
$device = new stdClass();
$device->deviceId = $deviceId;
$device->deviceName = 'claude.ai connector ' . substr($deviceId, 0, 8);
// Scrubbed: json_encode gives false on bad UTF-8, which would write an empty
// file, and devices.php stops on a device file it can't read.
$device->userAgent = isset($_SERVER['HTTP_USER_AGENT']) ? mb_scrub($_SERVER['HTTP_USER_AGENT'], 'UTF-8') : null;
$device->ipAddress = $_SERVER['REMOTE_ADDR'] ?? null;
$device->authenticated = 'NOT_YET';
$device->source = 'oauth';
$device->registeredAt = date('c');
file_put_contents(getDeviceFile($deviceId), json_encode($device, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));

$requestId = bin2hex(random_bytes(16));
oauthStoreWrite('requests', $requestId, array(
    'clientId' => $clientId,
    'redirectUri' => $redirectUri,
    'state' => $state,
    'challenge' => $_GET['code_challenge'],
    'deviceId' => $deviceId,
    'expiresAt' => time() + OAUTH_REQUEST_LIFETIME,
));

header('Cache-Control: no-store');
header('Location: ?request=' . $requestId, true, 303);
