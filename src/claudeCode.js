'use strict';

const fsp = require('fs').promises;
const path = require('path');
const { contextWindowFor, formatTokens } = require('./util');

const TAIL_STEPS = [64 * 1024, 1024 * 1024, 8 * 1024 * 1024];
const FALLBACK_DIRS = 5;
// A workspace session older than this loses to the newest session anywhere.
const FRESH_MS = 12 * 3600e3;

// Claude Code names each project folder after its cwd with non-alphanumerics as '-'.
function encodeProjectDir(p) {
    return String(p || '')
        .replace(/[^a-zA-Z0-9]/g, '-')
        .toLowerCase();
}

function findLastUsage(lines) {
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes('"usage"')) continue;
        let obj;
        try {
            obj = JSON.parse(line);
        } catch (e) {
            continue;
        }
        if (!obj || obj.isSidechain) continue;
        const msg = obj.message;
        if (!msg || !msg.usage || msg.model === '<synthetic>') continue;
        const model = typeof msg.model === 'string' ? msg.model.slice(0, 100) : '';
        return { model, usage: msg.usage, timestamp: Date.parse(obj.timestamp || '') || 0 };
    }
    return null;
}

async function readTail(file, size, bytes) {
    const start = Math.max(0, size - bytes);
    const fh = await fsp.open(file, 'r');
    try {
        const buf = Buffer.alloc(size - start);
        await fh.read(buf, 0, buf.length, start);
        const lines = buf.toString('utf8').split('\n');
        if (start > 0) lines.shift();
        return lines;
    } finally {
        await fh.close();
    }
}

function buildContext(found, mtime) {
    const u = found.usage;
    const n = (v) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null);
    const inputTokens = n(u.input_tokens);
    const cacheRead = n(u.cache_read_input_tokens);
    const cacheCreation = n(u.cache_creation_input_tokens);
    const outputTokens = n(u.output_tokens);
    const thinkingTokens = n(u.thinking_tokens || u.reasoning_tokens || 0);
    const total = inputTokens + cacheRead + cacheCreation;
    const known = [inputTokens, cacheRead, cacheCreation].every((v) => v !== null) && Number.isFinite(total);
    const usedTokens = known ? total : null;
    const windowTokens = contextWindowFor(found.model);
    return {
        source: 'claudeCode',
        model: found.model || 'Claude',
        usedTokens,
        windowTokens,
        pct: known ? Math.min(100, Math.round((usedTokens / windowTokens) * 1000) / 10) : null,
        inputTokens,
        cacheReadTokens: cacheRead,
        cacheCreationTokens: cacheCreation,
        outputTokens,
        thinkingTokens,
        left: known
            ? `${formatTokens(Math.max(0, windowTokens - usedTokens))} / ${formatTokens(windowTokens)}`
            : 'Unknown',
        timestamp: found.timestamp || mtime
    };
}

async function statSafe(p) {
    try {
        return await fsp.stat(p);
    } catch (e) {
        return null;
    }
}

class ClaudeContextReader {
    constructor(home, configDir) {
        this.home = home;
        this.projectsDir = null;
        this.cache = null;
        this.setConfigDir(configDir);
    }

    setConfigDir(configDir) {
        const next = path.join(configDir || path.join(this.home, '.claude'), 'projects');
        if (next !== this.projectsDir) this.cache = null;
        this.projectsDir = next;
    }

    async dirNames() {
        try {
            return (await fsp.readdir(this.projectsDir, { withFileTypes: true }))
                .filter((e) => e.isDirectory())
                .map((e) => e.name);
        } catch (e) {
            return [];
        }
    }

    async recentDirs(dirs) {
        const stats = await Promise.all(
            dirs.map(async (d) => {
                const full = path.join(this.projectsDir, d);
                const st = await statSafe(full);
                return { full, mtime: st ? st.mtimeMs : 0 };
            })
        );
        return stats
            .sort((a, b) => b.mtime - a.mtime)
            .slice(0, FALLBACK_DIRS)
            .map((s) => s.full);
    }

    async candidateFiles(wsPaths) {
        const dirs = await this.dirNames();
        const wanted = new Set((wsPaths || []).map(encodeProjectDir));
        const preferred = dirs.filter((d) => wanted.has(d.toLowerCase())).map((d) => path.join(this.projectsDir, d));
        if (preferred.length) {
            const files = await this.newestFiles(preferred);
            if (files.length && Date.now() - files[0].mtime <= FRESH_MS) return files;
        }
        return this.newestFiles(await this.recentDirs(dirs));
    }

    async newestFiles(dirs) {
        const files = [];
        await Promise.all(
            dirs.map(async (dir) => {
                let names;
                try {
                    names = await fsp.readdir(dir);
                } catch (e) {
                    return;
                }
                await Promise.all(
                    names
                        .filter((n) => n.endsWith('.jsonl'))
                        .map(async (n) => {
                            const full = path.join(dir, n);
                            const st = await statSafe(full);
                            if (st) files.push({ path: full, mtime: st.mtimeMs, size: st.size });
                        })
                );
            })
        );
        return files.sort((a, b) => b.mtime - a.mtime).slice(0, 3);
    }

    async read(wsPaths) {
        const files = await this.candidateFiles(wsPaths);
        for (const f of files) {
            const c = this.cache;
            if (c && c.path === f.path && c.mtime === f.mtime && c.size === f.size) return c.result;
            let found = null;
            for (const step of TAIL_STEPS) {
                try {
                    found = findLastUsage(await readTail(f.path, f.size, step));
                } catch (e) {
                    break;
                }
                if (found || step >= f.size) break;
            }
            if (found) {
                const result = buildContext(found, f.mtime);
                this.cache = { path: f.path, mtime: f.mtime, size: f.size, result };
                return result;
            }
        }
        return null;
    }
}

module.exports = {
    ClaudeContextReader,
    findLastUsage,
    encodeProjectDir,
    readTail,
    statSafe,
    TAIL_STEPS,
    FRESH_MS
};
