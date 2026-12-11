import { isAllowedExternalUrl } from './externalLinks';
import { app, shell, BrowserWindow, protocol, nativeImage, ipcMain, dialog, globalShortcut, session, Menu } from 'electron';
import { join, normalize, isAbsolute, extname } from 'path';
import * as fs from 'fs';
import { AudioProcessor } from './AudioProcessor';
import { logger } from './logger';
import { startRemoteControlServer, stopRemoteControlServer, getRemoteControlStatus, updateRemoteState, changeRemotePin, generatePin, isValidPin, RemoteCommandName, RemoteControlStatus } from './RemoteControlServer';
import { buildQrMatrix } from './qrMatrix';
import { readMainSettings, updateMainSettings } from './mainSettings';
import { initUpdateManager, checkForUpdates, downloadUpdate, quitAndInstall } from './updateManager';
import { exitForUpdate } from './updateExit';
import { setMainLanguage, tMain } from './i18nMain';
import { mediaUrlToFilePath } from './mediaPath';
import { detectExistingUserData, consumeWhatsNew } from './whatsNew';
import { planArchiveNames } from './archivePlan';
import { readFileSignature } from './fileSignature';

// v1.15.34 — schermata «Novità» (whatsNew.ts). Le tracce di un utente esistente
// vanno lette ADESSO, prima che la finestra crei il proprio localStorage: dopo,
// anche una prima installazione sembrerebbe un aggiornamento.
const hadUserDataAtLaunch = detectExistingUserData(app.getPath('userData'));

// GR-03 Fix: timeout wrapper per IPC handler asincroni che invocano FFmpeg.
// Evita hang permanenti dell'app se FFmpeg si blocca o il file è illeggibile.
const withIpcTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
    Promise.race([
        promise,
        new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`IPC_TIMEOUT: ${label} (${ms}ms)`)), ms)
        )
    ]);

// GR-04 Fix: whitelist estensioni audio per il protocollo media://.
// Blocca path traversal e accesso a file non audio.
const ALLOWED_MEDIA_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus', '.wma', '.webm', '.mp4']);

// LI-02: semaforo di concorrenza per gli IPC handler FFmpeg-heavy.
// Limita le chiamate parallele per tipo per evitare flood dal renderer.
//
// v1.7.1 — FIX bug regia (2026-07-01): era un limitatore "a scarto" (se il
// semaforo era pieno, la richiesta in eccesso veniva RIGETTATA subito con
// IPC_RATE_LIMITED, mai eseguita). Con batch che lanciano molte richieste in
// parallelo (es. import M3U di decine di brani, o il batch auto-silenzio al
// caricamento progetto) solo le prime `max` passavano davvero; il resto veniva
// scartato e i chiamanti (vedi detectSilence in MainGrid/GlobalControls)
// trattavano l'errore come "successo, nessun silenzio" — marcando le clip come
// "controllate" senza che l'analisi fosse mai realmente avvenuta. Ora è una
// vera coda FIFO: le richieste in eccesso ASPETTANO il proprio turno invece di
// essere scartate. Il timeout (withIpcTimeout) parte solo quando `fn()` viene
// davvero invocata, quindi l'attesa in coda non consuma budget di timeout.
const _ipcInflight = new Map<string, number>();
const _ipcQueues = new Map<string, Array<() => void>>();
function withConcurrencyLimit<T>(key: string, max: number, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const run = () => {
            _ipcInflight.set(key, (_ipcInflight.get(key) ?? 0) + 1);
            fn().then(resolve, reject).finally(() => {
                _ipcInflight.set(key, Math.max(0, (_ipcInflight.get(key) ?? 1) - 1));
                const queue = _ipcQueues.get(key);
                const next = queue?.shift();
                if (next) next();
            });
        };
        const current = _ipcInflight.get(key) ?? 0;
        if (current >= max) {
            const queue = _ipcQueues.get(key) ?? [];
            queue.push(run);
            _ipcQueues.set(key, queue);
            return;
        }
        run();
    });
}

// SEC (audit 2026-05-29): valida che un path appartenga al nostro recorder temporaneo
// (dentro la temp dir di sistema + pattern rrlmp_temp_*.webm). Riusato da convert-recording
// prima della unlink, con la stessa logica di delete-temp-recording (REC-01).
function isTempRecordingPath(filePath: unknown): boolean {
    if (typeof filePath !== 'string' || !filePath) return false;
    try {
        const tempDir = fs.realpathSync(app.getPath('temp'));
        let resolved: string;
        try { resolved = fs.realpathSync(filePath); } catch { resolved = require('path').resolve(filePath); }
        const relative = require('path').relative(tempDir, resolved);
        const insideTemp = !!relative && !relative.startsWith('..') && !require('path').isAbsolute(relative);
        const baseName = require('path').basename(resolved);
        return insideTemp && /^rrlmp_temp_\d+\.webm$/.test(baseName);
    } catch {
        return false;
    }
}

// SEC (audit 2026-05-29): consenti l'apertura esterna solo a URL http/https.
// shell.openExternal apre qualsiasi schema (file://, javascript:, handler custom):
// un downloadUrl proveniente dal feed di aggiornamento remoto va validato.
function isSafeExternalUrl(url: unknown): boolean {
    if (typeof url !== 'string' || !url) return false;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

// SEC (audit 2026-05-29): estensioni consentite come output di una conversione registrazione.
const ALLOWED_RECORDING_OUTPUT_EXT = new Set(['.wav', '.mp3', '.flac', '.ogg', '.webm', '.m4a', '.aac']);

// CRITICAL: Disable GPU Acceleration to prevent 0xC0000005 Access Violation crashes on some Windows systems
// especially when using multiple Canvas elements (Waveform Editor).
app.disableHardwareAcceleration();

// M7 Fix: rimosso bypassCSP — il protocollo media:// ha secure:true
// che gli assegna il livello di attendibilità di una pagina HTTPS.
// GR6 Fix: CSP viene applicato via onHeadersReceived (vedi createWindow).
protocol.registerSchemesAsPrivileged([
    { scheme: 'media', privileges: { secure: true, supportFetchAPI: true, stream: true } }
]);

// v1.2.3 — Supporto apertura file .lmp da file association OS
// mainWindow a livello modulo per consentire l'accesso dall'handler open-file (macOS)
let mainWindowRef: BrowserWindow | null = null;
// pendingOpenFilePath: il file può arrivare PRIMA che la finestra sia pronta (macOS)
let pendingOpenFilePath: string | null = null;
// 2026-07-04: quitAndInstall() dell'auto-updater lancia già l'installer PRIMA di
// chiamare app.quit() (vedi electron-updater/BaseUpdater.install) — se il nostro
// handshake 'close' (isDirty → dialog Salva/Non salvare/Annulla) intercetta quella
// chiusura, l'utente vede l'installer aprirsi mentre RLMP resta aperto con un
// prompt di salvataggio, dopo aver già scelto esplicitamente "Riavvia e installa".
// Questo flag salta l'handshake in quel solo caso: la scelta di riavviare è già
// una conferma esplicita, non serve un secondo prompt.
let quittingForUpdate = false;
// v1.15.41: uscita per aggiornamento gestita da updateExit.ts (Windows). Mentre è
// in corso, 'window-all-closed' NON deve chiamare app.quit(): lo spegnimento
// ordinato è proprio ciò che l'11/12/2026 si è bloccato lasciando il programma in
// memoria senza finestra. L'uscita arriva dal timer di exitForUpdate.
let exitingForUpdate = false;

// macOS: app.on('open-file') deve essere registrato PRIMA di app.whenReady()
// altrimenti l'evento viene perso se il file è aperto mentre l'app non è ancora avviata
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (!filePath.endsWith('.lmp')) return;
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        mainWindowRef.webContents.send('open-file', filePath);
    } else {
        pendingOpenFilePath = filePath;
    }
});

