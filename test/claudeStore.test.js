'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { refreshClaude, GAP_MS, LEASE_MS, EMPTY_LOCK_MS, HOST_HASH } = require('../src/claudeUsageStore');
const { spawn } = require('node:child_process');

test('concurrent windows share one query; failures retain the last observed snapshot and back off', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-store-'));
    let clock = Date.now();
    let calls = 0;
    const data = { fetchedAt: clock, windows: [], spend: { used: 1 } };
    const opts = {
        storageDir: dir,
        now: () => clock,
        query: async () => {
            calls++;
            await new Promise((r) => setTimeout(r, 30));
            return data;
        }
    };
    try {
        await Promise.all(Array.from({ length: 5 }, () => refreshClaude(opts)));
        assert.equal(calls, 1);
        assert.deepEqual((await refreshClaude(opts)).data, data);
        clock += GAP_MS + 1;
        const bad = {
            ...opts,
            query: async () => {
                calls++;
                throw new Error('SECRET token');
            }
        };
        const result = await refreshClaude(bad);
        assert.equal(result.error, 'query-failed');
        assert.deepEqual(result.data, data);
        await refreshClaude({ ...bad, force: true });
        assert.equal(calls, 2);
        assert.equal(
            (await fs.readdir(dir)).some((n) => n.includes('lock')),
            false
        );
        assert.doesNotMatch(await fs.readFile(path.join(dir, 'claude-usage-v1.json'), 'utf8'), /SECRET/);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('profile keys isolate cache files, locks and the 5-minute gap without leaking the key', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-profiles-'));
    const clock = Date.now();
    let calls = 0;
    const opts = (profileKey) => ({
        storageDir: dir,
        profileKey,
        now: () => clock,
        query: async () => ({ fetchedAt: clock, windows: [], spend: { used: ++calls } })
    });
    try {
        const a = await refreshClaude(opts('/home/secret/.claude-a'));
        const b = await refreshClaude(opts('/home/secret/.claude-b'));
        assert.equal(calls, 2, 'a second profile is not throttled by the first');
        assert.notEqual(a.data.spend.used, b.data.spend.used);
        assert.equal((await refreshClaude(opts('/home/secret/.claude-a'))).data.spend.used, a.data.spend.used);
        assert.equal(calls, 2, 'the same profile still honours its own TTL');
        await refreshClaude(opts(''));
        assert.equal(calls, 3, 'the default cache is separate from profile caches');
        const names = (await fs.readdir(dir)).sort();
        assert.equal(names.length, 3);
        assert.ok(names.includes('claude-usage-v1.json'));
        const hashed = names.filter((n) => /^claude-usage-v1-[0-9a-f]{16}\.json$/.test(n));
        assert.equal(hashed.length, 2);
        for (const n of names) {
            assert.doesNotMatch(n, /secret/);
            assert.doesNotMatch(await fs.readFile(path.join(dir, n), 'utf8'), /secret/);
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('expired locks recover and fresh lock returns pending instead of issuing another query', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-lock-'));
    const lock = path.join(dir, 'claude-usage.lock');
    try {
        await fs.mkdir(lock);
        await fs.writeFile(path.join(lock, 'owner'), 'dead');
        const opts = { storageDir: dir, query: async () => ({ fetchedAt: Date.now(), windows: [] }) };
        assert.equal((await refreshClaude(opts)).pending, true);
        const past = new Date(Date.now() - LEASE_MS - 1000);
        await fs.utimes(lock, past, past);
        assert.ok((await refreshClaude(opts)).data.fetchedAt);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('orphaned lock from an exited host process or empty lock recovers immediately without waiting for LEASE_MS', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-dead-lock-'));
    const lock = path.join(dir, 'claude-usage.lock');
    const query = async () => ({ fetchedAt: Date.now(), windows: [] });
    try {
        // Live same-host PID: stays pending.
        await fs.mkdir(lock);
        await fs.writeFile(
            path.join(lock, 'live-owner'),
            JSON.stringify({ owner: 'live-owner', pid: process.pid, host: HOST_HASH })
        );
        assert.equal((await refreshClaude({ storageDir: dir, query })).pending, true);
        await fs.rm(lock, { recursive: true, force: true });

        // Different host with a dead PID: stays pending until LEASE_MS (never assumes shared PID namespace).
        await fs.mkdir(lock);
        await fs.writeFile(
            path.join(lock, 'remote-owner'),
            JSON.stringify({ owner: 'remote-owner', pid: 999999, host: '0000000000000000' })
        );
        assert.equal((await refreshClaude({ storageDir: dir, query, isPidAlive: () => false })).pending, true);
        await fs.rm(lock, { recursive: true, force: true });

        // Dead same-host PID (e.g. Extension Host reloaded mid-query): reclaimed immediately.
        await fs.mkdir(lock);
        await fs.writeFile(
            path.join(lock, 'crashed-owner'),
            JSON.stringify({ owner: 'crashed-owner', pid: 999999, host: HOST_HASH })
        );
        const recovered = await refreshClaude({ storageDir: dir, query, isPidAlive: () => false });
        assert.ok(recovered.data?.fetchedAt);
        assert.equal(recovered.pending, undefined);

        // Empty lock dir left behind if process died before writing owner file: reclaimed after EMPTY_LOCK_MS.
        await fs.rm(path.join(dir, 'claude-usage-v1.json'), { force: true });
        await fs.mkdir(lock);
        assert.equal((await refreshClaude({ storageDir: dir, query })).pending, true);
        const emptyPast = new Date(Date.now() - EMPTY_LOCK_MS - 1000);
        await fs.utimes(lock, emptyPast, emptyPast);
        const recoveredEmpty = await refreshClaude({ storageDir: dir, query });
        assert.ok(recoveredEmpty.data?.fetchedAt);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

for (const expired of [false, true])
    test(`independent hosts share one query${expired ? ' while recovering an expired lease' : ''}`, async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-processes-'));
        try {
            if (expired) {
                const lock = path.join(dir, 'claude-usage.lock');
                await fs.mkdir(lock);
                await fs.writeFile(path.join(lock, 'dead-owner'), 'dead');
                const past = new Date(Date.now() - LEASE_MS - 1000);
                await fs.utimes(lock, past, past);
            }
            const worker = () =>
                new Promise((resolve, reject) => {
                    const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/store-worker.cjs'), dir], {
                        stdio: 'ignore'
                    });
                    child.on('error', reject);
                    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('worker-failed'))));
                });
            await Promise.all(Array.from({ length: 6 }, worker));
            assert.equal(await fs.readFile(path.join(dir, 'queries'), 'utf8'), 'query\n');
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
