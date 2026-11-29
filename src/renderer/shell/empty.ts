// ============================================================
// Shell — empty state (no workspace yet)
// ============================================================
//
// Shown in the content area (the sidebar stays visible) while the
// sidebar has no workspace: open a folder, drop one, or reopen a recent
// folder — with how many chats ECA remembers for it.

import { api } from './api';
import { $, agoText, esc, kbd } from './dom';
import { icon, logo } from './icons';
import { S } from './state';
import { ACT, registerRenderer } from './ui';

const MAX_RECENTS = 6;

/** Whether the empty state replaces the chat (no workspace, once main told us — unless Settings is open). */
export function emptyStateVisible(): boolean {
    return S.loaded.workspaces && S.workspaces.length === 0 && !S.settingsOpen;
}

registerRenderer('main', () => {
    const host = $('#empty-state');
    const root = $('#root');
    if (!host || !root) return;
    const visible = emptyStateVisible();
    host.hidden = !visible;
    root.classList.toggle('sh-hidden', visible);
    if (!visible) {
        if (host.innerHTML) host.innerHTML = '';
        return;
    }
    const recents = S.recents.filter((r) => !r.inSidebar).slice(0, MAX_RECENTS);
    const first = !host.innerHTML;
    host.innerHTML = `<div class="sh-empty ${first ? 'enter' : ''}"><div class="sh-empty-inner">
        ${logo('big')}
        <h1>Open a folder to start</h1>
        <p>ECA works inside a workspace folder: it reads your code, runs tools and keeps every chat for that project — right where you left it.</p>
        <button class="sh-dropzone" data-act="addWorkspace" id="sh-dropzone">
            ${icon('upload', 'lg')}
            <span><b>Drop a folder here</b> or <span class="sh-link">choose one…</span></span>
            <span class="sh-subtle">${kbd('Mod+O')}</span>
        </button>
        ${recents.length ? `<div class="sh-recents">
            <div class="sh-list-head">Recent folders</div>
            <div class="sh-list">${recents.map((r) => {
                const chats = r.chatCount ? `${r.chatCount} chat${r.chatCount > 1 ? 's' : ''} · ` : '';
                return `<button class="sh-cont-row" data-act="openRecentFolder" data-uri="${esc(r.uri)}" title="${esc(r.displayPath ?? r.uri)}">
                    <span class="ic">${icon('folder', 'sm')}</span>
                    <span class="tx"><span class="t">${esc(r.name)}</span><span class="s">${esc(r.displayPath ?? r.uri)} · ${chats}${agoText(r.lastOpened)}</span></span>
                    <span class="go">${icon('arrowRight', 'sm')}</span>
                </button>`;
            }).join('')}</div>
        </div>` : ''}
    </div></div>`;
});

ACT.openRecentFolder = (el) => {
    const uri = el.dataset.uri;
    if (uri) api?.addWorkspace(uri);
};

// ── Drag & drop a folder (anywhere on the empty state, the sidebar or the onboarding's drop zone) ──

const DROP_TARGETS = '#sh-dropzone, #empty-state, #sidebar, #sh-onb-drop, #sh-onb .onb-card[data-step="4"]';

function dropTarget(ev: DragEvent): HTMLElement | null {
    const t = ev.target as Element | null;
    return t?.closest?.<HTMLElement>(DROP_TARGETS) ?? null;
}

function hasFiles(ev: DragEvent): boolean {
    return !!ev.dataTransfer && Array.from(ev.dataTransfer.types).includes('Files');
}

export function installDropZone(): void {
    document.addEventListener('dragover', (ev) => {
        if (!hasFiles(ev) || !dropTarget(ev)) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
        document.getElementById('sh-dropzone')?.classList.add('over');
        document.getElementById('sh-onb-drop')?.classList.add('over');
        document.getElementById('sidebar')?.classList.add('drop-over');
    });
    const clear = (): void => {
        document.getElementById('sh-dropzone')?.classList.remove('over');
        document.getElementById('sh-onb-drop')?.classList.remove('over');
        document.getElementById('sidebar')?.classList.remove('drop-over');
    };
    document.addEventListener('dragleave', (ev) => {
        if (!ev.relatedTarget || !(ev.relatedTarget as Element).closest?.(DROP_TARGETS)) clear();
    });
    document.addEventListener('drop', (ev) => {
        if (!hasFiles(ev) || !dropTarget(ev)) return;
        ev.preventDefault();
        clear();
        for (const file of Array.from(ev.dataTransfer?.files ?? [])) {
            const path = api?.pathForFile(file);
            // Main resolves a dropped file to its folder.
            if (path) api?.addWorkspace(path);
        }
    });
}
