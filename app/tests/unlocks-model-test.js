// Unit tests for src/frontend/unlocks-model.js. Run: node tests/unlocks-model-test.js
'use strict';

const assert = require('assert');
const m = require('../src/frontend/unlocks-model.js');

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('ok   ' + name);
    } catch (error) {
        failures++;
        console.log('FAIL ' + name + '\n     ' + error.message.replace(/\n/g, '\n     '));
    }
}

test('countdown hours and minutes', () => {
    assert.strictEqual(m.unlockCountdown(1000 + 14399, 1000), '3 h 59 min');
});
test('countdown minutes', () => {
    assert.strictEqual(m.unlockCountdown(1000 + 899, 1000), '14 min');
});
test('countdown under a minute', () => {
    assert.strictEqual(m.unlockCountdown(1030, 1000), 'under 1 min');
});
test('countdown expired', () => {
    assert.strictEqual(m.unlockCountdown(1000, 1000), '');
    assert.strictEqual(m.unlockCountdown(900, 1000), '');
});
test('countdown whole hours', () => {
    assert.strictEqual(m.unlockCountdown(1000 + 3600, 1000), '1 h');
});
test('activeUnlocks drops expired and locked', () => {
    const list = [
        { id: 'a', unlocked: true, unlockedUntil: 2000 },
        { id: 'b', unlocked: true, unlockedUntil: 1000 },
        { id: 'c', unlocked: false, unlockedUntil: null },
        { id: 'd', unlocked: true, unlockedUntil: 500 },
    ];
    assert.deepStrictEqual(m.activeUnlocks(list, 1000).map((u) => u.id), ['a']);
});
test('durationLabel', () => {
    assert.deepStrictEqual([15, 60, 240].map((n) => m.durationLabel(n)), ['15 min', '1 h', '4 h']);
});

if (failures > 0) {
    console.log(failures + ' unlocks-model test(s) failed.');
    process.exit(1);
}
console.log('All unlocks-model tests OK.');
