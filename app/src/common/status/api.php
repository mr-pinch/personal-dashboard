<?php

// JSON views of the saved status state, shared by the /api/status endpoints.

require_once __DIR__ . '/state.php';

/**
 * Endpoints that are not answering and have child checks left UNKNOWN by it: one entry each,
 * {endpoint, name, level, message, since (first failed run), lastOk, resultAt (when the
 * last results it served were made), unknown (count)}, oldest first.
 */
function statusDownEndpoints(array $checks) {
    $unknown = array();
    foreach ($checks as $c) {
        if ($c['level'] === 'UNKNOWN' && $c['endpoint'] !== null) {
            $unknown[$c['endpoint']] = ($unknown[$c['endpoint']] ?? 0) + 1;
        }
    }
    $down = array();
    foreach ($checks as $c) {
        if ($c['endpoint'] !== null || $c['level'] === 'OK' || $c['level'] === 'UNKNOWN' || !isset($unknown[$c['id']])) {
            continue;
        }
        $down[] = array(
            'endpoint' => $c['id'],
            'name' => $c['name'],
            'level' => $c['level'],
            'message' => $c['message'],
            'since' => $c['downSince'] ?? $c['since'],
            'lastOk' => $c['lastOk'] ?? null,
            'resultAt' => $c['resultAt'] ?? null,
            'unknown' => $unknown[$c['id']],
        );
    }
    usort($down, function ($a, $b) { return $a['since'] <=> $b['since']; });
    return $down;
}

/** One service for the list: config + saved state; level/lastChecked null when never checked. */
function statusServiceView(array $service, $state) {
    return array(
        'id' => $service['id'],
        'short' => $service['short'],
        'name' => $service['name'],
        'site' => $service['site'],
        'repo' => $service['repo'],
        'level' => $state['level'] ?? null,
        'since' => $state['since'] ?? null,
        'lastOk' => $state['lastOk'] ?? null,
        'lastChecked' => $state['lastChecked'] ?? null,
        'checks' => array_values($state['checks'] ?? array()),
        'down' => statusDownEndpoints($state['checks'] ?? array()),
    );
}

/** Same as the list item plus raw responses and endpoint urls. */
function statusServiceDetail(array $service, $state) {
    $view = statusServiceView($service, $state);
    $view['responses'] = $state['responses'] ?? null;
    $view['responsesAtLastOk'] = $state['responsesAtLastOk'] ?? null;
    $endpoints = array();
    foreach ($service['endpoints'] as $endpoint) {
        $endpoints[] = array('id' => $endpoint['id'], 'url' => $endpoint['url'] ?? $endpoint['file']);
    }
    $view['endpoints'] = $endpoints;
    return $view;
}

function statusAllView() {
    $saved = statusLoadAll();
    $services = array();
    $checkedAt = null;
    foreach (statusServices() as $service) {
        $view = statusServiceView($service, $saved[$service['id']] ?? null);
        $services[] = $view;
        if ($view['lastChecked'] !== null && ($checkedAt === null || $view['lastChecked'] > $checkedAt)) {
            $checkedAt = $view['lastChecked'];
        }
    }
    return array('services' => $services, 'checkedAt' => $checkedAt);
}

/** The service config for $id, or throws a 404. */
function statusFindService($id) {
    foreach (statusServices() as $service) {
        if ($service['id'] === $id) {
            return $service;
        }
    }
    throw new HttpException('Unknown service.', 404);
}