function createWindow(initialFilePath?: string): void {
    // Create the browser window.
    const iconPath = join(__dirname, '../../build/icon.png');
    const appIcon = nativeImage.createFromPath(iconPath);

    const mainWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        show: false,
        autoHideMenuBar: true,
        icon: appIcon,
        webPreferences: {
            preload: join(__dirname, '../preload/index.js'),
            sandbox: false,
            contextIsolation: true,
            nodeIntegration: false,
            // G1 Fix: webSecurity ora ATTIVO.
            // Reso possibile dalla migrazione file:/// -> media:// in pathUtils.ts (G6).
            webSecurity: true
        }
    });

    mainWindow.maximize(); // Start Maximized

    mainWindowRef = mainWindow;

    mainWindow.on('ready-to-show', () => {
        mainWindow.show();
        // v1.2.3 — Apertura diretta file .lmp da doppio click / file association OS
        // Windows: path da process.argv; macOS: path da pendingOpenFilePath (open-file event)
        const fileToOpen = initialFilePath ?? pendingOpenFilePath;
        if (fileToOpen && fs.existsSync(fileToOpen)) {
            mainWindow.webContents.send('open-file', fileToOpen);
        }
        pendingOpenFilePath = null;
    });

    mainWindow.on('closed', () => {
        mainWindowRef = null;
        // v1.2.17 (NEW-GR-01): termina conversioni FFmpeg in corso quando la finestra muore
        const killed = AudioProcessor.cancelAllConversions();
        if (killed > 0) logger.warn(`[Main] Terminate ${killed} conversioni FFmpeg attive su window close`);
    });

    // CLOSING HANDSHAKE
    mainWindow.on('close', (e) => {
        if (quittingForUpdate) return; // v1.15.8: lascia chiudere senza handshake, l'installer è già partito
        if (mainWindow.webContents.isDestroyed()) return;
        e.preventDefault(); // ALWAYS prevent default first
        mainWindow.webContents.send('check-close-intent'); // Ask Renderer
    });

    mainWindow.webContents.setWindowOpenHandler((details) => {
        // SEC (audit 2026-05-29): apri solo URL http/https — mai file://, javascript:, ecc.
        if (isSafeExternalUrl(details.url)) {
            shell.openExternal(details.url);
        } else {
            logger.warn(`[Main] window-open bloccato (schema non sicuro): ${details.url}`);
        }
        return { action: 'deny' };
    });

    // GR6 Fix: Content Security Policy header.
    // BUGFIX v0.10.3: In produzione (file://), la CSP iniettata tramite onHeadersReceived
    // può bloccare il bundle JS se troppo restrittiva. Aggiungiamo compatibilità specifica.
    // v1.2.21 (NEW-GR-06): in produzione rimuoviamo 'unsafe-eval' dal script-src.
    // 'unsafe-eval' è necessario solo per il fast refresh di Vite in dev. Il bundle
    // prodotto da Vite per la produzione non usa eval() — tenerlo abilitato in prod
    // amplifica la superficie XSS per nulla. 'unsafe-inline' resta necessario per
    // gli style inline generati da React (style={{...}}) e da alcune librerie.
    const isDev = process.env.NODE_ENV === 'development';
    const scriptSrc = isDev
        ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
        : "script-src 'self' 'unsafe-inline'; ";
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
        const cspHeader = [
            "default-src 'self' 'unsafe-inline' data: blob:; " +
            scriptSrc +
            "style-src 'self' 'unsafe-inline'; " +
            "media-src 'self' media: blob:; " +
            "font-src 'self' data:; " +
            "img-src 'self' data: blob:; " +
            "worker-src 'self' blob:; " +
            // v1.15.27 (L5): `ws:` era senza host, quindi autorizzava WebSocket verso
            // QUALUNQUE destinazione. Il renderer non ne apre nessuno (il server del
            // controllo remoto vive nel main); serve solo al canale di aggiornamento a
            // caldo di Vite, in sviluppo. In produzione la voce sparisce.
            (isDev ? "connect-src 'self' media: blob: ws://localhost:* ws://127.0.0.1:* " : "connect-src 'self' media: blob: ") +
            "https://www.runtimeradio.it https://runtimeradio.it https://www.runtimeradio.com https://runtimeradio.com;"
        ];

        callback({
            responseHeaders: {
                ...details.responseHeaders,
                'Content-Security-Policy': cspHeader
            }
        });
    });

    // v1.15.35 (L9): difesa in profondità — la finestra della regia non deve mai
    // lasciare la propria pagina. Un file trascinato fuori da una zona di drop, o un
    // link finito per errore in un testo, farebbe navigare via l'interfaccia: audio
    // fermo, stato perso. I drop sono già bloccati nel renderer; qui si chiude la via
    // anche lato main. Solo in produzione: in sviluppo Vite ricarica da sé la pagina.
    if (!isDev) {
        mainWindow.webContents.on('will-navigate', (event, url) => {
            if (url !== mainWindow.webContents.getURL()) {
                event.preventDefault();
                logger.warn(`[Main] Navigazione bloccata: ${url}`);
            }
        });
    }

    // DIAGNOSTICS: Catch Renderer Hangs/Crashes (White Screen)
    mainWindow.on('unresponsive', () => {
        logger.warn('!!! RENDERER PROCESS IS HANGING (White Screen detected) !!!');
    });

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        logger.error(`!!! RENDERER PROCESS GONE: ${details.reason} (Exit Code: ${details.exitCode}) !!!`);
    });

    if (process.env.NODE_ENV === 'development') {
        mainWindow.loadURL('http://localhost:5173');
    } else {
        mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
    }
}

// --- IPC HANDLERS (Top Level to avoid multiple registrations) ---

// Audio Processing (Main-Side-Heavy Architecture)
ipcMain.handle('get-audio-metadata', async (_event, filePath: string) => {
    return withConcurrencyLimit('get-audio-metadata', 5, () =>
        withIpcTimeout(AudioProcessor.extractMetadata(filePath), 10_000, 'get-audio-metadata')
    ).catch((err: Error) => ({ success: false, error: err.message }));
});

// v1.4.3 — Misura loudness EBU R128 per omologazione volume clip (read-only)
ipcMain.handle('measure-loudness', async (_event, filePath: string) => {
    return withConcurrencyLimit('measure-loudness', 2, () =>
        withIpcTimeout(AudioProcessor.measureLoudness(filePath), 65_000, 'measure-loudness')
    ).catch((err: Error) => ({ success: false, error: err.message }));
});

ipcMain.handle('get-waveform-data', async (_event, filePath: string) => {
    return withConcurrencyLimit('get-waveform-data', 2, () =>
        withIpcTimeout(AudioProcessor.generateWaveformData(filePath), 30_000, 'get-waveform-data')
    ).catch((err: Error) => ({ success: false, error: err.message }));
});

ipcMain.handle('detect-silence', async (_event, filePath: string, thresholdDb?: number, options?: { withLegacy?: boolean }) => {
    // v1.15.38: valida l'oggetto opzioni (arriva dal renderer) e alza il timeout:
    // con withLegacy si sommano decodifica (≤28 s) e vecchio rilevatore (≤10+28 s).
    const opts = { withLegacy: options?.withLegacy === true };
    const threshold = typeof thresholdDb === 'number' && Number.isFinite(thresholdDb) ? thresholdDb : undefined;
    return withConcurrencyLimit('detect-silence', 3, () =>
        withIpcTimeout(AudioProcessor.detectSilence(filePath, threshold, opts), 90_000, 'detect-silence')
    ).catch((err: Error) => ({ success: false, error: err.message }));
});

// Controllo Remoto (2026-07-01, Step 1/N) — avvio/stop server LAN a mano dalle
// Impostazioni. Nessun timeout/rate-limit: sono azioni istantanee locali, non FFmpeg.
function forwardRemoteCommandToRenderer(name: RemoteCommandName, clipId?: string): void {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        mainWindowRef.webContents.send('remote-command', { name, clipId });
    }
}
// v1.15.25 (M8): `listen` può fallire DOPO che l'handler ha già risposto "running"
// (tipico: porta 8787 occupata). Il server si ripulisce da solo; qui avvisiamo il
// renderer, che altrimenti mostrerebbe il controllo remoto acceso senza esserlo.
function notifyRemoteControlFailure(message: string): void {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        mainWindowRef.webContents.send('remote-control:failed', { message });
    }
}
// v1.15.37: numero di dispositivi collegati, per le Impostazioni (conferma visiva
// che il telefono è davvero agganciato alla regia).
function notifyRemoteClients(count: number): void {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        mainWindowRef.webContents.send('remote-control:clients', { count });
    }
}

// v1.15.37: il PIN resta lo stesso fra un avvio e l'altro (main-settings.json),
// così il telefono che lo ha memorizzato si ricollega da solo a ogni trasmissione.
// Si cambia solo a mano («Nuovo PIN» nelle Impostazioni).
function getPersistentRemotePin(): string {
    const userData = app.getPath('userData');
    const saved = readMainSettings(userData).remotePin;
    if (isValidPin(saved)) return saved;
    const pin = generatePin();
    try { updateMainSettings(userData, { remotePin: pin }); }
    catch (err) { logger.warn(`[Main] PIN del controllo remoto non salvato: ${(err as Error).message}`); }
    return pin;
}

function remoteStatusWithPrefs(status: RemoteControlStatus): RemoteControlStatus & { autoStart: boolean } {
    return { ...status, autoStart: readMainSettings(app.getPath('userData')).remoteAutoStart === true };
}

function startRemoteControl(): RemoteControlStatus {
    return startRemoteControlServer({
        onCommand: forwardRemoteCommandToRenderer,
        onFailure: notifyRemoteControlFailure,
        onClientsChanged: notifyRemoteClients
    }, getPersistentRemotePin());
}

