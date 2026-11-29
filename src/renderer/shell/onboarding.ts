// ============================================================
// Shell — first-run setup (onboarding)
// ============================================================
//
// A full-window walkthrough shown on the very first launch (nothing in
// the sidebar, no recent folder, never completed) and from Help › Replay
// onboarding:
//
//   0 Welcome → 1 Server setup → 2 Connect a model → 3 Appearance →
//   4 First workspace → the new chat (or the empty state when skipped).
//
// Server setup and provider logins run against a short-lived bootstrap
// ECA server owned by main (main/onboarding.ts); logins are global, so
// they carry over to every workspace. Keeps the old welcome screen's
// code-rain backdrop.

import { api } from './api';
import type { FolderSuggestion, LoginAction, LoginField, OnboardingStatus, ProviderInfo, RequestError } from './api';
import { esc, kbd } from './dom';
import type { IconName } from './icons';
import { icon, logo } from './icons';
import { focusComposer } from './sidebar';
import { S, currentWs, isConnectedStatus } from './state';
import type { MenuItem, Overlay } from './ui';
import {
    ACT, AFTER_RENDER, INPUT, KEYS, closeOverlay, enterCls, focusAfterRender, hasOverlay, openMenu, pushOverlay,
    registerOverlay, soon, toast, topOverlay,
} from './ui';

const LAST_STEP = 4;

interface InputForm {
    provider: string;
    fields: LoginField[];
    values: Record<string, string>;
    submitting: boolean;
}

interface OnbState {
    step: number;
    replay: boolean;
    /** Step whose entrance animation already played. */
    stepShown: number;
    server: OnboardingStatus;
    /** Server-setup progress shown so far (the bar never moves backwards). */
    pct: number;
    /** Last startup stage seen, to place a failure on the right task. */
    lastPhase: string;
    providers: ProviderInfo[] | null;
    providersLoading: boolean;
    providersError: string | null;
    showAllProviders: boolean;
    /** Providers with a login in flight. */
    busy: Set<string>;
    errors: Record<string, string>;
    announced: Set<string>;
    form: InputForm | null;
    suggestions: FolderSuggestion[] | null;
    /** Workspaces in the sidebar when the walkthrough opened. */
    workspacesAtStart: number;
}

interface LoginOverlay extends Overlay {
    type: 'onb-login';
    provider: string;
    kind: 'device-code' | 'authorize';
    url: string;
    code: string;
    message: string;
    fields: LoginField[];
    values: Record<string, string>;
    submitting: boolean;
    copied: boolean;
    error: string | null;
}

let onb: OnbState | null = null;

const IDLE_STATUS: OnboardingStatus = { status: 'idle', progress: null, version: null, error: null, customBinary: null };

export function isOnboardingOpen(): boolean {
    return hasOverlay('onboarding');
}

/** Open the walkthrough. `replay`: opened on purpose (it can be closed, nothing is reset). */
export function startOnboarding(opts: { replay?: boolean } = {}): void {
    if (!api?.onboarding || hasOverlay('onboarding')) return;
    onb = {
        step: 0,
        replay: !!opts.replay,
        stepShown: -1,
        server: { ...IDLE_STATUS },
        pct: 0,
        lastPhase: '',
        providers: null,
        providersLoading: false,
        providersError: null,
        showAllProviders: false,
        busy: new Set(),
        errors: {},
        announced: new Set(),
        form: null,
        suggestions: null,
        workspacesAtStart: S.workspaces.length,
    };
    // Modal like every overlay: nothing behind it takes focus or clicks.
    pushOverlay({ type: 'onboarding', dismissable: !!opts.replay, onClose: onClosed });
    focusAfterRender('onb-primary');
    const o = onb;
    api.onboarding.status().then((st) => {
        if (onb === o) applyStatus(st);
    }).catch(() => { /* status events follow */ });
}

/** Re-render after shell state changes (workspaces, recents, preferences). */
export function refreshOnboarding(): void {
    if (onb) soon('overlays');
}

function onClosed(): void {
    onb = null;
    if (hasOverlay('onb-login')) closeOverlay('onb-login');
    void api?.onboarding?.stop();
    stopRain();
}

function close(): void {
    closeOverlay('onboarding');
}

function goTo(step: number): void {
    const o = onb;
    if (!o) return;
    o.step = Math.max(0, Math.min(LAST_STEP, step));
    o.form = null;
    if (o.step >= 1) void ensureServer();
    if (o.step === LAST_STEP && !o.suggestions) loadSuggestions(o);
    focusAfterRender('onb-primary');
    soon('overlays');
}

// ── Bootstrap server ──

function applyStatus(st: OnboardingStatus): void {
    const o = onb;
    if (!o) return;
    const was = o.server.status;
    o.server = st;
    const phase = phaseOf(st);
    if (phase !== 'failed' && phase !== 'idle' && phase !== 'stopped') o.lastPhase = phase;
    if (st.status === 'running' && was !== 'running') {
        o.providers = null;
        void loadProviders();
    } else if (st.status !== 'running' && was === 'running') {
        o.providers = null;
    }
    soon('overlays');
}

let startInFlight = false;

/** Start the bootstrap server unless it's already up (or `restart`). */
async function ensureServer(restart = false): Promise<void> {
    const o = onb;
    if (!o || !api) return;
    const st = o.server.status;
    if (!restart && (startInFlight || (st !== 'idle' && st !== 'stopped'))) return;
    startInFlight = true;
    o.pct = 0;
    o.lastPhase = '';
    o.providers = null;
    o.providersError = null;
    soon('overlays');
    try {
        await api.onboarding.start();
        const fresh = await api.onboarding.status();
        if (onb === o) applyStatus(fresh);
    } catch (err) {
        console.error('[Onboarding] Could not start the setup server:', err);
    } finally {
        startInFlight = false;
    }
}

if (api?.onboarding) {
    api.onboarding.onStatus((st) => {
        if (onb && st && typeof st.status === 'string') applyStatus(st);
    });
    api.onboarding.onProviders((p) => {
        const o = onb;
        if (!o || !p || typeof p.id !== 'string') return;
        if (o.providers) {
            const i = o.providers.findIndex((x) => x.id === p.id);
            if (i >= 0) o.providers[i] = p;
            else o.providers.push(p);
        }
        if (isConnected(p)) {
            o.busy.delete(p.id);
            Reflect.deleteProperty(o.errors, p.id);
            const modal = loginModal();
            if (modal && modal.provider === p.id) closeOverlay('onb-login');
            announce(p);
        }
        soon('overlays');
    });
}

