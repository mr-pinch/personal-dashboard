// Offline storage and sync (same idea as pos-on-the-road's outbox, simpler).
// Every edit produces the full new TODO.md. Unsynced edits live in ONE
// pending slot in IndexedDB: {baseSha, content, messages, rev, error}. Later
// edits overwrite content and append a message; baseSha stays the server
// commit the edits started from, so the server 3-way merges the whole batch.
// An error (e.g. 409 conflict) blocks syncing until retried or discarded.
// Plain globals, no modules, no deps. Loaded before the main app script.

const PD_DB_NAME = 'personal-dashboard';
let pdDbPromise = null;

function pdDbOpen() {
    if (pdDbPromise) {
        return pdDbPromise;
    }
    pdDbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(PD_DB_NAME, 1);
        req.onupgradeneeded = () => {
            req.result.createObjectStore('kv', { keyPath: 'key' });
        };
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
                db.close();
                pdDbPromise = null;
            };
            resolve(db);
        };
        req.onerror = () => {
            pdDbPromise = null;
            reject(req.error);
        };
    });
    return pdDbPromise;
}

async function kvGet(key) {
    const db = await pdDbOpen();
    return new Promise((resolve, reject) => {
        const req = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        req.onsuccess = () => resolve(req.result ? req.result.value : null);
        req.onerror = () => reject(req.error);
    });
}

async function kvSet(key, value) {
    const db = await pdDbOpen();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        const store = tx.objectStore('kv');
        if (value === null) {
            store.delete(key);
        } else {
            store.put({ key: key, value: value });
        }
        // Resolve on commit, not on the request: only then is it durable.
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
    });
}

function pdAuthHeaders() {
    return { 'Authorization': 'bearer ' + localStorage.getItem('deviceId') };
}

// Last ~40 sync events (queue, send, result) in IndexedDB, shown under
// "Details" when a sync fails: enough to see which base each save used.
async function pdLog(event, data) {
    try {
        const log = (await kvGet('synclog')) || [];
        log.push(Object.assign({ at: new Date().toISOString(), event: event }, data));
        await kvSet('synclog', log.slice(-40));
    } catch (error) {
        console.warn('Sync log failed:', error);
    }
}

function pdNotify() {
    window.dispatchEvent(new Event('pd-state-changed'));
}

// ---- server state ----

// Returns {sha, content, build, fromCache}. Falls back to the last copy in
// IndexedDB (build is then undefined: no news about the server).
async function todoLoadServer() {
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const response = await fetch('./api/todo', { headers: pdAuthHeaders(), signal: controller.signal });
        clearTimeout(timer);
        if (!response.ok) {
            throw new Error('HTTP ' + response.status + ': ' + (await response.text()).substring(0, 300));
        }
        const server = await response.json();
        await kvSet('server', server);
        return { sha: server.sha, content: server.content, build: server.build, fromCache: false };
    } catch (error) {
        const cached = await kvGet('server');
        if (cached) {
            console.warn('Using cached TODO.md:', error);
            return { sha: cached.sha, content: cached.content, fromCache: true };
        }
        throw error;
    }
}

// ---- pending slot ----

function todoPendingGet() {
    return kvGet('pending');
}

// Serialized: two quick edits must not both read an empty slot (the second
// would overwrite the first with the same rev, and the drain would then
// treat it as already sent).
let pdQueueChain = Promise.resolve();

function todoQueueSave(baseSha, content, message) {
    pdQueueChain = pdQueueChain
        .then(() => todoQueueSaveNow(baseSha, content, message))
        .catch((error) => alert('Could not store the change on this device: ' + error));
    return pdQueueChain;
}

async function todoQueueSaveNow(baseSha, content, message) {
    // Read before the slot (keep its read-then-write tight). The base text
    // lets "Details" show what this device changed.
    const server = await kvGet('server');
    const pending = await todoPendingGet();
    const logEntry = { message: message, uiBaseSha: baseSha, pendingBaseSha: pending ? pending.baseSha : null, rev: pending ? pending.rev + 1 : 1 };
    if (pending) {
        pending.content = content;
        pending.messages.push(message);
        pending.rev += 1;
        await kvSet('pending', pending);
    } else {
        const baseContent = server && server.sha === baseSha ? server.content : null;
        await kvSet('pending', { baseSha: baseSha, baseContent: baseContent, content: content, messages: [message], rev: 1, error: null });
    }
    // Logged after the write: an await between read and write of the slot
    // widens the race with the drain.
    await pdLog('queue', logEntry);
    pdNotify();
    todoDrain();
}

