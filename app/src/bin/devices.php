<?php

// Device admin, run inside the container (see approve-device.sh):
//   php bin/devices.php pending            pending devices, newest first, without
//                                          OAuth connectors (source=oauth):
//                                          "<id>\t<registeredAt>\t<name>\t<userAgent>"
//   php bin/devices.php approve <id|id-prefix|name>
//     A name may match several devices: then the newest pending one wins.
//     An app device whose request has expired (DEVICE_REQUEST_LIFETIME) is
//     refused and not listed: open the app on it again to ask anew.
//   Every approve/banking/unbanking is written to the bank audit log (action
//   'device', device "approve-device.sh (cli)"), like the app's #/devices page.
//   php bin/devices.php banking|unbanking <id|id-prefix|name>
//     Sets/removes "banking": true on an approved, non-OAuth device. A name
//     must match exactly one device. unbanking also locks every unlock that
//     device opened ("Locked: <title>", logged and audited as 'unbanking').

error_reporting(-1);
set_error_handler(function ($errno, $errstr, $errfile, $errline) {
    throw new ErrorException($errstr, 0, $errno, $errfile, $errline);
});

// unlocks.php and bank.php throw HttpException (defined in index.php for the web).
class HttpException extends Exception {
}
require __DIR__ . '/../common/unlocks.php';
require __DIR__ . '/../common/bank.php';
require __DIR__ . '/../common/devices.php';

// Who acts, in the audit log.
function cliActor(): object {
    return (object)array('deviceName' => 'approve-device.sh', 'deviceId' => 'cli');
}

function loadDevices() {
    $devices = array();
    foreach (glob(deviceDir() . '/device-*.json') as $file) {
        $device = json_decode(file_get_contents($file));
        if ($device == null) {
            // One bad file must not stop approvals of the others.
            fwrite(STDERR, 'Skipping unreadable device file [' . $file . "].\n");
            continue;
        }
        $device->file = $file;
        $devices[] = $device;
    }
    usort($devices, fn($a, $b) => strcmp($b->registeredAt ?? '', $a->registeredAt ?? ''));
    return $devices;
}

// Exactly one device by name, full id, or id prefix (4+ chars); exits 1 else.
// A name may match several devices: with $preferPending the newest pending one wins.
function matchOneDevice(string $wantedRaw, bool $preferPending): object {
    $wanted = mb_strtolower($wantedRaw);
    $byName = false;
    $matches = array_values(array_filter(loadDevices(), function ($d) use ($wanted, &$byName) {
        if (mb_strtolower($d->deviceName) === $wanted) {
            $byName = true;
            return true;
        }
        return strlen($wanted) >= 4 && str_starts_with($d->deviceId, $wanted);
    }));
    if ($preferPending && count($matches) > 1 && $byName) {
        // loadDevices() is newest first.
        $pending = array_values(array_filter($matches, fn($d) => $d->authenticated == 'NOT_YET'));
        $matches = array_slice($pending, 0, 1);
    }
    if (count($matches) != 1) {
        fwrite(STDERR, 'No single device matches [' . $wantedRaw . '] (' . count($matches) . ' found). Give more of the id, or run without arguments to pick.' . "\n");
        exit(1);
    }
    return $matches[0];
}

// Atomic: tmp file in the same dir, then rename. Keeps all other fields.
function writeDevice(object $device): void {
    $file = $device->file;
    unset($device->file);
    $tmp = $file . '.tmp';
    file_put_contents($tmp, json_encode($device, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    // Keep the original's permission bits (rename would give the tmp file's).
    chmod($tmp, fileperms($file) & 0777);
    rename($tmp, $file);
}

// A connector's id is its access token: only the short code goes on screen.
function shownId(object $device): string {
    return ($device->source ?? '') === 'oauth' ? substr($device->deviceId, 0, 8) : $device->deviceId;
}

$command = $argv[1] ?? '';
if ($command == 'pending') {
    foreach (loadDevices() as $device) {
        // Connectors stay out of the picker, where a stranger's could become the
        // default [1]. They are approved only by the code on their page.
        if ($device->authenticated == 'NOT_YET' && ($device->source ?? '') !== 'oauth' && !deviceRequestExpired($device, time())) {
            echo implode("\t", array($device->deviceId, $device->registeredAt ?? '', $device->deviceName, $device->userAgent ?? '')) . "\n";
        }
    }
}
elseif ($command == 'approve' && ($argv[2] ?? '') !== '') {
    $device = matchOneDevice($argv[2], true);
    if ($device->authenticated == 'NOT_YET' && ($device->source ?? '') !== 'oauth' && deviceRequestExpired($device, time())) {
        fwrite(STDERR, 'The request from [' . $device->deviceName . '] has expired. Open the app on that device again to ask anew.' . "\n");
        exit(1);
    }
    $device->authenticated = 'SUCCESS';
    writeDevice($device);
    deviceAudit(cliActor(), 'approve', $device, array('level' => 'approved'));
    echo 'Approved: ' . $device->deviceName . ' (' . shownId($device) . ")\n";
}
elseif (($command == 'banking' || $command == 'unbanking') && ($argv[2] ?? '') !== '') {
    $device = matchOneDevice($argv[2], false);
    if (($device->source ?? '') === 'oauth') {
        fwrite(STDERR, "OAuth connectors can never get banking.\n");
        exit(1);
    }
    if ($device->authenticated != 'SUCCESS') {
        fwrite(STDERR, 'Device [' . $device->deviceName . '] is not approved.' . "\n");
        exit(1);
    }
    if ($command == 'banking') {
        $device->banking = true;
    }
    else {
        unset($device->banking);
    }
    writeDevice($device);
    deviceAudit(cliActor(), $command, $device, array('level' => $command == 'banking' ? 'banking' : 'approved'));
    echo $device->deviceName . ' (' . substr($device->deviceId, 0, 8) . '): banking ' . ($command == 'banking' ? 'on' : 'off') . "\n";
    if ($command == 'unbanking') {
        foreach (unlockCloseOpenedBy($device, 'unbanking', time()) as $id) {
            echo 'Locked: ' . unlockRegistry()[$id]['title'] . "\n";
        }
    }
}
else {
    fwrite(STDERR, "Usage: php bin/devices.php pending | approve|banking|unbanking <id|id-prefix|name>\n");
    exit(2);
}