type Phase = 'idle' | 'stopped' | 'failed' | 'update-check' | 'download' | 'verify' | 'install' | 'spawn' | 'init' | 'ready';

function phaseOf(st: OnboardingStatus): Phase {
    switch (st.status) {
        case 'starting': return st.progress?.phase ?? 'spawn';
        case 'initializing': return 'init';
        case 'running': return 'ready';
        default: return st.status;
    }
}

const PHASE_ORDER: Phase[] = ['update-check', 'download', 'verify', 'install', 'spawn', 'init', 'ready'];

function mb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(1);
}

interface SetupTask {
    state: 'done' | 'active' | 'pending' | 'failed';
    label: string;
    right?: string;
}

function setupTasks(o: OnbState): { tasks: SetupTask[]; pct: number } {
    const st = o.server;
    const phase = phaseOf(st);
    const failed = phase === 'failed';
    // Where we are (or were when it failed): index in PHASE_ORDER, -1 = not started.
    const at = failed ? PHASE_ORDER.indexOf(o.lastPhase as Phase) : PHASE_ORDER.indexOf(phase);
    const p = st.progress;
    const stateFor = (from: number, to: number): SetupTask['state'] => {
        if (at > to) return 'done';
        if (at >= from && at <= to) return failed ? 'failed' : 'active';
        return 'pending';
    };

    // 1. The binary: check for updates, download, verify, install (managed) — or the user's own.
    let binary: SetupTask;
    if (st.customBinary) {
        binary = { state: at >= 0 ? 'done' : 'pending', label: 'Use your own eca binary', right: st.customBinary.split(/[\\/]/).pop() };
    } else {
        const state = stateFor(0, 3);
        let label = 'Get the eca server';
        let right = '';
        if (state === 'active' || state === 'failed') {
            label = p?.label && st.status === 'starting' ? p.label : label;
            if (phase === 'update-check') label = 'Check for the latest eca server';
            const dl = p?.download;
            if (phase === 'download' && dl) right = dl.total > 0 ? `${mb(dl.received)} / ${mb(dl.total)} MB` : `${mb(dl.received)} MB`;
            if (phase === 'verify') right = 'SHA-256';
        }
        binary = { state, label, right };
    }

    const spawnState = stateFor(4, 4);
    const initState = stateFor(5, 5);
    let initRight = '';
    if (initState === 'active' && p) initRight = p.total > 0 ? `${p.n}/${p.total} · ${p.label}` : p.label;
    const tasks: SetupTask[] = [
        binary,
        { state: spawnState, label: 'Start it with your shell environment' },
        { state: initState, label: 'Load models, tools & your config', right: initRight },
        { state: phase === 'ready' ? 'done' : 'pending', label: 'Server ready', right: phase === 'ready' && st.version ? `eca ${st.version}` : '' },
    ];

    let pct = 0;
    switch (phase) {
        case 'update-check': pct = 4; break;
        case 'download': {
            const dl = p?.download;
            pct = 8 + (dl && dl.total > 0 ? 52 * Math.min(1, dl.received / dl.total) : 0);
            break;
        }
        case 'verify': pct = 62; break;
        case 'install': pct = 68; break;
        case 'spawn': pct = 74; break;
        case 'init': pct = 80 + (p && p.total > 0 ? 18 * ((p.n - 1) / p.total) : 0); break;
        case 'ready': pct = 100; break;
        default: pct = 0;
    }
    if (!failed && phase !== 'idle' && phase !== 'stopped') o.pct = Math.max(o.pct, pct);
    return { tasks, pct: o.pct };
}

async function pickCustomBinary(): Promise<void> {
    if (!api) return;
    const path = await api.pickServerBinary();
    if (!path || !onb) return;
    const res = await api.setPreferences({ serverBinaryPath: path });
    if (!res.ok) {
        toast({ kind: 'danger', icon: 'alertCircle', title: 'Can’t use that file', text: res.error, timeout: 6000 });
        return;
    }
    toast({
        icon: 'folderOpen', title: `Using ${path}`,
        text: 'No automatic downloads or updates. Change it anytime in Settings › Server.', timeout: 4500,
    });
    void ensureServer(true);
}

async function useManagedBinary(): Promise<void> {
    if (!api) return;
    const res = await api.setPreferences({ serverBinaryPath: '' });
    if (res.ok) void ensureServer(true);
}

// ── Providers ──

const FEATURED = ['github-copilot', 'anthropic', 'openai', 'google', 'openrouter', 'ollama'];

const BRAND: Record<string, { bg: string; abbr: string; blurb: string }> = {
    'github-copilot': { bg: '#24292f', abbr: 'GH', blurb: 'Your Copilot subscription' },
    anthropic: { bg: '#c96442', abbr: 'A\\', blurb: 'Claude · Pro/Max or API key' },
    openai: { bg: '#10a37f', abbr: 'AI', blurb: 'GPT · ChatGPT login or API key' },
    google: { bg: '#4285f4', abbr: 'G', blurb: 'Gemini · API key' },
    openrouter: { bg: '#6467f2', abbr: 'OR', blurb: 'Hundreds of models, one key' },
    ollama: { bg: '#3d3d3d', abbr: 'OL', blurb: 'Local open models' },
    deepseek: { bg: '#4d6bfe', abbr: 'DS', blurb: 'DeepSeek · API key' },
    azure: { bg: '#0078d4', abbr: 'AZ', blurb: 'Azure OpenAI deployments' },
    bedrock: { bg: '#232f3e', abbr: 'AWS', blurb: 'Models on AWS Bedrock' },
    litellm: { bg: '#3b6e8f', abbr: 'LL', blurb: 'Your LiteLLM proxy' },
    lmstudio: { bg: '#4b3f9b', abbr: 'LM', blurb: 'Local models via LM Studio' },
    mistral: { bg: '#e2531f', abbr: 'M', blurb: 'Mistral · API key' },
    moonshot: { bg: '#16191e', abbr: 'K', blurb: 'Kimi · API key' },
    'z-ai': { bg: '#1f63ec', abbr: 'Z', blurb: 'GLM models · API key' },
};

const FALLBACK_COLORS = ['#7c5cff', '#e0547a', '#2f9e8f', '#c2822b', '#5470c6', '#8a6d3b'];

function isConnected(p: ProviderInfo): boolean {
    return isConnectedStatus(p.auth?.status ?? '');
}

function providerLabel(p: ProviderInfo): string {
    return p.label || p.id;
}

