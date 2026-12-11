'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const realCli = require('../src/claudeUsageCli');

test('activation wires isolated commands; updates all three providers without touching account state', async () => {
    const commands = new Map();
    const posted = [];
    const logs = [];
    const settings = new Map();
    const barItem = {
        show() { this.visible = true; },
        hide() { this.visible = false; },
        dispose() {}
    };
    let codexLimits = null;
    let codexAppLimits = null;
    let codexAppError = false;
    let codexAppPending;
    let codexSessionReads = 0;
    let antigravityPending;
    const argon = { id: 'argon', name: 'Gemini 4 Argon', windows: [{ id: 'wk', name: 'Weekly', remainingPct: 93 }] };
    let antigravityGroups = [argon];
    let antigravityEmail = 'private@example.com';
    let aiCreditsRemaining = 2100;
    const officialAntigravity = { isActive: false, exports: { port: 1234, csrfToken: 'private fixture token' } };
    let provider;
    let receiver;
    let configurationChanged;
    let claudeEnv = [];
    const claudeCalls = [];
    const hostCalls = [];
    const disposable = () => ({ dispose() {} });
    const vscode = {
        StatusBarAlignment: { Right: 2 },
        ConfigurationTarget: { Global: 1 },
        ThemeColor: class {},
        MarkdownString: class {
            constructor() {
                this.value = '';
            }
            appendMarkdown(s) {
                this.value += s;
            }
        },
        Uri: { joinPath: (u, ...parts) => ({ fsPath: path.join(u.fsPath, ...parts) }) },
        env: { remoteName: 'wsl', language: 'en' },
        extensions: { getExtension: (id) => id === 'google.google-antigravity' ? officialAntigravity : undefined },
        workspace: {
            workspaceFolders: [],
            getConfiguration: (section) => {
                if (section === 'claudeCode')
                    return { get: (key) => (key === 'environmentVariables' ? claudeEnv : undefined) };
                assert.equal(section, 'nexusAiUsage');
                return {
                    get: (key) => settings.get(key),
                    inspect: (key) => ({ defaultValue: true, globalValue: settings.get(key) }),
                    update: async (key, value, target) => {
                        assert.equal(target, vscode.ConfigurationTarget.Global);
                        settings.set(key, value);
                    }
                };
            },
            onDidChangeConfiguration: (listener) => {
                configurationChanged = listener;
                return disposable();
            }
        },
        window: {
            state: { focused: true },
            onDidChangeWindowState: disposable,
            createStatusBarItem: () => barItem,
            createOutputChannel: () => ({ info: (s) => logs.push(s), show() {}, dispose() {} }),
            registerWebviewViewProvider: (_id, p) => {
                provider = p;
                return disposable();
            }
        },
        commands: {
            registerCommand: (id, fn) => {
                commands.set(id, fn);
                return disposable();
            },
            executeCommand: async () => {}
        }
    };
    const fakeAgy = class {
        constructor(_log, getOfficialApi) {
            assert.equal(getOfficialApi(), null);
            officialAntigravity.isActive = true;
            assert.equal(getOfficialApi(), officialAntigravity.exports);
        }
        async getStatus() {
            return { email: antigravityEmail, planName: 'Pro', aiCreditsRemaining };
        }
        async getLimits() {
            await antigravityPending;
            this.limitsFetchedAt = Date.now();
            return antigravityGroups;
        }
    };
    const orig = Module._load;
    const mocks = {
        vscode,
        './agyClient': { AgyClient: fakeAgy },
        './codex': {
            CodexReader: class {
                async read() {
                    codexSessionReads++;
                    return codexLimits && { limits: codexLimits };
                }
            }
        },
        './codexAppServer': {
            findCodexCommand: () => '/fixture/codex',
            fetchCodexLimits: async () => {
                await codexAppPending;
                if (codexAppError) throw Error('private diagnostic');
                return codexAppLimits;
            }
        },
        './claudeUsageStore': {
            refreshClaude: async ({ profileKey, query }) => {
                claudeCalls.push({ profileKey, dataAtCall: monitor.snapshots.claude.data });
                await query();
                return {
                    data: {
                        fetchedAt: Date.now(),
                        windows: [],
                        spend: {
                            used: 35.14,
                            limit: 200,
                            remaining: 164.86,
                            currency: 'USD',
                            usedPct: 17.57,
                            status: 'available'
                        }
                    }
                };
            }
        },
        './claudeUsageCli': {
            ...realCli,
            fetchHostUsage: async (options) => {
                hostCalls.push(options);
                return { subscription_type: 'pro', rate_limits_available: false };
            }
        }
    };
    Module._load = function (key, ...rest) {
        return mocks[key] || orig.call(this, key, ...rest);
    };
    let monitor;
    const context = {
        subscriptions: [],
        extensionUri: { fsPath: path.join(__dirname, '..') },
        globalStorageUri: { fsPath: '/tmp/nexus-unused-test-storage' },
        extension: { id: 'nexus-ai-usage-local.nexus-ai-usage', packageJSON: { version: '0.1.0' } }
    };
    try {
        for (const name of ['extension', 'config', 'statusBar', 'webview'])
            delete require.cache[require.resolve('../src/' + name)];
        monitor = require('../src/extension').activate(context);
        assert.equal(barItem.visible, false);
        for (const c of require('../package.json').contributes.commands) assert.ok(commands.has(c.command));
        assert.ok([...commands.keys()].every((k) => !/switch|signIn/.test(k)));
        provider.resolveWebviewView({
            visible: true,
            webview: {
                cspSource: 'vscode-resource:',
                asWebviewUri: (u) => u.fsPath,
                onDidReceiveMessage: (fn) => {
                    receiver = fn;
                },
                postMessage: (m) => posted.push(m)
            },
            onDidChangeVisibility() {},
            onDidDispose() {}
        });
        receiver({ type: 'ready' });
        await monitor.refresh();
        const state = posted.at(-1).state;
        assert.equal(state.providers.length, 3);
        assert.equal(state.providers[1].spend.used, 35.14);
        assert.ok(state.providers[0].groups.some((g) => g.label === 'Gemini 4 Argon'));
        assert.equal(state.providers[0].aiCredits.remaining, 2100);
        assert.ok(Number.isFinite(state.providers[0].aiCredits.observedAt));
        assert.doesNotMatch(JSON.stringify(state), /private@example/);
        const settingValue = (key) => posted.at(-1).state.settings.flatMap((group) => group.items)
            .find((item) => item.key === key).value;
        const codexSetting = 'codex.showInStatusBar';
        assert.equal(barItem.visible, true);
        assert.match(barItem.text, /Argon wk 7%/);
        assert.match(barItem.text, /Claude/);
        assert.doesNotMatch(barItem.text, /Codex/);
        assert.match(barItem.tooltip.value, /Codex/);
        assert.equal(settingValue(codexSetting), false);
        assert.equal(settings.size, 0);

        await monitor.onMessage({ type: 'setSetting', key: codexSetting, value: true });
        monitor.render();
        assert.match(barItem.text, /Codex/);
        assert.equal(settingValue(codexSetting), true);

        await monitor.onMessage({ type: 'setSetting', key: codexSetting, value: false });
        codexLimits = { at: Date.now(), windows: [{ name: '5-hour', pct: 0 }] };
        await monitor.refresh();
        assert.doesNotMatch(barItem.text, /Codex/);
        assert.equal(settingValue(codexSetting), false);

        settings.delete(codexSetting);
        monitor.render();
        assert.match(barItem.text, /Codex 5h 0%/);
        assert.equal(settingValue(codexSetting), true);
        codexLimits = null;
        await monitor.refresh();
        assert.match(barItem.text, /Codex 5h 0%/);

        const liveAt = Date.now() - 1000;
        codexAppLimits = { at: liveAt, source: 'app-server', windows: [{ name: '5-hour', pct: 12 }] };
        codexLimits = { at: liveAt - 1000, windows: [{ name: '5-hour', pct: 30 }] };
        const previousSessionReads = codexSessionReads;
        await monitor.onMessage({ type: 'refresh' });
        assert.equal(codexSessionReads, previousSessionReads);
        const codexProvider = () => posted.at(-1).state.providers.find((p) => p.id === 'codex');
        assert.match(barItem.text, /Codex 5h 12%/);
        assert.equal(codexProvider().source, 'Official Codex App Server · account limits');
        assert.equal(codexProvider().sourceTimeKey, 'source.fetched');
        codexAppError = true;
        await monitor.refresh();
        assert.match(barItem.text, /Codex 5h 12%/);
        assert.equal(codexProvider().groups[0].rows[0].observedAt, liveAt);
        assert.match(codexProvider().error, /Could not query account limits/);
        codexLimits = { ...codexLimits, at: liveAt + 1 };
        await monitor.refresh();
        assert.match(barItem.text, /Codex 5h 30%/);
        assert.equal(codexProvider().sourceTimeKey, 'source.event');
        assert.equal(codexProvider().error, '');
        const codexDiagnostics = monitor.diagnostics().sources.codex;
        assert.equal(codexDiagnostics.appServerError, 'codex-query-failed');
        assert.equal(codexDiagnostics.error, '');

        codexAppError = false;
        let unblockAntigravity;
        antigravityPending = new Promise((resolve) => { unblockAntigravity = resolve; });
        const slowRefresh = monitor.refresh();
        await monitor.readCodex();
        codexAppLimits = { ...codexAppLimits, windows: [{ name: '5-hour', pct: 17 }] };
        const manualRefresh = monitor.onMessage({ type: 'refresh' });
        await monitor.readCodex();
        assert.match(barItem.text, /Codex 5h 17%/);
        unblockAntigravity();
        await Promise.all([slowRefresh, manualRefresh]);

        let unblockCodex;
        codexAppPending = new Promise((resolve) => { unblockCodex = resolve; });
        const pendingRefresh = monitor.refresh();
        await monitor.readAntigravity();
        aiCreditsRemaining = 1953;
        const creditsRefresh = monitor.onMessage({ type: 'refresh' });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(posted.at(-1).state.providers[0].aiCredits.remaining, 1953);
        unblockCodex();
        await Promise.all([pendingRefresh, creditsRefresh]);
        aiCreditsRemaining = 2100;
        await monitor.readAntigravity();

        await monitor.onMessage({ type: 'setSetting', key: 'antigravity.statusBar.argonWeekly', value: false });
        monitor.render();
        assert.equal(settings.get('antigravity.statusBar.argonWeekly'), false);
        assert.doesNotMatch(barItem.text, /Argon/);
        assert.match(barItem.tooltip.value, /Gemini 4 Argon/);
        assert.ok(posted.at(-1).state.providers[0].groups.some((g) => g.label === 'Gemini 4 Argon'));

        // Active IDE Claude profile: claudeCode.environmentVariables CLAUDE_CONFIG_DIR drives cache, CLI env and context.
        clearTimeout(monitor.startTimer);
        const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-profile-'));
        try {
            const dirA = path.join(profileRoot, 'personal');
            const dirB = path.join(profileRoot, 'work');
            fs.mkdirSync(dirA);
            fs.mkdirSync(dirB);
            const realpath = fs.realpathSync.native || fs.realpathSync;
            const realA = realpath(dirA);
            const realB = realpath(dirB);
            claudeEnv = [{ name: 'CLAUDE_CONFIG_DIR', value: dirA }];
            claudeCalls.length = 0;
            hostCalls.length = 0;
            await monitor.refresh(true);
            assert.equal(claudeCalls.at(-1).profileKey, realA);
            assert.equal(hostCalls.at(-1).env.CLAUDE_CONFIG_DIR, dirA);
            assert.equal(monitor.snapshots.claude.data.spend.used, 35.14);

            claudeEnv = [{ name: 'CLAUDE_CONFIG_DIR', value: dirB }];
            let forced = 0;
            const realRefresh = monitor.refresh.bind(monitor);
            monitor.refresh = (force) => {
                if (force) forced++;
                return realRefresh(force);
            };
            configurationChanged({ affectsConfiguration: (key) => key === 'claudeCode.environmentVariables' });
            assert.equal(forced, 1, 'Changing claudeCode.environmentVariables forces a re-query');
            await monitor.refresh();
            monitor.refresh = realRefresh;
            const switched = claudeCalls.at(-1);
            assert.equal(switched.profileKey, realB);
            assert.equal(switched.dataAtCall, null, 'Previous account readings are cleared before querying');
            assert.equal(hostCalls.at(-1).env.CLAUDE_CONFIG_DIR, dirB);
            assert.equal(monitor.claudeContext.projectsDir, path.join(realB, 'projects'));

            const report = monitor.diagnostics();
            assert.equal(report.claudeConfigSource, 'setting');
            const leaked = JSON.stringify(report) + logs.join('');
            assert.ok(!leaked.includes(profileRoot) && !leaked.includes(realB), 'Diagnostics never leak config paths');
        } finally {
            fs.rmSync(profileRoot, { recursive: true, force: true });
            claudeEnv = [];
        }

        let refreshes = 0;
        monitor.refresh = async () => { refreshes++; };
        const compactKey = 'statusBar.compact';
        const summary = barItem.text;
        assert.equal(settingValue(compactKey), false);
        for (const compact of [true, false]) {
            await monitor.onMessage({ type: 'setSetting', key: compactKey, value: compact });
            configurationChanged({ affectsConfiguration: (key) => ['nexusAiUsage', `nexusAiUsage.${compactKey}`].includes(key) });
            assert.equal(settingValue(compactKey), compact);
            assert.equal(barItem.text, compact ? '$(dashboard)' : summary);
            assert.equal(barItem.visible, true);
            assert.equal(barItem.command, 'nexusAiUsage.dashboard.focus');
            assert.match(barItem.tooltip.value, /Gemini 4 Argon/);
        }
        const antigravity = () => posted.at(-1).state.providers.find((p) => p.id === 'antigravity');
        const showAiCredits = 'antigravity.statusBar.googleOneAiCredits';
        assert.equal(settingValue(showAiCredits), true);
        for (const visible of [false, true]) {
            await monitor.onMessage({ type: 'setSetting', key: showAiCredits, value: visible });
            configurationChanged({ affectsConfiguration: (key) => ['nexusAiUsage', `nexusAiUsage.${showAiCredits}`].includes(key) });
            assert.equal(settingValue(showAiCredits), visible);
            assert.equal(barItem.text.includes('AI credits 2,100 left'), visible);
            assert.match(barItem.tooltip.value, /Google One AI credit balance &ensp; \*\*2,100\*\*/);
            assert.equal(antigravity().aiCredits.remaining, 2100);
        }
        const otherWindows = 'antigravity.statusBar.otherWindows';
        await monitor.onMessage({ type: 'setSetting', key: 'antigravity.statusBar.argonWeekly', value: true });
        antigravityGroups = [
            { id: 'gemini', name: 'Gemini Models', windows: [{ id: 'wk', name: 'Weekly', remainingPct: null }] },
            { id: 'new', name: 'New model pool', windows: [{ id: 'wk', name: 'Weekly', remainingPct: 74 }] }
        ];
        await monitor.readAntigravity();
        assert.deepEqual(antigravity().groups.map((g) => g.label), ['Gemini Models', 'New model pool']);
        assert.match(barItem.text, /Gemini wk Unknown/);
        assert.doesNotMatch(barItem.text, /Argon|5h Unknown|New model pool/);
        assert.match(barItem.tooltip.value, /New model pool/);
        assert.doesNotMatch(barItem.tooltip.value, /Argon/);
        assert.equal(settingValue(otherWindows), false);
        await monitor.onMessage({ type: 'setSetting', key: otherWindows, value: true });
        await monitor.onMessage({ type: 'setSetting', key: 'antigravity.statusBar.geminiWeekly', value: false });
        monitor.render();
        assert.match(barItem.text, /New model pool wk 26%/);
        assert.doesNotMatch(barItem.text, /Gemini|Argon/);
        assert.match(barItem.tooltip.value, /Gemini Models/);
        antigravityGroups = [];
        aiCreditsRemaining = 0;
        await monitor.readAntigravity();
        assert.deepEqual(antigravity().groups, []);
        assert.equal(antigravity().aiCredits.remaining, 0);
        assert.equal(antigravity().error, '');
        assert.match(antigravity().notice, /no active quota windows/);
        assert.match(barItem.text, /AG AI credits 0 left/);

        antigravityEmail = '';
        antigravityGroups = [argon];
        aiCreditsRemaining = null;
        await monitor.readAntigravity();
        assert.equal(antigravity().groups[0].label, 'Gemini 4 Argon');
        assert.equal(antigravity().aiCredits, null);
        antigravityEmail = 'private@example.com';
        antigravityGroups = null;
        aiCreditsRemaining = 1800;
        await monitor.readAntigravity();
        assert.deepEqual(antigravity().groups, []);
        assert.equal(antigravity().aiCredits.remaining, 1800);
        assert.equal(monitor.snapshots.antigravity.observedAt, null);

        assert.equal(refreshes, 0, 'Changing status bar display must not query any provider');
        await monitor.onMessage({ type: 'setSetting', key: 'display.language', value: 'zh-TW' });
        configurationChanged({ affectsConfiguration: (key) => ['nexusAiUsage', 'nexusAiUsage.display.language'].includes(key) });
        assert.equal(refreshes, 0, 'Changing language must not query any provider');
        assert.equal(posted.at(-1).state.i18n.locale, 'zh-TW', 'Chinese can override an English editor');
        assert.match(barItem.text, /已用$/);
        assert.match(barItem.tooltip.value, /開啟儀表板/);
        assert.equal(posted.at(-1).state.providers[1].spend.used, 35.14);
        assert.equal(posted.at(-1).state.timeZone, 'Asia/Taipei');
        receiver({ type: 'signIn' });
        await commands.get('nexusAiUsage.showDiagnostics')();
        assert.doesNotMatch(logs.join(''), /private@example/);
        assert.doesNotMatch(logs.join(''), /private diagnostic|private fixture token/);
    } finally {
        monitor?.dispose();
        for (const d of context.subscriptions) d.dispose();
        Module._load = orig;
    }
});
