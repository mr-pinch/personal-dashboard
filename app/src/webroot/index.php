<?php

// Router AND shared library (same layout as pos-on-the-road). php -S runs
// this file for every request; real static files (logos) are handed back to
// the built-in server. .php files are never served directly, and
// manifest.json goes through the router (it gets cache-busted icon URLs).
if (PHP_SAPI === 'cli-server') {
    $docroot = realpath(__DIR__);
    $requestedPath = realpath($docroot . parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH));
    if (
        $requestedPath !== false
        && str_starts_with($requestedPath, $docroot . DIRECTORY_SEPARATOR)
        && is_file($requestedPath)
        && strtolower(pathinfo($requestedPath, PATHINFO_EXTENSION)) !== 'php'
        && basename($requestedPath) !== 'manifest.json'
    ) {
        return false;
    }
}

// Any warning is fatal: throw, so bugs surface instead of being skipped.
error_reporting(-1);
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});
set_exception_handler(function (Throwable $error) {
    logPerm('EXCEPTION_HANDLER', 'ERROR', $error->getMessage() . chr(10) . $error->getTraceAsString());
    if (!headers_sent()) {
        header('HTTP/1.1 500 Internal Server Error');
        header('Content-Type: text/plain');
    }
    // Small, trusted user base: show the full error (debug from the phone).
    echo $error->getMessage() . "\n\n" . $error->getTraceAsString();
    exit(1);
});

class HttpException extends Exception {
    // Optional extra data, sent as "details" in the JSON error response.
    public $details = null;

    public function __construct($message, $code, $details = null) {
        parent::__construct($message, $code);
        $this->details = $details;
    }
}

function logPerm($logger, $level, $message) {
    $data = array(
        'datetime' => date('c'),
        'level' => $level,
        'logger' => $logger,
        'message' => $message,
        'request_method' => $_SERVER['REQUEST_METHOD'] ?? null,
        'uri' => $_SERVER['REQUEST_URI'] ?? null,
    );
    error_log(json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
}

function jsonOut($data, $status = 200) {
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
}

function readJsonBody() {
    if ($_SERVER['REQUEST_METHOD'] != 'POST') {
        throw new HttpException('Not POST.', 405);
    }
    // MCP hands a tool call's arguments in here (php://input holds the JSON-RPC message).
    if (isset($GLOBALS['pdApiBody'])) {
        return $GLOBALS['pdApiBody'];
    }
    $data = json_decode(file_get_contents('php://input'));
    if (!is_object($data)) {
        throw new HttpException('Body must be a JSON object.', 400);
    }
    return $data;
}

/**
 * -- AUTHENTICATION ---
 * Same model as pos-on-the-road: the client sends "Authorization: Bearer
 * <device-uuid>". POST /api/authenticate self-registers the device as
 * NOT_YET; approve it with ./approve-device.sh (sets SUCCESS).
 */
function validateDeviceId($deviceId) {
    if (!is_string($deviceId) || !preg_match('/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i', $deviceId)) {
        throw new HttpException('Invalid device id format.', 400);
    }
}

function getDeviceFile($deviceId) {
    return deviceDir() . '/device-' . strtolower($deviceId) . '.json';
}

function checkAuthAndGetDevice() {
    $header = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    if (!preg_match('/^bearer (.+)$/i', trim($header), $m)) {
        throw new HttpException('Missing Authorization header.', 401);
    }
    validateDeviceId($m[1]);
    $deviceFile = getDeviceFile($m[1]);
    if (!file_exists($deviceFile)) {
        throw new HttpException('Unknown device.', 401);
    }
    $device = json_decode(file_get_contents($deviceFile));
    if ($device == null) {
        throw new Exception('Unable to read device file [' . $deviceFile . '].');
    }
    if ($device->authenticated != 'SUCCESS') {
        throw new HttpException('Device not approved.', 403);
    }
    return $device;
}

/**
 * Cloudflare caches .js and .png for 4 hours whatever Cache-Control we send
 * (HTML and JSON come through uncached). So the HTML and the manifest point
 * at those files with a content-hash URL: every quoted occurrence of a name
 * in $text gets "?v=<hash>". $files maps name (as written in $text) => path.
 */
function cacheBust($text, $files) {
    foreach ($files as $name => $file) {
        $version = substr(md5_file($file), 0, 10);
        foreach (array('"', "'") as $quote) {
            $text = str_replace($quote . $name . $quote, $quote . $name . '?v=' . $version . $quote, $text);
        }
    }
    return $text;
}

// Build id from src/BUILD (format: see deploy.sh), 'dev' without.
function pdBuild() {
    $buildFile = __DIR__ . '/../BUILD';
    return is_file($buildFile) ? trim(file_get_contents($buildFile)) : 'dev';
}

require __DIR__ . '/../common/git.php';
require __DIR__ . '/../common/archive.php';
require __DIR__ . '/../common/todo-items.php';
require __DIR__ . '/../common/routes.php';
require __DIR__ . '/../common/mcp.php';
require __DIR__ . '/../common/oauth.php';
require __DIR__ . '/../common/unlocks.php';
require __DIR__ . '/../common/bank.php';
require __DIR__ . '/../common/devices.php';

// The app is served at / and under /personal-dashboard/ (Cloudflare tunnel on
// your public host name). Without the trailing slash the relative URLs (./api/...)
// would resolve outside the prefix.
if (parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) === '/personal-dashboard') {
    header('Location: /personal-dashboard/', true, 301);
    exit;
}
$path = preg_replace('#^/personal-dashboard(?=/|$)#', '', parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH));
if ($path === '') {
    $path = '/';
}

