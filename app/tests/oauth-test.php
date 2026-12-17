<?php

// Unit tests for src/common/oauth.php (pure helpers). Run: php tests/oauth-test.php

require __DIR__ . '/../src/common/oauth.php';

$failures = 0;

function check($name, $expected, $actual) {
    global $failures;
    if ($expected === $actual) {
        echo "ok   $name\n";
    } else {
        $failures++;
        echo "FAIL $name\n  expected: " . var_export($expected, true) . "\n  actual:   " . var_export($actual, true) . "\n";
    }
}

check('pkce rfc7636 vector', true, oauthPkceMatches('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'));
check('pkce wrong', false, oauthPkceMatches('wrong', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'));
check('redirect claude.ai', true, oauthRedirectAllowed('https://claude.ai/api/mcp/auth_callback'));
check('redirect claude.com', true, oauthRedirectAllowed('https://claude.com/api/mcp/auth_callback'));
check('redirect suffix', false, oauthRedirectAllowed('https://claude.ai/api/mcp/auth_callback/x'));
check('redirect other', false, oauthRedirectAllowed('https://evil.example/cb'));
check('redirect non-string', false, oauthRedirectAllowed(5));

exit($failures > 0 ? 1 : 0);
