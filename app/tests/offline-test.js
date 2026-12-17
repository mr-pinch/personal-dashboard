// Unit tests for src/frontend/offline.js sync. Runs the real file in a vm with
// fake storage and a fake server. Run: node tests/offline-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../src/frontend/offline.js'), 'utf8');

// Fake server: `respond` gets each save body and returns its JSON answer.
function setup(respond) {
    const kv = {};
    const sent = [];
    const context = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        AbortController,
        localStorage: { getItem: () => 'device' },
        window: { addEventListener: () => {}, dispatchEvent: () => {} },
        Event: function () {},
        alert: (message) => { throw new Error('alert: ' + message); },
        fetch: async (url, options) => {
            const body = JSON.parse(options.body);
            sent.push(body);
            const answer = await respond(body, sent.length);
            return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
        },
    });
    vm.runInContext(source, context);
    context.kvGet = async (key) => (key in kv ? JSON.parse(kv[key]) : null);
    context.kvSet = async (key, value) => {
        if (value === null) {
            delete kv[key];
        } else {
            kv[key] = JSON.stringify(value);
        }
    };
    return { context, kv, sent };
}

async function settle(context) {
    while (context.todoDrain() !== null && (await context.todoPendingGet()) !== null) {
        await context.todoDrain();
    }
}

async function main() {
    let failures = 0;
    async function test(name, fn) {
        try {
            await fn();
            console.log('ok   ' + name);
        } catch (error) {
            failures++;
            console.log('FAIL ' + name + '\n     ' + error.message.replace(/\n/g, '\n     '));
        }
    }

    await test('an edit made while a save is in flight is based on the commit that save made', async () => {
        const { context, sent } = setup(async (body, n) => {
            if (n === 1) {
                await context.todoQueueSave('S0', 'moved', 'Rearrange: x');
            }
            return { sha: 'S' + n, content: body.content, committed: true };
        });
        await context.todoQueueSave('S0', 'added', 'Add: x');
        await settle(context);
        assert.deepStrictEqual(sent.map((s) => [s.baseSha, s.content]), [['S0', 'added'], ['S1', 'moved']]);
        // Only the new edit: the add is already in S1's history.
        assert.strictEqual(sent[1].message, 'Rearrange: x');
    });

    await test('the moved-on slot keeps the new commit as its base text', async () => {
        let seen = null;
        const { context } = setup(async (body, n) => {
            if (n === 1) {
                await context.todoQueueSave('S0', 'moved', 'Rearrange: x');
            } else {
                seen = await context.todoPendingGet();
            }
            return { sha: 'S' + n, content: body.content, committed: true };
        });
        await context.todoQueueSave('S0', 'added', 'Add: x');
        await settle(context);
        assert.strictEqual(seen.baseSha, 'S1');
        assert.strictEqual(seen.baseContent, 'added');
    });

    await test('if the server merged other changes in, the slot keeps its old base', async () => {
        const { context, sent } = setup(async (body, n) => {
            if (n === 1) {
                await context.todoQueueSave('S0', 'moved', 'Rearrange: x');
            }
            // Not what was sent: S1 is not this device's text, basing on it
            // would revert the other device's change.
            return { sha: 'S' + n, content: body.content + '+other', committed: true };
        });
        await context.todoQueueSave('S0', 'added', 'Add: x');
        await settle(context);
        assert.deepStrictEqual(sent.map((s) => s.baseSha), ['S0', 'S0']);
    });

    await test('an edit during the save is not lost', async () => {
        const { context, kv, sent } = setup(async (body, n) => {
            if (n === 1) {
                await context.todoQueueSave('S0', 'second', 'Check: y');
            }
            return { sha: 'S' + n, content: body.content, committed: true };
        });
        await context.todoQueueSave('S0', 'first', 'Add: x');
        await settle(context);
        assert.strictEqual(sent[sent.length - 1].content, 'second');
        assert.strictEqual(kv.pending, undefined);
        assert.strictEqual(JSON.parse(kv.server).content, 'second');
    });

    if (failures > 0) {
        console.log(failures + ' failed');
        process.exit(1);
    }
    console.log('All offline tests OK.');
}

main();
