// Unit tests for src/frontend/devices-model.js. Run: node tests/devices-model-test.js
'use strict';

const assert = require('assert');
const m = require('../src/frontend/devices-model.js');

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

const levels = [
    { id: 'approved', title: 'Approved', grantable: true },
    { id: 'banking', title: 'Banking', grantable: false },
];

test('request left', () => {
    assert.strictEqual(m.deviceRequestLeft(1000 + 86399, 1000), '23 h 59 min');
    assert.strictEqual(m.deviceRequestLeft(1000 + 600, 1000), '10 min');
    assert.strictEqual(m.deviceRequestLeft(1030, 1000), 'under 1 min');
    assert.strictEqual(m.deviceRequestLeft(1000, 1000), '');
});
test('expired by flag or time', () => {
    assert.strictEqual(m.deviceRequestExpired({ expired: true, expiresAt: 5000 }, 1000), true);
    assert.strictEqual(m.deviceRequestExpired({ expired: false, expiresAt: 1000 }, 1000), true);
    assert.strictEqual(m.deviceRequestExpired({ expired: false, expiresAt: null }, 1000), true);
    assert.strictEqual(m.deviceRequestExpired({ expired: false, expiresAt: 1001 }, 1000), false);
});
test('grantable levels: never above my own', () => {
    assert.deepStrictEqual(m.deviceGrantableLevels(levels, 'approved').map((l) => l.id), ['approved']);
    // Even if the server said grantable, the client keeps banking hidden for a non-banking device.
    assert.deepStrictEqual(m.deviceGrantableLevels(levels.map((l) => Object.assign({}, l, { grantable: true })), 'approved').map((l) => l.id), ['approved']);
    assert.deepStrictEqual(m.deviceGrantableLevels(levels.map((l) => Object.assign({}, l, { grantable: true })), 'banking').map((l) => l.id), ['approved', 'banking']);
});
test('banking needs the confirmation step', () => {
    assert.strictEqual(m.deviceNeedsConfirm('banking'), true);
    assert.strictEqual(m.deviceNeedsConfirm('approved'), false);
});
test('confirmation matches the code only', () => {
    assert.strictEqual(m.deviceConfirmMatches(' 1A2B3C4D ', '1a2b3c4d'), true);
    assert.strictEqual(m.deviceConfirmMatches('1a2b3c4', '1a2b3c4d'), false);
    assert.strictEqual(m.deviceConfirmMatches(undefined, '1a2b3c4d'), false);
});
test('actions: pending', () => {
    assert.deepStrictEqual(m.deviceActions({ expiresAt: 2000, expired: false }, 'approved', 1000), ['approve', 'deny']);
    assert.deepStrictEqual(m.deviceActions({ expiresAt: 900, expired: false }, 'approved', 1000), ['deny']);
});
test('actions: approved', () => {
    assert.deepStrictEqual(m.deviceActions({ level: 'approved', self: false }, 'approved', 1000), ['revoke']);
    assert.deepStrictEqual(m.deviceActions({ level: 'banking', self: false }, 'approved', 1000), []);
    assert.deepStrictEqual(m.deviceActions({ level: 'banking', self: false }, 'banking', 1000), ['revoke']);
    assert.deepStrictEqual(m.deviceActions({ level: 'approved', self: true }, 'banking', 1000), []);
});
test('audit text', () => {
    assert.strictEqual(m.deviceAuditText({ time: '2026-12-01T10:00:00.000Z', device: 'laptop (cccccccc)', outcome: 'approve', details: { target: 'phone (11111111)', level: 'approved' } }),
        '2026-12-01 10:00 approve phone (11111111) approved by laptop (cccccccc)');
    assert.strictEqual(m.deviceAuditText({ time: '2026-12-01T10:00:00.000Z', device: 'laptop (cccccccc)', outcome: 'denied', details: { tried: 'approve', target: 'phone (11111111)', level: 'banking', message: 'No.' } }),
        '2026-12-01 10:00 refused approve phone (11111111) banking by laptop (cccccccc) (No.)');
});

if (failures > 0) {
    console.log(failures + ' failure(s)');
    process.exit(1);
}
