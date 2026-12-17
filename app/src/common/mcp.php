<?php

// MCP server (Streamable HTTP, stateless, JSON only) at /mcp. A tool call runs
// the same src/api/*.php file as HTTP does, through the route table
// (routes.php), as the calling device. Errors answer with a fixed text; the
// stack trace only goes to the log. Exception: with PD_PUBLIC_URL unset,
// oauthBase() throws uncaught while building the 401 header, so PHP's own
// error output (possibly with a trace) is what the client gets.

const MCP_VERSIONS = array('2025-03-26', '2025-06-18', '2025-11-25');
const MCP_ORIGINS = array('https://claude.ai', 'https://claude.com');

// A JSON-RPC error answer (code, message), e.g. -32602.
class McpRpcError extends Exception {
}

function mcpJson($data, int $status = 200): void {
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
}

// Log text with device file paths blanked: a path holds the device's access token.
function mcpLogSafe(string $text): string {
    return preg_replace('~device-[^/\s\'"\]\)]*\.json~', 'device-<redacted>.json', $text);
}

function mcpHttpError(string $message, int $status): void {
    logPerm('MCP', 'WARN', $status . ' ' . $message);
    mcpJson(array('error' => $message), $status);
}

function mcpRpcError($id, int $code, string $message, int $status = 200): void {
    mcpJson(array('jsonrpc' => '2.0', 'id' => $id, 'error' => array('code' => $code, 'message' => $message)), $status);
}

function mcpHandle(): void {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
        header('Allow: POST');
        mcpHttpError('Method not allowed.', 405);
        return;
    }
    $origin = $_SERVER['HTTP_ORIGIN'] ?? null;
    if ($origin !== null && !in_array($origin, MCP_ORIGINS, true)) {
        mcpHttpError('Origin not allowed.', 403);
        return;
    }
    $version = $_SERVER['HTTP_MCP_PROTOCOL_VERSION'] ?? null;
    if ($version !== null && !in_array($version, MCP_VERSIONS, true)) {
        mcpHttpError('Unsupported MCP-Protocol-Version.', 400);
        return;
    }
    try {
        checkAuthAndGetDevice();
    }
    catch (HttpException $e) {
        header('WWW-Authenticate: Bearer resource_metadata="' . oauthBase() . '/.well-known/oauth-protected-resource"');
        mcpHttpError($e->getMessage(), 401);
        return;
    }
    catch (Throwable $e) {
        logPerm('MCP', 'ERROR', 'Authentication failed with an unexpected error (details withheld: they can hold a device file path).');
        mcpHttpError('Internal error.', 500);
        return;
    }

    $msg = json_decode(file_get_contents('php://input'));
    if ($msg === null && json_last_error() !== JSON_ERROR_NONE) {
        mcpRpcError(null, -32700, 'Parse error.', 400);
        return;
    }
    if (!is_object($msg)) {
        mcpRpcError(null, -32600, 'Invalid request: send one JSON-RPC message, no batches.');
        return;
    }
    // Notifications and the client's responses to us: nothing to answer.
    if (!isset($msg->id) || !isset($msg->method)) {
        http_response_code(202);
        return;
    }
    $id = $msg->id;
    if (!is_string($msg->method)) {
        mcpRpcError($id, -32600, 'Invalid request.');
        return;
    }
    $params = $msg->params ?? new stdClass();
    if (!is_object($params)) {
        mcpRpcError($id, -32602, 'params must be an object.');
        return;
    }

    try {
        $result = mcpDispatch($msg->method, $params);
        mcpJson(array('jsonrpc' => '2.0', 'id' => $id, 'result' => $result));
    }
    catch (McpRpcError $e) {
        mcpRpcError($id, $e->getCode(), $e->getMessage());
    }
    catch (Throwable $e) {
        logPerm('MCP', 'ERROR', mcpLogSafe($e->getMessage() . chr(10) . $e->getTraceAsString()));
        mcpRpcError($id, -32603, 'Internal error.');
    }
}