function providerLogo(p: ProviderInfo): string {
    const brand = BRAND[p.id];
    const hash = Array.from(p.id).reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);
    const bg = brand?.bg ?? FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
    const abbr = brand?.abbr ?? providerLabel(p).replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase();
    return `<span class="onb-logo" style="background:${bg}">${esc(abbr)}</span>`;
}

type LoginMethod = { key: string; label: string };

function methodsOf(p: ProviderInfo): LoginMethod[] {
    return (p.login?.methods ?? []).filter((m) => m && typeof m.key === 'string');
}

/** Methods where the user types something (API key, URL, models) rather than logging in in a browser. */
function isManualMethod(m: LoginMethod): boolean {
    if (m.key === 'api-key' || m.key === 'manual') return true;
    if (/oauth|device|browser|log ?in/i.test(m.label)) return false;
    return /\b(api key|paste|enter)\b/i.test(m.label);
}

function methodIcon(m: LoginMethod): IconName {
    if (isManualMethod(m)) return 'key';
    return m.key === 'device' ? 'monitor' : 'external';
}

/** Label of the button that starts the provider's (only) setup method. */
function connectLabel(p: ProviderInfo): string {
    const methods = methodsOf(p);
    if (p.auth?.status === 'expired') return 'Log in again';
    if (methods.length === 1 && isManualMethod(methods[0])) return /key/i.test(methods[0].label) ? 'Add key' : 'Set up';
    return 'Log in';
}

function providerSub(p: ProviderInfo): string {
    const a = p.auth ?? { status: 'unauthenticated' };
    if (a.status === 'local') return 'Running on this machine';
    if (a.status === 'not-running') return 'Not running on this machine';
    if (a.status === 'expired') return 'Login expired';
    if (isConnected(p)) {
        if (a.source === 'env') return 'API key from your environment';
        if (a.type === 'oauth') return a.mode && a.mode !== 'manual' ? `Logged in · ${a.mode}` : 'Logged in';
        return a.source === 'login' ? 'API key saved' : 'API key configured';
    }
    const brand = BRAND[p.id];
    if (brand) return brand.blurb;
    const methods = methodsOf(p);
    if (!methods.length) return 'Set it up in your ECA config';
    return methods.every(isManualMethod) ? 'API key' : 'Log in with your account';
}

/** Tooltip with the details the tile's one-liner leaves out. */
function providerTip(p: ProviderInfo): string {
    const a = p.auth;
    if (isConnected(p) && a?.source === 'env' && a.envVar) return `API key from ${a.envVar}`;
    const methods = methodsOf(p);
    return methods.length > 1 ? methods.map((m) => m.label).join(' · ') : providerSub(p);
}

/** Connected first, then the well-known ones, then the rest by name. */
function orderedProviders(list: ProviderInfo[]): ProviderInfo[] {
    const rank = (p: ProviderInfo): number => {
        const f = FEATURED.indexOf(p.id);
        return (isConnected(p) ? 0 : 100) + (f >= 0 ? f : 50);
    };
    return [...list].sort((a, b) => (rank(a) - rank(b)) || providerLabel(a).localeCompare(providerLabel(b)));
}

async function loadProviders(force = false): Promise<void> {
    const o = onb;
    if (!o || !api || o.server.status !== 'running') return;
    if (o.providersLoading || (o.providers && !force)) return;
    o.providersLoading = true;
    o.providersError = null;
    soon('overlays');
    try {
        const res = await api.onboarding.listProviders();
        if (onb !== o) return;
        const err = errorOf(res);
        if (err) o.providersError = err;
        else o.providers = Array.isArray((res as { providers?: ProviderInfo[] }).providers) ? (res as { providers: ProviderInfo[] }).providers : [];
    } catch (err) {
        if (onb === o) o.providersError = String(err);
    } finally {
        o.providersLoading = false;
        soon('overlays');
    }
}

function errorOf(res: unknown): string | null {
    const e = (res as RequestError | null)?.error;
    if (!e) return null;
    return typeof e.message === 'string' && e.message ? e.message : 'Request failed';
}

function announce(p: ProviderInfo): void {
    const o = onb;
    if (!o || o.announced.has(p.id)) return;
    o.announced.add(p.id);
    toast({ kind: 'ok', icon: 'check', title: `${providerLabel(p)} connected`, text: 'Its models are now available in every workspace.', timeout: 3500 });
}

function providerById(id: string): ProviderInfo | undefined {
    return onb?.providers?.find((p) => p.id === id);
}

async function login(id: string, method?: string): Promise<void> {
    const o = onb;
    if (!o || !api) return;
    o.busy.add(id);
    Reflect.deleteProperty(o.errors, id);
    o.form = null;
    soon('overlays');
    let res: LoginAction | RequestError;
    try {
        res = await api.onboarding.login(id, method);
    } catch (err) {
        res = { error: { message: String(err) } };
    }
    if (onb !== o) return;
    o.busy.delete(id);
    await handleLoginAction(o, id, res);
    soon('overlays');
}

async function handleLoginAction(o: OnbState, id: string, res: LoginAction | RequestError): Promise<void> {
    const err = errorOf(res);
    if (err) {
        o.errors[id] = err;
        return;
    }
    const a = res as LoginAction;
    switch (a.action) {
        case 'choose-method':
            methodMenu(id, a.methods);
            return;
        case 'input':
            o.form = { provider: id, fields: a.fields ?? [], values: {}, submitting: false };
            focusAfterRender('onb-field-0');
            return;
        case 'authorize':
            void api?.onboarding.openUrl(a.url);
            openLoginModal(id, { kind: 'authorize', url: a.url, code: '', message: a.message, fields: a.fields ?? [] });
            return;
        case 'device-code':
            openLoginModal(id, { kind: 'device-code', url: a.url, code: a.code, message: a.message, fields: [] });
            return;
        case 'done': {
            await loadProviders(true);
            const p = providerById(id);
            if (p && isConnected(p)) announce(p);
            return;
        }
        default:
            o.errors[id] = 'This login method isn’t supported here yet — use Settings › Models & providers.';
    }
}

function methodMenu(id: string, methods: LoginMethod[]): void {
    const anchor = document.querySelector(`#sh-onb [data-act="onbLogin"][data-id="${CSS.escape(id)}"]`)
        ?? document.querySelector(`#sh-onb [data-prov="${CSS.escape(id)}"]`);
    const items: MenuItem[] = [
        { header: 'Connect with' },
        ...methods.map((m): MenuItem => ({
            label: m.label,
            icon: methodIcon(m),
            act: () => { void login(id, m.key); },
        })),
    ];
    openMenu(anchor ?? { x: innerWidth / 2, y: innerHeight / 2 }, items, { align: 'end', width: 280 });
}

