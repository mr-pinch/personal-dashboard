<?php

// Services for the harness: all point at the mock container.
return array(
    array(
        'id' => 'host-test',
        'short' => 'Host',
        'name' => 'Hosts (mock)',
        'site' => 'http://personal-dashboard-test-mock/',
        'repo' => null,
        'endpoints' => array(
            array('id' => 'host1', 'url' => 'http://personal-dashboard-test-mock/host/health', 'kind' => 'host-health', 'json' => true),
            array('id' => 'host-responds', 'url' => 'http://personal-dashboard-test-mock/ok', 'kind' => 'responds', 'json' => false),
        ),
    ),
    array(
        'id' => 'redirect-test',
        'short' => 'Red',
        'name' => 'Redirect (mock)',
        'site' => 'http://personal-dashboard-test-mock/redirect',
        'repo' => null,
        'endpoints' => array(
            array('id' => 'redirect-responds', 'url' => 'http://personal-dashboard-test-mock/redirect', 'kind' => 'responds', 'json' => false),
        ),
    ),
    array(
        'id' => 'flip-test',
        'short' => 'Flip',
        'name' => 'Flip (mock)',
        'site' => 'http://personal-dashboard-test-mock/flip',
        'repo' => null,
        'endpoints' => array(
            array('id' => 'flip-responds', 'url' => 'http://personal-dashboard-test-mock/flip', 'kind' => 'responds', 'json' => false),
        ),
    ),
);
