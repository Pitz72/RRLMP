import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// v1.15.41 — quitAndInstall dice al chiamante chi deve chiudere il programma.
// Su Windows l'installatore si lancia con install() (che NON programma app.quit):
// l'uscita la fa index.ts senza passare dallo spegnimento ordinato.
const updater = vi.hoisted(() => ({
    handlers: {} as Record<string, (arg?: unknown) => void>,
    install: null as null | ((isSilent?: boolean, isForceRunAfter?: boolean) => boolean),
    quitAndInstall: (() => {}) as () => void,
    autoRunAppAfterInstall: true,
    autoDownload: true,
    autoInstallOnAppQuit: true,
    on(event: string, cb: (arg?: unknown) => void) { this.handlers[event] = cb; return this; },
    checkForUpdates: async () => null,
    downloadUpdate: async () => [],
}));
vi.mock('electron', () => ({
    app: { isPackaged: true, getVersion: () => '1.15.40' },
    shell: { openExternal: async () => {} },
    BrowserWindow: class {},
}));
vi.mock('electron-updater', () => ({ autoUpdater: updater }));

const realPlatform = process.platform;
const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

async function load(platform: string) {
    setPlatform(platform);
    vi.resetModules();
    updater.handlers = {};
    const mod = await import('../updateManager');
    mod.initUpdateManager(() => null);
    return mod;
}
const announceUpdate = () => updater.handlers['update-available']?.({ version: '1.15.41', releaseNotes: '' });

beforeEach(() => {
    vi.useFakeTimers();   // il controllo all'avvio (3 s) non deve partire durante i test
    updater.install = vi.fn().mockReturnValue(true);
    updater.quitAndInstall = vi.fn();
    updater.autoRunAppAfterInstall = true;
    delete process.env.APPIMAGE;
});
afterEach(() => {
    vi.useRealTimers();
    setPlatform(realPlatform);
    delete process.env.APPIMAGE;
});

describe('quitAndInstall', () => {
    it('nessun aggiornamento disponibile: non lancia nulla, il programma resta aperto', async () => {
        const mod = await load('win32');
        expect(mod.quitAndInstall()).toBe('none');
        expect(updater.install).not.toHaveBeenCalled();
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('Windows: lancia l\'installatore con install() — non silenzioso, con riavvio — e NON chiede app.quit()', async () => {
        const mod = await load('win32');
        announceUpdate();
        expect(mod.quitAndInstall()).toBe('launched');
        expect(updater.install).toHaveBeenCalledWith(false, true);
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('Windows: installatore non partito → il programma resta aperto (prima si chiudeva lo stesso)', async () => {
        const mod = await load('win32');
        announceUpdate();
        updater.install = vi.fn().mockReturnValue(false);
        expect(mod.quitAndInstall()).toBe('none');
    });

    it('Linux AppImage: percorso di sempre, la libreria programma la chiusura', async () => {
        process.env.APPIMAGE = '/tmp/RLMP.AppImage';
        const mod = await load('linux');
        announceUpdate();
        expect(mod.quitAndInstall()).toBe('quitting');
        expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
        expect(updater.install).not.toHaveBeenCalled();
    });

    it('Windows con una versione della libreria senza install(): ripiega sul percorso di sempre', async () => {
        const mod = await load('win32');
        announceUpdate();
        updater.install = null;
        expect(mod.quitAndInstall()).toBe('quitting');
        expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    });
});
