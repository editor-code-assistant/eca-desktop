// ============================================================
// JSON state files — safe reads and atomic writes
// ============================================================
//
// The desktop's own state (workspaces, chat metadata, chat cache,
// preferences) lives in small JSON files in the data folder. A file that
// can't be parsed is moved aside instead of being silently overwritten by
// the next save, and writes go through a temp file + rename so a crash
// mid-write never leaves a truncated file behind.

import * as fs from 'fs';
import * as path from 'path';

/**
 * Read and parse a JSON file. Returns undefined when it doesn't exist (or
 * can't be read). Invalid JSON is moved to `<file>.corrupt-<timestamp>`
 * (and logged) before returning undefined, so the caller can start fresh
 * without destroying what was there.
 */
export function readJsonFile(filePath: string, label: string): unknown {
    let raw: string;
    try {
        raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
        return undefined;
    }
    try {
        return JSON.parse(raw) as unknown;
    } catch (err) {
        const backup = `${filePath}.corrupt-${Date.now()}`;
        try {
            fs.renameSync(filePath, backup);
            console.error(`[${label}] ${path.basename(filePath)} is not valid JSON; moved it to ${backup}:`, err);
        } catch (moveErr) {
            console.error(`[${label}] ${path.basename(filePath)} is not valid JSON and could not be moved aside:`, moveErr);
        }
        return undefined;
    }
}

/**
 * Write `contents` to `filePath` through a temp file + rename. If the
 * rename fails (e.g. Windows refusing to replace a file another process
 * holds open), falls back to writing the file directly. Never leaves the
 * temp file behind; throws when nothing could be written.
 */
export function writeFileAtomic(filePath: string, contents: string): void {
    const tmp = `${filePath}.tmp-${process.pid}`;
    try {
        fs.writeFileSync(tmp, contents, 'utf-8');
        fs.renameSync(tmp, filePath);
    } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
        try {
            fs.writeFileSync(filePath, contents, 'utf-8');
        } catch {
            throw err;
        }
    }
}