try {
    if ($path == '/mcp') {
        mcpHandle();
    }
    elseif ($path == '/.well-known/oauth-protected-resource' || $path == '/.well-known/oauth-protected-resource/personal-dashboard/mcp') {
        header('Content-Type: application/json');
        echo json_encode(oauthProtectedResourceMetadata(), JSON_UNESCAPED_SLASHES);
    }
    elseif (in_array($path, array(
        '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/personal-dashboard',
        '/.well-known/openid-configuration', '/.well-known/openid-configuration/personal-dashboard',
    ), true)) {
        header('Content-Type: application/json');
        echo json_encode(oauthServerMetadata(), JSON_UNESCAPED_SLASHES);
    }
    elseif ($path == '/oauth/register' && $_SERVER['REQUEST_METHOD'] === 'POST') {
        oauthRegister();
    }
    elseif ($path == '/oauth/authorize' && $_SERVER['REQUEST_METHOD'] === 'GET') {
        include __DIR__ . '/../oauth/authorize.php';
    }
    elseif ($path == '/oauth/token' && $_SERVER['REQUEST_METHOD'] === 'POST') {
        include __DIR__ . '/../oauth/token.php';
    }
    elseif (str_starts_with($path, '/api/') && ($apiMatch = apiRouteMatch($path)) !== null) {
        if (isset($apiMatch['route']['tool']['unlock'])) {
            unlockGuard($apiMatch['route'], checkAuthAndGetDevice(), false, time());
        }
        apiRouteRun($apiMatch['route'], $apiMatch['vars']);
    }
    elseif ($path == '/sw.js' || $path == '/offline.js' || $path == '/todo-model.js' || $path == '/unlocks-model.js' || $path == '/bank-model.js' || $path == '/devices-model.js') {
        header('Content-Type: application/javascript');
        // Revalidate every load so a deploy is never masked by a stale copy.
        header('Cache-Control: no-cache');
        readfile(__DIR__ . '/../frontend' . $path);
    }
    elseif ($path == '/manifest.json') {
        // Without manifest + icons the PWA is not installable.
        header('Content-Type: application/manifest+json');
        header('Cache-Control: no-cache');
        echo cacheBust(file_get_contents(__DIR__ . '/manifest.json'), array(
            'logo-192.png' => __DIR__ . '/logo-192.png',
            'logo-512.png' => __DIR__ . '/logo-512.png',
        ));
    }
    elseif (preg_match('#^/logo(-\d+)?\.png$#', $path)) {
        // Icons under the /personal-dashboard/ prefix (unprefixed ones are
        // served by php -S directly, see the top of this file).
        header('Content-Type: image/png');
        readfile(__DIR__ . $path);
    }
    elseif ($path == '/') {
        header('Content-Type: text/html; charset=utf-8');
        header('Cache-Control: no-cache');
        $frontend = __DIR__ . '/../frontend';
        $html = cacheBust(file_get_contents($frontend . '/index.html'), array(
            'offline.js' => $frontend . '/offline.js',
            'todo-model.js' => $frontend . '/todo-model.js',
            'unlocks-model.js' => $frontend . '/unlocks-model.js',
            'bank-model.js' => $frontend . '/bank-model.js',
            'devices-model.js' => $frontend . '/devices-model.js',
            './sw.js' => $frontend . '/sw.js',
            'logo.png' => __DIR__ . '/logo.png',
        ));
        echo str_replace('{{PD_BUILD}}', pdBuild(), $html);
    }
    else {
        throw new HttpException('Not found.', 404);
    }
}
catch (HttpException $e) {
    logPerm('HTTP', 'WARN', $e->getCode() . ' ' . $e->getMessage());
    $out = array('error' => $e->getMessage());
    if ($e->details !== null) {
        $out['details'] = $e->details;
    }
    jsonOut($out, $e->getCode());
}
