<?php

// GET /api/status -> {services: [...], checkedAt}
require_once __DIR__ . '/../common/status/api.php';

checkAuthAndGetDevice();
jsonOut(statusAllView());