ipcMain.handle('remote-control:start', () => remoteStatusWithPrefs(startRemoteControl()));
ipcMain.handle('remote-control:stop', () => { stopRemoteControlServer(); return remoteStatusWithPrefs(getRemoteControlStatus()); });
ipcMain.handle('remote-control:status', () => remoteStatusWithPrefs(getRemoteControlStatus()));
ipcMain.handle('remote-control:new-pin', () => {
    const pin = generatePin();
    try { updateMainSettings(app.getPath('userData'), { remotePin: pin }); }
    catch (err) { logger.warn(`[Main] Nuovo PIN non salvato: ${(err as Error).message}`); }
    return remoteStatusWithPrefs(changeRemotePin(pin));
});
ipcMain.handle('remote-control:set-autostart', (_event, enabled: unknown) => {
    try { updateMainSettings(app.getPath('userData'), { remoteAutoStart: enabled === true }); }
    catch (err) { logger.warn(`[Main] Preferenza avvio automatico non salvata: ${(err as Error).message}`); }
    return remoteStatusWithPrefs(getRemoteControlStatus());
});
// v1.15.37: QR code del link (con il PIN nel frammento #, che il browser non
// invia mai in rete) — il telefono lo inquadra e si collega senza digitare nulla.
// Il main restituisce solo la matrice di moduli; il disegno è del renderer.
ipcMain.handle('remote-control:qr', (_event, text: unknown) => {
    if (typeof text !== 'string' || text.length > 200 || !/^http:\/\/[\w.:-]+\/(#pin=\d{6})?$/.test(text)) return null;
    try { return buildQrMatrix(text); } catch { return null; }
});
// Step 4/N — verso opposto: il renderer pubblica lo stato (colonna Music + pad FX)
// (fire-and-forget, nessuna risposta attesa) così il server può servirlo al tablet.
ipcMain.on('remote-control:publish-state', (_event, payload: unknown) => updateRemoteState(payload));

// 2026-07-01 — Stima BPM (rilevamento + persistenza, nessun uso ancora nel motore
// audio). Timeout 25s: copre i 20s interni di AudioProcessor.detectBpm + grace.
ipcMain.handle('detect-bpm', async (_event, filePath: string) => {
    return withConcurrencyLimit('detect-bpm', 2, () =>
        withIpcTimeout(AudioProcessor.detectBpm(filePath), 25_000, 'detect-bpm')
    ).catch((err: Error) => ({ success: false, error: err.message }));
});

ipcMain.handle('detect-smart-cues', async (_event, filePath: string) => {
    // v1.2.18 (NEW-GR-03): timeout IPC = 50s.
    // Coperti i sub-timeout interni FFmpeg: _estimateMeanLevel (10s) + silencedetect (30s) = 40s,
    // + 10s di grace per garantire che il kill interno fissi sempre lo stato prima che
    // withIpcTimeout rigetti — altrimenti withConcurrencyLimit decrementerebbe il semaforo
    // con processi FFmpeg ancora vivi, saturando i tentativi successivi (IPC_RATE_LIMITED a catena).
    return withConcurrencyLimit('detect-smart-cues', 2, () =>
        withIpcTimeout(AudioProcessor.detectSmartCues(filePath), 50_000, 'detect-smart-cues')
    ).catch((err: Error) => ({ success: false, error: err.message }));
});

// v1.15.40 — firma (dimensione e data di modifica) dei file audio di un progetto.
// Il renderer la confronta con quella salvata insieme alla durata misurata: se il
// file è cambiato, la durata va rimisurata (vedi fileSignature.ts). I file non
// leggibili sono semplicemente assenti dalla risposta.
ipcMain.handle('stat-files', async (_event, paths: unknown) => {
    const list = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string' && p !== '') : [];
    const stats: Array<{ path: string; size: number; mtimeMs: number }> = [];
    await Promise.all(list.map(async (p) => {
        const sig = await readFileSignature(p);
        if (sig) stats.push({ path: p, size: sig.size, mtimeMs: sig.mtimeMs });
    }));
    return { stats };
});

ipcMain.handle('check-files-exist', async (_event, paths: unknown) => {
    // v1.15.35 (L7): input dal renderer — solo stringhe, mai un'eccezione sull'IPC.
    const list = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [];
    const missing = list.filter(p => !fs.existsSync(p));
    return { missing };
});

// v1.10.8 — Libreria FX di default (suoni CC0/Public Domain curati in
// resources/default-sfx, con manifest.json di provenienza file-per-file).
// Copia i suoni bundlati in userData/default-sfx (solo i mancanti o di
// dimensione diversa — idempotente) e restituisce titolo+path assoluto: il
// renderer li aggiunge a col-sfx. Le copie in userData sono scrivibili e
// indipendenti dalla cartella di installazione (che su Program Files è
// read-only e sparisce a disinstallazione/update).
ipcMain.handle('restore-default-sfx', async () => {
    try {
        const sourceDir = app.isPackaged
            ? join(process.resourcesPath, 'default-sfx')
            : join(app.getAppPath(), 'resources', 'default-sfx');
        const manifestPath = join(sourceDir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) {
            return { success: false, error: tMain('err.sfxManifestMissing') };
        }
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Array<{ file: string; title?: string }>;
        if (!Array.isArray(manifest)) return { success: false, error: tMain('err.sfxManifestInvalid') };
        const destDir = join(app.getPath('userData'), 'default-sfx');
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const sounds: Array<{ title: string; path: string }> = [];
        for (const entry of manifest) {
            // Solo nomi file semplici dal manifest bundlato (niente separatori/..)
            if (typeof entry?.file !== 'string' || /[\\/]|\.\./.test(entry.file)) continue;
            if (!ALLOWED_MEDIA_EXTENSIONS.has(extname(entry.file).toLowerCase())) continue;
            const src = join(sourceDir, entry.file);
            if (!fs.existsSync(src)) continue;
            const dest = join(destDir, entry.file);
            if (!fs.existsSync(dest) || fs.statSync(dest).size !== fs.statSync(src).size) {
                fs.copyFileSync(src, dest);
            }
            sounds.push({ title: entry.title || entry.file, path: dest });
        }
        return { success: true, sounds };
    } catch (err) {
        logger.error(`restore-default-sfx: ${(err as Error).message}`);
        return { success: false, error: (err as Error).message };
    }
});

// i18n (2026-07-03) — il renderer notifica la lingua corrente (all'avvio e a
// ogni cambio da Impostazioni): dialoghi nativi ed errori IPC seguono la lingua.
ipcMain.on('i18n:set-language', (_event, lang: unknown) => {
    setMainLanguage(lang);
});

// Force Close (Called by Renderer when safe)
ipcMain.on('force-close', () => {
    const wins = BrowserWindow.getAllWindows();
    wins.forEach(w => w.destroy());
});

// Show Close Dialog (Called by Renderer if Dirty) — legacy, localizzato via i18nMain
ipcMain.handle('show-close-dialog', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return 2;
    const result = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: [tMain('close.save'), tMain('close.discard'), tMain('close.cancel')],
        title: tMain('close.title'),
        message: tMain('close.message'),
        defaultId: 0,
        cancelId: 2
    });
    return result.response;
});

// M1 Fix: variante i18n — il renderer passa le stringhe localizzate.
ipcMain.handle('show-close-dialog-i18n', async (event, labels: {
    btnSave: string;
    btnDiscard: string;
    btnCancel: string;
    title: string;
    message: string;
}) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return 2;
    const result = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: [labels.btnSave, labels.btnDiscard, labels.btnCancel],
        title: labels.title,
        message: labels.message,
        defaultId: 0,
        cancelId: 2
    });
    return result.response;
});

// PERSIST-02 (v1.3.3): write atomico — scrive su file .tmp adiacente e poi rename().
// Su filesystem POSIX e NTFS la rename è atomica: o vede il vecchio file integro o il
// nuovo file completo, mai un file troncato. Senza questo, un crash app / power loss
// nel mezzo di writeFileSync corromperebbe il .lmp dell'utente.
const writeFileAtomicSync = (targetPath: string, content: string): void => {
    const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, content, 'utf-8');
    try {
        fs.renameSync(tmpPath, targetPath);
    } catch (e) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw e;
    }
};

ipcMain.handle('dialog:save-project', async (event, content: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false };
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: tMain('dlg.saveProject'),
        defaultPath: 'project.lmp',
        filters: [{ name: tMain('dlg.projectFilter'), extensions: ['lmp'] }]
    });

    if (canceled || !filePath) return { success: false };

    try {
        writeFileAtomicSync(filePath, content);
        return { success: true, filePath };
    } catch (error) {
        logger.error('Save failed:', error);
        return { success: false, error: String(error) };
    }
});

// New: Direct Save (Overwrite)
ipcMain.handle('save-project-direct', async (_event: Electron.IpcMainInvokeEvent, content: string, filePath: string) => {
    try {
        // SEC (audit 2026-05-29): filePath arriva dal renderer. Era l'unica scrittura su disco
        // senza validazione (a differenza di delete-temp-recording). Accetta solo path .lmp assoluti.
        if (typeof filePath !== 'string' || !isAbsolute(filePath) || extname(filePath).toLowerCase() !== '.lmp') {
            logger.warn(`[Main] save-project-direct rifiutato (path non valido): ${String(filePath)}`);
            return { success: false, error: tMain('err.lmpPathInvalid') };
        }
        writeFileAtomicSync(filePath, content);
        return { success: true, filePath };
    } catch (error) {
        return { success: false, error: String(error) };
    }
});

// v1.15.35 (L6): diagnostica delle clip mancanti all'apertura di un .lmp, in un punto
// solo. Le due vie di caricamento (dialog e doppio clic) avevano ciascuna la propria
// copia, con due regole diverse sui path vuoti, e nessuna controllava la struttura:
// una colonna senza `clips` faceva fallire `forEach` e il progetto veniva respinto
// come "corrotto" con un TypeError, invece di arrivare al validatore del renderer
// (validateLmpProjectData) che spiega con precisione che cosa non va.
// NB: il renderer ricalcola comunque `isMissing` con il controllo di integrità.
function markMissingClips(parsed: any): void {
    const columns = parsed?.project?.columns;
    if (!Array.isArray(columns)) return;
    for (const col of columns) {
        if (!col || !Array.isArray(col.clips)) continue;
        for (const clip of col.clips) {
            if (!clip || typeof clip !== 'object') continue;
            clip.isMissing = typeof clip.path === 'string' && clip.path !== '' && !fs.existsSync(clip.path);
        }
    }
}

