<?php

// POST /oauth/token (form-urlencoded). Trades a single-use code for the device
// id, which is the access token. Never log what comes in or goes out here.

oauthCleanup();

if (($_POST['grant_type'] ?? null) !== 'authorization_code') {
    oauthError('unsupported_grant_type');
    return;
}
foreach (array('code', 'client_id', 'redirect_uri', 'code_verifier') as $name) {
    if (!is_string($_POST[$name] ?? null) || $_POST[$name] === '') {
        oauthError('invalid_request');
        return;
    }
}

// Read and delete first: single use even when a check below fails, and of
// parallel requests only the one that deletes the file goes on.
$key = hash('sha256', $_POST['code']);
$code = oauthStoreRead('codes', $key);
if ($code === null || !oauthStoreDelete('codes', $key)) {
    oauthError('invalid_grant');
    return;
}

if (
    ($code['expiresAt'] ?? 0) <= time()
    || $code['clientId'] !== $_POST['client_id']
    || $code['redirectUri'] !== $_POST['redirect_uri']
    || !oauthPkceMatches($_POST['code_verifier'], $code['challenge'])
    || (array_key_exists('resource', $_POST) && $_POST['resource'] !== oauthBase() . '/mcp')
    || !oauthDeviceApproved($code['deviceId'])
) {
    oauthError('invalid_grant');
    return;
}

header('Content-Type: application/json');
header('Cache-Control: no-store');
echo json_encode(array('access_token' => $code['deviceId'], 'token_type' => 'Bearer'), JSON_UNESCAPED_SLASHES);