async function submitForm(): Promise<void> {
    const o = onb;
    const f = o?.form;
    if (!o || !f || f.submitting || !api) return;
    const missing = f.fields.findIndex((fl) => !(f.values[fl.key] ?? '').trim());
    if (missing >= 0) {
        o.errors[f.provider] = `Enter the ${f.fields[missing].label.toLowerCase()}.`;
        focusAfterRender(`onb-field-${missing}`);
        soon('overlays');
        return;
    }
    f.submitting = true;
    Reflect.deleteProperty(o.errors, f.provider);
    soon('overlays');
    const data = Object.fromEntries(f.fields.map((fl) => [fl.key, (f.values[fl.key] ?? '').trim()]));
    let res: unknown;
    try {
        res = await api.onboarding.loginInput(f.provider, data);
    } catch (err) {
        res = { error: { message: String(err) } };
    }
    if (onb !== o) return;
    f.submitting = false;
    const err = errorOf(res);
    if (err) {
        o.errors[f.provider] = err;
        focusAfterRender('onb-field-0');
        soon('overlays');
        return;
    }
    o.form = null;
    focusAfterRender('onb-primary');
    // The server announces the change (providers/updated); re-list in case it doesn't.
    await loadProviders(true);
    const p = providerById(f.provider);
    if (p && isConnected(p)) announce(p);
}

// Login dialog (device code / browser authorization)

function loginModal(): LoginOverlay | null {
    const top = topOverlay();
    return top?.type === 'onb-login' ? top as LoginOverlay : null;
}

function openLoginModal(provider: string, m: Pick<LoginOverlay, 'kind' | 'url' | 'code' | 'message' | 'fields'>): void {
    if (hasOverlay('onb-login')) closeOverlay('onb-login');
    onb?.busy.add(provider);
    const overlay: LoginOverlay = {
        type: 'onb-login',
        provider,
        ...m,
        values: {},
        submitting: false,
        copied: false,
        error: null,
        onClose: () => {
            onb?.busy.delete(provider);
            focusAfterRender('onb-primary');
            soon('overlays');
        },
    };
    pushOverlay(overlay);
    focusAfterRender(m.fields.length ? 'onb-login-field-0' : 'onb-login-primary');
}

async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    }
}

async function submitLoginFields(): Promise<void> {
    const m = loginModal();
    if (!m || m.submitting || !api) return;
    const missing = m.fields.findIndex((fl) => !(m.values[fl.key] ?? '').trim());
    if (missing >= 0) {
        m.error = `Enter the ${m.fields[missing].label.toLowerCase()}.`;
        focusAfterRender(`onb-login-field-${missing}`);
        soon('overlays');
        return;
    }
    m.submitting = true;
    m.error = null;
    soon('overlays');
    const data = Object.fromEntries(m.fields.map((fl) => [fl.key, (m.values[fl.key] ?? '').trim()]));
    let res: unknown;
    try {
        res = await api.onboarding.loginInput(m.provider, data);
    } catch (err) {
        res = { error: { message: String(err) } };
    }
    m.submitting = false;
    const err = errorOf(res);
    if (err) {
        m.error = err;
        soon('overlays');
        return;
    }
    if (loginModal() === m) closeOverlay('onb-login');
    await loadProviders(true);
    const p = providerById(m.provider);
    if (p && isConnected(p)) announce(p);
}

registerOverlay('onb-login', (raw) => {
    const m = raw as LoginOverlay;
    const p = providerById(m.provider);
    const name = p ? providerLabel(p) : m.provider;
    let host = '';
    try {
        host = new URL(m.url).host;
    } catch { /* not a URL */ }
    const fields = m.fields.map((f, i) => `
        <label class="onb-field"><span>${esc(f.label)}</span>
            <input class="sh-input" id="onb-login-field-${i}" type="${f.type === 'secret' ? 'password' : 'text'}" value="${esc(m.values[f.key] ?? '')}"
                data-input="onbLoginField" data-keys="onbLoginField" data-key="${esc(f.key)}" autocomplete="off" spellcheck="false">
        </label>`).join('');
    // ECA's messages refer to "the URL above".
    const link = `<a class="onb-url" data-act="onbOpenAgain" title="${esc(m.url)}">${icon('external', 'sm')}<span>${esc(m.url.replace(/^https?:\/\//, ''))}</span></a>`;
    const body = m.kind === 'device-code'
        ? `${link}<p class="onb-msg">${esc(m.message || `Enter this code on ${host || 'the login page'} to connect ECA.`)}</p>
           <div class="onb-code" aria-label="Login code">${esc(m.code)}</div>
           <div class="onb-login-acts">
               <button class="sh-btn primary" id="onb-login-primary" data-act="onbCopyOpen">${icon(m.copied ? 'check' : 'copy', 'sm')}${m.copied ? 'Code copied — page opened' : `Copy code & open ${esc(host || 'the page')}`}</button>
           </div>`
        : `${link}<p class="onb-msg">${esc(m.message || 'Finish logging in in your browser.')}</p>
           <div class="onb-login-acts">
               <button class="sh-btn" ${m.fields.length ? '' : 'id="onb-login-primary"'} data-act="onbOpenAgain">${icon('external', 'sm')}Open the login page again</button>
           </div>
           ${fields}`;
    const waiting = m.fields.length
        ? ''
        : `<div class="onb-waiting"><span class="sh-spinner accent"></span>Waiting for you to finish in the browser…</div>`;
    return `<div class="sh-scrim center ${enterCls(m)}">
        <div class="sh-modal onb-login" role="dialog" aria-modal="true" aria-label="Log in to ${esc(name)}">
            <div class="sh-modal-head"><h2>Log in to ${esc(name)}</h2>
                <button class="sh-icon-btn sm" data-act="overlayClose" aria-label="Cancel">${icon('x')}</button></div>
            <div class="sh-modal-body">${body}${waiting}
                ${m.error ? `<div class="onb-err">${icon('alertCircle', 'sm')}<span>${esc(m.error)}</span></div>` : ''}</div>
            <div class="sh-modal-foot">
                <button class="sh-btn" data-act="overlayClose">Cancel</button>
                ${m.fields.length ? `<button class="sh-btn primary" data-act="onbLoginSubmit" ${m.submitting ? 'disabled' : ''}>${m.submitting ? 'Checking…' : 'Connect'}</button>` : ''}
            </div>
        </div>
    </div>`;
});