ipcMain.handle('dialog:load-project', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false };
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        title: tMain('dlg.loadProject'),
        filters: [{ name: tMain('dlg.projectFilter'), extensions: ['lmp'] }],
        properties: ['openFile']
    });

    if (canceled || filePaths.length === 0) return { success: false };

    try {
        const content = fs.readFileSync(filePaths[0], 'utf-8');
        try {
            const parsed = JSON.parse(content) as any;
            markMissingClips(parsed);
            return { success: true, data: JSON.stringify(parsed), filePath: filePaths[0] };
        } catch (e) {
            // PERSIST-04 (v1.3.3): se il parse JSON fallisce non spacciare il raw come "success".
            // Prima: success:true + data:rawString → il renderer rifaceva JSON.parse, otteneva
            // un errore opaco a livello UI. Ora torniamo errore esplicito così il toast di
            // load può mostrare un messaggio comprensibile ("file .lmp non valido o corrotto").
            logger.error('Load failed: invalid JSON', e);
            return { success: false, error: tMain('err.lmpCorrupt', { msg: e instanceof Error ? e.message : String(e) }) };
        }
    } catch (error) {
        logger.error('Load failed:', error);
        return { success: false, error: String(error) };
    }
});

ipcMain.handle('import-m3u', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false };
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        title: tMain('dlg.importM3u'),
        filters: [{ name: tMain('dlg.m3uFilter'), extensions: ['m3u', 'm3u8'] }],
        properties: ['openFile']
    });
    if (canceled || filePaths.length === 0) return { success: false };
    try {
        const m3uPath = filePaths[0];
        const m3uDir = require('path').dirname(m3uPath);
        const content = fs.readFileSync(m3uPath, 'utf-8');
        const lines = content.split(/\r?\n/).map((l: string) => l.trim()).filter((l: string) => l && !l.startsWith('#'));
        const AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus', '.wma'];
        // v1.2.27 (NEW-LI-02): normalize del path risolto per appiattire `..` e separatori
        // duplicati, coerentemente con il filtro whitelist del protocollo media://.
        const _path = require('path');
        const paths: string[] = lines
            .map((line: string) => _path.normalize(_path.isAbsolute(line) ? line : _path.resolve(m3uDir, line)))
            .filter((p: string) => {
                const ext = _path.extname(p).toLowerCase();
                return AUDIO_EXTS.includes(ext) && fs.existsSync(p);
            });
        return { success: true, paths };
    } catch (e) {
        return { success: false, error: String(e) };
    }
});

