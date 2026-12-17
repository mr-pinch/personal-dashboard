<?php

// OAuth 2.1 for MCP (claude.ai connector), on top of the device approval.
// Discovery documents, dynamic client registration, PKCE helper and a small
// file store under /data/oauth/. Requires nothing, so tests/oauth-test.php can
// load it alone (the device helpers need getDeviceFile() from index.php when
// called). Never log tokens or codes.

const OAUTH_REDIRECTS = array(
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
);
const OAUTH_STORE_DIR = '/data/oauth';
const OAUTH_KINDS = array('clients', 'requests', 'codes');
const OAUTH_REQUEST_LIFETIME = 3600;
const OAUTH_CODE_LIFETIME = 600;
const OAUTH_CLIENT_MAX_AGE = 90 * 86400;

function oauthBase(): string {
    $base = getenv('PD_PUBLIC_URL');
    if ($base === false || $base === '') {
        throw new Exception('PD_PUBLIC_URL is not set.');
    }
    return rtrim($base, '/');
}

function oauthProtectedResourceMetadata(): array {
    return array(
        'resource' => oauthBase() . '/mcp',
        'authorization_servers' => array(oauthBase()),
        'bearer_methods_supported' => array('header'),
    );
}

function oauthServerMetadata(): array {
    $base = oauthBase();
    return array(
        'issuer' => $base,
        'authorization_endpoint' => $base . '/oauth/authorize',
        'token_endpoint' => $base . '/oauth/token',
        'registration_endpoint' => $base . '/oauth/register',
        'response_types_supported' => array('code'),
        'grant_types_supported' => array('authorization_code'),
        'code_challenge_methods_supported' => array('S256'),
        'token_endpoint_auth_methods_supported' => array('none'),
    );
}

function oauthRedirectAllowed(mixed $uri): bool {
    return is_string($uri) && in_array($uri, OAUTH_REDIRECTS, true);
}

function oauthPkceMatches(string $verifier, string $challenge): bool {
    $computed = rtrim(strtr(base64_encode(hash('sha256', $verifier, true)), '+/', '-_'), '=');
    return hash_equals($computed, $challenge);
}

function oauthStorePath(string $kind, string $id): ?string {
    if (!in_array($kind, OAUTH_KINDS, true) || !preg_match('/^[a-f0-9]{32,64}$/', $id)) {
        return null;
    }
    return OAUTH_STORE_DIR . '/' . $kind . '/' . $id . '.json';
}

function oauthStoreWrite(string $kind, string $id, array $data): void {
    $path = oauthStorePath($kind, $id);
    if ($path === null) {
        throw new Exception('Bad oauth store key.');
    }
    $dir = dirname($path);
    if (!is_dir($dir) && !mkdir($dir, 0775, true) && !is_dir($dir)) {
        throw new Exception('Unable to create [' . $dir . '].');
    }
    $tmp = $path . '.' . bin2hex(random_bytes(4)) . '.tmp';
    file_put_contents($tmp, json_encode($data, JSON_UNESCAPED_SLASHES));
    rename($tmp, $path);
}

function oauthStoreRead(string $kind, string $id): ?array {
    $path = oauthStorePath($kind, $id);
    if ($path === null || !is_file($path)) {
        return null;
    }
    try {
        $json = file_get_contents($path);
    }
    catch (ErrorException $e) {
        return null; // deleted between the check and the read
    }
    $data = json_decode($json, true);
    return is_array($data) ? $data : null;
}

function oauthStoreDelete(string $kind, string $id): bool {
    $path = oauthStorePath($kind, $id);
    if ($path === null) {
        return false;
    }
    try {
        return unlink($path);
    }
    catch (ErrorException $e) {
        return false; // already gone
    }
}

// Null when missing or unreadable. Failing here must not throw: the error text
// holds the path, so the device id, and goes to the log and the client.
function oauthDeviceRead(string $deviceId): ?array {
    try {
        $data = json_decode(file_get_contents(getDeviceFile($deviceId)), true);
    }
    catch (ErrorException $e) {
        return null;
    }
    return is_array($data) ? $data : null;
}

function oauthDeviceApproved(string $deviceId): bool {
    return (oauthDeviceRead($deviceId)['authenticated'] ?? null) === 'SUCCESS';
}

function oauthStoreIds(string $kind): array {
    $files = glob(OAUTH_STORE_DIR . '/' . $kind . '/*.json') ?: array();
    return array_map(fn($file) => basename($file, '.json'), $files);
}

// Opportunistic, at the start of authorize, register and token. Parallel runs
// are fine: losing a race to delete a file is not an error. Only a device
// marked source=oauth and still NOT_YET is ever deleted, never a phone.
function oauthCleanup(): void {
    $now = time();
    foreach (oauthStoreIds('requests') as $id) {
        $request = oauthStoreRead('requests', $id);
        if ($request === null || ($request['expiresAt'] ?? 0) > $now) {
            continue;
        }
        $deviceId = (string)($request['deviceId'] ?? '');
        $device = oauthDeviceRead($deviceId);
        if ($device !== null && ($device['source'] ?? null) === 'oauth' && ($device['authenticated'] ?? null) === 'NOT_YET') {
            try {
                unlink(getDeviceFile($deviceId));
            }
            catch (ErrorException $e) {
                // Already gone, or retried by the next cleanup: the request goes either way.
            }
        }
        oauthStoreDelete('requests', $id);
    }
    foreach (oauthStoreIds('codes') as $id) {
        $code = oauthStoreRead('codes', $id);
        if ($code !== null && ($code['expiresAt'] ?? 0) <= $now) {
            oauthStoreDelete('codes', $id);
        }
    }
    foreach (oauthStoreIds('clients') as $id) {
        try {
            $old = filemtime(oauthStorePath('clients', $id)) < $now - OAUTH_CLIENT_MAX_AGE;
        }
        catch (ErrorException $e) {
            continue;
        }
        if ($old) {
            oauthStoreDelete('clients', $id);
        }
    }
}

function oauthError(string $code, int $status = 400): void {
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode(array('error' => $code), JSON_UNESCAPED_SLASHES);
}

// POST /oauth/register (RFC 7591), public clients only: no secret.
function oauthRegister(): void {
    oauthCleanup();
    $body = json_decode(file_get_contents('php://input'), true);
    $uris = is_array($body) ? ($body['redirect_uris'] ?? null) : null;
    if (!is_array($uris) || !array_is_list($uris) || count($uris) === 0) {
        oauthError('invalid_redirect_uri');
        return;
    }
    foreach ($uris as $uri) {
        if (!oauthRedirectAllowed($uri)) {
            oauthError('invalid_redirect_uri');
            return;
        }
    }
    // Only two URIs are allowed, so this bounds what we store and echo.
    $uris = array_values(array_unique($uris));
    $clientId = bin2hex(random_bytes(16));
    $issuedAt = time();
    oauthStoreWrite('clients', $clientId, array('client_id' => $clientId, 'client_id_issued_at' => $issuedAt, 'redirect_uris' => $uris));
    http_response_code(201);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode(array(
        'client_id' => $clientId,
        'client_id_issued_at' => $issuedAt,
        'redirect_uris' => $uris,
        'grant_types' => array('authorization_code'),
        'response_types' => array('code'),
        'token_endpoint_auth_method' => 'none',
    ), JSON_UNESCAPED_SLASHES);
}
