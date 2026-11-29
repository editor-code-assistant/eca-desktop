// Permission requests from web content, which Electron approves by
// default. The window only gets the microphone, which voice dictation
// records with getUserMedia; everything else (camera, notifications,
// geolocation, …) stays denied (audit finding H2).

/** The fields of a permission request's details the decision reads. */
export interface PermissionDetails {
    /** For `media` requests: what the page asks for. */
    mediaTypes?: string[];
    isMainFrame?: boolean;
}

/**
 * Whether to grant `permission`: only audio-only `media` (the microphone)
 * asked by the main window's own page, not by a frame in it.
 */
export function isPermissionAllowed(
    permission: string,
    details: PermissionDetails | undefined,
    fromMainWindow: boolean,
): boolean {
    if (permission !== 'media' || !fromMainWindow || details?.isMainFrame === false) return false;
    const types = details?.mediaTypes ?? [];
    return types.length > 0 && types.every((type) => type === 'audio');
}
