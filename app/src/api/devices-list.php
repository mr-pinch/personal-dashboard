<?php

// GET: pending and approved devices for #/devices (see common/devices.php).
jsonOut(deviceAdminList(checkAuthAndGetDevice(), time()));
