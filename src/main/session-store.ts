// ============================================================
// Session store — persists recent workspaces to disk
// ============================================================

import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { getDataDir } from './constants';
import { readJsonFile, writeFileAtomic } from './json-file';
import type { RecentWorkspace } from './protocol';

const MAX_RECENTS = 20;

/**
 * Compare two workspace file:// URIs for identity. Windows filesystems
 * are case-insensitive and drive-letter casing can vary between sources
 * (open dialog vs recents round-trip), so compare case-insensitively
 * there; elsewhere paths are case-sensitive and compared verbatim.
 */
export function sameWorkspaceUri(a: string, b: string): boolean {
    if (process.platform === 'win32') {
        return a.toLowerCase() === b.toLowerCase();
    }
    return a === b;
}

/**
 * Human-friendly path for a workspace file:// URI: native separators,
 * percent-decoded, home directory shortened to `~` on POSIX platforms.
 * Falls back to the raw string when it isn't a parseable file URL.
 */
export function workspaceDisplayPath(uri: string): string {
    let p: string;
    try {
        p = fileURLToPath(uri);
    } catch {
        return uri;
    }
    if (process.platform === 'win32') return p;
    const home = os.homedir();
    if (p === home || p.startsWith(home + path.sep)) {
        return '~' + p.slice(home.length);
    }
    return p;
}

/**
 * A workspace pinned in the sidebar. Persisted so the sidebar survives
 * restarts; the ECA server behind it only runs while it is awake.
 */
export interface PersistedWorkspace {
    uri: string;
    name: string;
    /** Whether its chat list is expanded in the sidebar. */
    expanded: boolean;
    /** Chat that was selected last, reopened when the workspace is restored. */
    lastChatId?: string;
    /** Epoch millis of the last user activity in this workspace. */
    lastActive?: number;
}

const SCHEMA_VERSION = 2;

function isPersistedWorkspace(v: unknown): v is PersistedWorkspace {
    const w = v as Partial<PersistedWorkspace> | null;
    return !!w && typeof w === 'object' && typeof w.uri === 'string' && typeof w.name === 'string';
}

function isRecentWorkspace(v: unknown): v is RecentWorkspace {
    const w = v as Partial<RecentWorkspace> | null;
    return !!w && typeof w === 'object' && typeof w.uri === 'string' && typeof w.name === 'string';
}

/**
 * Persists `sessions.json`: the recent folders (empty state / palette)
 * and the workspaces kept in the sidebar, in sidebar order, plus which one
 * was active. Version 1 files only had `recentWorkspaces`; they load with
 * an empty sidebar so upgrading never spawns servers unexpectedly.
 */
export class SessionStore {
    private filePath: string;
    private recentWorkspaces: RecentWorkspace[] = [];
    private workspaces: PersistedWorkspace[] = [];
    private lastActiveUri: string | null = null;

    constructor() {
        this.filePath = path.join(getDataDir(), 'sessions.json');
        this.load();
    }

    load(): void {
        try {
            const data = readJsonFile(this.filePath, 'SessionStore') as Record<string, unknown> | undefined;
            if (!data || typeof data !== 'object') return;
            if (Array.isArray(data.recentWorkspaces)) {
                this.recentWorkspaces = data.recentWorkspaces.filter(isRecentWorkspace);
            }
            if (Array.isArray(data.workspaces)) {
                const seen: PersistedWorkspace[] = [];
                for (const w of data.workspaces) {
                    if (!isPersistedWorkspace(w)) continue;
                    if (seen.some((s) => sameWorkspaceUri(s.uri, w.uri))) continue;
                    seen.push({
                        uri: w.uri,
                        name: w.name,
                        expanded: w.expanded !== false,
                        ...(typeof w.lastChatId === 'string' ? { lastChatId: w.lastChatId } : {}),
                        ...(typeof w.lastActive === 'number' ? { lastActive: w.lastActive } : {}),
                    });
                }
                this.workspaces = seen;
            }
            const lastActiveUri = data.lastActiveUri;
            if (typeof lastActiveUri === 'string'
                && this.workspaces.some((w) => sameWorkspaceUri(w.uri, lastActiveUri))) {
                this.lastActiveUri = lastActiveUri;
            }
        } catch (err) {
            console.error('[SessionStore] Could not load sessions.json:', err);
        }
    }

    save(): void {
        const data = JSON.stringify({
            schemaVersion: SCHEMA_VERSION,
            recentWorkspaces: this.recentWorkspaces,
            workspaces: this.workspaces,
            lastActiveUri: this.lastActiveUri,
        }, null, 2);
        try {
            // Atomic, so a crash mid-write can't leave a truncated file
            // behind (which would wipe the sidebar).
            writeFileAtomic(this.filePath, data);
        } catch (err) {
            console.error('[SessionStore] Failed to save sessions.json:', err);
        }
    }

