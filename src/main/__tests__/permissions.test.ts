import { describe, expect, it } from 'vitest';
import { isPermissionAllowed } from '../permissions';

describe('isPermissionAllowed', () => {
    const microphone = { mediaTypes: ['audio'], isMainFrame: true };

    it('grants the main window\'s page the microphone, for dictation', () => {
        expect(isPermissionAllowed('media', microphone, true)).toBe(true);
    });

    it('denies the camera, also with the microphone', () => {
        expect(isPermissionAllowed('media', { mediaTypes: ['video'], isMainFrame: true }, true)).toBe(false);
        expect(isPermissionAllowed('media', { mediaTypes: ['audio', 'video'], isMainFrame: true }, true)).toBe(false);
    });

    it('denies media that names no device', () => {
        expect(isPermissionAllowed('media', { mediaTypes: [], isMainFrame: true }, true)).toBe(false);
        expect(isPermissionAllowed('media', undefined, true)).toBe(false);
    });

    it('denies other windows and frames inside the page', () => {
        expect(isPermissionAllowed('media', microphone, false)).toBe(false);
        expect(isPermissionAllowed('media', { ...microphone, isMainFrame: false }, true)).toBe(false);
    });

    it('grants the main window\'s page clipboard writes, for the copy buttons (#20)', () => {
        expect(isPermissionAllowed('clipboard-sanitized-write', { isMainFrame: true }, true)).toBe(true);
        expect(isPermissionAllowed('clipboard-sanitized-write', undefined, true)).toBe(true);
    });

    it('denies clipboard writes to other windows and frames inside the page', () => {
        expect(isPermissionAllowed('clipboard-sanitized-write', { isMainFrame: true }, false)).toBe(false);
        expect(isPermissionAllowed('clipboard-sanitized-write', { isMainFrame: false }, true)).toBe(false);
    });

    it('denies everything else, as before dictation', () => {
        for (const permission of ['notifications', 'geolocation', 'clipboard-read', 'openExternal', 'fullscreen']) {
            expect(isPermissionAllowed(permission, microphone, true)).toBe(false);
        }
    });
});