async function todoPendingRetry() {
    const pending = await todoPendingGet();
    if (pending) {
        pending.error = null;
        pending.errorDetails = null;
        await pdLog('retry', { rev: pending.rev });
        await kvSet('pending', pending);
    }
    pdNotify();
    return todoDrain();
}

// TODO.md at the pending slot's base commit: stored with the slot, or (for
// slots from before baseContent existed) fetched from the server.
async function todoPendingBaseContent(pending) {
    if (typeof pending.baseContent === 'string') {
        return pending.baseContent;
    }
    const response = await fetch('./api/todo?sha=' + encodeURIComponent(pending.baseSha), { headers: pdAuthHeaders() });
    if (!response.ok) {
        throw new Error('HTTP ' + response.status + ': ' + (await response.text()).substring(0, 300));
    }
    return (await response.json()).content;
}

async function todoPendingDiscard() {
    await pdLog('discard', {});
    await kvSet('pending', null);
    pdNotify();
}

// The server now holds exactly what was sent, so edits made since then are
// based on that commit. With the old base the server would see a line moved
// in flight as a new line next to the one it just committed, and keep both.
// In the queue chain: must not overwrite an edit being queued.
function todoPendingRebase(server, sentMessages) {
    pdQueueChain = pdQueueChain
        .then(async () => {
            const slot = await todoPendingGet();
            if (slot) {
                slot.baseSha = server.sha;
                slot.baseContent = server.content;
                slot.messages = slot.messages.slice(sentMessages);
                await kvSet('pending', slot);
            }
        })
        .catch((error) => console.warn('Could not move pending edits to the new commit:', error));
    return pdQueueChain;
}

// ---- drain ----

let pdDrainPromise = null;
let pdOffline = false;

function todoDrain() {
    if (pdDrainPromise) {
        return pdDrainPromise;
    }
    pdDrainPromise = (async () => {
        try {
            while (true) {
                const pending = await todoPendingGet();
                if (!pending || pending.error) {
                    return;
                }
                await pdLog('send', { baseSha: pending.baseSha, rev: pending.rev, messages: pending.messages.length });
                let response;
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 30000);
                try {
                    response = await fetch('./api/todo/save', {
                        method: 'POST',
                        headers: Object.assign({ 'Content-Type': 'application/json' }, pdAuthHeaders()),
                        body: JSON.stringify({
                            baseSha: pending.baseSha,
                            content: pending.content,
                            message: pending.messages.join('; '),
                        }),
                        signal: controller.signal,
                    });
                } catch (networkError) {
                    // A timeout may still have been processed: replaying the
                    // same save later is harmless (server merge is idempotent).
                    pdOffline = true;
                    await pdLog('network-error', { rev: pending.rev, error: String(networkError) });
                    return;
                } finally {
                    clearTimeout(timer);
                }
                pdOffline = false;

                const text = await response.text();
                const server = response.ok ? JSON.parse(text) : null;
                // Before reading the slot again (keep that read-then-write tight).
                await pdLog(response.ok ? 'ok' : 'failed', response.ok
                    ? { rev: pending.rev, sha: server.sha, committed: server.committed }
                    : { rev: pending.rev, status: response.status });
                const syncLog = response.ok ? null : await kvGet('synclog');
                const latest = await todoPendingGet();
                if (!response.ok) {
                    if (latest) {
                        let body = null;
                        try {
                            body = JSON.parse(text);
                        } catch (error) {
                            // Not JSON (e.g. a PHP fatal): keep the raw text.
                        }
                        latest.error = 'HTTP ' + response.status + ': '
                            + (body && typeof body.error === 'string' ? body.error : text.substring(0, 500));
                        latest.errorDetails = {
                            at: new Date().toISOString(),
                            build: typeof PD_BUILD === 'undefined' ? null : PD_BUILD,
                            status: response.status,
                            sent: { baseSha: pending.baseSha, rev: pending.rev, messages: pending.messages },
                            server: body ? (body.details || body) : text,
                            syncLog: syncLog,
                        };
                        await kvSet('pending', latest);
                    }
                    return;
                }
                await kvSet('server', { sha: server.sha, content: server.content });
                if (latest && latest.rev === pending.rev) {
                    await kvSet('pending', null);
                    return;
                }
                // Edited while in flight: loop to send the slot.
                if (server.content === pending.content) {
                    await todoPendingRebase(server, pending.messages.length);
                }
                // Otherwise the server merged in changes from elsewhere, so
                // this device's text is at no commit: the slot keeps its old
                // base. A line moved in flight can then come out twice.
            }
        } finally {
            pdDrainPromise = null;
            pdNotify();
        }
    })();
    return pdDrainPromise;
}

window.addEventListener('online', () => todoDrain());
setInterval(() => todoDrain(), 30000);