    // ── Sidebar workspaces ──

    getWorkspaces(): PersistedWorkspace[] {
        return this.workspaces.map((w) => ({ ...w }));
    }

    getWorkspace(uri: string): PersistedWorkspace | undefined {
        const w = this.workspaces.find((x) => sameWorkspaceUri(x.uri, uri));
        return w ? { ...w } : undefined;
    }

    /** Add a workspace at the end of the sidebar (no-op if already there). */
    addWorkspace(workspace: { uri: string; name: string }): void {
        if (this.workspaces.some((w) => sameWorkspaceUri(w.uri, workspace.uri))) return;
        this.workspaces.push({ uri: workspace.uri, name: workspace.name, expanded: true, lastActive: Date.now() });
        this.save();
    }

    updateWorkspace(uri: string, patch: Partial<Omit<PersistedWorkspace, 'uri'>>): void {
        const w = this.workspaces.find((x) => sameWorkspaceUri(x.uri, uri));
        if (!w) return;
        Object.assign(w, patch);
        if (patch.lastChatId === undefined && 'lastChatId' in patch) {
            delete w.lastChatId;
        }
        this.save();
    }

    /**
     * Apply several workspace patches (and optionally the active one) with
     * a single write — used to persist activity / selection state.
     */
    updateWorkspaces(
        updates: Array<{ uri: string; patch: Partial<Omit<PersistedWorkspace, 'uri'>> }>,
        lastActiveUri?: string | null,
    ): void {
        let changed = false;
        for (const { uri, patch } of updates) {
            const w = this.workspaces.find((x) => sameWorkspaceUri(x.uri, uri));
            if (!w) continue;
            for (const [key, value] of Object.entries(patch) as Array<[keyof PersistedWorkspace, unknown]>) {
                if (w[key] === value) continue;
                if (value === undefined) {
                    if (key in w) {
                        Reflect.deleteProperty(w, key);
                        changed = true;
                    }
                } else {
                    (w as unknown as Record<string, unknown>)[key] = value;
                    changed = true;
                }
            }
        }
        if (lastActiveUri !== undefined && lastActiveUri !== this.lastActiveUri
            && (lastActiveUri === null || this.workspaces.some((w) => sameWorkspaceUri(w.uri, lastActiveUri)))) {
            this.lastActiveUri = lastActiveUri;
            changed = true;
        }
        if (changed) this.save();
    }

    removeWorkspace(uri: string): void {
        const before = this.workspaces.length;
        this.workspaces = this.workspaces.filter((w) => !sameWorkspaceUri(w.uri, uri));
        if (this.lastActiveUri && sameWorkspaceUri(this.lastActiveUri, uri)) {
            this.lastActiveUri = null;
        }
        if (this.workspaces.length !== before) this.save();
    }

    /** Move a workspace to `toIndex` in the sidebar order (clamped). */
    moveWorkspace(uri: string, toIndex: number): void {
        const from = this.workspaces.findIndex((w) => sameWorkspaceUri(w.uri, uri));
        if (from === -1) return;
        const [w] = this.workspaces.splice(from, 1);
        const to = Math.max(0, Math.min(this.workspaces.length, Math.floor(toIndex)));
        this.workspaces.splice(to, 0, w);
        this.save();
    }

    /** Drop every sidebar workspace (recents are kept). */
    clearWorkspaces(): void {
        if (this.workspaces.length === 0 && this.lastActiveUri === null) return;
        this.workspaces = [];
        this.lastActiveUri = null;
        this.save();
    }

    getLastActiveUri(): string | null {
        return this.lastActiveUri;
    }

    setLastActiveUri(uri: string | null): void {
        if (uri === this.lastActiveUri) return;
        if (uri !== null && !this.workspaces.some((w) => sameWorkspaceUri(w.uri, uri))) return;
        this.lastActiveUri = uri;
        this.save();
    }

    // ── Recents ──

    getRecents(): RecentWorkspace[] {
        return [...this.recentWorkspaces];
    }

    addRecent(workspace: { uri: string; name: string }): void {
        this.recentWorkspaces = this.recentWorkspaces.filter((w) => !sameWorkspaceUri(w.uri, workspace.uri));
        this.recentWorkspaces.unshift({
            uri: workspace.uri,
            name: workspace.name,
            lastOpened: Date.now(),
        });
        if (this.recentWorkspaces.length > MAX_RECENTS) {
            this.recentWorkspaces = this.recentWorkspaces.slice(0, MAX_RECENTS);
        }
        this.save();
    }

    removeRecent(uri: string): void {
        this.recentWorkspaces = this.recentWorkspaces.filter((w) => !sameWorkspaceUri(w.uri, uri));
        this.save();
    }
}
