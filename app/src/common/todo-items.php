<?php

// todo_items / todo_item_update: no TODO parsing in PHP. The app's own model
// (src/frontend/todo-model.js, the code the GUI runs) does it, through
// src/bin/todo-model-cli.js under node, so MCP and the GUI show and change
// items the same way.

const TODO_TZ = 'Europe/Oslo';

/**
 * One request to the TODO model (see todo-model-cli.js). An answer with
 * {error, code} becomes an HttpException; node failing is a plain Exception.
 */
function todoModel(array $request): array {
    $env = array('TZ' => TODO_TZ, 'PATH' => getenv('PATH') ?: '/usr/local/bin:/usr/bin:/bin');
    $cmd = array('node', __DIR__ . '/../bin/todo-model-cli.js');
    $proc = proc_open($cmd, array(0 => array('pipe', 'r'), 1 => array('pipe', 'w'), 2 => array('pipe', 'w')), $pipes, null, $env);
    if (!is_resource($proc)) {
        throw new Exception('Unable to start node for the TODO model.');
    }
    fwrite($pipes[0], json_encode($request, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE));
    fclose($pipes[0]);
    $stdout = stream_get_contents($pipes[1]);
    $stderr = stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    $code = proc_close($proc);
    $out = json_decode($stdout, true);
    if ($code !== 0 || !is_array($out)) {
        throw new Exception('TODO model failed [' . $code . ']: ' . substr($stderr, 0, 500));
    }
    if (isset($out['error'])) {
        throw new HttpException($out['error'], $out['code'] ?? 500);
    }
    return $out;
}

// Repo path of a list id (main = TODO.md, the rest from TODO_LISTS), else 400.
function todoListPath($list): string {
    $lists = todoModel(array('cmd' => 'lists'));
    if (!is_string($list) || !isset($lists[$list])) {
        throw new HttpException('Unknown list. Lists: ' . implode(', ', array_keys($lists)) . '.', 400);
    }
    return $lists[$list];
}

// Truthy query/MCP flag: true, "true", "1".
function todoFlag($value): bool {
    return $value === true || $value === 1 || $value === '1' || $value === 'true';
}
