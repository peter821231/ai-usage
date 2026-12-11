'use strict';
const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cfg = require('./config');
const { AgyClient } = require('./agyClient');
const { CodexReader } = require('./codex');
const { findCodexCommand, fetchCodexLimits } = require('./codexAppServer');
const { ClaudeContextReader } = require('./claudeCode');
const { bundledCliPath, nativeCliPath, fetchHostUsage, resolveClaudeConfig } = require('./claudeUsageCli');
const { parseUsage } = require('./claudeUsage');
const { refreshClaude } = require('./claudeUsageStore');
const { buildUsageState } = require('./usageState');
const { StatusBar, AG_STATUS_WINDOWS } = require('./statusBar');
const { DashboardProvider } = require('./webview');
const { settingsView, isValidSetting } = require('./settingsUi');
const { createI18n, localizeView } = require('./i18n');

const PROVIDER_SETTINGS = { antigravity: 'antigravity', claude: 'claudeCode', codex: 'codex' };

function hasUsage(provider) {
    return Number.isFinite(provider.spend?.used) || Number.isFinite(provider.spend?.limit)
        || Number.isFinite(provider.aiCredits?.remaining)
        || provider.groups.some((group) => group.rows.some((row) => Number.isFinite(row.usedPct)));
}

class Monitor {
    constructor(context) {
        this.context = context;
        this.home = os.homedir();
        this.agy = new AgyClient(undefined, () => {
            const official = vscode.extensions.getExtension('google.google-antigravity');
            return official?.isActive ? official.exports : null;
        });
        this.codex = new CodexReader(this.home);
        this.claudeContext = new ClaudeContextReader(this.home);
        this.bar = new StatusBar();
        this.log = vscode.window.createOutputChannel('AI Usage', { log: true });
        this.view = new DashboardProvider(context.extensionUri, (msg) => this.onMessage(msg));
        this.snapshots = { antigravity: {}, claude: {}, codex: {} };
        this.abort = new AbortController();
        this.disposed = false;
    }
    start() {
        const command = (name, action) => vscode.commands.registerCommand(`nexusAiUsage.${name}`, action);
        this.context.subscriptions.push(
            this.bar,
            this.log,
            vscode.window.registerWebviewViewProvider('nexusAiUsage.dashboard', this.view),
            command('refresh', () => this.refresh(true)),
            command('showDiagnostics', () => this.diagnostics()),
            command('openSettings', () =>
                vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${this.context.extension.id}`)
            ),
            command('quickSettings', () => this.view.showSettings()),
            command('togglePercentMode', () =>
                cfg.set('display.percentMode', cfg.get('display.percentMode', 'used') === 'used' ? 'left' : 'used')
            ),
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('claudeCode.environmentVariables')) {
                    void this.refresh(true);
                    if (!e.affectsConfiguration(cfg.SECTION)) return;
                }
                if (!e.affectsConfiguration(cfg.SECTION)) return;
                if (e.affectsConfiguration(`${cfg.SECTION}.refresh`)) this.schedule();
                this.render();
                const sourceSettings = ['refresh', 'antigravity.enable', 'claudeCode.enable',
                    'claudeCode.timeoutSeconds', 'codex.enable', 'context.show', 'claudeCode.enterpriseResetSchedule'];
                if (sourceSettings.some((key) => e.affectsConfiguration(`${cfg.SECTION}.${key}`)))
                    void this.refresh();
            }),
            vscode.window.onDidChangeWindowState((s) => {
                if (s.focused) void this.refresh();
            }),
            { dispose: () => this.dispose() }
        );
        this.schedule();
        this.render();
        this.startTimer = setTimeout(() => void this.refresh(), 50);
    }
    schedule() {
        clearInterval(this.timer);
        clearInterval(this.clockTimer);
        this.timer = setInterval(() => {
            if (!cfg.get('refresh.pauseWhenUnfocused', true) || vscode.window.state.focused) void this.refresh();
        }, cfg.interval());
        this.clockTimer = setInterval(() => this.render(), 30000);
    }
    paths() {
        return (vscode.workspace.workspaceFolders || [])
            .filter((f) => f.uri.scheme === 'file')
            .map((f) => f.uri.fsPath);
    }
    refresh(force = false) {
        if (this.disposed) return Promise.resolve();
        if (this.inFlight) {
            return force
                ? Promise.all([this.inFlight, this.readAntigravity(force), this.readCodex(), this.readClaude(force)]).then(() => undefined)
                : this.inFlight;
        }
        this.inFlight = Promise.allSettled([this.readAntigravity(force), this.readCodex(), this.readClaude(force)])
            .then(() => this.render())
            .finally(() => {
                this.inFlight = null;
            });
        return this.inFlight;
    }
    readAntigravity(force = false) {
        if (!cfg.get('antigravity.enable', true)) return;
        if (!this.antigravityInFlight) {
            // Manual Refresh probes again immediately instead of waiting out the discovery backoff.
            if (force && !this.agy.server) this.agy.rediscoverSoon?.();
            this.antigravityInFlight = this.updateAntigravity().finally(() => {
                this.antigravityInFlight = null;
            });
        }
        return this.antigravityInFlight;
    }
    async updateAntigravity() {
        const s = this.snapshots.antigravity;
        try {
            const status = await this.agy.getStatus();
            if (!status) throw new Error('source-unavailable');
            const identity = status.email.trim().toLowerCase();
            const session = this.agy.server;
            if (this.agIdentity !== identity || (!identity && this.agSession !== session)) {
                s.data = null;
                s.observedAt = null;
                s.context = null;
            }
            this.agIdentity = identity;
            this.agSession = session;
            s.aiCredits = Number.isSafeInteger(status.aiCreditsRemaining) ? {
                remaining: status.aiCreditsRemaining,
                observedAt: Date.now()
            } : null;
            const groups = await this.agy.getLimits(status);
            if (groups) {
                s.data = {
                    groups,
                    plan: status.planName,
                    credits: status.credits || {},
                    models: [...new Set(Object.values(status.modelLabels || {}))]
                };
                s.observedAt = this.agy.limitsFetchedAt;
            }
            s.absent = false;
            s.error = this.agy.limitsError || (groups ? '' : 'agy-summary-unavailable');
            s.context = cfg.get('context.show', false)
                ? await this.agy.getContext(this.paths(), status.modelLabels).catch(() => null)
                : null;
        } catch {
            s.error = 'agy-unavailable';
            s.context = null;
            s.aiCredits = null;
            // Nothing in this host looks like Antigravity: no official extension, no process, never connected.
            const official = vscode.extensions.getExtension('google.google-antigravity');
            s.absent = !official && !this.agy.server && !s.data && !s.aiCredits
                && !this.agy.diag?.lastOkAt && this.agy.diag?.processes === 0;
        }
        s.checkedAt = Date.now();
        this.render();
    }
    readCodex() {
        if (!cfg.get('codex.enable', true)) return;
        if (!this.codexInFlight) {
            this.codexInFlight = this.updateCodex().finally(() => {
                this.codexInFlight = null;
            });
        }
        return this.codexInFlight;
    }
    async updateCodex() {
        const s = this.snapshots.codex;
        const official = vscode.extensions.getExtension('openai.chatgpt');
        const command = findCodexCommand(official?.extensionPath);
        let live;
        let appServerError = '';
        try {
            live = await fetchCodexLimits({ command, cwd: this.home, signal: this.abort.signal });
        } catch {
            appServerError = 'codex-query-failed';
        }
        if (this.disposed) return;
        let local;
        let localError = '';
        const showContext = cfg.get('context.show', false);
        if (!live || showContext) {
            try {
                local = await this.codex.read(this.paths());
            } catch {
                localError = 'codex-read-failed';
            }
        }
        if (this.disposed) return;

        const recorded = local?.limits;
        const previous = s.data?.limits;
        const preferPrevious = previous?.source === 'app-server' && (!recorded || previous.at >= recorded.at);
        const limits = live || (preferPrevious ? previous : recorded);
        if (limits) s.data = { limits, context: showContext ? local?.context || null : null };
        s.appServerError = appServerError;
        s.error = live || (recorded && !preferPrevious) ? '' : appServerError || localError || 'codex-no-event';
        s.absent = !official && !command && !fs.existsSync(path.join(this.home, '.codex', 'sessions')) && !s.data;
        s.checkedAt = Date.now();
        this.render();
    }
    readClaude(force = false) {
        if (!cfg.get('claudeCode.enable', true)) return;
        if (!this.claudeInFlight) {
            this.claudeInFlight = this.updateClaude(force).finally(() => {
                this.claudeInFlight = null;
            });
        }
        return this.claudeInFlight;
    }
    async updateClaude(force) {
        const s = this.snapshots.claude;
        try {
            const official = vscode.extensions.getExtension('anthropic.claude-code');
            const storageDir = this.context.globalStorageUri.fsPath;
            const resolved = resolveClaudeConfig({
                home: this.home,
                env: process.env,
                settingsEnv: cfg.claudeEnvVars()
            });
            if (this.claudeProfileKey !== undefined && this.claudeProfileKey !== resolved.resolvedDir) {
                // Never keep the previous account's readings under the newly active account.
                s.data = null;
                s.error = '';
                s.checkedAt = null;
                s.pending = false;
                s.context = null;
                s.absent = false;
            }
            this.claudeProfileKey = resolved.resolvedDir;
            this.claudeConfigSource = resolved.source;
            this.claudeContext.setConfigDir(resolved.resolvedDir);
            const result = await refreshClaude({
                storageDir,
                profileKey: resolved.resolvedDir,
                force,
                signal: this.abort.signal,
                query: async (signal) => parseUsage(await fetchHostUsage({
                    extensionPath: official?.extensionPath,
                    home: this.home,
                    cwd: storageDir,
                    env: resolved.env,
                    timeoutMs: cfg.get('claudeCode.timeoutSeconds', 45) * 1000,
                    signal
                }))
            });
            if (result) {
                s.data = result.data;
                s.error = result.error;
                s.checkedAt = result.checkedAt;
                s.pending = result.pending;
            }
            const hasCli = (!!official && fs.existsSync(bundledCliPath(official.extensionPath)))
                || fs.existsSync(nativeCliPath(this.home));
            s.absent = !official && !hasCli && !s.data && s.error === 'cli-unavailable';
            s.context = cfg.get('context.show', false)
                ? await this.claudeContext.read(this.paths()).catch(() => null)
                : null;
        } catch {
            s.error = 'cache-unavailable';
        }
        this.render();
    }
    render() {
        if (this.disposed) return;
        const input = {
            ...this.snapshots,
            percentMode: cfg.get('display.percentMode', 'used'),
            enterpriseResetSchedule: cfg.get('claudeCode.enterpriseResetSchedule', 'monthlyUtc')
        };
        // While `*.enable` is unset, hide providers this host does not have (e.g. Antigravity in plain VS Code).
        // If every enabled provider looks absent, keep them all so errors stay actionable.
        const entries = Object.entries(PROVIDER_SETTINGS).map(([id, key]) => {
            const configured = cfg.get(`${key}.enable`, true);
            const explicit = cfg.getExplicitBoolean(`${key}.enable`);
            const autoHidden = configured && explicit === undefined && Boolean(this.snapshots[id].absent);
            return { id, key, configured, autoHidden };
        });
        const anyPresent = entries.some((p) => p.configured && !p.autoHidden);
        const monitorVisibility = new Map();
        for (const p of entries) {
            const effectiveEnable = p.configured && !(anyPresent && p.autoHidden);
            input[p.id] = { ...input[p.id], enabled: effectiveEnable };
            monitorVisibility.set(`${p.key}.enable`, effectiveEnable);
        }
        const i18n = createI18n(cfg.get('display.language', 'auto'), vscode.env.language);
        const view = localizeView(buildUsageState(input), i18n);
        const statusVisibility = new Map();
        const hidden = [];
        for (const provider of view.providers) {
            const key = `${PROVIDER_SETTINGS[provider.id]}.showInStatusBar`;
            const visible = cfg.getExplicitBoolean(key) ?? hasUsage(provider);
            statusVisibility.set(key, visible);
            if (!visible) hidden.push(provider.id);
        }
        view.showContext = cfg.get('context.show', false);
        view.timeZone = cfg.timeZone();
        view.settings = settingsView(
            (key) => monitorVisibility.get(key) ?? statusVisibility.get(key) ?? cfg.get(key), i18n
        );
        this.bar.update(view, {
            show: cfg.get('statusBar.show', true),
            compact: cfg.get('statusBar.compact', false),
            showAntigravityAiCredits: cfg.get('antigravity.statusBar.googleOneAiCredits', true),
            antigravityWindows: Object.fromEntries(
                AG_STATUS_WINDOWS.map((choice) => [
                    choice.key, cfg.get(`antigravity.statusBar.${choice.key}`, choice.default)
                ])
            ),
            hidden
        });
        this.view.setState(view);
    }
    async onMessage(msg) {
        if (msg.type === 'refresh') return this.refresh(true);
        if (msg.type === 'diagnostics') return this.diagnostics();
        if (msg.type === 'openSettings') return vscode.commands.executeCommand('nexusAiUsage.openSettings');
        if (msg.type === 'setSetting' && isValidSetting(msg.key, msg.value)) return cfg.set(msg.key, msg.value);
    }
    diagnostics() {
        const official = vscode.extensions.getExtension('anthropic.claude-code');
        const codex = vscode.extensions.getExtension('openai.chatgpt');
        const report = {
            platform: process.platform,
            remoteName: vscode.env.remoteName || 'local',
            extensionVersion: this.context.extension.packageJSON.version,
            officialClaudeVersion: official?.packageJSON.version || null,
            officialCliPresent: !!official && fs.existsSync(bundledCliPath(official.extensionPath)),
            nativeCliPresent: fs.existsSync(nativeCliPath(this.home)),
            codexCliPresent: !!findCodexCommand(codex?.extensionPath),
            codexLogsPresent: fs.existsSync(path.join(this.home, '.codex', 'sessions')),
            claudeConfigSource: this.claudeConfigSource || 'default',
            antigravityConnected: !!this.agy.server,
            antigravityConnection: this.agy.server ? this.agy.server.kind || 'legacy-process' : null,
            antigravityDiscoveryError: this.agy.diag?.lastError || '',
            sources: Object.fromEntries(
                Object.entries(this.snapshots).map(([id, s]) => [
                    id,
                    {
                        hasData: !!s.data, absent: Boolean(s.absent), checkedAt: s.checkedAt || null, error: s.error || '',
                        ...(id === 'codex' ? { appServerError: s.appServerError || '' } : {})
                    }
                ])
            )
        };
        this.log.info(JSON.stringify(report, null, 2));
        this.log.show(true);
        return report;
    }
    dispose() {
        this.disposed = true;
        this.abort.abort();
        clearTimeout(this.startTimer);
        clearInterval(this.timer);
        clearInterval(this.clockTimer);
    }
}
function activate(context) {
    const monitor = new Monitor(context);
    monitor.start();
    return monitor;
}
function deactivate() {}
module.exports = { activate, deactivate, Monitor };