ACT.onbCopyOpen = () => {
    const m = loginModal();
    if (!m) return;
    void copyText(m.code);
    void api?.onboarding.openUrl(m.url);
    m.copied = true;
    soon('overlays');
};
ACT.onbOpenAgain = () => {
    const m = loginModal();
    if (m) void api?.onboarding.openUrl(m.url);
};
ACT.onbLoginSubmit = () => { void submitLoginFields(); };
INPUT.onbLoginField = (el) => {
    const m = loginModal();
    if (m && el.dataset.key) m.values[el.dataset.key] = (el as HTMLInputElement).value;
};
KEYS.onbLoginField = (_el, ev) => {
    if (ev.key === 'Enter') {
        ev.preventDefault();
        void submitLoginFields();
        return true;
    }
    return false;
};

// ── First workspace ──

function loadSuggestions(o: OnbState): void {
    o.suggestions = [];
    api?.onboarding.suggestFolders().then((list) => {
        if (onb !== o) return;
        o.suggestions = Array.isArray(list) ? list : [];
        soon('overlays');
    }).catch(() => { /* no suggestions */ });
}

function finish(): void {
    const o = onb;
    if (!o) return;
    const added = S.workspaces.length > o.workspacesAtStart;
    if (!S.prefs.onboardingCompleted) void api?.setPreferences({ onboardingCompleted: true });
    close();
    const ws = currentWs();
    if (ws) {
        toast({
            kind: 'ok', icon: 'rocket', title: 'You’re all set',
            text: added ? `${ws.name} is ${ws.status === 'running' ? 'ready' : 'starting'} — say hi to ECA.` : 'Happy hacking!',
            timeout: 4500,
        });
        focusComposer();
    }
}

function skip(): void {
    if (!S.prefs.onboardingCompleted) void api?.setPreferences({ onboardingCompleted: true });
    close();
    toast({
        icon: 'rocket', title: 'Setup skipped',
        text: 'Open a folder to start. Replay the setup anytime from Help › Replay onboarding.', timeout: 5500,
    });
}

// ── Rendering ──

function footer(inner: string): string {
    return `<div class="onb-foot">${inner}</div>`;
}

const BACK = '<button class="sh-btn lg ghost" data-act="onbBack">Back</button>';

function primary(label: string, act = 'onbNext', opts: { disabled?: boolean; strong?: boolean } = {}): string {
    return `<button class="sh-btn lg ${opts.strong === false ? '' : 'primary'}" id="onb-primary" data-act="${act}" ${opts.disabled ? 'disabled' : ''}>${esc(label)}${icon('arrowRight', 'sm')}</button>`;
}

function welcomeStep(o: OnbState): string {
    const point = (ic: IconName, title: string, text: string): string =>
        `<div class="onb-point">${icon(ic)}<b>${esc(title)}</b><span>${esc(text)}</span></div>`;
    return `
        <div class="onb-hero-logo">${logo('onb-mark')}</div>
        <h1>Welcome to ECA</h1>
        <p class="lead">Your AI pair programmer — open source, works with the models you already use, and keeps every chat organized by project.</p>
        <div class="onb-points">
            ${point('folder', 'Workspaces', 'Each project keeps its own ECA server and chat history.')}
            ${point('cpu', 'Any model', 'Copilot, Claude, GPT, Gemini or local models — pick one per chat.')}
            ${point('shieldCheck', 'You stay in control', 'ECA asks before editing files or running commands.')}
        </div>
        ${footer(`${o.replay ? '<button class="sh-btn lg ghost" data-act="onbClose">Close</button>' : '<a class="skip" data-act="onbSkip">Skip setup</a>'}
            <span class="sh-spacer"></span>${primary('Get started')}`)}`;
}

function serverStep(o: OnbState): string {
    const st = o.server;
    const { tasks, pct } = setupTasks(o);
    const failed = st.status === 'failed';
    const row = (t: SetupTask): string => {
        const mark = t.state === 'done' ? icon('check', 'sm')
            : t.state === 'active' ? '<span class="sh-spinner accent"></span>'
            : t.state === 'failed' ? icon('x', 'sm')
            : icon('clock', 'sm');
        return `<div class="onb-task ${t.state}"><span class="st">${mark}</span><span class="lb">${esc(t.label)}</span>${t.right ? `<span class="r">${esc(t.right)}</span>` : ''}</div>`;
    };
    const error = failed ? `<div class="onb-error">
            ${icon('alertCircle')}
            <div class="tx"><b>The ECA server couldn’t start</b>
                <pre>${esc(st.error ?? 'It stopped without saying why.')}</pre>
                <div class="acts">
                    <button class="sh-btn sm primary" data-act="onbRetry">${icon('refresh', 'sm')}Try again</button>
                    ${st.customBinary ? '<button class="sh-btn sm" data-act="onbManagedBinary">Use the managed server</button>' : '<button class="sh-btn sm" data-act="onbCustomBinary">Use my own eca binary…</button>'}
                </div>
            </div>
        </div>` : '';
    const custom = st.customBinary && !failed
        ? `<div class="onb-note">${icon('info', 'sm')}<span>Using <code>${esc(st.customBinary)}</code> — no automatic downloads or updates.</span><a data-act="onbManagedBinary">Use the managed server</a></div>`
        : '';
    const ready = st.status === 'running';
    const next = ready ? 'Continue' : failed ? 'Continue anyway' : 'Continue while it finishes';
    return `<h1>Setting up ECA</h1>
        <p class="lead">ECA Desktop runs the open-source <b>eca</b> server on your machine and keeps it up to date for you.</p>
        <div class="onb-panel">
            ${tasks.map(row).join('')}
            <div class="sh-progress ${failed ? 'failed' : ''}" style="margin-top:12px"><span style="width:${Math.round(pct)}%"></span></div>
        </div>
        ${error}${custom}
        ${footer(`${st.customBinary ? '' : '<a class="skip" data-act="onbCustomBinary">Use my own eca binary…</a>'}
            <span class="sh-spacer"></span>${BACK}${primary(next, 'onbNext', { strong: ready || !failed })}`)}`;
}

