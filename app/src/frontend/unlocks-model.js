// Pure helpers for the unlocks views (tests: tests/unlocks-model-test.js).
// Times are unix seconds.

// Time left until unlockedUntil: '3 h 59 min', '14 min', 'under 1 min', or ''
// once it has passed.
function unlockCountdown(unlockedUntil, now) {
    const left = unlockedUntil - now;
    if (!(left > 0)) {
        return '';
    }
    const minutes = Math.floor(left / 60);
    if (minutes < 1) {
        return 'under 1 min';
    }
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours === 0) {
        return rest + ' min';
    }
    return hours + ' h' + (rest > 0 ? ' ' + rest + ' min' : '');
}

// The unlocks that are on and not yet expired.
function activeUnlocks(list, now) {
    return list.filter((u) => u.unlocked && u.unlockedUntil > now);
}

// Button text for a duration in minutes: '15 min', '1 h', '4 h'.
function durationLabel(minutes) {
    return minutes < 60 ? minutes + ' min' : (minutes / 60) + ' h';
}

if (typeof module !== 'undefined') {
    module.exports = { unlockCountdown, activeUnlocks, durationLabel };
}