function mcpDispatch(string $method, stdClass $params): array|stdClass {
    switch ($method) {
        case 'initialize':
            $asked = $params->protocolVersion ?? null;
            return array(
                'protocolVersion' => in_array($asked, MCP_VERSIONS, true) ? $asked : MCP_VERSIONS[count(MCP_VERSIONS) - 1],
                'capabilities' => array('tools' => array('listChanged' => false)),
                'serverInfo' => array('name' => 'personal-dashboard', 'version' => pdBuild()),
            );
        case 'ping':
            return new stdClass();
        case 'tools/list':
            return array('tools' => array_map(function ($route) {
                $t = $route['tool'];
                return array(
                    'name' => $t['name'],
                    'title' => $t['title'],
                    'description' => unlockToolDescription($t),
                    'inputSchema' => $t['inputSchema'],
                    'annotations' => $t['annotations'],
                );
            }, apiTools()));
        case 'tools/call':
            $name = $params->name ?? null;
            $args = $params->arguments ?? new stdClass();
            if (!is_string($name)) {
                throw new McpRpcError('name must be a string.', -32602);
            }
            if (!is_object($args)) {
                throw new McpRpcError('arguments must be an object.', -32602);
            }
            return mcpCallTool($name, $args);
    }
    throw new McpRpcError('Method not found.', -32601);
}

// Runs the tool's API route; returns the MCP tool result. An HttpException is
// a tool error (isError, the API's {error, details}); unknown tool is a
// McpRpcError; anything else propagates for mcpHandle to log.
function mcpCallTool(string $name, stdClass $args): array {
    $found = null;
    foreach (apiTools() as $route) {
        if ($route['tool']['name'] === $name) {
            $found = $route;
        }
    }
    if ($found === null) {
        throw new McpRpcError('Unknown tool.', -32602);
    }
    $level = ob_get_level();
    ob_start();
    try {
        $_SERVER['REQUEST_METHOD'] = $found['method'];
        $_GET = array();
        unset($GLOBALS['pdApiBody']);
        $vars = array();
        $argsIn = $found['tool']['argsIn'];
        if ($argsIn === 'query') {
            $_GET = (array)$args;
        }
        elseif ($argsIn === 'body') {
            $GLOBALS['pdApiBody'] = $args;
        }
        foreach ($found['tool']['pathArgs'] ?? array() as $arg => $var) {
            if (!is_string($args->$arg ?? null)) {
                throw new HttpException($arg . ' must be a string.', 400);
            }
            // Same check as the HTTP router: the value must match its capture group.
            if (preg_match(apiRouteVarPattern($found, $var), $args->$arg) !== 1) {
                throw new HttpException($arg . ' is not valid.', 400);
            }
            $vars[$var] = $args->$arg;
        }
        unlockGuard($found, checkAuthAndGetDevice(), true, time());
        apiRouteRun($found, $vars, true);
        $out = ob_get_clean();
        // jsonOut echoes nothing when json_encode fails (e.g. a non-UTF-8 file).
        if ($out === '' || (json_decode($out) === null && json_last_error() !== JSON_ERROR_NONE)) {
            throw new Exception('Tool ' . $name . ' gave no JSON output.');
        }
        $text = $out;
        $isError = false;
    }
    catch (HttpException $e) {
        logPerm('HTTP', 'WARN', mcpLogSafe($e->getCode() . ' ' . $e->getMessage()));
        $error = array('error' => $e->getMessage());
        if ($e->details !== null) {
            $error['details'] = $e->details;
        }
        $text = json_encode($error, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
        $isError = true;
    }
    finally {
        while (ob_get_level() > $level) {
            ob_end_clean();
        }
        unset($GLOBALS['pdApiBody'], $GLOBALS['pdApiCall'], $GLOBALS['pdBankVia']);
        http_response_code(200);
        header('Content-Type: application/json');
    }
    $result = array('content' => array(array('type' => 'text', 'text' => $text)));
    $data = json_decode($text);
    if (is_object($data)) {
        $result['structuredContent'] = $data;
    }
    if ($isError) {
        $result['isError'] = true;
    }
    return $result;
}