function providerTile(o: OnbState, p: ProviderInfo): string {
    const connected = isConnected(p);
    const busy = o.busy.has(p.id);
    const status = p.auth?.status;
    let action: string;
    if (connected) {
        action = `<span class="sh-badge ok">${icon('check', 'xs')}${status === 'local' ? 'Detected' : 'Connected'}</span>`;
    } else if (busy) {
        action = '<span class="sh-spinner accent"></span>';
    } else if (status === 'not-running') {
        action = `<button class="sh-btn sm ghost" data-act="onbRecheck" data-id="${esc(p.id)}">Check again</button>`;
    } else if (methodsOf(p).length) {
        const many = methodsOf(p).length > 1;
        action = `<button class="sh-btn sm" data-act="onbLogin" data-id="${esc(p.id)}" ${many ? 'aria-haspopup="menu"' : ''}>${esc(connectLabel(p))}${many ? icon('chevDown', 'xs') : ''}</button>`;
    } else {
        action = '';
    }
    const form = o.form?.provider === p.id ? o.form : null;
    const formHTML = form ? `<div class="onb-key ${form.fields.length > 1 ? 'stack' : ''}">
            ${form.fields.map((f, i) => `<input class="sh-input" id="onb-field-${i}" type="${f.type === 'secret' ? 'password' : 'text'}"
                placeholder="${esc(f.label)}" value="${esc(form.values[f.key] ?? '')}" data-input="onbField" data-keys="onbField"
                data-key="${esc(f.key)}" autocomplete="off" spellcheck="false" aria-label="${esc(f.label)}">`).join('')}
            <span class="onb-key-acts">
                <button class="sh-btn sm primary" data-act="onbSubmitForm" ${form.submitting ? 'disabled' : ''}>${form.submitting ? 'Saving…' : 'Save'}</button>
                <button class="sh-icon-btn xs" data-act="onbCancelForm" aria-label="Cancel">${icon('x')}</button>
            </span>
        </div>` : '';
    const err = o.errors[p.id];
    const sub = providerSub(p);
    return `<div class="onb-prov ${connected ? 'connected' : ''} ${form ? 'editing' : ''}" data-prov="${esc(p.id)}">
        ${providerLogo(p)}
        <div class="tx"><div class="t">${esc(providerLabel(p))}</div><div class="s" title="${esc(providerTip(p))}">${esc(sub)}</div>
            ${formHTML}
            ${err ? `<div class="onb-err">${icon('alertCircle', 'xs')}<span>${esc(err)}</span><button class="sh-icon-btn xs" data-act="onbDismissErr" data-id="${esc(p.id)}" aria-label="Dismiss">${icon('x')}</button></div>` : ''}
        </div>
        ${form ? '' : `<div class="acts">${action}</div>`}
    </div>`;
}

function providersStep(o: OnbState): string {
    const st = o.server;
    const list = o.providers ? orderedProviders(o.providers) : [];
    const anyConnected = list.some(isConnected);
    let body: string;
    if (st.status !== 'running') {
        body = st.status === 'failed'
            ? `<div class="onb-panel onb-wait">${icon('alertCircle')}<span>The ECA server isn’t running, so the providers can’t be listed yet. Go back to fix it, or skip this step — you can connect a model later in Settings › Models &amp; providers.</span></div>`
            : `<div class="onb-panel onb-wait"><span class="sh-spinner accent"></span><span>Starting the ECA server…${st.progress ? ` <span class="sh-subtle">${esc(st.progress.label)}</span>` : ''}</span></div>`;
    } else if (o.providersError) {
        body = `<div class="onb-panel onb-wait">${icon('alertCircle')}<span>Couldn’t list the providers: ${esc(o.providersError)}</span><button class="sh-btn sm" data-act="onbProvRetry">Try again</button></div>`;
    } else if (!o.providers) {
        body = '<div class="onb-panel onb-wait"><span class="sh-spinner accent"></span><span>Looking for models you can use…</span></div>';
    } else {
        const env = list.filter((p) => isConnected(p) && p.auth?.source === 'env');
        const envNote = env.length
            ? `<div class="onb-env">${icon('check')}<span>Found ${env.map((p) => `<code>${esc(p.auth.envVar ?? 'an API key')}</code>`).join(' and ')} in your environment — <b>${env.map((p) => esc(providerLabel(p))).join(' and ')}</b> ${env.length > 1 ? 'are' : 'is'} ready to use.</span></div>`
            : '';
        const connectedCount = list.filter(isConnected).length;
        const visible = o.showAllProviders ? list : list.slice(0, Math.max(6, connectedCount));
        const more = list.length - visible.length;
        body = `${envNote}<div class="onb-provs">${visible.map((p) => providerTile(o, p)).join('')}</div>
            ${more > 0 ? `<button class="onb-more" data-act="onbShowAll">${icon('chevDown', 'sm')}Show ${more} more provider${more > 1 ? 's' : ''}</button>` : ''}`;
    }
    return `<h1>Connect a model</h1>
        <p class="lead">Pick at least one provider. You can add more — and switch models per chat — anytime.</p>
        ${body}
        ${footer(`<span class="skip">Custom or self-hosted APIs: Settings › Models &amp; providers.</span>
            <span class="sh-spacer"></span>${BACK}${primary(anyConnected ? 'Continue' : 'Skip for now', 'onbNext', { strong: anyConnected })}`)}`;
}

const THEMES: Array<{ id: 'dark' | 'light' | 'system'; label: string; icon: IconName; side: string; main: string; line: string }> = [
    { id: 'dark', label: 'Dark', icon: 'moon', side: '#080808', main: '#0c0c0c', line: '#2a2a2a' },
    { id: 'light', label: 'Light', icon: 'sun', side: '#f1f3f5', main: '#ffffff', line: '#dde1e6' },
    { id: 'system', label: 'System', icon: 'monitor', side: 'transparent', main: 'linear-gradient(135deg, #0c0c0c 50%, #ffffff 50%)', line: '#8a8f98' },
];

/** Same palette as Settings › Appearance. */
export const ACCENTS = ['#00a5b8', '#3b82f6', '#8b5cf6', '#22c55e', '#f59e0b', '#ec4899', '#ef4444'];

function themeCard(t: (typeof THEMES)[number], on: boolean): string {
    return `<button class="onb-theme ${on ? 'on' : ''}" data-act="onbTheme" data-theme="${t.id}" aria-pressed="${on}">
        <span class="pv" style="background:${t.main}">
            <span class="ps" style="background:${t.side}"><i style="background:${t.line};width:80%"></i><i style="background:${t.line};width:60%"></i><i class="acc" style="width:70%"></i></span>
            <span class="pm"><i style="background:${t.line};width:70%"></i><i style="background:${t.line};width:90%"></i><i style="background:${t.line};width:50%"></i><i class="acc" style="width:30%;margin-left:auto"></i></span>
        </span>
        <span class="nm">${icon(t.icon, 'xs')}${esc(t.label)}${on ? icon('check', 'xs check') : ''}</span>
    </button>`;
}

