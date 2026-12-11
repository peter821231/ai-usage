'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLAUDE_OK = {
    data: {
        fetchedAt: Date.now(),
        windows: [],
        spend: { used: 35.14, limit: 200, remaining: 164.86, currency: 'USD', usedPct: 17.57, status: 'available' }
    },
    checkedAt: Date.now()
};
const CLAUDE_MISSING = { data: null, error: 'cli-unavailable', checkedAt: Date.now(), pending: false };

// Runs the real extension against a mocked extension host.
//   extensions: ids of installed extensions; codex: whether a Codex CLI is found;
//   claude: what refreshClaude returns; agyProcesses: what the Antigravity discovery diag reports.
async function withHost({ extensions = [], codex = false, claude = CLAUDE_MISSING, agyProcesses = 0 }, body) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-host-'));
    const settings = new Map();
    const posted = [];
    const barItem = {
        show() { this.visible = true; },
        hide() { this.visible = false; },
        dispose() {}
    };
    let provider;
    let receiver;
    const disposable = () => ({ dispose() {} });
    const installed = new Map(extensions.map((id) => [id, { id, isActive: false, extensionPath: path.join(home, id), packageJSON: {} }]));
    const vscode = {
        StatusBarAlignment: { Right: 2 },
        ConfigurationTarget: { Global: 1 },
        ThemeColor: class {},
        MarkdownString: class {
            constructor() { this.value = ''; }
            appendMarkdown(s) { this.value += s; }
        },
        Uri: { joinPath: (u, ...parts) => ({ fsPath: path.join(u.fsPath, ...parts) }) },
        env: { remoteName: undefined, language: 'en' },
        extensions: { getExtension: (id) => installed.get(id) },
        workspace: {
            workspaceFolders: [],
            getConfiguration: (section) => section === 'claudeCode'
                ? { get: () => [] }
                : {
                    get: (key) => settings.get(key),
                    inspect: (key) => ({ defaultValue: true, globalValue: settings.get(key) }),
                    update: async (key, value) => { settings.set(key, value); }
                },
            onDidChangeConfiguration: disposable
        },
        window: {
            state: { focused: true },
            onDidChangeWindowState: disposable,
            createStatusBarItem: () => barItem,
            createOutputChannel: () => ({ info() {}, show() {}, dispose() {} }),
            registerWebviewViewProvider: (_id, p) => {
                provider = p;
                return disposable();
            }
        },
        commands: { registerCommand: disposable, executeCommand: async () => {} }
    };
    const fakeAgy = class {
        constructor() {
            this.server = null;
            this.diag = { lastOkAt: 0, lastError: 'no compatible legacy Antigravity process found', processes: agyProcesses };
        }
        async getStatus() { return null; }
        rediscoverSoon() {}
    };
    const mocks = {
        vscode,
        'node:os': { ...os, homedir: () => home },
        './agyClient': { AgyClient: fakeAgy },
        './codex': { CodexReader: class { async read() { return null; } } },
        './codexAppServer': {
            findCodexCommand: () => (codex ? '/fixture/codex' : ''),
            fetchCodexLimits: async () => {
                if (!codex) throw new Error('not installed');
                return { at: Date.now(), source: 'app-server', windows: [{ name: '5-hour', pct: 12 }] };
            }
        },
        './claudeUsageCli': {
            ...require('../src/claudeUsageCli'),
            bundledCliPath: (extensionPath) => path.join(extensionPath || home, 'missing-claude'),
            nativeCliPath: (h) => path.join(h, 'missing-claude'),
            fetchHostUsage: async () => { throw new Error('unused'); }
        },
        './claudeUsageStore': { refreshClaude: async () => claude }
    };
    const orig = Module._load;
    Module._load = function (key, ...rest) {
        return mocks[key] || orig.call(this, key, ...rest);
    };
    const context = {
        subscriptions: [],
        extensionUri: { fsPath: path.join(__dirname, '..') },
        globalStorageUri: { fsPath: path.join(home, 'storage') },
        extension: { id: 'nexus-ai-usage-local.nexus-ai-usage', packageJSON: { version: '0.1.0' } }
    };
    let monitor;
    try {
        for (const name of ['extension', 'config', 'statusBar', 'webview'])
            delete require.cache[require.resolve('../src/' + name)];
        monitor = require('../src/extension').activate(context);
        clearTimeout(monitor.startTimer);
        provider.resolveWebviewView({
            visible: true,
            webview: {
                cspSource: 'vscode-resource:',
                asWebviewUri: (u) => u.fsPath,
                onDidReceiveMessage: (fn) => { receiver = fn; },
                postMessage: (m) => posted.push(m)
            },
            onDidChangeVisibility() {},
            onDidDispose() {}
        });
        receiver({ type: 'ready' });
        await monitor.refresh();
        const state = () => posted.at(-1).state;
        await body({
            monitor,
            barItem,
            settings,
            state,
            ids: () => state().providers.map((p) => p.id),
            setting: (key) => state().settings.flatMap((g) => g.items).find((i) => i.key === key).value
        });
    } finally {
        monitor?.dispose();
        for (const d of context.subscriptions) d.dispose();
        Module._load = orig;
        fs.rmSync(home, { recursive: true, force: true });
    }
}

