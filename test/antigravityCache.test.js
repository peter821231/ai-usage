'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { AgyClient } = require('../src/agyClient');

test('uses the active IDE endpoint without process credentials and invalidates quota cache when its session changes', async () => {
    let token = 'fixture-first-session';
    let statusCode = 200;
    let creditAmount = '2100';
    const requests = [];
    const server = http.createServer((req, res) => {
        const method = req.url.split('/').at(-1);
        requests.push(method);
        if (req.headers['x-codeium-csrf-token'] !== token || statusCode !== 200) {
            res.writeHead(statusCode === 200 ? 403 : statusCode);
            return res.end();
        }
        const data = method === 'GetUserStatus'
            ? { userStatus: {
                email: 'fixture@example.invalid',
                userTier: { availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount }] }
            } }
            : { response: { groups: [{ displayName: 'New pool', buckets: [{ displayName: 'Weekly', remainingFraction: 0.45 }] }] } };
        res.end(JSON.stringify(data));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const port = server.address().port;
        const api = { port, csrfToken: token, client: { serverUrl: `http://127.0.0.1:${port}` } };
        const client = new AgyClient(undefined, () => api);
        client.discover = () => assert.fail('A ready IDE endpoint should own the current account');

        const status = await client.getStatus();
        assert.ok(status);
        assert.equal(status.aiCreditsRemaining, 2100);
        assert.equal(client.server.kind, 'ide-extension');
        const first = await client.getLimits(status);
        assert.equal(first[0].windows[0].remainingPct, 45);
        creditAmount = '1953';
        const refreshed = await client.getStatus();
        assert.equal(refreshed.aiCreditsRemaining, 1953);
        assert.deepEqual(await client.getLimits(refreshed), first);
        assert.deepEqual(requests, ['GetUserStatus', 'RetrieveUserQuotaSummary', 'GetUserStatus']);

        api.csrfToken = token = 'fixture-second-session';
        assert.deepEqual(await client.getLimits(await client.getStatus()), first);
        assert.equal(requests.at(-1), 'RetrieveUserQuotaSummary');
        statusCode = 503;
        assert.equal(await client.getStatus(), null);
        assert.equal(client.server, null);
        assert.match(client.diag.lastError, /endpoint did not return user status/);
        assert.doesNotMatch(JSON.stringify(client.diag), /fixture/);

        api.client.serverUrl = `https://example.invalid:${port}`;
        client.getProcessStatus = async () => ({ userStatus: { email: 'legacy@example.invalid' } });
        assert.equal((await client.getStatus()).email, 'legacy@example.invalid');
        assert.equal(requests.length, 6);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('successful quota summaries replace cached pools while failed refreshes keep the last reading', async () => {
    let failed = false;
    let response = {
        groups: [{ displayName: 'Gemini 4 Argon', buckets: [{ displayName: 'Weekly', remainingFraction: 0.93 }] }]
    };
    const server = http.createServer((_req, res) => {
        if (failed) {
            res.writeHead(500);
            return res.end();
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ response }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const client = new AgyClient();
        client.server = { pid: 1, port: server.address().port, csrf: 'fixture' };
        const first = await client.getLimits({ email: 'fixture' });
        const acquired = client.limitsFetchedAt;
        assert.equal(first[0].name, 'Gemini 4 Argon');
        client.limitsCache.at = 0;
        failed = true;
        const second = await client.getLimits({ email: 'fixture' });
        assert.deepEqual(second, first);
        assert.equal(client.limitsFetchedAt, acquired);
        assert.ok(client.limitsError);
        // Different source identity must never reuse the previous identity's cached data.
        assert.equal(await client.getLimits({ email: 'other' }), null);

        failed = false;
        response = {
            groups: [
                { displayName: 'Gemini Models', buckets: [{ displayName: 'Weekly', remainingFraction: 0.6 }] },
                { groupId: 'new-pool', displayName: 'New model pool', buckets: [{ window: '3600s' }] }
            ]
        };
        const current = await client.getLimits({ email: 'fixture' });
        assert.deepEqual(current.map(({ name }) => name), ['Gemini Models', 'New model pool']);
        assert.deepEqual(current[1].windows[0], {
            id: 'new-pool-3600s', name: '3600s', remainingPct: null, resetTime: null
        });
        assert.equal(client.limitsError, '');

        client.limitsCache.at = 0;
        response = { groups: [response.groups[0], { buckets: 'new unsupported format' }] };
        assert.deepEqual(await client.getLimits({ email: 'fixture' }), current);
        assert.ok(client.limitsError);

        client.limitsCache.at = 0;
        response = { groups: [] };
        assert.deepEqual(await client.getLimits({ email: 'fixture' }), []);
        assert.equal(client.limitsError, '');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('an empty process scan on a host that never connected backs off for ten minutes until Refresh', async () => {
    const Module = require('node:module');
    const orig = Module._load;
    let scans = 0;
    const fakeChild = {
        ...require('node:child_process'),
        execFile: (_cmd, _args, _opts, cb) => {
            scans++;
            setImmediate(() => cb(null, ''));
            return { on() {} };
        }
    };
    Module._load = function (key, ...rest) {
        return key === 'child_process' ? fakeChild : orig.call(this, key, ...rest);
    };
    let mod;
    try {
        delete require.cache[require.resolve('../src/agyClient')];
        mod = require('../src/agyClient');
    } finally {
        Module._load = orig;
    }
    try {
        const { AgyClient: Client, DISCOVERY_BACKOFF_MS, DISCOVERY_EMPTY_BACKOFF_MS } = mod;
        assert.ok(DISCOVERY_EMPTY_BACKOFF_MS > DISCOVERY_BACKOFF_MS);
        const client = new Client();
        assert.equal(await client.discover(), null);
        assert.equal(client.diag.processes, 0);
        assert.equal(client.lastDiscoveryEmpty, true);
        const scansAfterFirst = scans;
        assert.ok(scansAfterFirst > 0);

        // Past the normal backoff but inside the empty backoff: no new scan.
        client.lastFailedDiscovery = Date.now() - DISCOVERY_BACKOFF_MS - 1000;
        assert.equal(await client.discover(), null);
        assert.equal(scans, scansAfterFirst);

        // Once the empty backoff has elapsed, scanning resumes.
        client.lastFailedDiscovery = Date.now() - DISCOVERY_EMPTY_BACKOFF_MS - 1000;
        await client.discover();
        assert.ok(scans > scansAfterFirst);

        // Manual Refresh resets the backoff.
        const scansBeforeRefresh = scans;
        client.rediscoverSoon();
        assert.equal(client.lastDiscoveryEmpty, false);
        await client.discover();
        assert.ok(scans > scansBeforeRefresh);

        // A host that connected before keeps the short backoff.
        client.diag.lastOkAt = Date.now();
        client.lastFailedDiscovery = Date.now() - DISCOVERY_BACKOFF_MS - 1000;
        const scansBeforeShort = scans;
        await client.discover();
        assert.ok(scans > scansBeforeShort);
    } finally {
        delete require.cache[require.resolve('../src/agyClient')];
    }
});