function appearanceStep(): string {
    const theme = S.prefs.theme ?? 'dark';
    const accent = S.prefs.accent ?? ACCENTS[0];
    const swatches = ACCENTS.map((c) => `<button class="onb-swatch ${accent === c ? 'on' : ''}" style="background:${c}" data-act="onbAccent" data-color="${c}"
        role="radio" aria-checked="${accent === c}" aria-label="Accent ${c}"></button>`).join('');
    return `<h1>Make it yours</h1>
        <p class="lead">Pick a look — you can change it anytime in Settings › Appearance, or bring your own theme.</p>
        <div class="onb-panel onb-appearance">
            <div class="onb-themes">${THEMES.map((t) => themeCard(t, t.id === theme)).join('')}</div>
            <div class="onb-accents" role="radiogroup" aria-label="Accent color"><span class="sh-subtle">Accent</span>${swatches}</div>
        </div>
        ${footer(`<span class="sh-spacer"></span>${BACK}${primary('Continue')}`)}`;
}

function wsStatusBadge(status: string, label?: string): string {
    switch (status) {
        case 'running': return `<span class="sh-badge ok">${icon('check', 'xs')}Ready</span>`;
        case 'starting': return `<span class="sh-badge running" title="${esc(label ?? '')}"><span class="sh-spinner tiny"></span>Starting…</span>`;
        case 'failed': return '<span class="sh-badge danger">Failed</span>';
        default: return '<span class="sh-badge">Sleeping</span>';
    }
}

function workspaceStep(o: OnbState): string {
    const added = S.workspaces.length > o.workspacesAtStart;
    let body: string;
    if (S.workspaces.length) {
        const shown = S.workspaces.slice(-3).reverse();
        body = `${shown.map((w) => `<div class="onb-folder">${icon('folder')}
                <div class="tx"><div class="t">${esc(w.name)}</div><div class="s">${esc(w.path)}</div></div>
                ${wsStatusBadge(w.status, w.progress?.label)}</div>`).join('')}
            <button class="onb-more" data-act="onbPickFolder">${icon('folderPlus', 'sm')}Add another folder…</button>`;
    } else {
        const known = new Set([...S.workspaces.map((w) => w.uri), ...S.recents.map((r) => r.uri)]);
        const recents = S.recents.filter((r) => !r.inSidebar).slice(0, 4);
        const repos = (o.suggestions ?? []).filter((s) => !known.has(s.uri)).slice(0, Math.max(0, 5 - recents.length));
        const row = (uri: string, name: string, sub: string): string => `<button class="sh-cont-row" data-act="onbAddFolder" data-uri="${esc(uri)}" title="${esc(sub)}">
                <span class="ic">${icon('folder', 'sm')}</span>
                <span class="tx"><span class="t">${esc(name)}</span><span class="s">${esc(sub)}</span></span>
                <span class="go">${icon('arrowRight', 'sm')}</span></button>`;
        const lists = [
            recents.length ? `<div class="sh-list-head">Recent folders</div><div class="sh-list">${recents.map((r) => row(r.uri, r.name, r.displayPath ?? r.uri)).join('')}</div>` : '',
            repos.length ? `<div class="sh-list-head">Git repositories on this machine</div><div class="sh-list">${repos.map((s) => row(s.uri, s.name, `${s.path} · ${s.note}`)).join('')}</div>` : '',
        ].filter(Boolean).join('');
        body = `<button class="onb-drop" id="sh-onb-drop" data-act="onbPickFolder">${icon('upload', 'lg')}
                <span><b>Drop a project folder here</b> or <span class="sh-link">choose one…</span></span>
                <span class="sh-subtle">${kbd('Mod+O')}</span></button>
            ${lists ? `<div class="onb-suggest">${lists}</div>` : ''}`;
    }
    const left = S.workspaces.length
        ? `<span class="skip">Add more anytime with ${kbd('Mod+O')}</span>`
        : '<a class="skip" data-act="onbSkipFinish">Skip — I’ll open a folder later</a>';
    const label = added || !S.workspaces.length ? 'Start chatting' : 'Done';
    return `<h1>Open your first workspace</h1>
        <p class="lead">A workspace is a project folder. ECA reads it, runs tools in it and keeps its chats together.</p>
        ${body}
        ${footer(`${left}<span class="sh-spacer"></span>${BACK}${primary(label, 'onbFinish', { disabled: !S.workspaces.length })}`)}`;
}

registerOverlay('onboarding', (raw) => {
    const o = onb;
    if (!o) return '';
    const dots = [0, 1, 2, 3, 4].map((i) => `<span class="${i < o.step ? 'done' : i === o.step ? 'on' : ''}"></span>`).join('');
    // Animate the card when the step changes, not on progress re-renders.
    const stepEnter = o.stepShown !== o.step ? 'step-enter' : '';
    o.stepShown = o.step;
    const steps: Array<(s: OnbState) => string> = [welcomeStep, serverStep, providersStep, appearanceStep, workspaceStep];
    return `<div class="sh-onb ${enterCls(raw)}" id="sh-onb" role="dialog" aria-modal="true" aria-label="Set up ECA">
        <div class="onb-card ${stepEnter}" data-step="${o.step}">
            ${o.step > 0 ? `<div class="onb-steps" aria-label="Step ${o.step} of ${LAST_STEP}">${dots}</div>` : ''}
            ${steps[o.step](o)}
        </div>
    </div>`;
});

// ── Actions ──

ACT.onbNext = () => goTo((onb?.step ?? 0) + 1);
ACT.onbBack = () => goTo((onb?.step ?? 1) - 1);
ACT.onbClose = () => close();
ACT.onbSkip = () => skip();
ACT.onbSkipFinish = () => skip();
ACT.onbFinish = () => finish();
ACT.onbRetry = () => { void ensureServer(true); };
ACT.onbCustomBinary = () => { void pickCustomBinary(); };
ACT.onbManagedBinary = () => { void useManagedBinary(); };
ACT.onbProvRetry = () => { void loadProviders(true); };
ACT.onbRecheck = () => { void loadProviders(true); };
ACT.onbShowAll = () => {
    if (!onb) return;
    onb.showAllProviders = true;
    soon('overlays');
};
ACT.onbLogin = (el) => {
    const p = el.dataset.id ? providerById(el.dataset.id) : undefined;
    if (!p) return;
    const methods = methodsOf(p);
    if (methods.length > 1) methodMenu(p.id, methods);
    else void login(p.id, methods[0]?.key);
};
ACT.onbSubmitForm = () => { void submitForm(); };
ACT.onbCancelForm = () => {
    if (!onb) return;
    onb.form = null;
    focusAfterRender('onb-primary');
    soon('overlays');
};
ACT.onbDismissErr = (el) => {
    if (!onb || !el.dataset.id) return;
    Reflect.deleteProperty(onb.errors, el.dataset.id);
    soon('overlays');
};
ACT.onbTheme = (el) => {
    const theme = el.dataset.theme;
    if (theme === 'dark' || theme === 'light' || theme === 'system') void api?.setPreferences({ theme });
};
ACT.onbAccent = (el) => {
    const color = el.dataset.color;
    // The default teal is the theme's own accent: store "unset".
    if (color) void api?.setPreferences({ accent: color === ACCENTS[0] ? '' : color });
};
ACT.onbPickFolder = () => api?.addWorkspace();
ACT.onbAddFolder = (el) => {
    if (el.dataset.uri) api?.addWorkspace(el.dataset.uri);
};