test('plain VS Code with Claude and Codex omits Antigravity until it is enabled explicitly', async () => {
    await withHost({
        extensions: ['anthropic.claude-code', 'openai.chatgpt'], codex: true, claude: CLAUDE_OK
    }, async ({ monitor, barItem, settings, state, ids, setting }) => {
        assert.deepEqual(ids(), ['claude', 'codex']);
        assert.match(barItem.text, /Claude/);
        assert.doesNotMatch(barItem.text, /AG|Antigravity/);
        assert.doesNotMatch(barItem.tooltip.value, /Antigravity|Google One AI credit balance/);
        assert.equal(setting('antigravity.enable'), false);
        assert.equal(setting('claudeCode.enable'), true);
        assert.equal(monitor.diagnostics().sources.antigravity.absent, true);
        assert.equal(settings.size, 0, 'auto-hiding must not write settings');

        await monitor.onMessage({ type: 'setSetting', key: 'antigravity.enable', value: true });
        monitor.render();
        assert.equal(settings.get('antigravity.enable'), true);
        assert.deepEqual(ids(), ['antigravity', 'claude', 'codex']);
        assert.equal(setting('antigravity.enable'), true);
        assert.match(state().providers[0].error, /Local Antigravity service is unavailable/);
        assert.match(barItem.tooltip.value, /Local Antigravity service is unavailable/);
        assert.match(barItem.tooltip.value, /Google One AI credit balance/);
    });
});

test('plain VS Code with Codex only shows only Codex but diagnostics still report every provider', async () => {
    await withHost({ extensions: ['openai.chatgpt'], codex: true }, async ({ monitor, barItem, ids }) => {
        assert.deepEqual(ids(), ['codex']);
        assert.match(barItem.text, /Codex/);
        assert.doesNotMatch(barItem.text, /Claude|AG/);
        assert.match(barItem.tooltip.value, /Codex/);
        assert.doesNotMatch(barItem.tooltip.value, /Antigravity|Claude|Google One AI credit balance|cli-unavailable/);
        const { sources } = monitor.diagnostics();
        assert.deepEqual(Object.keys(sources), ['antigravity', 'claude', 'codex']);
        assert.equal(sources.antigravity.absent, true);
        assert.equal(sources.claude.absent, true);
        assert.equal(sources.codex.absent, false);
    });
});

test('a host with no providers detected keeps all of them visible instead of "All providers are disabled"', async () => {
    await withHost({}, async ({ monitor, ids, setting }) => {
        assert.deepEqual(ids(), ['antigravity', 'claude', 'codex']);
        assert.equal(setting('antigravity.enable'), true);
        const { sources } = monitor.diagnostics();
        assert.ok(Object.values(sources).every((s) => s.absent === true));
    });
});

test('the Antigravity IDE keeps showing a failing Antigravity as a real error', async () => {
    await withHost({
        extensions: ['google.google-antigravity', 'openai.chatgpt'], codex: true
    }, async ({ monitor, barItem, state, ids }) => {
        assert.deepEqual(ids(), ['antigravity', 'codex']);
        assert.equal(monitor.snapshots.antigravity.absent, false);
        assert.equal(monitor.diagnostics().sources.antigravity.absent, false);
        assert.match(state().providers[0].error, /Local Antigravity service is unavailable/);
        assert.match(barItem.tooltip.value, /Local Antigravity service is unavailable/);
    });
});