ipcMain.handle('export-project', async (event, projectJsonString: string, lmpPath?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false };

    // v1.4.14 (#4a): l'export è LEGATO al file di salvataggio aperto. La cartella
    // `audio/` vive accanto al .lmp; non si chiede una cartella né si scrive un
    // project.lmp separato — si sincronizza soltanto (copia mancanti + prune orfani).
    // Fallback storico (nessun lmpPath): selettore cartella + project.lmp, come prima.
    let exportDir: string;
    let writeLmpCopy: boolean;
    if (typeof lmpPath === 'string' && lmpPath) {
        if (!isAbsolute(lmpPath) || extname(lmpPath).toLowerCase() !== '.lmp') {
            return { success: false, error: tMain('err.invalidProjectPath') };
        }
        exportDir = require('path').dirname(lmpPath);
        writeLmpCopy = false;
    } else {
        const { canceled, filePaths } = await dialog.showOpenDialog(win, {
            title: tMain('dlg.selectExportDir'),
            properties: ['openDirectory', 'createDirectory']
        });
        if (canceled || filePaths.length === 0) return { success: false };
        exportDir = filePaths[0];
        writeLmpCopy = true;
    }
    const audioDir = join(exportDir, 'audio');
    // v1.15.17 (G2): marcatore di proprietà della cartella archivio.
    // Il pruning qui sotto cancella i file non più referenziati dal progetto: è il
    // comportamento voluto SE la cartella `audio/` l'ha creata l'export. Ma la
    // cartella vive accanto al .lmp scelto dall'operatore, che può benissimo avere
    // già una propria sottocartella `audio/` con materiale suo — e in quel caso il
    // primo export la svuotava, senza conferma e senza passare dal cestino.
    // Da qui in poi si cancella solo dentro una cartella che porta il nostro
    // marcatore (o che abbiamo appena creato noi).
    const ARCHIVE_MARKER = '.rrlmp-archive';
    const markerPath = join(audioDir, ARCHIVE_MARKER);

    try {
        const audioDirExisted = fs.existsSync(audioDir);
        if (!audioDirExisted) {
            fs.mkdirSync(audioDir, { recursive: true });
        }
        // Pruning consentito se la cartella l'abbiamo creata ora, oppure se un
        // export precedente ci ha già lasciato il marcatore. Una cartella
        // preesistente e non marcata (materiale dell'utente, o archivio creato da
        // versioni ≤1.15.16) viene marcata a fine export ma NON ripulita in questo
        // giro: dal prossimo export il pruning riprende a funzionare come prima.
        const pruningAllowed = !audioDirExisted || fs.existsSync(markerPath);

        const projectData = JSON.parse(projectJsonString);
        // SYNC (audit 2026-05-29): guard sulla struttura — un .lmp leggermente corrotto
        // non deve produrre un TypeError opaco.
        if (!projectData?.project || !Array.isArray(projectData.project.columns)) {
            return { success: false, error: tMain('err.invalidProjectStructure') };
        }
        const { columns } = projectData.project;
        // v1.15.17 (G2): `kept` = file estranei trovati nella cartella archivio e NON
        // rimossi perché la cartella non è (ancora) riconosciuta come nostra.
        let successParams = { copied: 0, skipped: 0, pruned: 0, kept: 0 };
        // v1.15.9: mappa id-clip → path relativo archiviato. Il renderer la usa per
        // ripuntare le clip alle copie in `audio/` (path assoluto) dopo l'export, così
        // cancellare gli originali diventa sicuro (l'archivio è il riferimento).
        const remap: { id: string; path: string }[] = [];
        // v1.15.35 (L6): una colonna senza `clips` non deve far fallire l'export.
        const clips: any[] = columns.flatMap((col: any) => (Array.isArray(col?.clips) ? col.clips : []));
        // v1.15.35 (G3): i nomi in `audio/` si decidono PRIMA di copiare, sapendo quali
        // file sono già nell'archivio (vedi archivePlan.ts). Prima si assegnavano in
        // ordine di scaletta e una clip nuova con lo stesso nome di una archiviata
        // poteva sovrascriverne la copia — l'unica rimasta, se l'originale era stato
        // cancellato come l'export consente.
        const plan = planArchiveNames(
            clips.map((clip) => (typeof clip?.path === 'string' && clip.path && fs.existsSync(clip.path)) ? clip.path : null),
            audioDir,
            process.platform
        );
        // SYNC: nomi-destinazione effettivamente usati da QUESTO export, per il pruning
        // degli orfani più sotto.
        const usedDestNames = new Set<string>(
            plan.filter((e): e is NonNullable<typeof e> => e !== null).map((e) => e.destName.toLowerCase())
        );
        const totalFiles = clips.length;

        for (let i = 0; i < clips.length; i++) {
            const clip = clips[i];
            const originalPath = clip?.path;

            if (originalPath) {
                const currentFileName = join(originalPath).split(process.platform === 'win32' ? '\\' : '/').pop() || 'Unknown';
                if (!win.isDestroyed()) {
                    win.webContents.send('export-progress', {
                        current: i + 1,
                        total: totalFiles,
                        filename: currentFileName
                    });
                }
            }

            await new Promise(resolve => setTimeout(resolve, 5));

            // GR-07 Fix: dopo ogni yield controlla che la finestra esista ancora.
            // Se l'utente chiude l'app durante l'export il loop si interrompe senza
            // lasciare stream di copia o promise zombie nel main process.
            if (win.isDestroyed()) {
                return { success: false, error: 'Export cancelled: window closed' };
            }

            const entry = plan[i];
            if (!entry) {
                successParams.skipped++;
                continue;
            }
            if (entry.inPlace) {
                // Il file È già la copia nell'archivio: niente da fare.
                successParams.skipped++;
            } else {
                const destPath = join(audioDir, entry.destName);
                // v1.4.14 (#4c): copia solo i file mancanti o cambiati (confronto
                // dimensione). I file già presenti e identici si saltano: su archivi
                // grandi evita di ricopiare l'intero banco regia a ogni export.
                let needsCopy = true;
                try {
                    const dst = fs.statSync(destPath);
                    if (dst.isFile() && dst.size === fs.statSync(originalPath).size) needsCopy = false;
                } catch { needsCopy = true; }
                if (needsCopy) {
                    fs.copyFileSync(originalPath, destPath);
                    successParams.copied++;
                } else {
                    successParams.skipped++;
                }
            }
            clip.path = `audio/${entry.destName}`;
            if (clip.id) remap.push({ id: clip.id, path: clip.path });
        }

        // SYNC (audit 2026-05-29): pruning — la cartella audio deve rispecchiare lo stato reale
        // del progetto. Rimuove i file non più referenziati (clip eliminate, rinominate o sostituite)
        // invece di lasciarli accumulare.
        // v1.15.17 (G2): si esegue SOLO dentro una cartella archivio riconosciuta come
        // nostra (marcatore .rrlmp-archive o cartella appena creata). Altrimenti i file
        // estranei vengono contati e riportati al renderer, ma lasciati intatti.
        try {
            for (const f of fs.readdirSync(audioDir)) {
                if (f === ARCHIVE_MARKER) continue; // il marcatore non è un orfano
                if (!usedDestNames.has(f.toLowerCase())) {
                    const full = join(audioDir, f);
                    try {
                        if (!fs.statSync(full).isFile()) continue;
                        if (!pruningAllowed) {
                            successParams.kept++;
                            continue;
                        }
                        fs.unlinkSync(full);
                        successParams.pruned++;
                    } catch (e) {
                        logger.warn(`[Main] Export prune: impossibile rimuovere ${f}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }
            }
            if (successParams.kept > 0) {
                logger.warn(`[Main] Export prune saltato: ${successParams.kept} file non riconosciuti in una cartella audio/ preesistente e non marcata — lasciati intatti`);
            }
        } catch (e) {
            logger.warn(`[Main] Export prune: lettura cartella audio fallita: ${e instanceof Error ? e.message : String(e)}`);
        }

        // v1.15.17 (G2): marca la cartella come archivio dell'app. Da qui in poi il
        // pruning è autorizzato: la cartella è nostra e il suo contenuto rispecchia
        // il progetto. Il fallimento della scrittura non è fatale (l'export è già
        // riuscito): al massimo il prossimo export salterà di nuovo il pruning.
        try {
            if (!fs.existsSync(markerPath)) {
                fs.writeFileSync(
                    markerPath,
                    'Cartella archivio di Runtime Live Machine Pro.\r\n'
                    + 'Il contenuto rispecchia le clip del progetto .lmp adiacente: i file non piu\r\n'
                    + 'referenziati vengono rimossi automaticamente a ogni esportazione.\r\n'
                    + 'Non conservare qui materiale proprio. Rimuovendo questo file, RRLMP smette\r\n'
                    + 'di considerare la cartella come propria e non cancellera piu nulla.\r\n',
                    'utf-8'
                );
            }
        } catch (e) {
            logger.warn(`[Main] Export: impossibile scrivere il marcatore archivio: ${e instanceof Error ? e.message : String(e)}`);
        }

        // v1.4.14 (#4a): scrive il project.lmp SOLO nell'export "libero" (selettore
        // cartella). Nell'export legato al salvataggio non si crea un file separato:
        // l'archivio resta agganciato al .lmp originale dell'operatore.
        if (writeLmpCopy) {
            const newLmpPath = join(exportDir, 'project.lmp');
            fs.writeFileSync(newLmpPath, JSON.stringify(projectData, null, 2), 'utf-8');
        }

        return { success: true, path: exportDir, stats: successParams, remap };

    } catch (error) {
        logger.error('Export failed:', error);
        return { success: false, error: String(error) };
    }
});

ipcMain.handle('save-project-silent', async (_event: Electron.IpcMainInvokeEvent, content: string, filePath?: string) => {
    try {
        let targetPath = '';
        // v1.15.35 (L8): `filePath` arriva dal renderer. Era l'unica scrittura su disco
        // senza la validazione già messa su save-project-direct: ora il `.bak` si scrive
        // solo accanto a un .lmp assoluto ed esistente, altrimenti si va negli autosave.
        // E la rotazione segue la cartella in cui si è scritto davvero: prima, con un
        // .lmp spostato o su una chiavetta staccata, gli autosave si accumulavano
        // senza limite (la rotazione guardava solo se `filePath` era stato passato).
        const besideProject = typeof filePath === 'string' && isAbsolute(filePath)
            && extname(filePath).toLowerCase() === '.lmp' && fs.existsSync(filePath);
        if (besideProject) {
            targetPath = filePath + '.bak';
        } else {
            const userDataPath = app.getPath('userData');
            const autosaveDir = join(userDataPath, 'autosaves');
            if (!fs.existsSync(autosaveDir)) {
                fs.mkdirSync(autosaveDir, { recursive: true });
            }
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            targetPath = join(autosaveDir, `autosave_${timestamp}.lmp`);
        }
        // PERSIST-02 (v1.3.3): atomic write anche per autosave/.bak.
        writeFileAtomicSync(targetPath, content);

        // GR10 Fix: rotazione autosave
        if (!besideProject) {
            const userDataPath = app.getPath('userData');
            const autosaveDir = join(userDataPath, 'autosaves');
            const allFiles = fs.readdirSync(autosaveDir)
                .filter((f: string) => f.startsWith('autosave_') && f.endsWith('.lmp'))
                .map((f: string) => ({ name: f, time: fs.statSync(join(autosaveDir, f)).mtimeMs }))
                .sort((a: { time: number }, b: { time: number }) => b.time - a.time);
            const MAX_AUTOSAVES = 10;
            const toDelete = allFiles.slice(MAX_AUTOSAVES);
            toDelete.forEach((f: { name: string }) => {
                // PERSIST-06 (v1.3.3): log dell'errore invece di silent ignore.
                // Se la rotazione fallisce ripetutamente (file lockato AV, permessi,
                // disco pieno), prima non c'era alcun segnale → leak silenzioso.
                try {
                    fs.unlinkSync(join(autosaveDir, f.name));
                } catch (e) {
                    logger.warn(`[Main] Auto-save rotation: impossibile eliminare ${f.name}: ${e instanceof Error ? e.message : String(e)}`);
                }
            });
        }

        return { success: true, path: targetPath };
    } catch (error) {
        logger.error('Auto-save failed:', error);
        return { success: false, error: String(error) };
    }
});

// --- SESSION RECORDING IPC (v1.1.1+) ---
// v1.15.35 (L5) — ATTENZIONE: i tre canali start-recording / append-record-chunk /
// stop-recording NON sono esposti dal preload e oggi nessuno li chiama. La
// registrazione della sessione resta in memoria nel renderer (AudioRecorder) e arriva
// qui solo allo stop, in un colpo, tramite `save-recording-buffer`. Le correzioni
// fatte su questi canali (es. v1.15.21, attesa di 'drain') non sono quindi attive in
// regia. Restano come base per un'eventuale scrittura progressiva su disco.

let recordingWriteStream: fs.WriteStream | null = null;
let currentTempRecordingPath: string | null = null;
// SEC/STAB (audit 2026-05-29): primo errore dello stream di registrazione (disco pieno,
// USB scollegata). Senza handler 'error' un evento non gestito può terminare il main process
// e far perdere la diretta. Lo memorizziamo e lo restituiamo al renderer al chunk successivo.
let recordingStreamError: string | null = null;
// v1.15.21 (M2): tetto all'attesa di 'drain' su un supporto lento. 30s sono
// abbondanti per qualunque disco o chiavetta funzionante; oltre, il supporto è da
// considerarsi perso e la sessione va chiusa in modo pulito invece di restare appesa.
const RECORDING_DRAIN_TIMEOUT_MS = 30_000;

ipcMain.handle('start-recording', async (_event) => {
    try {
        // STAB: se uno stream precedente è ancora aperto (start senza stop / doppio start),
        // chiudilo prima per non perdere il file descriptor (handle leak).
        if (recordingWriteStream) {
            try { recordingWriteStream.end(); } catch { /* ignore */ }
            recordingWriteStream = null;
            // v1.15.27 (L6): il file temporaneo di quella sessione monca restava in
            // %TEMP% per sempre. Nessuno lo avrebbe più letto: si rimuove subito.
            if (currentTempRecordingPath && isTempRecordingPath(currentTempRecordingPath)) {
                try {
                    fs.unlinkSync(currentTempRecordingPath);
                    logger.info(`[Main] Rimosso temp di registrazione orfano: ${currentTempRecordingPath}`);
                } catch { /* file già rimosso o in uso: non è fatale */ }
            }
        }
        recordingStreamError = null;

        const tempDir = app.getPath('temp');
        const timestamp = Date.now();
        currentTempRecordingPath = join(tempDir, `rrlmp_temp_${timestamp}.webm`);

        const stream = fs.createWriteStream(currentTempRecordingPath);
        // STAB: handler 'error' obbligatorio — evita unhandled 'error' event → crash main process.
        stream.on('error', (err) => {
            recordingStreamError = err instanceof Error ? err.message : String(err);
            logger.error('[Main] Recording stream error:', err);
        });
        recordingWriteStream = stream;
        logger.info(`[Main] Temp recording started: ${currentTempRecordingPath}`);

        return { success: true, path: currentTempRecordingPath };
    } catch (error) {
        logger.error('[Main] Failed to start temp recording:', error);
        return { success: false, error: String(error) };
    }
});

ipcMain.handle('append-record-chunk', async (_event, arrayBuffer: ArrayBuffer) => {
    if (!recordingWriteStream) return { success: false, error: 'No active recording stream' };
    // STAB: se lo stream è andato in errore (disco pieno/USB), segnalalo al renderer
    // che potrà fermare la sessione in modo pulito invece di accumulare chunk in RAM.
    if (recordingStreamError) return { success: false, error: recordingStreamError };

    try {
        const buffer = Buffer.from(arrayBuffer);
        const ok = recordingWriteStream.write(buffer);
        // STAB: backpressure — se il buffer interno è pieno (disco/USB lento), attendi 'drain'
        // prima di accettare altri chunk, così la RAM non cresce senza limite su sessioni lunghe.
        // v1.15.21 (M2): l'attesa non può essere incondizionata. Se il supporto muore
        // PROPRIO mentre il buffer è pieno (chiavetta staccata, disco pieno), l'evento
        // 'drain' non arriverà mai: la promise non si risolveva più e la chiamata dal
        // renderer restava appesa per sempre — la sessione non poteva nemmeno essere
        // fermata in modo pulito. Ora si esce anche su errore/chiusura dello stream o
        // per timeout, riportando l'anomalia al renderer (che sa già fermare la
        // registrazione salvando quanto raccolto).
        if (!ok) {
            const stream = recordingWriteStream;
            if (stream) {
                const drainOutcome = await new Promise<'drained' | 'closed' | 'timeout'>((resolve) => {
                    const finish = (outcome: 'drained' | 'closed' | 'timeout') => {
                        clearTimeout(timer);
                        stream.removeListener('drain', onDrain);
                        stream.removeListener('error', onClosed);
                        stream.removeListener('close', onClosed);
                        resolve(outcome);
                    };
                    const onDrain = () => finish('drained');
                    const onClosed = () => finish('closed');
                    const timer = setTimeout(() => finish('timeout'), RECORDING_DRAIN_TIMEOUT_MS);
                    stream.once('drain', onDrain);
                    stream.once('error', onClosed);
                    stream.once('close', onClosed);
                });
                if (drainOutcome !== 'drained') {
                    const reason = recordingStreamError
                        ?? (drainOutcome === 'timeout'
                            ? `scrittura bloccata per oltre ${RECORDING_DRAIN_TIMEOUT_MS / 1000}s`
                            : 'stream di registrazione chiuso');
                    logger.error(`[Main] Recording backpressure interrotta: ${reason}`);
                    return { success: false, error: reason };
                }
            }
        }
        return { success: true };
    } catch (error) {
        logger.error('[Main] Failed to append chunk:', error);
        return { success: false, error: String(error) };
    }
});

ipcMain.handle('stop-recording', async (_event) => {
    return new Promise((resolve) => {
        if (!recordingWriteStream) {
            return resolve({ success: false, error: 'No active recording stream' });
        }

        const path = currentTempRecordingPath;
        const streamError = recordingStreamError;
        recordingWriteStream.end(() => {
            logger.info(`[Main] Temp recording stopped: ${path}`);
            recordingWriteStream = null;
            recordingStreamError = null;
            // Se lo stream aveva accumulato un errore, riportiamo il file comunque scritto
            // fin dove possibile, ma segnaliamo l'anomalia.
            if (streamError) {
                resolve({ success: false, path, error: streamError });
            } else {
                resolve({ success: true, path });
            }
        });
    });
});

ipcMain.handle('show-save-dialog-recording', async (event, defaultName: string, format: 'wav' | 'webm') => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { canceled: true };
    
    const filters = format === 'wav'
        ? [{ name: tMain('dlg.wavFilter'), extensions: ['wav'] }]
        : [{ name: tMain('dlg.webmFilter'), extensions: ['webm'] }];

    return await dialog.showSaveDialog(win, {
        title: tMain('dlg.saveRecording'),
        defaultPath: defaultName,
        filters: [...filters, { name: tMain('dlg.allFiles'), extensions: ['*'] }]
    });
});

ipcMain.handle('convert-recording', async (event, inputPath: string, outputPath: string, options: { bitrate?: number, format?: string }) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false, error: 'No window found' };

    // SEC (audit 2026-05-29): valida i path renderer-controlled. outputPath deve essere assoluto
    // con estensione audio whitelisted; inputPath deve essere un nostro temp recording.
    if (typeof inputPath !== 'string' || typeof outputPath !== 'string'
        || !isAbsolute(outputPath) || !ALLOWED_RECORDING_OUTPUT_EXT.has(extname(outputPath).toLowerCase())) {
        logger.warn('[Main] convert-recording rifiutato (path non valido)');
        return { success: false, error: tMain('err.convInvalidPath') };
    }
    if (!isTempRecordingPath(inputPath)) {
        logger.warn('[Main] convert-recording rifiutato (inputPath non è un temp recording)');
        return { success: false, error: tMain('err.convInputNotAllowed') };
    }

    try {
        // REC-02 (v1.3.1): hard timeout IPC 30 min — allineato al cap interno di AudioProcessor.convertAudio
        // (NEW-GR-01 v1.2.17). Evita che il renderer resti appeso indefinitamente se FFmpeg hang.
        const result = await withIpcTimeout(
            AudioProcessor.convertAudio(
                inputPath,
                outputPath,
                options,
                (progress) => {
                    if (!win.isDestroyed()) {
                        // Riutilizziamo l'evento export-progress per la barra UI
                        win.webContents.send('export-progress', {
                            current: progress,
                            total: 100,
                            filename: 'Conversione in corso...'
                        });
                    }
                }
            ),
            1_800_000,
            'convert-recording'
        );

        if (result.success) {
            // Se la conversione è riuscita e il file è diverso dall'input, eliminiamo il temporaneo.
            // SEC: inputPath è già stato validato come temp recording sopra → unlink sicura.
            if (inputPath !== outputPath && fs.existsSync(inputPath)) {
                try { fs.unlinkSync(inputPath); } catch (e) { /* ignore */ }
            }
        }

        return result;
    } catch (error) {
        logger.error('[Main] Conversion failed:', error);
        return { success: false, error: String(error) };
    }
});

// v1.1.3 — Salva ArrayBuffer (dal MediaRecorder renderer-side) su disco come file temp
ipcMain.handle('save-recording-buffer', async (_event, arrayBuffer: ArrayBuffer) => {
    try {
        const tempDir = app.getPath('temp');
        const timestamp = Date.now();
        const tempPath = join(tempDir, `rrlmp_temp_${timestamp}.webm`);
        const buffer = Buffer.from(arrayBuffer);
        fs.writeFileSync(tempPath, buffer);
        logger.info(`[Main] Recording buffer saved to: ${tempPath}`);
        return { success: true, path: tempPath };
    } catch (error) {
        logger.error('[Main] Failed to save recording buffer:', error);
        return { success: false, error: String(error) };
    }
});

// REC-01 (v1.3.1): valida che il path sia dentro temp dir + matchi il pattern del nostro recorder.
// Impedisce eliminazione di file arbitrari via IPC compromesso (path traversal o path random).
ipcMain.handle('delete-temp-recording', async (_event, filePath: string) => {
    try {
        // v1.15.27 (L7): la stessa identica validazione viveva qui e in
        // `isTempRecordingPath` (usata da convert-recording). Due copie della regola
        // che decide quali file l'app può cancellare sono una in più: ora la fonte è
        // una sola, e un domani si irrigidisce in un punto solo.
        if (!isTempRecordingPath(filePath)) {
            logger.warn(`[Main] delete-temp-recording rifiutato (path non sicuro): ${String(filePath)}`);
            return { success: false, error: 'Path not allowed' };
        }
        let resolved: string;
        try { resolved = fs.realpathSync(filePath); } catch { resolved = require('path').resolve(filePath); }
        if (fs.existsSync(resolved)) {
            fs.unlinkSync(resolved);
            return { success: true };
        }
        return { success: false, error: 'File not found' };
    } catch (error) {
        return { success: false, error: String(error) };
    }
});

// Playout Log export
ipcMain.handle('save-playout-log', async (event, csvContent: string, suggestedName: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false };
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: tMain('dlg.savePlayoutLog'),
        defaultPath: suggestedName,
        filters: [
            { name: 'CSV', extensions: ['csv'] },
            { name: tMain('dlg.textFilter'), extensions: ['txt'] }
        ]
    });
    if (canceled || !filePath) return { success: false };
    try {
        fs.writeFileSync(filePath, csvContent, 'utf-8');
        return { success: true, filePath };
    } catch (error) {
        return { success: false, error: String(error) };
    }
});

// Auto-Updater (2026-07-02) — vedi updateManager.ts. checkForUpdates è usato
// sia dal check automatico all'avvio sia dal pulsante manuale in Info/Impostazioni.
ipcMain.handle('check-for-updates', async () => {
    await checkForUpdates();
    return { success: true };
});

ipcMain.handle('download-update', async () => {
    await downloadUpdate();
    return { success: true };
});

ipcMain.handle('quit-and-install', () => {
    // Prima lancia l'installer (electron-updater lo spawna in modo sincrono).
    const outcome = quitAndInstall();
    // v1.15.41: se l'installatore non è partito (nessun aggiornamento scaricato,
    // richiesta doppia) il programma resta aperto. Prima si chiudeva lo stesso.
    if (outcome === 'none') return { success: false };
    quittingForUpdate = true;
    if (outcome === 'launched') {
        // v1.15.41 (Windows): l'uscita è nostra e non passa da app.quit(). Vedi updateExit.ts.
        exitingForUpdate = true;
        exitForUpdate({
            flushStorage: () => session.defaultSession.flushStorageData(),
            cleanup: () => {
                AudioProcessor.cancelAllConversions();
                stopRemoteControlServer();
            },
            closeWindows: () => {
                for (const w of BrowserWindow.getAllWindows()) {
                    if (!w.isDestroyed()) w.destroy();
                }
            },
            // Su Windows SIGKILL = TerminateProcess sul proprio processo: nessuna chiusura
            // ordinata che possa bloccarsi. I processi figli escono da soli.
            killSelf: () => { process.kill(process.pid, 'SIGKILL'); },
            fallbackExit: () => app.exit(0),
            setTimer: (fn, ms) => setTimeout(fn, ms),
            log: (message) => logger.warn(message),
        });
        return { success: true };
    }
    // Percorso storico (fuori da Windows): electron-updater ha programmato app.quit().
    // v1.15.10 — FIX il vero motivo per cui l'app restava aperta dietro l'installer:
    // il flag 'quittingForUpdate' (v1.15.8) salta solo l'handshake dell'handler 'close',
    // ma il renderer ha ANCHE un listener 'beforeunload' (protezione modifiche non
    // salvate, GlobalControls.tsx) che con e.returnValue ANNULLA la chiusura durante
    // app.quit(). destroy() chiude le finestre senza passare da 'close'/'beforeunload',
    // quindi l'uscita non può più essere annullata: l'app si chiude e l'installer parte.
    for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.destroy();
    }
    return { success: true };
});

// v1.15.34 — «Novità» dopo l'aggiornamento: una sola volta per versione, mai alla
// prima installazione. La versione vista resta nelle impostazioni del main.
ipcMain.handle('consume-whats-new', () =>
    consumeWhatsNew(app.getPath('userData'), app.getVersion(), hadUserDataAtLaunch)
);

// Apre un URL nel browser di sistema su richiesta del renderer (manuali, codice
// sorgente, contatti, sostegno). Il fallback dell'auto-updater non passa di qui.
ipcMain.handle('open-external', async (_event, url: string) => {
    // Apertura del sorgente (Fase 1): solo https verso l'elenco chiuso di host del
    // progetto (externalLinks.ts) — un renderer compromesso non può usarlo come lanciatore.
    if (!isAllowedExternalUrl(url)) {
        logger.warn(`[Main] open-external rifiutato (schema o host non consentito): ${String(url)}`);
        return { success: false, error: 'URL non consentito' };
    }
    await shell.openExternal(url);
    return { success: true };
});

// v1.2.3 — Carica un progetto direttamente dal path (senza dialog) — usato da open-file / argv
ipcMain.handle('load-project-path', async (_event, filePath: string) => {
    try {
        if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };
        const content = fs.readFileSync(filePath, 'utf-8');
        try {
            const parsed = JSON.parse(content) as any;
            markMissingClips(parsed);
            return { success: true, data: JSON.stringify(parsed), filePath };
        } catch (e) {
            // PERSIST-04 (v1.3.3): coerente con dialog:load-project — niente più
            // success:true con raw string. Doppio-click su .lmp corrotto da OS produce
            // ora un errore chiaro all'utente.
            logger.error('[Main] load-project-path: invalid JSON', e);
            return { success: false, error: tMain('err.lmpCorrupt', { msg: e instanceof Error ? e.message : String(e) }) };
        }
    } catch (error) {
        logger.error('[Main] load-project-path failed:', error);
        return { success: false, error: String(error) };
    }
});


// BUILD-02 (v1.3.7): single-instance lock per evitare doppia esecuzione di RRLMP.
// Una seconda istanza accidentale (doppio-click rapido su icona, drop di un .lmp su
// app già aperta, taskbar pin lanciato due volte) produrrebbe DUE output audio
// simultanei sullo stesso device — disastro in diretta. Con il lock la seconda
// istanza esce immediatamente, e l'evento 'second-instance' nella prima istanza
// porta la finestra in primo piano + inoltra l'eventuale .lmp passato come argv.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', (_event, argv) => {
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
            if (mainWindowRef.isMinimized()) mainWindowRef.restore();
            mainWindowRef.focus();
            // Cerca un .lmp negli argv ricevuti dalla seconda istanza e inoltralo
            // alla logica onOpenFile esistente nel renderer.
            const lmpArg = argv.slice(1).find(arg =>
                arg.endsWith('.lmp') &&
                !arg.includes('app.asar') &&
                fs.existsSync(arg)
            );
            if (lmpArg) {
                mainWindowRef.webContents.send('open-file', lmpArg);
            }
        }
    });
}

app.whenReady().then(() => {
    // v1.4.12 (MEDIA-05): adapter Node→Web stream SICURO per il protocollo media://.
    // `Readable.toWeb()` ha una race nota: quando il client annulla la richiesta a
    // stream in corso (audio element che cambia src, player.cleanup() durante
    // caricamenti di massa, preload scartato) il controller web viene chiuso e
    // l'evento 'close' del ReadStream prova a richiuderlo → TypeError
    // [ERR_INVALID_STATE] "Controller is already closed" come UNCAUGHT EXCEPTION nel
    // main (dialog d'errore in regia, visto in live il 2026-06-10). Questo adapter
    // rende close/enqueue/error idempotenti e distrugge il ReadStream su cancel.
    const toSafeWebStream = (nodeStream: fs.ReadStream): ReadableStream => {
        let done = false;
        return new ReadableStream({
            start(controller) {
                const safeClose = () => {
                    if (done) return;
                    done = true;
                    try { controller.close(); } catch { /* già chiuso/cancellato */ }
                };
                nodeStream.on('data', (chunk) => {
                    if (done) return;
                    try {
                        controller.enqueue(chunk as Buffer);
                    } catch {
                        // controller chiuso dal client: ferma la lettura
                        done = true;
                        nodeStream.destroy();
                        return;
                    }
                    // Backpressure: sospendi finché il consumer non richiede altri dati
                    if ((controller.desiredSize ?? 1) <= 0) nodeStream.pause();
                });
                nodeStream.on('end', safeClose);
                nodeStream.on('close', safeClose);
                nodeStream.on('error', (err) => {
                    if (done) return;
                    done = true;
                    try { controller.error(err); } catch { /* già chiuso */ }
                });
            },
            pull() {
                nodeStream.resume();
            },
            cancel() {
                done = true;
                nodeStream.destroy();
            }
        });
    };

    // Handle media:// protocol
    protocol.handle('media', (request) => {
        try {
            const requestUrl = request.url;
            // v1.15.20 (G4): parsing spostato nel modulo puro `mediaPath.ts` (testato).
            // Il vecchio `replace(/^media:\/\/+/, '')` tagliava tutti gli slash iniziali
            // e sui percorsi di rete UNC lasciava un path RELATIVO → 403, con la clip
            // che in griglia appariva sana e semplicemente non partiva.
            const decodedPath = mediaUrlToFilePath(requestUrl, process.platform);
            if (decodedPath === null) {
                logger.warn(`[Media] Blocked unresolvable URL: ${requestUrl}`);
                return new Response('Forbidden', { status: 403 });
            }
            let filePath = decodedPath;

            // GR-04 Fix: valida path prima di servire il file.
            // normalize() risolve i segmenti ".." per prevenire path traversal.
            // isAbsolute() blocca path relativi inattesi.
            // La whitelist estensioni impedisce l'accesso a file non audio.
            filePath = normalize(filePath);
            if (!isAbsolute(filePath)) {
                logger.warn(`[Media] Blocked non-absolute path: ${filePath}`);
                return new Response('Forbidden', { status: 403 });
            }
            if (!ALLOWED_MEDIA_EXTENSIONS.has(extname(filePath).toLowerCase())) {
                logger.warn(`[Media] Blocked non-audio extension: ${filePath}`);
                return new Response('Forbidden', { status: 403 });
            }

            if (!fs.existsSync(filePath)) {
                return new Response('File not found', { status: 404 });
            }

            const stat = fs.statSync(filePath);
            const fileSize = stat.size;
            const range = request.headers.get('Range');

            const ext = filePath.split('.').pop()?.toLowerCase();
            let contentType = 'audio/mpeg';
            if (ext === 'wav') contentType = 'audio/wav';
            else if (ext === 'ogg') contentType = 'audio/ogg';
            else if (ext === 'm4a') contentType = 'audio/mp4';
            else if (ext === 'aac') contentType = 'audio/aac';
            else if (ext === 'flac') contentType = 'audio/flac';
            else if (ext === 'opus') contentType = 'audio/opus';

            if (range) {
                const parts = range.replace(/bytes=/, "").split("-");
                const rawStart = parseInt(parts[0], 10);
                const rawEnd = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

                // MEDIA-03 (v1.3.4): clamp Range a [0, fileSize-1].
                // Un client (audio element con scrub aggressivo o seek su clip troncata
                // dopo trim) può chiedere `Range: bytes=N-N+big` con end oltre EOF: prima
                // veniva passato a createReadStream così com'era → Content-Length errato e
                // chunksize potenzialmente negativo se start>end. Ora rispondiamo 416 sui
                // range invalidi e clamp end a fileSize-1 sui range troppo larghi.
                if (!isFinite(rawStart) || rawStart < 0 || rawStart >= fileSize) {
                    return new Response('Range Not Satisfiable', {
                        status: 416,
                        headers: { 'Content-Range': `bytes */${fileSize}` }
                    });
                }
                const start = rawStart;
                const end = Math.min(isFinite(rawEnd) ? rawEnd : fileSize - 1, fileSize - 1);
                const chunksize = (end - start) + 1;

                // Ottimizzazione v0.12.0: Buffer ibrido.
                // Start a 128KB per colpire immediatamente l'evento <audio onPlay> ed azzerare la latenza.
                // 1MB per chunking parallelo o stream pesante.
                const isStartup = start === 0;
                const bufferSize = isStartup ? 128 * 1024 : 1024 * 1024;
                const nodeStream = fs.createReadStream(filePath, { start, end, highWaterMark: bufferSize });
                // MEDIA-04 (v1.3.4): su errore (USB unplugged, file rimosso mid-stream,
                // permessi cambiati) distruggi il nodeStream così Readable.toWeb propaga
                // l'errore al client come stream interrotto invece di lasciarlo appeso.
                nodeStream.on('error', (err) => {
                    logger.error('[Media] ReadStream Range error:', err);
                    try { nodeStream.destroy(err as Error); } catch { /* noop */ }
                });

                // v1.4.12 (MEDIA-05): adapter sicuro al posto di Readable.toWeb (vedi sopra).
                const webStream = toSafeWebStream(nodeStream);

                return new Response(webStream, {
                    status: 206,
                    headers: {
                        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                        'Accept-Ranges': 'bytes',
                        'Content-Length': chunksize.toString(),
                        'Content-Type': contentType,
                        'Access-Control-Allow-Origin': '*'
                    }
                });
            } else {
                const nodeStream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
                // MEDIA-04 (v1.3.4): vedi sopra.
                nodeStream.on('error', (err) => {
                    logger.error('[Media] ReadStream Full error:', err);
                    try { nodeStream.destroy(err as Error); } catch { /* noop */ }
                });

                // v1.4.12 (MEDIA-05): adapter sicuro al posto di Readable.toWeb (vedi sopra).
                const webStream = toSafeWebStream(nodeStream);

                return new Response(webStream, {
                    status: 200,
                    headers: {
                        'Content-Length': fileSize.toString(),
                        'Content-Type': contentType,
                        'Accept-Ranges': 'bytes',
                        'Access-Control-Allow-Origin': '*'
                    }
                });
            }

        } catch (error) {
            logger.error('Media Protocol Error:', error);
            return new Response('Internal Error', { status: 500 });
        }
    });

    // BUILD-01 (v1.3.7): AppUserModelId allineato a package.json build.appId.
    // Prima era `'com.electron'` (placeholder Electron) → su Windows il jump list e
    // la file association con .lmp soffrivano di mismatch (icona generica Electron,
    // toast notification raggruppato sotto "Electron Framework").
    if (process.platform === 'win32') app.setAppUserModelId('com.antigravity.rrlmp');

    // v1.15.35 (GV1): via il menu predefinito di Electron nelle build installate.
    // Senza un menu dell'app, Electron ne monta uno di serie (File/Modifica/Visualizza/
    // Finestra/Aiuto): qui era nascosto (`autoHideMenuBar`) ma le sue scorciatoie
    // restavano attive — Ctrl+R e Ctrl+Shift+R RICARICAVANO l'interfaccia (verificato:
    // la pagina riparte da zero). In diretta voleva dire silenzio immediato, progetto
    // non salvato perso, microfono disarmato, registrazione in corso persa e ritorno
    // alla schermata di benvenuto. Restavano attivi anche Ctrl+Shift+I (strumenti di
    // sviluppo) e lo zoom (Ctrl +/−), che sposta tutta la board.
    // Windows/Linux: nessun menu (copia/incolla nei campi di testo funzionano lo stesso).
    // macOS: solo app/modifica/finestra — senza il menu Modifica, Cmd+C/V nei campi di
    // testo non funzionerebbero. In sviluppo il menu di serie resta (ricarica, DevTools).
    if (app.isPackaged) {
        if (process.platform === 'darwin') {
            Menu.setApplicationMenu(Menu.buildFromTemplate([
                { role: 'appMenu' },
                { role: 'editMenu' },
                { role: 'windowMenu' }
            ]));
        } else {
            Menu.setApplicationMenu(null);
        }
    }

    // v1.2.3 — Rileva file .lmp passato come argomento (doppio click / file association OS)
    // Su Windows l'OS passa il path tra gli argv quando l'app è registrata come handler.
    // Escludiamo path interni di Electron (app.asar, electron.exe) e verifichiamo esistenza su disco.
    const initialFilePath = process.argv.slice(1).find(arg =>
        arg.endsWith('.lmp') &&
        !arg.includes('app.asar') &&
        fs.existsSync(arg)
    );
    createWindow(initialFilePath);

    // v1.15.37 — Controllo Remoto con avvio automatico (opt-in dalle Impostazioni,
    // spento per default). I comandi arrivano al renderer appena ha caricato: prima
    // di allora la colonna FX pubblicata è vuota e il server li rifiuta da sé.
    if (readMainSettings(app.getPath('userData')).remoteAutoStart === true) {
        startRemoteControl();
    }

    // v0.17.0 — Smart Mic: approva automaticamente i permessi getUserMedia (audio)
    // Electron 28 richiede che il main process approvi esplicitamente le richieste
    // di accesso ai dispositivi media dal renderer (getUserMedia per microfono).
    // v1.2.26 (NEW-ME-05): approva 'media' SOLO per audio. Electron passa
    // `details.mediaTypes` (array di 'audio'/'video') con la richiesta: l'app
    // non usa la webcam — autorizzare anche video amplierebbe la superficie
    // di attacco senza beneficio funzionale.
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
        if (permission === 'media') {
            const mediaTypes = (details as { mediaTypes?: string[] })?.mediaTypes;
            // Se mediaTypes è definito e contiene 'video', neghiamo l'intera richiesta.
            // Se mediaTypes è assente (older Electron), permettiamo: il constraint
            // nel renderer è già {audio: ..., video: false}, quindi non si può ottenere video comunque.
            if (mediaTypes && mediaTypes.includes('video')) {
                callback(false);
                return;
            }
            callback(true);
        } else if (permission === 'midi') {
            // v1.15.35 (G1): Web MIDI. Electron chiede anche questo permesso a questo
            // gestore, che dalla v0.17.0 lo negava insieme a tutto il resto: con un
            // controller vero `requestMIDIAccess()` falliva (SecurityError, verificato)
            // e MIDI Learn, lanci da pad, velocity e comandi globali non funzionavano.
            // Il Simulatore MIDI (Ctrl+Shift+M) non passa dal browser e lo nascondeva.
            // Solo 'midi': 'midiSysex' (scrittura di dati di sistema sui dispositivi)
            // resta negato, l'app non lo usa.
            callback(true);
        } else if (permission === 'clipboard-sanitized-write') {
            // v1.4.1: il bottone COPY del LOG STREAM (Debug Overlay) usa
            // navigator.clipboard.writeText, che in Electron 28 richiede questo
            // permesso. Senza, la richiesta veniva negata dal ramo else → la Promise
            // di writeText rigettava ("error" segnalato in regia). Concediamo SOLO la
            // scrittura sanitizzata (testo su gesto utente): basso rischio, niente
            // lettura clipboard né altri permessi.
            callback(true);
        } else {
            callback(false);
        }
    });

    // v0.14.3 — Emergency Stop globale: Escape → stopAll nel renderer
    // v1.2.12 — guard isFocused(): non sparare se la finestra non è in primo piano
    // v1.4.13 (ESC-01) — RIMOSSO il globalShortcut: intercettava ESC a livello OS
    // PRIMA che il renderer vedesse il tasto, quindi i modali non potevano
    // consumarlo → STOP ALL anche con una modale aperta. Dato che dal v1.2.12
    // scattava comunque solo a finestra in primo piano, un listener keydown nel
    // renderer (App.tsx) è equivalente E lascia ai modali la possibilità di
    // intercettare ESC per chiudersi (hook useEscapeToClose).

    app.on('activate', function () {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });

    initUpdateManager(() => mainWindowRef);
});

app.on('will-quit', () => {
    globalShortcut.unregisterAll();
});

// v1.2.17 (NEW-GR-01): assicura che nessun child FFmpeg sopravviva all'app
app.on('before-quit', () => {
    const killed = AudioProcessor.cancelAllConversions();
    if (killed > 0) logger.warn(`[Main] Terminate ${killed} conversioni FFmpeg attive su before-quit`);
    stopRemoteControlServer(); // Controllo Remoto: mai lasciare il server LAN attivo dopo la chiusura dell'app
});

app.on('window-all-closed', () => {
    if (exitingForUpdate) return; // v1.15.41: l'uscita arriva da exitForUpdate, non da app.quit()
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