INPUT.onbField = (el) => {
    const f = onb?.form;
    if (f && el.dataset.key) f.values[el.dataset.key] = (el as HTMLInputElement).value;
};
KEYS.onbField = (_el, ev) => {
    if (ev.key === 'Enter') {
        ev.preventDefault();
        void submitForm();
        return true;
    }
    if (ev.key === 'Escape') {
        ev.preventDefault();
        ACT.onbCancelForm(_el, ev as unknown as MouseEvent);
        return true;
    }
    return false;
};

// ── Code-rain backdrop (from the old welcome screen) ──

const RAIN_SNIPPETS = [
    'const ', 'let ', 'fn ', 'def ', 'import ', 'export ', 'return ', 'async ', 'await ', 'if ', 'else ', 'match ', '=> ', '-> ',
    ':: ', '() ', '[] ', '{}', '// ', 'true', 'false', 'nil', 'self', 'pub ', 'use ', 'impl ', 'type ', '<T>', 'Ok()', 'Some',
    'None', 'println!', 'console.', 'print(', '.map(', '.filter(', 'Result<', 'Option<', '|> ', ':ok', 'defn ', 'ns ',
];

interface RainColumn {
    x: number;
    y: number;
    speed: number;
    opacity: number;
    chars: string;
    idx: number;
    size: number;
}

const rain: {
    canvas: HTMLCanvasElement | null;
    ctx: CanvasRenderingContext2D | null;
    cols: RainColumn[];
    anim: number;
    w: number;
    h: number;
} = { canvas: null, ctx: null, cols: [], anim: 0, w: 0, h: 0 };

const snippet = (): string => RAIN_SNIPPETS[Math.floor(Math.random() * RAIN_SNIPPETS.length)];

function rainColumn(x: number, randomY: boolean): RainColumn {
    return {
        x,
        y: randomY ? Math.random() * rain.h : -20,
        speed: 0.15 + Math.random() * 0.35,
        opacity: 0.12 + Math.random() * 0.14,
        chars: `${snippet()}${snippet()} ${snippet()}`,
        idx: 0,
        size: 10 + Math.floor(Math.random() * 3),
    };
}

function rainResize(): void {
    if (!rain.canvas?.isConnected || !rain.ctx) return;
    const dpr = devicePixelRatio || 1;
    const r = rain.canvas.getBoundingClientRect();
    rain.w = r.width;
    rain.h = r.height;
    rain.canvas.width = rain.w * dpr;
    rain.canvas.height = rain.h * dpr;
    rain.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    rain.cols = Array.from({ length: Math.ceil(rain.w / 28) }, (_, i) => rainColumn(i * 28, true));
}

function accentRgb(): [number, number, number] {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--sh-accent').trim();
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 165, 184];
}

function rainDraw(): void {
    const ctx = rain.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, rain.w, rain.h);
    const cx = rain.w / 2;
    const cy = rain.h / 2;
    const light = document.documentElement.getAttribute('data-theme') === 'light';
    const [ar, ag, ab] = accentRgb();
    for (const col of rain.cols) {
        ctx.font = `${col.size}px "SF Mono", "Fira Code", Menlo, Consolas, monospace`;
        const lh = col.size + 4;
        const visible = col.chars.slice(0, Math.floor(col.idx));
        // Fade out towards the centre, where the card sits.
        const centerFade = Math.pow(Math.min((Math.abs(col.x - cx) / cx) * 1.4, 1), 2);
        for (let j = 0; j < visible.length; j++) {
            const fade = Math.max(0, 1 - (visible.length - 1 - j) * 0.08);
            const charY = col.y + j * lh;
            const vertFade = Math.pow(Math.min((Math.abs(charY - cy) / cy) * 1.2, 1), 1.5);
            const alpha = col.opacity * fade * Math.max(centerFade, vertFade) * (light ? 1.4 : 1);
            ctx.fillStyle = j === visible.length - 1
                ? `rgba(${ar}, ${ag}, ${ab}, ${Math.min(alpha * 3, 0.6)})`
                : light ? `rgba(70, 80, 92, ${alpha})` : `rgba(195, 200, 205, ${alpha})`;
            ctx.fillText(visible[j], col.x, charY);
        }
        col.idx += col.speed * 0.5;
        col.y += col.speed;
        if (col.y > rain.h + 40) Object.assign(col, rainColumn(col.x, false), { y: -(col.chars.length * lh) });
        if (col.idx > col.chars.length + 6) {
            col.chars = `${snippet()}${snippet()} ${snippet()}`;
            col.idx = 0;
        }
    }
    rain.anim = requestAnimationFrame(rainDraw);
}

function stopRain(): void {
    if (!rain.canvas) return;
    cancelAnimationFrame(rain.anim);
    removeEventListener('resize', rainResize);
    rain.canvas.remove();
    rain.canvas = null;
    rain.ctx = null;
    rain.cols = [];
}

/** The overlay re-renders often: keep one canvas and move it into the fresh markup. */
function syncRain(): void {
    const host = document.getElementById('sh-onb');
    if (!host) {
        stopRain();
        return;
    }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!rain.canvas) {
        rain.canvas = document.createElement('canvas');
        rain.canvas.className = 'onb-rain';
        rain.canvas.setAttribute('aria-hidden', 'true');
        rain.ctx = rain.canvas.getContext('2d');
        addEventListener('resize', rainResize);
        rain.anim = requestAnimationFrame(rainDraw);
    }
    if (rain.canvas.parentNode !== host) {
        host.prepend(rain.canvas);
        if (!rain.cols.length || rain.w !== host.clientWidth) rainResize();
    }
}

AFTER_RENDER.push(syncRain);
