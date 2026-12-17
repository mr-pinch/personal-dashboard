// Pure helpers for the #/devices view (tests: tests/devices-model-test.js).
// The server (common/devices.php) decides every rule again; these only pick
// which buttons to show. Times are unix seconds.

const DEVICE_LEVEL_RANK = { approved: 1, banking: 2 };

function deviceLevelRank(level) {
    return DEVICE_LEVEL_RANK[level] || 0;
}

// Time left on a pending request: '23 h 59 min', '14 min', 'under 1 min', or ''
// once it has expired.
function deviceRequestLeft(expiresAt, now) {
    const left = expiresAt - now;
    if (!(left > 0)) {
        return '';
    }
    const minutes = Math.floor(left / 60);
    if (minutes < 1) {
        return 'under 1 min';
    }
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return hours === 0 ? rest + ' min' : hours + ' h' + (rest > 0 ? ' ' + rest + ' min' : '');
}

// Is a pending request expired at `now` (the server's flag, or its time)?
function deviceRequestExpired(d, now) {
    return d.expired === true || !(d.expiresAt > now);
}

// The levels this device may grant (never above its own).
function deviceGrantableLevels(levels, myLevel) {
    return levels.filter((l) => l.grantable && deviceLevelRank(l.id) <= deviceLevelRank(myLevel));
}

function deviceNeedsConfirm(level) {
    return level === 'banking';
}

// The typed confirmation for a banking grant: the device's 8-char code.
function deviceConfirmMatches(typed, id8) {
    return typeof typed === 'string' && typed.trim().toLowerCase() === id8;
}

// Buttons for a row: pending -> approve (unless expired) + deny; approved ->
// revoke, unless it is this device or above my level.
function deviceActions(d, myLevel, now) {
    if (d.level === undefined) {
        return deviceRequestExpired(d, now) ? ['deny'] : ['approve', 'deny'];
    }
    if (d.self || deviceLevelRank(d.level) > deviceLevelRank(myLevel)) {
        return [];
    }
    return ['revoke'];
}

// One audit entry as text: '2026-12-01 10:00 approve phone (11111111) banking by laptop (22222222)'.
function deviceAuditText(e) {
    const d = e.details || {};
    const when = String(e.time || '').replace('T', ' ').slice(0, 16);
    const parts = [when, e.outcome === 'denied' ? 'refused ' + (d.tried || '') : e.outcome];
    if (d.target) {
        parts.push(d.target);
    }
    if (d.level) {
        parts.push(d.level);
    }
    parts.push('by ' + (e.device || '?'));
    if (e.outcome === 'denied' && d.message) {
        parts.push('(' + d.message + ')');
    }
    return parts.join(' ');
}

if (typeof module !== 'undefined') {
    module.exports = { deviceLevelRank, deviceRequestLeft, deviceRequestExpired, deviceGrantableLevels, deviceNeedsConfirm, deviceConfirmMatches, deviceActions, deviceAuditText };
}
