// Permission requests from web content, which Electron approves by
// default. The window only gets the microphone, which voice dictation
// records with getUserMedia, and clipboard writes, which every copy
// button makes with navigator.clipboard.writeText (#20); everything else
// (camera, notifications, geolocation, clipboard reads, …) stays denied
// (audit finding H2).

/** The fields of a permission request's details the decision reads. */
export interface PermissionDetails {
    /** For `media` requests: what the page asks for. */
    mediaTypes?: string[];
    isMainFrame?: boolean;
}

/**
 * Whether to grant `permission`, asked by the main window's own page (not
 * by a frame in it): audio-only `media` (the microphone) and
 * `clipboard-sanitized-write` (writing text to the clipboard).
 */
export function isPermissionAllowed(
    permission: string,
    details: PermissionDetails | undefined,
    fromMainWindow: boolean,
): boolean {
    if (!fromMainWindow || details?.isMainFrame === false) return false;
    if (permission === 'clipboard-sanitized-write') return true;
    if (permission !== 'media') return false;
    const types = details?.mediaTypes ?? [];
    return types.length > 0 && types.every((type) => type === 'audio');
}
