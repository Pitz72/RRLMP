import { create } from 'zustand';
import { IAudioPlayer } from '../engine/AudioPlayer.interface';
import { StreamPlayer } from '../engine/StreamPlayer';
import { AudioClip, PlayoutLogEntry, TransitionType } from '../types';
import { planTransition, incomingSeekForPhase, findMixNext, findMixOnAir } from '../engine/automixEngine';
import AudioContextManager from '../engine/AudioContextManager';
import { debugLog } from './useDebugStore';
import { useProjectStore } from './useProjectStore';
import { useSettingsStore } from './useSettingsStore';
import { toast } from './useToastStore';
import i18n from '../i18n';

// v1.2.19 (NEW-GR-04): cap FIFO sul playoutLog per evitare degrado progressivo
// in memoria su sessioni broadcast lunghe (8h+ con jingle/SFX su tasti rapidi
// possono superare 5–10k entry). 2000 entry coprono ampiamente una diretta
// tipica; le più vecchie vengono droppate silenziosamente.
const MAX_PLAYOUT_LOG_ENTRIES = 2000;
// v1.4.5: esportato per i test unitari (Vitest). Funzione pura, nessun cambio di logica.
export const capPlayoutLog = (log: PlayoutLogEntry[]): PlayoutLogEntry[] =>
    log.length > MAX_PLAYOUT_LOG_ENTRIES ? log.slice(-MAX_PLAYOUT_LOG_ENTRIES) : log;

interface ActiveClipState {
    player: IAudioPlayer;
    isPlaying: boolean;
    progress: number;
    clip: AudioClip; // Init with full clip
}

interface AudioStore {
    activeClips: Record<string, ActiveClipState>;
    // v0.14.5 — Timer On Air
    onAirStartTime: number | null; // timestamp ms del primo play, null quando idle

    // v0.14.9 — Clip in fade-out per transizione (crossfade/segue)
    fadingClipIds: string[];

    // v0.16.5 — Preview Transition: set di clip ID avviate in modalità preview
    previewingClipIds: string[];

    // v0.17.0 — Smart Mic: il microfono hardware è rilevato come voce attiva
    isMicActive: boolean;

    // Playout Log
    playoutLog: PlayoutLogEntry[];
    clearPlayoutLog: () => void;

    // Actions
    // v1.4.9 (#21): opts.machine distingue i lanci del sequencer/rotazione dai gesti
    // operatore — solo i gesti operatore possono annullare un load in volo (toggle).
    playClip: (clip: AudioClip, velocityGain?: number, opts?: { machine?: boolean }) => Promise<void>;
    loadClip: (clip: AudioClip) => Promise<void>;
    /** v1.15.26: identificata per ID di colonna (prima: indice nell'array completo). */
    playColumn: (columnId: string) => Promise<void>;
    updateOutputDevice: (deviceId: string) => void;
    stopClip: (clipId: string) => void;
    previewTransition: (clip: AudioClip) => Promise<void>;
    stopPreviewTransition: (clipId: string) => void;
    // v1.10.23 (Automix Fase C2): transizione richiesta dalla Automix Section —
    // beat-match se il piano lo consente, altrimenti crossfade classico (Fase D).
    // Ritorna l'esito per la telemetria/toast della vista.
    // v1.15.40: `superseded` = il passaggio è stato superato mentre aspettava (STOP ALL,
    // o abbandonato perché fermo). Non è un errore da mostrare all'operatore.
    // `startFailed` = il brano entrante non è partito (file illeggibile, caricamento
    // annullato): chi ha chiesto il passaggio può provare con un altro brano.
    automixTransition: (fromClipId: string, toClipId: string) => Promise<{ mode: 'beatmatched' | 'classic' | 'skipped'; reason?: string; superseded?: boolean; startFailed?: boolean }>;
    /** v1.15.37 — MODALITÀ MIX (vista MIX aperta): ogni passaggio MANUALE da un
     *  brano Music all'altro (clic, tasto, MIDI, telefono) diventa un mix. */
    mixMode: boolean;
    setMixMode: (on: boolean) => void;
    /** v1.15.37 — esito dell'ultimo mix (per la vista MIX e il telefono). */
    lastAutomix: { mode: 'beatmatched' | 'classic' | 'skipped'; reason?: string; from: string; to: string; at: number } | null;
    /** v1.15.40 — passaggio IN PREPARAZIONE: il brano entrante si sta caricando e
     *  quello uscente è già marcato «in uscita». In questa finestra (decine o centinaia
     *  di millisecondi) nessun brano Music risulta «in onda»: chi decide cosa fare da
     *  quel dato (vista MIX, PROSSIMO dal telefono) deve guardare qui. null = nessuno. */
    mixInFlight: { from: string; to: string } | null;
    /** v1.15.40 — true se un brano Music sta per andare in onda: un mix in
     *  preparazione o un caricamento in volo. Un secondo comando «avanti» in questo
     *  istante (doppio tocco, doppio clic) va ignorato, non eseguito due volte. */
    isMusicStartPending: () => boolean;
    /** v1.15.40 — questa clip ha un caricamento in volo (lanciata, non ancora in onda). */
    isClipLoading: (clipId: string) => boolean;
    /** v1.15.40 — «PROSSIMO» (telefono): mix sul brano dopo quello in onda, i file
     *  mancanti si saltano; nulla in onda → parte il primo. Ignorato se un brano sta
     *  già per andare in onda. La decisione sta qui, sullo stato vero del motore. */
    requestMixNext: () => { outcome: 'ignored' | 'end' | 'mix' | 'start'; clip?: AudioClip };
    stopAll: () => void;
    setMicActive: (active: boolean) => void;
    // v1.4.7 (#14): riallinea il player di una clip GIÀ in onda alle impostazioni
    // appena salvate (fadeOut di transizione, trim/marker, volume) — prima il
    // fadeOut dinamico veniva deciso solo al play e i cambi live non avevano effetto.
    syncActiveClipSettings: (clipId: string) => void;

    // Internal loop
    _syncProgress: () => void;
}

const getBusForType = (type: string) => {
    const mgr = AudioContextManager.getInstance();
    switch (type) {
        case 'music': return mgr.getMusicBus();
        case 'preshow': return mgr.getMusicBus(); // Map Preshow to Music
        case 'voice': return mgr.getVoiceBus();
        case 'asset': return mgr.getAssetsBus(); // Assets usually voice-overs
        case 'sfx': return mgr.getSfxBus();
        default: return mgr.getMusicBus();
    }
};

/**
 * CENTRALIZED MIXING ENGINE (L4: Logic Documentation)
 * 
 * This function is the "brain" of the audio engine. It is called every time
 * a clip starts or stops to recalculate the target volume of all active clips.
 * 
 * Logic follows a hierarchy of priority:
 * 1. VOICE: Always 100% volume.
 * 2. MUSIC: Standard background, ducks when Voice is active.
 * 3. ASSETS: Beds/Jingles that duck on voice or mute on music dominance.
 * (v1.15.15: il livello "STACCO" è stato rimosso — vedi commento in evaluateMix.)
 */
/**
 * newClipId (opzionale) — ID della clip appena avviata.
 * Per quella clip il gain viene applicato istantaneamente (duration=0) per evitare
 * il glitch "parte a pieno volume poi scende" quando il ducking è attivo.
 * Per tutte le altre clip già in play si usa duckingDuration (smooth).
 */
// v1.4.5: esportato per i test unitari (Vitest). Nessun cambio di logica.
// v1.4.6 (revisione 2026-06-10, #1): quarto parametro opzionale `mixState` — le clip
// in fade-out di transizione NON vanno toccate (riapplicare il volume nominale
// cancellerebbe la rampa verso 0 e le riporterebbe a volume pieno, distruggendo
// crossfade/segue). Se non passato, il valore viene letto dallo store (i chiamanti
// dentro set() devono passarlo esplicitamente quando lo stanno modificando nello
// stesso set).
// v1.15.28: rimossa la mappa `suppressedClips`, insieme al parametro corrispondente.
// Era il residuo del behavior 'Stacco' tolto nella v1.15.15: dopo quella versione
// nessuno la scriveva più, restava letta a ogni giro del mixer e compariva ancora
// nell'interfaccia dello store, in playClip, stopClip e stopAll. Codice morto che
// somigliava a codice vivo, nel file più delicato del progetto.
export const evaluateMix = (
    activeClips: Record<string, ActiveClipState>,
    newClipId?: string,
    overrideDuration?: number,
    mixState?: { fadingClipIds?: string[] }
) => {
    const activeValues = Object.values(activeClips);
    const duckingFactor = _duckingFactor;
    const duckingDuration = _duckingDuration;
    const fadingIds = mixState?.fadingClipIds ?? useAudioStore.getState().fadingClipIds;

    // 1. ANALYSIS: Scan for high-priority types currently playing
    // v0.17.0: isMicActive (Smart Mic) ha la stessa priorità di una clip voice
    const isVoiceActive = activeValues.some(c => c.clip.type === 'voice') || _isMicActiveGlobal;
    const isMusicActive = activeValues.some(c => c.clip.type === 'music');
    // v1.15.15: rimosso il concetto di "stacco attivo" (clip col-assets con
    // behavior 'stacco' che si auto-preservava, duckava musica/PRE-SHOW e azzerava
    // gli altri asset). Dal modello take-over + regole-per-colonna (2026-06-30) lo
    // scopo lo determina la colonna: "stacchetto sopra la musica" = colonna FX
    // (esente da Music Dominance) o VOICE (ducka tutto). Il campo clip.behavior
    // resta nel modello per compat .lmp ma il motore lo ignora.
    // 2026-06-30 (A3): è in onda un asset/jingle/promo NON in loop (= sigla, jingle, spot)?
    // Un sottofondo in LOOP deve abbassarsi a zero sotto di esso e poi tornare (rialzo
    // sfumato) quando finisce. Il rientro è automatico: a fine jingle stopClip richiama
    // evaluateMix, qui questa flag torna false e il bed risale al suo volume.
    const isNonLoopAssetActive = activeValues.some(c => c.clip.type === 'asset' && !c.clip.isLooping);

    debugLog(`MIX EVAL: MusicActive=${isMusicActive}, VoiceActive=${isVoiceActive}`, 'info');

    activeValues.forEach(ac => {
        const { clip, player } = ac;

        // v1.4.6 (#1): clip in transizione (crossfade/segue) — il suo fadeTo(0) e lo
        // stopClip sono già schedulati dal transition handler. Qualunque riapplicazione
        // di volume qui cancellerebbe la rampa (cancelScheduledValues) riportandola
        // udibilmente a volume pieno prima del taglio. Non toccare.
        if (fadingIds.includes(clip.id)) return;

        // v1.15.16 (G1): stessa ragione, per la dissolvenza FINALE della clip —
        // quella che StreamPlayer arma da solo quando mancano `fadeOut` ms alla fine
        // (ontimeupdate, punto 3). Quella clip NON è in fadingClipIds: lì finiscono
        // solo le transizioni orchestrate dallo store (crossfade/segue/automix).
        // Senza questa guardia, un qualunque play/stop concorrente negli ultimi
        // secondi di un brano (lanciare una voce, un jingle, fermare un FX) faceva
        // risalire il brano al volume nominale in duckingDuration ms, per poi
        // troncarlo di netto a fine file. `setVolume` era già protetto dallo stesso
        // flag; `fadeTo`, la via che usa il mixer, non lo era.
        if (player.isFadingOut?.()) return;

        let targetVolume = clip.volume; // Start with nominal volume set by user

        if (clip.type === 'voice') {
            // VOICE: Always nominal (never ducked)
            targetVolume = clip.volume;
        }
        else if (clip.type === 'music' || clip.type === 'preshow') {
            // MUSIC: Ducks if Voice is active
            if (isVoiceActive) {
                targetVolume = clip.volume * duckingFactor;
            } else {
                targetVolume = clip.volume;
            }
        }
        else if (clip.type === 'asset' || getColumnForClip(clip.id) === 'col-assets') {
            // ASSETS (Beds, Jingles)
            // Rule 3: Music Dominance (If Music active, assets/beds mute to avoid mud)
            if (isMusicActive) {
                targetVolume = 0;
            }
            // Rule 3b (A3, 2026-06-30): un SOTTOFONDO in LOOP si azzera quando è in onda
            // un asset/jingle/promo NON in loop (sigla, jingle, spot). A fine di quello
            // il bed torna al suo volume con rialzo sfumato (evaluateMix su stopClip).
            else if (clip.isLooping && isNonLoopAssetActive) {
                targetVolume = 0;
            }
            // Rule 4: Voice Ducking (If Voice active, I duck)
            else if (isVoiceActive) {
                targetVolume = clip.volume * duckingFactor;
            }
            // Rule 5: Normal
            else {
                targetVolume = clip.volume;
            }
        }
        else {
            // SFX / Others: Default behavior (duck half-way on voice)
            if (isVoiceActive) targetVolume = clip.volume * 0.5;
        }

        // APPLY: istantaneo per la clip appena avviata (evita glitch ducking),
        // smooth per le clip già in play. overrideDuration usato per mic-ducking rapido.
        const applyDuration = (newClipId && clip.id === newClipId) ? 0 : (overrideDuration ?? duckingDuration);
        // AUDIT-ME (2026-05-29): guardia finita sul volume target. Se clip.volume o
        // duckingFactor risultano NaN/Infinity (settings corrotti, dati esterni), il
        // prodotto propagherebbe un valore non finito a fadeTo → GainNode in stato
        // indefinito (clip muta o bus compromesso). Clamp difensivo a [0, 1.5];
        // su valore non finito si forza il silenzio (più sicuro di un gain impazzito).
        const safeVolume = Number.isFinite(targetVolume)
            ? Math.max(0, Math.min(1.5, targetVolume))
            : 0;
        player.fadeTo(safeVolume, applyDuration);
    });
};

const getNextClipInColumn = (currentClipId: string): AudioClip | null => {
    // Access Project Store directly
    const state = useProjectStore.getState();
    if (!state || !state.columns) {
        debugLog('AudioStore: ProjectStore invalid state', 'error');
        return null;
    }

    const { columns } = state;

    for (const col of columns) {
        const idx = col.clips.findIndex((c: AudioClip) => c.id === currentClipId);
        if (idx !== -1) {
            // Found column
            debugLog(`AudioStore: Found current clip in col ${col.id} index ${idx}`, 'info');
            // v1.4.7 (#6): salta le clip con file mancante invece di restituirle —
            // playClip le bloccherebbe con un return secco quando la clip corrente
            // è GIÀ stata sfumata a zero dal transition handler → dead air.
            // Avanza alla prima clip riproducibile della colonna.
            for (let k = idx + 1; k < col.clips.length; k++) {
                const nextClip = col.clips[k];
                if (nextClip.isMissing) {
                    debugLog(`AudioStore: Next clip ${nextClip.name} mancante — salto alla successiva`, 'error');
                    continue;
                }
                debugLog(`AudioStore: Next clip identified: ${nextClip.name}`, 'event');
                return nextClip;
            }
            debugLog(`AudioStore: No next clip (End of list)`, 'info');
            return null; // End of list
        }
    }
    debugLog(`AudioStore: Current clip ${currentClipId} not found in any column`, 'error');
    return null;
};

// v1.4.7 (#7/#8): risolve il tipo di transizione EFFETTIVO di una clip, in un punto solo.
// - Valori non validi (es. la stringa 'default' persistita dai .lmp fino a v1.4.6 per la
//   voce UI "Default Globale") non superano il check → fallback, come l'utente si aspetta.
// - Fuori dalla PRE-SHOW il default è 'gapless': prima playClip armava il fadeOut col
//   default globale ma applyTransitionAndPlayNext risolveva 'gapless' → brano troncato
//   di crossfadeDuration prima della fine (incoerenza tra i due lettori).
export const resolveTransitionType = (clip: AudioClip, colId: string | null): TransitionType => {
    const t = clip.transitionType as unknown;
    if (t === 'crossfade' || t === 'segue' || t === 'gapless') return t;
    return colId === 'col-preshow'
        ? useSettingsStore.getState().defaultPreshowTransition
        : 'gapless';
};

// Helper to find column ID for a clip
export const getColumnForClip = (clipId: string): string | null => {
    const { columns } = useProjectStore.getState();
    for (const col of columns) {
        if (col.clips.find(c => c.id === clipId)) return col.id;
    }
    return null;
}

// v1.4.3 — Omologazione loudness clip.
// Calcola il fattore di guadagno STATICO (moltiplicatore) per portare la clip al target
// loudness comune. Fail-safe: se disattivo o non ancora misurato → 1.0 (nessuna alterazione).
// Il guadagno in dB è clampato a ±9 dB per evitare boost/cut estremi (sicurezza broadcast).
export const computeLoudnessGain = (clip: AudioClip): number => {
    const { loudnessNormEnabled, loudnessTargetLufs } = useSettingsStore.getState();
    if (!loudnessNormEnabled) return 1.0;
    const lufs = clip.loudnessLufs;
    if (lufs === undefined || !isFinite(lufs)) return 1.0;
    let gainDb = loudnessTargetLufs - lufs;
    gainDb = Math.max(-9, Math.min(9, gainDb));
    return Math.pow(10, gainDb / 20);
};

// Misura la loudness una volta sola e la cacha sulla clip (fire-and-forget, non bloccante).
// Guardata per-path per evitare misure concorrenti duplicate. Errori non fatali.
const _loudnessInFlight = new Set<string>();
const ensureLoudnessMeasured = async (clip: AudioClip): Promise<void> => {
    if (clip.loudnessLufs !== undefined) return;
    if (!useSettingsStore.getState().loudnessNormEnabled) return;
    if (!clip.path || _loudnessInFlight.has(clip.path)) return;
    _loudnessInFlight.add(clip.path);
    try {
        const res = await window.electron.measureLoudness(clip.path);
        if (res.success && res.data && isFinite(res.data.integratedLufs)) {
            const colId = getColumnForClip(clip.id);
            if (colId) {
                // v1.15.18: misura automatica → non marca il progetto come da salvare.
                useProjectStore.getState().updateClip(colId, clip.id, { loudnessLufs: res.data.integratedLufs }, { runtime: true });
                debugLog(`AudioStore: Loudness ${clip.name} = ${res.data.integratedLufs.toFixed(1)} LUFS`, 'info');
            }
        }
    } catch {
        // non fatale: senza misura la clip resta a guadagno 1.0
    } finally {
        _loudnessInFlight.delete(clip.path);
    }
};

// Feature live-edit (audit 2026-05-29): restituisce la versione PIÙ AGGIORNATA della clip
// dal project store (non lo snapshot catturato all'avvio del play). Serve perché l'operatore
// può cambiare nextAction/transitionType di una clip GIÀ in esecuzione: la decisione di fine
// brano (stop vs play_next) deve leggere il valore corrente, non quello di quando è partita.
const getFreshClipById = (clipId: string): AudioClip | undefined =>
    useProjectStore.getState().columns.flatMap(c => c.clips).find(c => c.id === clipId);

// GRAVE #6 (audit 2026-05-29): handle dei setTimeout di transizione (crossfade/segue) per clipId.
// Vanno cancellati in stopClip/stopAll, altrimenti un re-trigger rapido della stessa clip entro
// la durata del crossfade verrebbe fermato dal timeout della transizione precedente.
const _transitionTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
const clearTransitionTimeout = (clipId: string) => {
    const h = _transitionTimeouts.get(clipId);
    if (h) { clearTimeout(h); _transitionTimeouts.delete(clipId); }
};

// v1.10.23 (Automix Fase C2) — stato module-level del controller automix.
// _automixInFlight: anti doppio-pressione sul pulsantone TRANSIZIONE.
// _rateRampTimers: rampe di rientro del playbackRate a 1.0 (piano B.5) per clipId;
// si auto-fermano se la clip esce da activeClips (stop manuale / STOP ALL).
let _automixInFlight = false;
// v1.15.40 — FINESTRA DI CARICAMENTO (audit 2026-12-11). Mentre l'entrante di un mix
// si carica, l'uscente è già in fadingClipIds e l'entrante non è ancora in
// activeClips: per il resto del programma «non c'è nulla in onda». Un secondo
// comando in quell'istante faceva partire il primo brano della scaletta sopra il
// mix, o due brani insieme. Le guardie che seguono chiudono la finestra.
//  - _automixSeq: numero del passaggio corrente. STOP ALL lo avanza e libera subito
//    lo stato: il `finally` di un passaggio superato non tocca quello nuovo.
//  - LOAD_GUARD_MS: le guardie valgono per un tempo limitato. Un caricamento che non
//    torna mai (disco di rete fermo) non deve lasciare la colonna Music sorda ai
//    comandi: oltre questa soglia il passaggio è considerato fermo e il primo
//    comando che arriva lo abbandona (abortStaleMix) prima di essere eseguito.
let _automixSeq = 0;
let _automixStartedAt = 0;
let _musicLoadStartedAt = 0;
const LOAD_GUARD_MS = 8000;
const isMixLoading = (): boolean => _automixInFlight && (Date.now() - _automixStartedAt) < LOAD_GUARD_MS;
const AUTOMIX_RATE_RAMP_PER_SEC = 0.001; // 0.1%/s — inudibile; delta tipico 3% → ~30s
const _rateRampTimers = new Map<string, ReturnType<typeof setTimeout>>();
const clearRateRamp = (clipId: string) => {
    const h = _rateRampTimers.get(clipId);
    // setTimeout e setInterval condividono il pool di handle: clearInterval è
    // sicuro su entrambi (l'handle può essere l'uno o l'altro a seconda della fase).
    if (h) { clearInterval(h); _rateRampTimers.delete(clipId); }
};
const startRateRampBack = (clipId: string, delayMs: number) => {
    clearRateRamp(clipId);
    const t = setTimeout(() => {
        const TICK_MS = 250;
        const step = AUTOMIX_RATE_RAMP_PER_SEC * (TICK_MS / 1000);
        const iv = setInterval(() => {
            const st = useAudioStore.getState().activeClips[clipId];
            const pl = st?.player;
            if (!st || !pl?.getPlaybackRate || !pl.setPlaybackRate) { clearRateRamp(clipId); return; }
            const r = pl.getPlaybackRate();
            if (Math.abs(r - 1) <= step) {
                pl.setPlaybackRate(1);
                clearRateRamp(clipId);
                debugLog(`Automix: rate rientrato a 1.0 per ${st.clip.name}`, 'event');
                return;
            }
            pl.setPlaybackRate(r > 1 ? r - step : r + step);
        }, TICK_MS);
        _rateRampTimers.set(clipId, iv);
    }, delayMs);
    _rateRampTimers.set(clipId, t);
};

// GR-02 Fix: Mappa run-ID per evitare race condition in playClip.
// Ogni invocazione di playClip genera un UUID unico per clipId;
// se al ritorno dell'await load() il run-ID non corrisponde più,
// l'operazione è obsoleta (superata da un play successivo) e viene scartata.
// v1.4.9 (#3): stopClip/stopAll INVALIDANO le entry — prima un load in volo
// sopravviveva allo stop (Emergency Stop incluso) e l'audio partiva DOPO.
const playRunIds = new Map<string, string>();

// v1.4.9 (#3): i setTimeout del sequencer (avvio next/inserto/ripresa, 20ms) vanno
// tracciati e cancellati da stopAll — sopravvivevano all'Emergency Stop facendo
// partire la clip successiva subito dopo lo stop.
const _sequencerTimeouts = new Set<ReturnType<typeof setTimeout>>();
const scheduleSequencerPlay = (fn: () => void, delay = 20): void => {
    const h = setTimeout(() => { _sequencerTimeouts.delete(h); fn(); }, delay);
    _sequencerTimeouts.add(h);
};

// v1.4.10 (#17): preload della clip successiva. Il "gapless" caricava la next da disco
// SOLO al momento della transizione (await canplaythrough): su file grossi o storage
// lento il gap era udibile. Si tiene UN solo player precaricato (il sequenziale della
// clip in onda); playClip lo riusa se id+path corrispondono, altrimenti lo scarta.
let _preloadedNext: { clipId: string; path: string; player: IAudioPlayer } | null = null;
// v1.15.35 (L2): numero del preload più recente. Due preload in volo insieme (clip
// lanciate a breve distanza) si sovrascrivevano: il primo player caricato restava
// orfano, con il suo elemento <audio> e i nodi Web Audio mai rilasciati. Anche uno
// scarto (STOP ALL, take-over) arrivato durante il caricamento veniva ignorato.
// Ora un preload che termina dopo essere stato superato si libera da solo.
let _preloadSeq = 0;
const discardPreloadedNext = (): void => {
    _preloadSeq++;
    if (_preloadedNext) {
        _preloadedNext.player.cleanup();
        _preloadedNext = null;
    }
};
const preloadNextClip = async (currentClipId: string): Promise<void> => {
    const next = getNextClipInColumn(currentClipId);
    if (!next || next.isMissing || !next.path) return;
    if (_preloadedNext?.clipId === next.id && _preloadedNext.path === next.path) return;
    discardPreloadedNext();
    const seq = _preloadSeq;
    const p: IAudioPlayer = new StreamPlayer();
    try {
        await p.load(next.path);
        if (seq !== _preloadSeq) {
            p.cleanup(); // superato da un preload più recente o scartato nel frattempo
            return;
        }
        _preloadedNext = { clipId: next.id, path: next.path, player: p };
        debugLog(`AudioStore: Preload next ${next.name}`, 'info');
    } catch {
        p.cleanup(); // non fatale: al play si caricherà normalmente
    }
};

// v0.13.2 — Transition System
// Clip in fade-out per transizione: gestito come stato Zustand (v0.14.9)
// Esposto come fadingClipIds[] per permettere a ClipCard di mostrare il badge "FADING OUT".

// Durata fadeIn da applicare alla PROSSIMA clip avviata come parte di un crossfade.
// Viene letta una sola volta da playClip e poi azzerata (pattern one-shot).
let pendingCrossfadeFadeIn: number | null = null;

// v0.17.0 — Smart Mic: stato globale microfono, aggiornato da setMicActive().
// Variabile module-level (come pendingCrossfadeFadeIn) per essere accessibile
// da evaluateMix() che è definita fuori dal create() callback.
let _isMicActiveGlobal = false;

// === v1.3.21 — Rotazione PRE-SHOW (Jingle&Promo) — stato runtime (NON persistito) ===
// Filosofia: NON è automazione dello show (vedi docs/VISION.md). Vive solo nella
// PRE-SHOW: ogni X brani si inserisce a caso un jingle, ogni Y un promo, a fine
// brano seguendo le transizioni esistenti, mai sovrapposti. Gli intervalli sono
// persistiti su col-preshow.rotation; i contatori invece sono runtime (ripartono
// a ogni stopAll). Il jingle/promo lanciato da solo resta un normale asset.
let _jingleRotationCounter = 0;
let _promoRotationCounter = 0;
let _lastJingleId: string | null = null; // anti-repeat immediato
let _lastPromoId: string | null = null;
// Decisione di rotazione memoizzata per clip-sorgente PRE-SHOW. onPreEnd e il
// fallback di onEnded possono entrambi risolvere il "prossimo" per la stessa clip:
// la memo garantisce decisione unica (niente doppio incremento contatori né scelta
// random divergente). value=null → nessun inserto, prosegue la sequenza.
const _rotationDecisions = new Map<string, { inserts: AudioClip[]; resumeClipId: string } | null>();
// Coda inserti rimanenti dopo quello attualmente in onda + brano di ripresa playlist.
let _pendingInserts: AudioClip[] = [];
let _pendingResumeClipId: string | null = null;
let _activeInsertId: string | null = null; // id dell'inserto jingle/promo ora in onda
// v1.4.8 (#24): id del brano PRE-SHOW che ha originato l'inserto. Se la clip di
// ripresa viene cancellata durante l'inserto, il fallback è il sequenziale del
// sorgente (posizionale: con la clip rimossa, il next del sorgente è quella dopo).
let _pendingResumeSourceId: string | null = null;

// v1.4.8 (#10): clip-sorgente la cui transizione è GIÀ stata eseguita da
// onPreEnd/onOutroReached. Il fallback onEnded non deve rilanciare il next:
// se il next (inserto o brano corto) è più breve della coda di crossfade del
// sorgente, al suo termine risultava "non attivo" e veniva suonato DUE volte.
const _transitionFiredFor = new Set<string>();

/** v1.4.8 (#4/#11/#12): azzera lo stato inserto/ripresa pendente (non i contatori). */
const clearPendingInsertState = (reason: string): void => {
    if (_activeInsertId || _pendingResumeClipId || _pendingInserts.length > 0) {
        debugLog(`AudioStore: rotazione PRE-SHOW — stato inserto/ripresa azzerato (${reason})`, 'info');
    }
    _activeInsertId = null;
    _pendingInserts = [];
    _pendingResumeClipId = null;
    _pendingResumeSourceId = null;
};

/**
 * v1.4.8 (#2 rotazione): l'inserto deciso da resolvePreshowNext non è riuscito a
 * partire (file sparito dopo l'integrity check, load fallito). Senza recupero la
 * PRE-SHOW restava in silenzio con stato stale ("ghost resume" al successivo lancio
 * manuale della stessa clip). Drena la coda inserti o riprende la playlist.
 */
const recoverFromInsertFailure = (clipId: string): void => {
    if (_activeInsertId !== clipId) return;
    const queuedInserts = [..._pendingInserts];
    const resumeId = _pendingResumeClipId;
    const sourceId = _pendingResumeSourceId;
    clearPendingInsertState('inserto non riproducibile');
    while (queuedInserts.length > 0) {
        const cand = queuedInserts.shift()!;
        const freshCand = getFreshClipById(cand.id) ?? cand;
        if (freshCand.isMissing) continue;
        _activeInsertId = freshCand.id;
        _pendingInserts = queuedInserts;
        _pendingResumeClipId = resumeId;
        _pendingResumeSourceId = sourceId;
        debugLog(`AudioStore: Rotazione → inserto di riserva ${freshCand.name}`, 'event');
        scheduleSequencerPlay(() => useAudioStore.getState().playClip(freshCand, undefined, { machine: true }));
        return;
    }
    if (resumeId) {
        const resumeClip = getFreshClipById(resumeId);
        const target = (resumeClip && !resumeClip.isMissing)
            ? resumeClip
            : (sourceId ? getNextClipInColumn(sourceId) : null);
        if (target) {
            debugLog(`AudioStore: Rotazione → ripresa PRE-SHOW dopo inserto fallito: ${target.name}`, 'event');
            scheduleSequencerPlay(() => useAudioStore.getState().playClip(target, undefined, { machine: true }));
        } else {
            debugLog('AudioStore: Rotazione — nessuna clip di ripresa dopo inserto fallito', 'error');
        }
    }
};

/** Reset completo dello stato di rotazione (chiamato da stopAll). */
export const resetPreshowRotation = (): void => {
    _jingleRotationCounter = 0;
    _promoRotationCounter = 0;
    _rotationDecisions.clear();
    _pendingInserts = [];
    _pendingResumeClipId = null;
    _activeInsertId = null;
    _pendingResumeSourceId = null;
    // _lastJingleId/_lastPromoId non azzerati: l'anti-repeat può sopravvivere a uno stop.
};

/** Pesca a caso una clip dalla colonna indicata, evitando l'ultima usata (anti-repeat). */
export const pickRandomFromColumn = (colId: string, lastId: string | null): AudioClip | null => {
    const col = useProjectStore.getState().columns.find((c) => c.id === colId);
    if (!col || col.clips.length === 0) return null;
    // v1.4.8 (#13): escludi anche le clip ATTUALMENTE in onda — se la rotazione
    // pescava un jingle che l'operatore stava già suonando, playClip lo interpretava
    // come toggle-stop e lo troncava di colpo.
    const activeNow = useAudioStore.getState().activeClips;
    const candidates = col.clips.filter((c) => !c.isMissing && !activeNow[c.id]);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const pool = candidates.filter((c) => c.id !== lastId);
    const arr = pool.length > 0 ? pool : candidates;
    return arr[Math.floor(Math.random() * arr.length)];
};

/**
 * Decide il prossimo clip nella sequenza PRE-SHOW: il successivo sequenziale, oppure
 * (se scatta la rotazione) il primo inserto jingle/promo. La decisione è memoizzata
 * per clipId-sorgente così i due end-path restano coerenti. Imposta una sola volta lo
 * stato di coda/ripresa quando ci sono inserti. Per colonne ≠ PRE-SHOW ritorna il
 * sequenziale senza effetti collaterali.
 */
export const resolvePreshowNext = (currentClip: AudioClip, colId: string | null): AudioClip | null => {
    const sequentialNext = getNextClipInColumn(currentClip.id);
    if (colId !== 'col-preshow') return sequentialNext;

    // Non applicare rotazione durante la Preview Transizione (test, non on-air reale).
    if (useAudioStore.getState().previewingClipIds.includes(currentClip.id)) return sequentialNext;

    if (_rotationDecisions.has(currentClip.id)) {
        const d = _rotationDecisions.get(currentClip.id);
        return d ? d.inserts[0] : sequentialNext;
    }

    const preshowCol = useProjectStore.getState().columns.find((c) => c.id === 'col-preshow');
    const rot = preshowCol?.rotation;
    // Senza config o senza brano di ripresa (fine lista) non si inserisce nulla.
    if (!rot || !sequentialNext) {
        _rotationDecisions.set(currentClip.id, null);
        return sequentialNext;
    }

    const inserts: AudioClip[] = [];
    if (rot.jingleEnabled && rot.jingleEvery > 0) {
        _jingleRotationCounter++;
        if (_jingleRotationCounter >= rot.jingleEvery) {
            // v1.4.8 (#23): il contatore si azzera SOLO a pesca riuscita. Se la colonna
            // è vuota/tutta mancante lo slot resta "maturo" e si ritenta al prossimo
            // brano (prima: slot bruciato → "ogni 4" diventava silenziosamente "ogni 8").
            const j = pickRandomFromColumn('col-jingle', _lastJingleId);
            if (j) { _jingleRotationCounter = 0; inserts.push(j); _lastJingleId = j.id; }
        }
    }
    if (rot.promoEnabled && rot.promoEvery > 0) {
        _promoRotationCounter++;
        if (_promoRotationCounter >= rot.promoEvery) {
            const p = pickRandomFromColumn('col-promo', _lastPromoId);
            if (p) { _promoRotationCounter = 0; inserts.push(p); _lastPromoId = p.id; }
        }
    }

    if (inserts.length > 0) {
        _rotationDecisions.set(currentClip.id, { inserts, resumeClipId: sequentialNext.id });
        // Stato coda/ripresa impostato UNA volta (la memo evita la doppia entrata).
        _activeInsertId = inserts[0].id;
        _pendingInserts = inserts.slice(1);
        _pendingResumeClipId = sequentialNext.id;
        _pendingResumeSourceId = currentClip.id; // v1.4.8 (#24): per il fallback di ripresa
        debugLog(`AudioStore: Rotazione PRE-SHOW → ${inserts.map((c) => c.name).join(' + ')} prima di ${sequentialNext.name}`, 'event');
        return inserts[0];
    }
    _rotationDecisions.set(currentClip.id, null);
    return sequentialNext;
};

// GR-01 Fix: flag module-level che garantisce un solo interval attivo,
// anche con React 18 StrictMode (double-invoke in dev) o hot reload multipli.
let _progressLoopStarted = false;
// v1.2.27 (NEW-LI-03): handle al loop globale per consentire teardown deterministico
// in scenari di test/E2E (Vitest, Playwright) — vedi `destroyAudioStoreLoop()`.
let _progressLoopHandle: ReturnType<typeof setInterval> | null = null;

/** v1.2.27 (NEW-LI-03): teardown esplicito del loop di progress globale.
 *  Usato dai test e dall'unmount finale di App.tsx (idempotente). */
export function destroyAudioStoreLoop(): void {
    if (_progressLoopHandle !== null) {
        clearInterval(_progressLoopHandle);
        _progressLoopHandle = null;
    }
    _progressLoopStarted = false;
}

// ME-07 Fix: cache module-level per i parametri ducking di useSettingsStore.
// evaluateMix() è definita fuori da create() — non può usare hooks né chiamare
// getState() ad ogni invocazione. Subscribe aggiorna i valori ad ogni cambio settings.
let _duckingFactor = useSettingsStore.getState().duckingFactor;
let _duckingDuration = useSettingsStore.getState().duckingDuration;
useSettingsStore.subscribe((state) => {
    _duckingFactor = state.duckingFactor;
    _duckingDuration = state.duckingDuration;
});

export const useAudioStore = create<AudioStore>((set, get) => {

    // GR-01 Fix: avvia il loop di progresso una sola volta per lifetime del modulo.
    if (!_progressLoopStarted) {
        _progressLoopStarted = true;
        _progressLoopHandle = setInterval(() => {
            if (Object.keys(get().activeClips).length > 0) {
                get()._syncProgress();
            }
        }, 100);
    }

    // v1.15.40 — un passaggio «in preparazione» da più di LOAD_GUARD_MS è fermo: il
    // caricamento dell'entrante non è mai tornato (disco di rete bloccato, unità in
    // pausa). Lo si abbandona: l'uscente torna un normale brano in onda (era solo
    // marcato, la dissolvenza non era partita), il caricamento appeso viene
    // invalidato, e il passaggio superato — se mai si risveglia — trova un numero di
    // passaggio diverso e non tocca più nulla.
    const abortStaleMix = (why: string): void => {
        const stale = get().mixInFlight;
        _automixSeq++;
        _automixInFlight = false;
        if (stale) playRunIds.delete(stale.to);
        set(state => ({
            mixInFlight: null,
            fadingClipIds: stale ? state.fadingClipIds.filter(id => id !== stale.from) : state.fadingClipIds,
        }));
        debugLog(`Automix: passaggio in preparazione abbandonato — ${why}`, 'error');
    };

    return {
        activeClips: {},
        onAirStartTime: null,
        fadingClipIds: [],
        previewingClipIds: [],
        isMicActive: false,
        playoutLog: [],
        clearPlayoutLog: () => set({ playoutLog: [] }),
        mixMode: false,
        setMixMode: (on: boolean) => set({ mixMode: !!on }),
        lastAutomix: null,
        mixInFlight: null,
        isMusicStartPending: () => {
            if (isMixLoading()) return true;
            if ((Date.now() - _musicLoadStartedAt) >= LOAD_GUARD_MS) return false;
            const active = get().activeClips;
            for (const id of playRunIds.keys()) {
                if (!active[id] && getColumnForClip(id) === 'col-music') return true;
            }
            return false;
        },
        isClipLoading: (clipId: string) => playRunIds.has(clipId) && !get().activeClips[clipId],
        requestMixNext: () => {
            if (get().isMusicStartPending()) return { outcome: 'ignored' as const };
            const clips = useProjectStore.getState().columns.find(c => c.type === 'music')?.clips ?? [];
            const st = get();
            // Con un passaggio fermo oltre la soglia l'uscente è ancora marcato in uscita:
            // resta lui il brano in onda (vedi findMixOnAir), non «nessuno».
            const onAir = findMixOnAir(clips, id => !!st.activeClips[id], st.fadingClipIds, st.mixInFlight);
            const next = findMixNext(clips, onAir?.id ?? null);
            if (!next) return { outcome: 'end' as const };
            if (onAir) void get().automixTransition(onAir.id, next.id);
            else void get().playClip(next);
            return { outcome: onAir ? 'mix' as const : 'start' as const, clip: next };
        },

        playClip: async (clipArg: AudioClip, velocityGain?: number, opts?: { machine?: boolean }) => {
            const currentStore = get();

            // v1.4.6 (#15): consumo one-shot dell'override fadeIn del crossfade QUI,
            // prima di qualunque early-return (file mancante / toggle-stop). Se questo
            // lancio abortisce, l'override NON deve restare armato: la prossima clip
            // qualsiasi (anche di un'altra colonna) partirebbe quasi muta con un
            // fade-in di crossfadeDuration mai richiesto.
            const fadeInOverride = pendingCrossfadeFadeIn;
            pendingCrossfadeFadeIn = null;

            // v1.3.21: una nuova riproduzione di questa clip invalida una eventuale
            // decisione di rotazione memoizzata su di essa (al replay i contatori vanno
            // rivalutati). Entro una singola transizione di fine brano la memo resta.
            _rotationDecisions.delete(clipArg.id);
            // v1.4.8 (#10): idem per il marcatore "transizione già eseguita".
            _transitionFiredFor.delete(clipArg.id);

            // FRESH DATA FETCH
            const { columns } = useProjectStore.getState();
            const freshClip = columns.flatMap(col => col.clips).find(c => c.id === clipArg.id) || clipArg;
            const columnId = getColumnForClip(freshClip.id);

            // v1.4.3 — Omologazione loudness: misura lazy (fire-and-forget) se non ancora fatta.
            // La riproduzione corrente usa il valore già cachato (1.0 se assente); le successive
            // usano la misura. Self-healing anche per clip caricate da .lmp vecchi.
            void ensureLoudnessMeasured(freshClip);
            const loudnessGain = computeLoudnessGain(freshClip);

            // MIDI velocity scaling + omologazione loudness: scala il volume senza toccare lo store
            const baseVolume = velocityGain !== undefined
                ? freshClip.volume * velocityGain
                : freshClip.volume;
            const effectiveVolume = Math.max(0, Math.min(1.5, baseVolume * loudnessGain));
            let effectiveClip = effectiveVolume !== freshClip.volume
                ? { ...freshClip, volume: effectiveVolume }
                : freshClip;

            // Integrity Guard (v0.14.2): blocca playback per file mancanti
            if (freshClip.isMissing) {
                debugLog(`AudioStore: PlayClip bloccato — file mancante: ${freshClip.path}`, 'error');
                // v1.4.8 (#2 rotazione): se era l'inserto deciso dalla rotazione,
                // recupera (prossimo inserto in coda o ripresa playlist).
                recoverFromInsertFailure(freshClip.id);
                return;
            }

            // v1.2.23 (NEW-ME-02): se la clip è già attiva, comportati come "toggle stop"
            // e ritorna SUBITO, prima della conflict resolution di colonna. Senza questo
            // check anticipato, una chiamata doppia (doppio-click o MIDI Note duplicata)
            // fermava prima le clip in conflitto della colonna, lasciandola silenziosa.
            if (currentStore.activeClips[freshClip.id]) {
                debugLog(`AudioStore: PlayClip toggle-stop su ${freshClip.name} (già attiva)`, 'info');
                currentStore.stopClip(freshClip.id);
                return;
            }

            // v1.15.40 — MIX IN PREPARAZIONE. L'entrante di un mix si sta caricando: un
            // altro brano Music lanciato a mano in questo istante non trovava «nessuno in
            // onda» (l'uscente è già marcato in uscita, l'entrante non è ancora attivo) e
            // partiva per conto suo, sopra il mix. Ora il gesto viene ignorato: la
            // finestra dura quanto il caricamento, e a mix avviato il comando successivo
            // trova l'entrante in onda. Restano possibili: fermare un brano in onda
            // (ramo qui sopra) e annullare l'entrante con un secondo gesto su di lui
            // (ramo qui sotto, regola 1.4.9) — in quel caso l'uscente resta in onda.
            // La protezione vale solo finché c'è un mix da proteggere: l'uscente ancora in
            // onda e il caricamento partito da poco. Se l'uscente nel frattempo è finito o
            // è stato fermato (caricamento lento, brano agli ultimi secondi) in onda non
            // c'è più nulla: il brano che l'operatore lancia adesso è un soccorso e deve
            // partire. Lo stesso se il caricamento è fermo da più di LOAD_GUARD_MS. In
            // entrambi i casi il passaggio si abbandona e l'entrante appeso viene scartato.
            if (!opts?.machine && columnId === 'col-music' && _automixInFlight) {
                const pendingMix = get().mixInFlight;
                const outgoingOnAir = !!pendingMix && !!get().activeClips[pendingMix.from];
                if (isMixLoading() && outgoingOnAir) {
                    if (!playRunIds.has(freshClip.id)) {
                        debugLog(`AudioStore: PlayClip ignorato per ${freshClip.name} — un passaggio è in preparazione`, 'info');
                        return;
                    }
                } else {
                    abortStaleMix(outgoingOnAir ? 'il caricamento del brano entrante non è mai tornato' : 'il brano uscente non è più in onda');
                }
            }

            // v1.4.9 (#21): la clip non è ancora attiva ma ha un load IN VOLO (primo
            // click/hotkey/MIDI di pochi istanti fa): il secondo gesto OPERATORE annulla
            // il lancio. Prima veniva di fatto ignorato (il primo run veniva scartato dal
            // run-ID ma il secondo partiva comunque) — l'operatore che premeva due volte
            // per annullare se la ritrovava in onda. I lanci macchina (transizioni,
            // rotazione) NON annullano: sostituiscono il run come prima.
            if (!opts?.machine && playRunIds.has(freshClip.id)) {
                playRunIds.delete(freshClip.id);
                debugLog(`AudioStore: PlayClip annullato durante il caricamento di ${freshClip.name}`, 'info');
                return;
            }

            // v1.15.37 — MODALITÀ MIX. Con la vista MIX aperta, un brano della colonna
            // Music lanciato a mano mentre un altro brano Music è in onda NON lo taglia:
            // si passa con lo stesso mix del pulsante TRANSIZIONE (a tempo se i BPM lo
            // consentono, altrimenti crossfade). Vale per ogni ingresso, perché passano
            // tutti di qui: clic sulla card, tasto, nota MIDI, PLAY dal telefono.
            // Restano fuori i lanci macchina (la transizione stessa, play_next,
            // rotazione) — altrimenti automixTransition richiamerebbe se stessa.
            if (!opts?.machine && currentStore.mixMode && columnId === 'col-music') {
                const onAir = Object.values(currentStore.activeClips).find(ac =>
                    ac.clip.id !== freshClip.id
                    && getColumnForClip(ac.clip.id) === 'col-music'
                    // v1.15.40: stato corrente, non la fotografia di inizio funzione —
                    // abortStaleMix qui sopra può aver appena tolto il marcatore.
                    && !get().fadingClipIds.includes(ac.clip.id)
                );
                if (onAir) {
                    debugLog(`AudioStore: MODALITÀ MIX — ${onAir.clip.name} → ${freshClip.name} (mix invece del taglio)`, 'event');
                    const result = await get().automixTransition(onAir.clip.id, freshClip.id);
                    if (result.mode === 'skipped') {
                        debugLog(`AudioStore: MODALITÀ MIX — passaggio non eseguito: ${result.reason ?? 'stato non valido'}`, 'error');
                    }
                    return;
                }
            }

            debugLog(`AudioStore: PlayClip ${freshClip.name} (Next: ${freshClip.nextAction}, Behavior: ${freshClip.behavior})`, 'event');

            // v1.4.14 (#1/#5) — rivisto 2026-06-30: TAKE-OVER. Un asset/jingle/spot NON
            // in loop, lanciato a mano dall'operatore, ha priorità su TUTTO: ferma di
            // colpo (nessuna dissolvenza) ogni clip in onda, poi prende il posto a
            // volume pieno.
            // ECCEZIONI che SOPRAVVIVONO al take-over:
            //  - la colonna FX (col-sfx) — sempre;
            //  - i SOTTOFONDI in LOOP, MA SOLO se il take-over arriva da JINGLE/PROMO:
            //    un jingle/spot NON ferma il bed, lo ABBASSA a zero (regola di mix A3) e
            //    il bed torna con rialzo sfumato a fine jingle. Invece lo SHOW ASSET
            //    (col-assets = "sigla finale") FERMA il loop, perché è l'azione con cui
            //    l'operatore chiude davvero il sottofondo (decisione 2026-06-30).
            //  - (la clip stessa, ovviamente, non si ferma).
            // Distinzioni volute:
            //  - solo NON-loop scatena il take-over (avviare un bed in loop non azzera
            //    la regia: è un sottofondo che si appoggia a ciò che è già in onda);
            //  - solo gesti OPERATORE (!machine): rotazione PRE-SHOW e transizioni
            //    play_next continuano a usare le loro regole (in rotazione PRE-SHOW
            //    tutto funziona normalmente: un inserto jingle rientra nella playlist);
            //  - col-jingle e col-promo (= "SPOT") seguono la stessa regola dei jingle.
            const isTakeover = !opts?.machine
                && (columnId === 'col-assets' || columnId === 'col-jingle' || columnId === 'col-promo')
                && !freshClip.isLooping;
            const isAssetSigla = columnId === 'col-assets'; // la sigla che chiude il loop
            if (isTakeover) {
                Object.values(currentStore.activeClips).forEach(ac => {
                    if (ac.clip.id === freshClip.id) return;
                    if (getColumnForClip(ac.clip.id) === 'col-sfx') return; // FX = sempre esente
                    // jingle/promo NON fermano i sottofondi in loop: li abbassa il mix (A3)
                    // e tornano a fine jingle. Solo lo SHOW ASSET (sigla finale) li chiude.
                    if (!isAssetSigla) {
                        const liveLoop = getFreshClipById(ac.clip.id)?.isLooping ?? ac.clip.isLooping;
                        if (liveLoop) return;
                    }
                    get().stopClip(ac.clip.id);
                });
                discardPreloadedNext();     // soundscape azzerato: il preload non serve più
                resetPreshowRotation();     // l'operatore prende il comando
            }

            // PRE-SHOW LOGIC: Stop Pre-Show if starting Show Assets
            if (!isTakeover && columnId === 'col-assets') {
                const preShowClips = Object.values(currentStore.activeClips).filter(ac =>
                    getColumnForClip(ac.clip.id) === 'col-preshow'
                );
                if (preShowClips.length > 0) {
                    debugLog('AudioStore: Automatically stopping Pre-Show for Show Asset', 'info');
                    // G7 Fix: usa get() invece di currentStore (riferimento potenzialmente stale)
                    preShowClips.forEach(ac => get().stopClip(ac.clip.id));
                }
                // v1.3.21: l'operatore prende il comando dello show → annulla qualsiasi
                // ripresa rotazione pendente (un eventuale inserto jingle/promo ancora in
                // onda finirà senza far ripartire la PRE-SHOW sotto lo show).
                resetPreshowRotation();
            }

            // v1.4.8 (#12): lancio MANUALE di una clip PRE-SHOW mentre un inserto della
            // rotazione è in onda → l'operatore sceglie il punto della playlist: l'inserto
            // viene fermato e la ripresa pendente annullata (lo stop dell'inserto azzera
            // lo stato — vedi stopClip). Prima l'inserto continuava sopra la clip scelta
            // e a fine inserto la macchina la fermava per riprendere la sequenza vecchia.
            // Nota: i lanci macchina (inserto successivo/ripresa) avvengono solo quando
            // _activeInsertId è già stato gestito, quindi qui è sempre un gesto operatore.
            if (columnId === 'col-preshow' && _activeInsertId && _activeInsertId !== freshClip.id) {
                debugLog('AudioStore: lancio manuale PRE-SHOW durante inserto rotazione — inserto fermato', 'info');
                get().stopClip(_activeInsertId);
            }

            // v1.4.8 (#11): lanciare musica o voce = lo show prende il comando. Una
            // ripresa PRE-SHOW pendente non deve più scattare sotto lo show (prima solo
            // col-assets la annullava). SFX e jingle/promo manuali NON annullano
            // (compatibili col riempitivo PRE-SHOW). L'eventuale inserto ancora in onda
            // finisce senza ripresa (con musica attiva viene comunque azzerato dalla
            // Music Dominance di evaluateMix).
            if (columnId === 'col-music' || columnId === 'col-voice') {
                clearPendingInsertState(`lancio manuale da ${columnId}`);
            }

            // Handle Intra-Column Conflict
            // v1.4.14 (#1/#5): saltato sotto take-over — ha già fermato tutto tranne FX.
            // 2026-06-30: la colonna SFX/CARTWALL è ESENTE dal conflitto intra-colonna →
            // POLIFONIA. Più effetti possono suonare insieme (applauso + risata + stinger):
            // lanciare un secondo SFX non ferma più il primo. Decisione operatore.
            if (!isTakeover && columnId && columnId !== 'col-sfx') {
                // Find active clips in same column
                const sameColumnClips = Object.values(currentStore.activeClips).filter(ac => {
                    const acColId = getColumnForClip(ac.clip.id);
                    return acColId === columnId && ac.clip.id !== freshClip.id;
                });

                // v1.15.15: rimosso il ramo `behavior === 'stacco'` (sopprimeva-e-ripristinava
                // le clip della stessa colonna invece di fermarle). Il motore ignora il flag:
                // il conflitto intra-colonna ferma sempre le altre clip.
                // v0.13.2: le clip in transizione (crossfade/segue) vengono saltate —
                // il loro fade-out e stopClip sono già schedulati dal transition handler.
                sameColumnClips
                    .filter(ac => !get().fadingClipIds.includes(ac.clip.id))
                    .forEach(ac => {
                        currentStore.stopClip(ac.clip.id);
                    });

                // v1.15.40: il conflitto vale anche per le clip della stessa colonna
                // ancora IN CARICAMENTO. Prima erano invisibili (non sono in
                // activeClips): due brani lanciati a mano a breve distanza andavano in
                // onda insieme, a volume pieno. L'ultimo gesto dell'operatore vince: il
                // caricamento precedente viene invalidato e scartato al suo ritorno
                // (stesso meccanismo di stopClip, v1.4.9 #3). Solo per i gesti
                // dell'operatore: un lancio macchina non annulla ciò che lui ha chiesto.
                if (!opts?.machine) {
                    for (const pendingId of Array.from(playRunIds.keys())) {
                        if (pendingId === freshClip.id || get().activeClips[pendingId]) continue;
                        if (getColumnForClip(pendingId) !== columnId) continue;
                        // L'inserto della rotazione PRE-SHOW ha il suo stato (coda, ripresa):
                        // scartarne il caricamento qui lo lascerebbe appeso. Resta com'era.
                        if (pendingId === _activeInsertId) continue;
                        playRunIds.delete(pendingId);
                        debugLog(`AudioStore: caricamento di ${getFreshClipById(pendingId)?.name ?? pendingId} annullato — sostituito da ${freshClip.name}`, 'info');
                    }
                }
            }

            // GR-02 Fix: registra run-ID univoco prima del load asincrono.
            // v1.2.27 (NEW-LI-04): crypto.randomUUID per evitare collisioni rare su sessioni lunghe
            const runId = crypto.randomUUID();
            playRunIds.set(freshClip.id, runId);
            if (columnId === 'col-music') _musicLoadStartedAt = Date.now(); // v1.15.40: vedi isMusicStartPending

            // v1.4.10 (#17): riusa il player precaricato se è proprio questa clip
            // (gapless senza buco di I/O). Altrimenti player nuovo come sempre.
            let usedPreload = false;
            let player: IAudioPlayer;
            if (_preloadedNext && _preloadedNext.clipId === freshClip.id && _preloadedNext.path === freshClip.path) {
                player = _preloadedNext.player;
                _preloadedNext = null;
                usedPreload = true;
                debugLog(`AudioStore: Avvio da preload per ${freshClip.name}`, 'info');
            } else {
                player = new StreamPlayer();
            }

            try {
                // Audio Routing
                const targetBus = getBusForType(freshClip.type);
                player.setBus(targetBus);

                // Apply Settings
                // v0.13.2: se è stato richiesto un crossfade, sovrascriamo il fadeIn
                // della clip entrante con la durata del crossfade (one-shot, consumato
                // in cima a playClip — v1.4.6 #15).
                player.updateSettings(
                    fadeInOverride !== null
                        ? { ...effectiveClip, fadeIn: fadeInOverride }
                        : effectiveClip
                );

                // v0.13.2 — Helper per applicare la transizione corretta tra clip in sequenza.
                // Legge il tipo di transizione dalla clip corrente (override) o dal default globale.
                const applyTransitionAndPlayNext = (clipId: string) => {
                    // v1.15.40 (audit 2026-12-11): questa clip sta già uscendo con un MIX,
                    // o il mix che la porta fuori è in preparazione. La sua catena
                    // play_next non deve scattare: negli ultimi secondi lanciava il brano
                    // successivo della colonna sopra quello scelto dall'operatore, e la
                    // risoluzione dei conflitti tagliava quest'ultimo. Mix riuscito →
                    // marcatore «transizione già eseguita» (lo mette automixTransition);
                    // mix ancora in preparazione → si esce soltanto: se poi l'entrante non
                    // parte, il ripiego a fine brano (onEnded) fa proseguire la catena.
                    if (_transitionFiredFor.has(clipId)) return;
                    if (get().mixInFlight?.from === clipId) return;
                    // Live-edit: leggi nextAction/transitionType dal project store (valore corrente),
                    // con fallback allo snapshot dell'active clip se non più presente nel progetto.
                    const currentClip = getFreshClipById(clipId) ?? get().activeClips[clipId]?.clip;
                    if (!currentClip || currentClip.nextAction !== 'play_next') return;

                    // v1.3.21: in PRE-SHOW il "prossimo" può essere un inserto jingle/promo
                    // (rotazione). resolvePreshowNext è la stessa decisione usata dal fallback
                    // di onEnded (memoizzata per coerenza). Fuori dalla PRE-SHOW = sequenziale.
                    const colId = getColumnForClip(currentClip.id);
                    const nextClip = resolvePreshowNext(currentClip, colId);
                    if (!nextClip) return;

                    // v1.4.7 (#5): se la clip successiva è GIÀ in onda (lanciata a mano
                    // dall'operatore, o in loop), NON chiamare playClip: il toggle-stop
                    // la spegnerebbe → dead air totale. La clip corrente finisce con la
                    // sua fine naturale (il suo fade interno è già armato dal player).
                    // v1.4.8 (#10): la transizione è comunque considerata GESTITA — il
                    // fallback onEnded non deve rilanciare il next (se nel frattempo
                    // fosse finito, verrebbe suonato di nuovo a sorpresa).
                    if (get().activeClips[nextClip.id]) {
                        debugLog(`AudioStore: Transizione saltata — ${nextClip.name} è già in onda`, 'info');
                        _transitionFiredFor.add(clipId);
                        return;
                    }

                    // v0.16.5: se la clip corrente è in preview, anche la clip successiva
                    // viene tracciata come preview (hasPlayed non deve essere settato).
                    if (get().previewingClipIds.includes(clipId)) {
                        set(state => ({ previewingClipIds: [...state.previewingClipIds, nextClip.id] }));
                    }

                    const { crossfadeDuration, segueDuration } = useSettingsStore.getState();
                    // v1.4.7 (#7/#8): risoluzione centralizzata (gestisce anche la stringa
                    // 'default' dei .lmp pre-1.4.7 e il fallback fuori PRE-SHOW).
                    const effectiveType = resolveTransitionType(currentClip, colId);

                    debugLog(`AudioStore: Transition [${effectiveType}] ${currentClip.name} → ${nextClip.name}`, 'event');

                    // v1.4.8 (#10): transizione eseguita QUI — il fallback onEnded di questa
                    // clip non deve rilanciare il next. Senza questo marcatore, un next più
                    // corto della coda di crossfade del sorgente (jingle 3s con crossfade 5s)
                    // risultava "non più attivo" all'onEnded del sorgente e veniva suonato
                    // una SECONDA volta sopra la clip di ripresa.
                    _transitionFiredFor.add(clipId);

                    if (effectiveType === 'crossfade') {
                        const currentPlayer = get().activeClips[clipId]?.player;
                        if (currentPlayer) {
                            set(state => ({ fadingClipIds: [...state.fadingClipIds, clipId] }));
                            currentPlayer.fadeTo(0, crossfadeDuration);
                            clearTransitionTimeout(clipId);
                            _transitionTimeouts.set(clipId, setTimeout(() => {
                                _transitionTimeouts.delete(clipId);
                                get().stopClip(clipId);
                                set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== clipId) }));
                            }, crossfadeDuration + 200));
                        }
                        // Imposta il fadeIn one-shot per la clip entrante
                        pendingCrossfadeFadeIn = crossfadeDuration;
                        get().playClip(nextClip, undefined, { machine: true });

                    } else if (effectiveType === 'segue') {
                        const currentPlayer = get().activeClips[clipId]?.player;
                        if (currentPlayer) {
                            set(state => ({ fadingClipIds: [...state.fadingClipIds, clipId] }));
                            // Segue usa la propria durata (fade-out rapido, entrante a pieno volume subito)
                            currentPlayer.fadeTo(0, segueDuration);
                            clearTransitionTimeout(clipId);
                            _transitionTimeouts.set(clipId, setTimeout(() => {
                                _transitionTimeouts.delete(clipId);
                                get().stopClip(clipId);
                                set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== clipId) }));
                            }, segueDuration + 200));
                        }
                        // La clip entrante parte subito a volume pieno (nessun fade-in forzato)
                        get().playClip(nextClip, undefined, { machine: true });

                    } else {
                        // gapless: comportamento esistente — la clip precedente viene fermata
                        // dalla conflict resolution di playClip in modo immediato.
                        get().playClip(nextClip, undefined, { machine: true });
                    }
                };

                // Sequencer Logic
                player.onPreEnd((clipId) => {
                    // v1.4.8 (#9): l'inserto della rotazione non segue MAI la propria
                    // play_next (una clip trascinata da PRE-SHOW a JINGLE conserva
                    // nextAction='play_next' — moveClip preserva i campi): senza guardia
                    // partiva ANCHE il jingle successivo della colonna, in doppio con la
                    // ripresa PRE-SHOW gestita da onEnded.
                    if (_activeInsertId === freshClip.id) return;
                    // Live-edit: legge il valore corrente di nextAction (l'operatore può averlo
                    // cambiato a clip già in esecuzione).
                    const live = getFreshClipById(freshClip.id) ?? freshClip;
                    // v1.4.11 (#27): il loop vince su play_next — la clip in loop non
                    // transiziona mai (prima la transizione partiva e il suo timeout
                    // uccideva il loop al secondo giro). Disattivando il loop in corsa
                    // la catena riprende alla fine del giro.
                    if (live.isLooping) return;
                    // Gapless: la clip termina naturalmente, onEnded gestirà il play_next
                    if (live.nextAction !== 'play_next') return;
                    // Se c'è un Outro Marker, onOutroReached gestirà la transizione
                    if ((live.outroMarker || 0) > 0) return;
                    applyTransitionAndPlayNext(clipId);
                });

                player.onIntroReached((clipId) => {
                    const clipName = get().activeClips[clipId]?.clip.name || 'Unknown';
                    debugLog(`🎤 Intro Ended for ${clipName} (Markers)`, 'event');
                });

                // v1.4.10 (#20): errore media a riproduzione in corso (drive scollegato,
                // file corrotto a metà). Prima: clip "zombie" in activeClips, catena
                // play_next ferma → dead air finché l'operatore non se ne accorgeva.
                // Ora: stop pulito + avanzamento alla prossima clip / recupero rotazione.
                player.onPlaybackError?.(() => {
                    // Errori in fase di load: gestiti dal reject di load() (catch sotto).
                    if (!get().activeClips[freshClip.id]) return;
                    debugLog(`AudioStore: Errore media su ${freshClip.name} in onda — stop e avanzamento`, 'error');

                    const wasActiveInsert = _activeInsertId === freshClip.id;
                    const queuedInserts = wasActiveInsert ? [..._pendingInserts] : [];
                    const queuedResumeId = wasActiveInsert ? _pendingResumeClipId : null;
                    const queuedSourceId = wasActiveInsert ? _pendingResumeSourceId : null;
                    const transitionAlreadyFired = _transitionFiredFor.delete(freshClip.id);

                    get().stopClip(freshClip.id);

                    if (wasActiveInsert) {
                        // ripristina lo stato catturato (stopClip lo ha azzerato) e usa
                        // il recupero standard della rotazione.
                        _activeInsertId = freshClip.id;
                        _pendingInserts = queuedInserts;
                        _pendingResumeClipId = queuedResumeId;
                        _pendingResumeSourceId = queuedSourceId;
                        recoverFromInsertFailure(freshClip.id);
                        return;
                    }
                    if (transitionAlreadyFired) return; // la next è già partita
                    const live = getFreshClipById(freshClip.id) ?? freshClip;
                    if (live.nextAction === 'play_next') {
                        const nextClip = resolvePreshowNext(live, getColumnForClip(freshClip.id));
                        if (nextClip && !get().activeClips[nextClip.id]) {
                            debugLog(`AudioStore: Avanzamento dopo errore → ${nextClip.name}`, 'event');
                            scheduleSequencerPlay(() => get().playClip(nextClip, undefined, { machine: true }));
                        }
                    }
                });

                player.onOutroReached((clipId) => {
                    // v1.4.8 (#9): guardia inserto — vedi onPreEnd.
                    if (_activeInsertId === freshClip.id) return;
                    // Live-edit: nextAction corrente dal project store.
                    const currentClip = getFreshClipById(freshClip.id) ?? get().activeClips[clipId]?.clip;
                    if (!currentClip) return;
                    // v1.4.11 (#27): il loop vince su play_next — vedi onPreEnd.
                    if (currentClip.isLooping) return;
                    debugLog(`🔊 Outro Reached for ${currentClip.name}`, 'info');
                    if (currentClip.nextAction === 'play_next') {
                        applyTransitionAndPlayNext(clipId);
                    }
                });

                player.onEnded(() => {
                    debugLog(`AudioStore: Ended ${freshClip.name}`, 'info');

                    // v1.4.8 (#4/#10): cattura lo stato di rotazione e il marcatore
                    // transizione PRIMA di stopClip — stopClip azzera lo stato inserto
                    // (è il comportamento corretto per gli stop manuali/takeover) e qui
                    // dobbiamo distinguere la FINE NATURALE, che invece deve riprendere.
                    const wasActiveInsert = _activeInsertId === freshClip.id;
                    const queuedInserts = wasActiveInsert ? [..._pendingInserts] : [];
                    const queuedResumeId = wasActiveInsert ? _pendingResumeClipId : null;
                    const queuedSourceId = wasActiveInsert ? _pendingResumeSourceId : null;
                    const transitionAlreadyFired = _transitionFiredFor.delete(freshClip.id);

                    get().stopClip(freshClip.id);

                    // v1.3.21: ripresa rotazione. Se la clip che è finita era l'inserto
                    // jingle/promo attualmente in onda, suona il prossimo inserto in coda
                    // (collisione jingle+promo) oppure riprende la playlist PRE-SHOW dal brano
                    // che era stato messo da parte. Ritorno alla musica gapless (taglio pulito).
                    if (wasActiveInsert) {
                        // v1.4.8 (#25): re-check della config — se l'operatore ha disattivato
                        // jingle/promo mentre la coda era pendente, gli inserti della
                        // categoria disattivata vengono saltati.
                        const rot = useProjectStore.getState().columns.find((c) => c.id === 'col-preshow')?.rotation;
                        while (queuedInserts.length > 0) {
                            const nextInsert = queuedInserts.shift()!;
                            const insCol = getColumnForClip(nextInsert.id);
                            const stillEnabled = insCol === 'col-jingle' ? !!rot?.jingleEnabled
                                : insCol === 'col-promo' ? !!rot?.promoEnabled
                                : true;
                            if (!stillEnabled) {
                                debugLog(`AudioStore: Rotazione — inserto ${nextInsert.name} saltato (categoria disattivata)`, 'info');
                                continue;
                            }
                            const freshInsert = getFreshClipById(nextInsert.id) ?? nextInsert;
                            if (freshInsert.isMissing) {
                                debugLog(`AudioStore: Rotazione — inserto ${nextInsert.name} saltato (file mancante)`, 'error');
                                continue;
                            }
                            _activeInsertId = freshInsert.id;
                            _pendingInserts = queuedInserts;
                            _pendingResumeClipId = queuedResumeId;
                            _pendingResumeSourceId = queuedSourceId;
                            debugLog(`AudioStore: Rotazione → inserto successivo ${freshInsert.name}`, 'event');
                            scheduleSequencerPlay(() => get().playClip(freshInsert, undefined, { machine: true }));
                            return;
                        }
                        if (queuedResumeId) {
                            const resumeClip = getFreshClipById(queuedResumeId);
                            // v1.4.8 (#24): clip di ripresa cancellata/mancante durante
                            // l'inserto → fallback al sequenziale del brano sorgente
                            // (posizionale: con la clip rimossa, il next del sorgente è
                            // ora la clip che la seguiva).
                            const target = (resumeClip && !resumeClip.isMissing)
                                ? resumeClip
                                : (queuedSourceId ? getNextClipInColumn(queuedSourceId) : null);
                            if (target) {
                                debugLog(`AudioStore: Rotazione → ripresa PRE-SHOW ${target.name}`, 'event');
                                scheduleSequencerPlay(() => get().playClip(target, undefined, { machine: true }));
                            } else {
                                debugLog('AudioStore: Rotazione — clip di ripresa non disponibile, playlist PRE-SHOW ferma', 'error');
                            }
                        }
                        return; // l'inserto non segue la logica play_next standard
                    }

                    // Live-edit: legge nextAction/transitionType correnti — se l'operatore ha
                    // cambiato la clip in corsa da 'stop' a 'play_next', la modifica vale comunque.
                    const live = getFreshClipById(freshClip.id) ?? freshClip;
                    if (live.nextAction === 'play_next') {
                        // v1.4.8 (#10): se onPreEnd/onOutroReached hanno GIÀ eseguito la
                        // transizione, questo fallback non deve rilanciare il next — con un
                        // next più corto della coda di crossfade risultava già terminato
                        // ("non attivo") e veniva suonato una seconda volta.
                        if (transitionAlreadyFired) {
                            debugLog(`AudioStore: Fallback onEnded saltato per ${freshClip.name} (transizione già eseguita)`, 'info');
                            return;
                        }
                        const transition = resolveTransitionType(live, getColumnForClip(freshClip.id));

                        // Gapless o Fallback: Se non è ancora partita la prossima clip, falla partire ora.
                        // v1.3.21: usa la stessa decisione di rotazione di onPreEnd (memoizzata) così,
                        // se la rotazione ha già avviato un inserto, qui non si avvia il brano sequenziale
                        // (doppio avvio) — la guardia isNextAlreadyActive lo riconosce come già attivo.
                        const colId = getColumnForClip(freshClip.id);
                        const nextClip = resolvePreshowNext(live, colId);
                        if (nextClip) {
                            const isNextAlreadyActive = Object.values(get().activeClips).some(ac => ac.clip.id === nextClip.id);
                            if (!isNextAlreadyActive) {
                                debugLog(`AudioStore: Sequencer Play Next (${transition} at End)`, 'event');
                                scheduleSequencerPlay(() => get().playClip(nextClip, undefined, { machine: true }));
                            }
                        }
                    }
                });

                // v1.4.10 (#17): se il player viene dal preload il file è già pronto.
                if (!usedPreload) {
                    await player.load(freshClip.path);
                }

                // GR-02 Fix: verifica che questa operazione di load sia ancora la più recente.
                // (v1.4.9 #3: vale anche per stop arrivati durante il load — entry rimossa.)
                if (playRunIds.get(freshClip.id) !== runId) {
                    debugLog(`AudioStore: Load obsoleto scartato per ${freshClip.name} (runId ${runId})`, 'info');
                    player.cleanup();
                    return;
                }

                // v1.15.35 (M1): clip senza durata. Fino alla 1.15.34 i file trascinati in
                // JINGLE e PROMO non la ricevevano mai (loadClip la scriveva sulla colonna
                // SHOW ASSETS, vedi sotto): in onda il banner IN ONDA mostrava -00:00 rosso
                // lampeggiante per tutto il jingle e la card restava a 00:00. Il file è
                // appena stato caricato, quindi la durata è nota: la si prende da qui e si
                // ripara anche il progetto (scrittura di runtime, non sporca il progetto).
                const loadedDuration = player.getDuration();
                if (!(freshClip.duration > 0) && Number.isFinite(loadedDuration) && loadedDuration > 0) {
                    effectiveClip = { ...effectiveClip, duration: loadedDuration };
                    if (columnId) {
                        useProjectStore.getState().updateClip(columnId, freshClip.id, { duration: loadedDuration }, { runtime: true });
                    }
                }

                // v0.14.10: imposta fadeOut dinamico per clip con play_next così onPreEnd scatta
                // al momento giusto per crossfade/segue (crossfadeDuration o segueDuration ms prima della fine).
                // v0.16.4: esteso a Music e Assets (rimosso guard type === 'preshow')
                // v1.4.7 (#8): il tipo di transizione è risolto con LO STESSO fallback di
                // applyTransitionAndPlayNext (prima qui si usava il default globale anche fuori
                // PRE-SHOW: fadeOut armato a crossfadeDuration ma transizione risolta gapless
                // → brano troncato di netto 2s prima della fine).
                // v1.4.7 (#26): senza una clip successiva il fadeOut di transizione non va
                // armato — l'ultima clip della catena finisce col suo finale naturale.
                // v1.4.11 (#27): idem per le clip in loop (il loop vince su play_next).
                if (freshClip.nextAction === 'play_next' && (freshClip.outroMarker || 0) <= 0
                    && !freshClip.isLooping
                    && getNextClipInColumn(freshClip.id)) {
                    const { crossfadeDuration, segueDuration } = useSettingsStore.getState();
                    const transType = resolveTransitionType(freshClip, columnId);
                    // v1.4.7: questo secondo updateSettings NON deve sovrascrivere il fadeIn
                    // one-shot del crossfade entrante (la maggior parte delle clip ha
                    // fadeIn: 0 esplicito che annullerebbe l'override).
                    const fadeInKeep = fadeInOverride !== null ? { fadeIn: fadeInOverride } : {};
                    if (transType === 'crossfade') {
                        player.updateSettings({ ...effectiveClip, ...fadeInKeep, fadeOut: crossfadeDuration });
                    } else if (transType === 'segue') {
                        player.updateSettings({ ...effectiveClip, ...fadeInKeep, fadeOut: segueDuration });
                    }
                }

                player.play();

                const logEntry: PlayoutLogEntry = {
                    id: crypto.randomUUID(), // v1.2.27 (NEW-LI-04)
                    clipId: freshClip.id,
                    clipName: freshClip.name,
                    artist: freshClip.artist,
                    title: freshClip.title,
                    clipType: freshClip.type,
                    startTime: Date.now(),
                };

                set((state) => {
                    // v0.14.5: avvia il timer On Air al primo play dopo idle
                    const wasIdle = Object.keys(state.activeClips).length === 0;
                    const newState = {
                        activeClips: {
                            ...state.activeClips,
                            [freshClip.id]: {
                                player,
                                isPlaying: true,
                                progress: 0,
                                clip: effectiveClip
                            }
                        },
                        onAirStartTime: wasIdle ? Date.now() : state.onAirStartTime,
                        playoutLog: capPlayoutLog([...state.playoutLog, logEntry]),
                    };
                    // v1.4.6 (#1): passa la lista fading corrente — dentro set()
                    // getState() vedrebbe lo stato precedente a questo update.
                    evaluateMix(newState.activeClips, freshClip.id, undefined, {
                        fadingClipIds: state.fadingClipIds,
                    });
                    return newState;
                });

                // v1.4.10 (#17): precarica il sequenziale successivo (fire-and-forget).
                if (freshClip.nextAction === 'play_next') {
                    void preloadNextClip(freshClip.id);
                }

            } catch (error: unknown) {
                // Standardized L2 error handling
                const errorMsg = error instanceof Error ? error.message : String(error);
                debugLog(`AudioStore: Failed to play ${freshClip.name} - ${errorMsg}`, 'error');
                console.error("Failed to play clip:", freshClip, error);
                // v1.4.10 (#18): rilascia i nodi Web Audio del player fallito — prima
                // restavano connessi al grafo (accumulo su tentativi ripetuti).
                player.cleanup();

                // v1.15.35 (G4): un lancio fallito libera il proprio run-ID. Prima restava
                // registrato: il clic successivo dell'operatore sulla stessa clip veniva
                // preso per "annulla il caricamento in corso" e ingoiato in silenzio.
                // Se il run non è più quello corrente (STOP ALL, stop, rilancio durante il
                // caricamento) qualcun altro ha già deciso cosa fare: nessuna azione.
                const isCurrentRun = playRunIds.get(freshClip.id) === runId;
                if (isCurrentRun) playRunIds.delete(freshClip.id);
                // v1.15.40: questa clip era l'entrante di un mix in preparazione?
                const wasMixIncoming = _automixInFlight && get().mixInFlight?.to === freshClip.id;
                const wasActiveInsert = _activeInsertId === freshClip.id;

                // v1.4.8 (#2 rotazione): inserto fallito al load → recupero (coda/ripresa),
                // niente più PRE-SHOW in silenzio con stato stale.
                recoverFromInsertFailure(freshClip.id);

                if (isCurrentRun) {
                    // v1.15.35 (G4): l'operatore deve saperlo — prima l'errore finiva solo
                    // nel Debug Overlay e in regia la clip sembrava semplicemente "non partire".
                    // Caso tipico: un formato che il motore di riproduzione non decodifica
                    // (es. .wma, accettato al trascinamento perché FFmpeg lo analizza).
                    toast(i18n.t('errors.playFailed','Impossibile riprodurre «{{name}}»: formato non supportato o file illeggibile.', { name: freshClip.name }), 'error', 7000);

                    // v1.15.35 (G4): in una catena play_next (PRE-SHOW, scalette) la clip
                    // precedente è già stata fermata o sfumata: senza avanzamento la catena
                    // si interrompeva qui, cioè silenzio in onda finché qualcuno non se ne
                    // accorgeva. Stessa regola già usata per un errore a riproduzione in
                    // corso (onPlaybackError): si passa alla clip successiva. Solo per i
                    // lanci della macchina — un clic dell'operatore non deve far partire
                    // altro — e mai per gli inserti, che hanno il loro recupero (sopra).
                    const live = getFreshClipById(freshClip.id) ?? freshClip;
                    // v1.15.40: NON per l'entrante di un mix. Lì la premessa qui sopra non
                    // vale: l'uscente è ancora in onda intatto (automixTransition toglie il
                    // marcatore), e far partire il brano dopo lo taglierebbe di colpo. La
                    // catena riprende da sola alla fine dell'uscente, se è in play_next.
                    if (opts?.machine && !wasActiveInsert && !wasMixIncoming && live.nextAction === 'play_next' && !live.isLooping) {
                        const nextClip = resolvePreshowNext(live, getColumnForClip(freshClip.id));
                        if (nextClip && nextClip.id !== freshClip.id && !get().activeClips[nextClip.id]) {
                            debugLog(`AudioStore: Avanzamento dopo lancio fallito → ${nextClip.name}`, 'event');
                            scheduleSequencerPlay(() => get().playClip(nextClip, undefined, { machine: true }));
                        }
                    }
                }
            }
        },

        loadClip: async (clip: AudioClip) => {
            let player: IAudioPlayer = new StreamPlayer();
            try {
                await player.load(clip.path);
                const duration = player.getDuration();
                // Silence detection for PRE-SHOW is handled via IPC in MainGrid.tsx (handleNativeDrop).
                // loadClip saves only the duration; trimStart/trimEnd come from the IPC result.
                // (v1.15.40: i tagli si leggono più sotto, al momento di scrivere.)

                // v0.16.4: estrai metadati ID3 (artist, title) se la clip è di tipo music
                let artist: string | undefined;
                let title: string | undefined;
                if (clip.type === 'music' && !clip.artist && !clip.title) {
                    try {
                        const meta = await window.electron.getAudioMetadata(clip.path);
                        if (meta.success && meta.data) {
                            const data = meta.data as Record<string, unknown>;
                            const tags = (data.common as Record<string, unknown>) || {};
                            if (typeof tags.artist === 'string' && tags.artist) artist = tags.artist;
                            if (typeof tags.title === 'string' && tags.title) title = tags.title;
                        }
                    } catch {
                        // non fatale: i tag ID3 sono opzionali
                    }
                }

                const { useProjectStore } = await import('./useProjectStore');
                // v1.15.40: `clip` è la fotografia di quando loadClip è partito. Se nel
                // frattempo l'analisi del silenzio ha già scritto tagli e durata misurata
                // (import M3U: le due cose corrono insieme) qui si riscriveva sopra la
                // durata dell'intestazione e si azzeravano i tagli, lasciando però
                // `durationDecoded` acceso: una durata falsa creduta per sempre. Si
                // legge lo stato corrente della clip ADESSO, dopo tutte le attese.
                const live = getFreshClipById(clip.id) ?? clip;
                const trimStart = live.trimStart || 0;
                const trimEnd = live.trimEnd || 0;
                useProjectStore.getState().updateClip(
                    // v1.15.35 (M1): la colonna REALE della clip. Ricavarla dal tipo
                    // ('asset' → col-assets) mandava a vuoto la scrittura per JINGLE e
                    // PROMO, che sono anch'esse di tipo 'asset': quelle clip restavano
                    // senza durata. Il ripiego sul tipo resta per una clip già rimossa.
                    getColumnForClip(clip.id) ?? (clip.type === 'asset' ? 'col-assets' : `col-${clip.type}`),
                    clip.id,
                    // v1.15.39: una durata misurata decodificando il file (durationDecoded)
                    // vince su quella dell'elemento audio, che riporta l'intestazione e può mentire.
                    { ...(live.durationDecoded ? {} : { duration }), trimStart, trimEnd, ...(artist !== undefined ? { artist } : {}), ...(title !== undefined ? { title } : {}) },
                    { runtime: true } // v1.15.18: durata e tag ID3 letti dal file, non modifiche dell'operatore
                );
                player.cleanup();
                // v1.4.3 — misura loudness in background per omologazione (non blocca l'aggiunta clip)
                void ensureLoudnessMeasured({ ...clip, loudnessLufs: undefined });
            } catch (e) {
                // Standardized error handling
                debugLog(`AudioStore: Failed to load metadata for ${clip.name}`, 'error');
                console.error("Failed to load clip metadata", clip.path, e);
                player.cleanup();
            }
        },

        // v1.15.26 (M1): identificata per ID, non più per indice nell'array completo
        // delle colonne. L'indice era ambiguo da quando le colonne sono 7 e la griglia
        // ne mostra un sottoinsieme (FX in pad separato, più le nascoste dalle
        // preferenze): il tasto colonna e la colonna vista sotto il dito potevano
        // riferirsi a due cose diverse.
        playColumn: async (columnId: string) => {
            const { columns } = useProjectStore.getState();
            const targetCol = columns.find(c => c.id === columnId);
            if (!targetCol) return;
            const currentStore = get();

            // Find first available clip (not currently playing)
            // v1.4.10 (#19): salta anche le clip con file mancante — prima l'hotkey
            // colonna restava muta senza feedback se la prima clip libera era missing.
            const availableClip = targetCol.clips.find(clip => !clip.isMissing && !currentStore.activeClips[clip.id]);

            if (availableClip) {
                await get().playClip(availableClip);
            } else if (targetCol.clips.length > 0) {
                debugLog(`AudioStore: playColumn(${columnId}) -> All clips in column are already playing`, 'info');
            }
        },

        updateOutputDevice: (deviceId: string) => {
            debugLog(`AudioStore: Update Audio Graph Output Device -> ${deviceId}`, 'info');
            // GR2/GR11 Fix: Il routing usa Web Audio API, cambiamo sinkId sul Context principale.
            AudioContextManager.getInstance().setOutputDevice(deviceId);
        },

        stopClip: (clipId: string) => {
            // GRAVE #6: annulla un eventuale timeout di transizione pendente per questa clip,
            // così un re-trigger non viene fermato dal vecchio crossfade/segue.
            clearTransitionTimeout(clipId);
            // v1.4.8 (#4): fermare l'inserto della rotazione (stop manuale, takeover,
            // conflict resolution) azzera lo stato pendente. Senza, restava un "ghost
            // resume": al successivo lancio manuale della stessa clip jingle, a fine clip
            // la vecchia PRE-SHOW ripartiva dal nulla sotto lo show. La fine NATURALE
            // dell'inserto resta gestita: onEnded cattura lo stato PRIMA di chiamare qui.
            if (_activeInsertId === clipId) {
                clearPendingInsertState('stop inserto');
            }
            // v1.4.9 (#3): invalida un eventuale load in volo per questa clip — al ritorno
            // dell'await load() il run-ID non corrisponde più e l'avvio viene scartato.
            // Prima lo stop NON toccava playRunIds: la clip partiva DOPO lo stop.
            playRunIds.delete(clipId);
            // v1.15.27 (L2): se la clip fermata era quella che aveva chiesto il preload
            // del brano successivo, quel player resta caricato in memoria senza più uno
            // scopo — nessuno lo userà, e veniva liberato solo al preload successivo o
            // a STOP ALL. Lo si rilascia subito.
            if (_preloadedNext && getNextClipInColumn(clipId)?.id === _preloadedNext.clipId) {
                discardPreloadedNext();
            }
            set((state) => {
                // v1.4.6 (#2): rimuovi SEMPRE la clip da fadingClipIds. Prima l'unica
                // pulizia era nel timeout di transizione, ma stopClip stesso lo cancella
                // (riga sopra): a ogni crossfade/segue completato naturalmente (onEnded →
                // stopClip arriva ~200ms PRIMA del timeout) l'id restava fantasma per
                // sempre → badge FADING permanente + conflict resolution che saltava la
                // clip al replay (doppio audio nella stessa colonna).
                const newFadingClipIds = state.fadingClipIds.includes(clipId)
                    ? state.fadingClipIds.filter(id => id !== clipId)
                    : state.fadingClipIds;
                const active = state.activeClips[clipId];
                if (active) {
                    active.player.stop();
                    active.player.cleanup();

                    const newActiveClips = { ...state.activeClips };
                    delete newActiveClips[clipId];

                    // v1.4.6 (#1): passa lo stato POST-update — dentro set() getState()
                    // vedrebbe ancora la vecchia lista delle clip in dissolvenza.
                    evaluateMix(newActiveClips, undefined, undefined, {
                        fadingClipIds: newFadingClipIds,
                    });

                    // v0.14.12: marca come suonata le clip PRE-SHOW a fine riproduzione
                    // v0.16.5: skip se la clip era in modalità preview (non deve diventare grigia)
                    const isPreviewClip = state.previewingClipIds.includes(clipId);
                    if (active.clip.type === 'preshow' && !isPreviewClip) {
                        const colId = getColumnForClip(clipId);
                        if (colId) {
                            // v1.15.18: "già suonata" è stato di sessione, non una modifica al progetto.
                            useProjectStore.getState().updateClip(colId, clipId, { hasPlayed: true }, { runtime: true });
                        }
                    }

                    const newPreviewingClipIds = state.previewingClipIds.filter(id => id !== clipId);

                    // Aggiorna endTime nell'ultima entry del log per questa clip
                    const now = Date.now();
                    const lastIdx = state.playoutLog.reduce((acc, e, i) =>
                        e.clipId === clipId && !e.endTime ? i : acc, -1);
                    const newPlayoutLog = lastIdx !== -1
                        ? state.playoutLog.map((e, i) => i === lastIdx ? { ...e, endTime: now } : e)
                        : state.playoutLog;

                    // v1.4.11 (#28): se non resta nulla in onda, azzera il timer ON AIR
                    // (prima continuava a contare nel silenzio dopo l'ultimo stop manuale;
                    // solo stopAll lo azzerava).
                    const newOnAirStartTime = Object.keys(newActiveClips).length === 0
                        ? null
                        : state.onAirStartTime;

                    return { activeClips: newActiveClips, previewingClipIds: newPreviewingClipIds, playoutLog: newPlayoutLog, fadingClipIds: newFadingClipIds, onAirStartTime: newOnAirStartTime };
                }
                // v1.4.6 (#2): anche se la clip non è (più) attiva, ripulisci un eventuale
                // residuo in fadingClipIds (stop arrivato dopo la fine naturale).
                if (newFadingClipIds !== state.fadingClipIds) {
                    return { ...state, fadingClipIds: newFadingClipIds };
                }
                return state;
            });
        },

        stopAll: () => {
            // GRAVE #6: annulla tutti i timeout di transizione pendenti.
            _transitionTimeouts.forEach(h => clearTimeout(h));
            _transitionTimeouts.clear();
            // v1.4.9 (#3): Emergency Stop totale — cancella i timeout del sequencer
            // (next/inserto/ripresa in partenza) e invalida TUTTI i load in volo.
            // Prima una clip in caricamento al momento dello stop partiva comunque
            // (es. la catena PRE-SHOW che ripartiva sotto la sigla).
            _sequencerTimeouts.forEach(h => clearTimeout(h));
            _sequencerTimeouts.clear();
            playRunIds.clear();
            // v1.15.40: un mix in preparazione è annullato dallo stop. Lo stato si
            // libera subito, senza aspettare il ritorno del caricamento.
            _automixSeq++;
            _automixInFlight = false;
            // v1.4.10 (#17): scarta l'eventuale player precaricato.
            discardPreloadedNext();
            // v1.4.8 (#10): azzera i marcatori "transizione già eseguita".
            _transitionFiredFor.clear();
            // v1.3.21: azzera contatori/coda/decisioni di rotazione PRE-SHOW.
            resetPreshowRotation();
            set((state) => {
                Object.values(state.activeClips).forEach(ac => {
                    ac.player.stop();
                    ac.player.cleanup();
                });
                // Reset completo: mix, timer, preview e fading orphans
                return { activeClips: {}, onAirStartTime: null, fadingClipIds: [], previewingClipIds: [], mixInFlight: null };
            });
        },

        // v0.15.0 — Preview Transizione
        // Riproduce gli ultimi N secondi della clip corrente così la transizione
        // (crossfade/segue/gapless) scatta naturalmente, permettendo di testare
        // il punto di giunzione senza aspettare tutta la durata della canzone.
        // v0.16.5: traccia l'ID in previewingClipIds → hasPlayed non viene settato.
        previewTransition: async (clip: AudioClip) => {
            const nextClip = getNextClipInColumn(clip.id);
            if (!nextClip) return;

            const { crossfadeDuration, segueDuration } = useSettingsStore.getState();
            // v1.4.7 (#7/#8): la preview usa la STESSA risoluzione dell'on-air (prima una
            // clip con 'default' o fuori PRE-SHOW veniva previewata col default globale
            // ma in onda andava gapless).
            const transType = resolveTransitionType(clip, getColumnForClip(clip.id));

            // Quanti secondi prima della fine vogliamo far scattare la preview
            // (durata transizione + 3 secondi di ascolto pre-fade)
            const fadeSec = transType === 'crossfade' ? crossfadeDuration / 1000
                : transType === 'segue' ? segueDuration / 1000
                : 0;
            const previewLead = fadeSec + 3;

            const effectiveDuration = (clip.duration || 0) - (clip.trimEnd || 0);
            const seekTo = Math.max(clip.trimStart || 0, effectiveDuration - previewLead);

            // Marca il clip come "in preview" PRIMA di avviarlo
            set(state => ({
                previewingClipIds: state.previewingClipIds.includes(clip.id)
                    ? state.previewingClipIds
                    : [...state.previewingClipIds, clip.id]
            }));

            // Se già in play: seek diretto
            const alreadyActive = get().activeClips[clip.id];
            if (alreadyActive) {
                alreadyActive.player.seek(seekTo);
                return;
            }

            // Altrimenti: avvia la clip e poi seek appena il player è pronto
            await get().playClip(clip);
            // Piccolo delay per lasciar caricare il player prima del seek
            setTimeout(() => {
                const active = get().activeClips[clip.id];
                if (active) active.player.seek(seekTo);
            }, 200);
        },

        // v0.16.5 — Ferma tutti i clip attualmente in modalità preview
        stopPreviewTransition: (clipId: string) => {
            const { previewingClipIds, activeClips } = get();
            // Ferma la clip richiesta + tutte le clip in preview attualmente attive
            const toStop = previewingClipIds.filter(id => activeClips[id]);
            // Assicuriamoci di includere anche il clipId esplicitamente passato
            if (!toStop.includes(clipId) && activeClips[clipId]) toStop.push(clipId);

            toStop.forEach(id => get().stopClip(id));

            // Svuota completamente il set preview dopo lo stop
            set({ previewingClipIds: [] });
        },

        // v1.10.23 (Automix Fase C2) — transizione richiesta dal pulsantone della
        // Automix Section. ORCHESTRA le API esistenti (playClip/fadeTo/stopClip) e
        // le stesse strutture del crossfade play_next (fadingClipIds,
        // _transitionTimeouts, pendingCrossfadeFadeIn): il resto dell'app non
        // cambia comportamento. Il piano (beat-match o fallback classico) viene
        // dal motore puro planTransition (engine/automixEngine.ts, Fase B+D).
        automixTransition: async (fromClipId: string, toClipId: string) => {
            if (_automixInFlight) {
                if (isMixLoading()) return { mode: 'skipped' as const, reason: i18n.t('automix.skipInFlight', 'transizione già in corso') };
                // v1.15.40: fermo da più di LOAD_GUARD_MS, non blocca i passaggi successivi
                abortStaleMix('il caricamento del brano entrante non è mai tornato');
            }
            // v1.15.37: esito memorizzato per la vista MIX e per il telefono (anche
            // quando il passaggio non avviene: l'operatore deve saperlo).
            const remember = <R extends { mode: 'beatmatched' | 'classic' | 'skipped'; reason?: string }>(r: R): R => {
                set({ lastAutomix: { mode: r.mode, reason: r.reason, from: fromClipId, to: toClipId, at: Date.now() } });
                return r;
            };
            // v1.15.40: stato «passaggio in preparazione», visibile anche fuori di qui
            // (mixInFlight) e protetto dal numero di passaggio (vedi _automixSeq).
            const seq = ++_automixSeq;
            const enterInFlight = (): void => {
                _automixInFlight = true;
                _automixStartedAt = Date.now();
                set({ mixInFlight: { from: fromClipId, to: toClipId } });
            };
            const leaveInFlight = (): void => {
                if (seq !== _automixSeq) return; // superato da STOP ALL: non è più affar nostro
                _automixInFlight = false;
                set({ mixInFlight: null });
            };
            // Passaggio superato mentre aspettava (STOP ALL, o abbandonato perché fermo):
            // nel frattempo può esserne partito un altro, anche con lo stesso uscente.
            // Qui non si tocca nulla — né fadingClipIds, né l'esito memorizzato.
            const superseded = () => ({ mode: 'skipped' as const, superseded: true, reason: i18n.t('automix.skipInvalidState', 'stato non valido (uscente fermo, entrante già in onda o file mancante)') });

            // v1.15.37 (collaudo 2026-11-05): il brano scelto può essere quello che sta
            // ancora sfumando dal passaggio precedente (l'operatore torna indietro, o va
            // più veloce del crossfade). Prima il comando veniva ignorato in silenzio
            // («entrante già in onda»). Ora quel brano esce in 40 ms e riparte col mix.
            const targetFadingOut = get().activeClips[fromClipId] && get().activeClips[toClipId]
                && get().fadingClipIds.includes(toClipId) && toClipId !== fromClipId;
            if (targetFadingOut) {
                enterInFlight();
                try {
                    get().activeClips[toClipId]?.player.fadeTo(0, 40);
                    clearTransitionTimeout(toClipId);
                    await new Promise(r => setTimeout(r, 50));
                    get().stopClip(toClipId);
                    set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== toClipId) }));
                } finally {
                    leaveInFlight();
                }
                if (seq !== _automixSeq) return superseded();
            }

            const fromState = get().activeClips[fromClipId];
            const toClip = getFreshClipById(toClipId);
            if (!fromState || !toClip || toClip.isMissing || get().activeClips[toClipId]) {
                return remember({ mode: 'skipped' as const, reason: i18n.t('automix.skipInvalidState', 'stato non valido (uscente fermo, entrante già in onda o file mancante)') });
            }
            enterInFlight();
            try {
                const fromClip = getFreshClipById(fromClipId) ?? fromState.clip;
                const fromPlayer = fromState.player;
                const positionSec = fromPlayer.getCurrentTime();
                const durationSec = fromPlayer.getDuration() || fromClip.duration || 0;

                // v1.15.37 — PASSAGGI RAPIDI. L'uscente può essere a sua volta l'entrante
                // di un mix di pochi secondi fa: suona ancora a un rate diverso da 1 e la
                // sua rampa di rientro è attiva. (1) Si congela il rate dove si trova:
                // durante il crossfade le due griglie devono restare agganciate. (2) Il
                // piano usa il tempo UDITO (bpm x rate), non quello nominale.
                clearRateRamp(fromClipId);
                const outgoingRate = fromPlayer.getPlaybackRate?.() ?? 1;

                // v1.15.37: un brano Music ancora in dissolvenza da un passaggio
                // precedente (l'operatore va veloce) esce in 250 ms: mai tre brani
                // sovrapposti.
                for (const staleId of get().fadingClipIds) {
                    if (staleId === fromClipId || getColumnForClip(staleId) !== 'col-music') continue;
                    const stale = get().activeClips[staleId];
                    if (!stale) continue;
                    stale.player.fadeTo(0, 250);
                    clearTransitionTimeout(staleId);
                    _transitionTimeouts.set(staleId, setTimeout(() => {
                        _transitionTimeouts.delete(staleId);
                        get().stopClip(staleId);
                        set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== staleId) }));
                    }, 300));
                }

                const plan = planTransition({
                    outgoing: {
                        bpm: fromClip.bpm, beatOffsetSec: fromClip.beatOffsetSec, bpmConfidence: fromClip.bpmConfidence,
                        beatGridScore: fromClip.beatGridScore,
                        positionSec,
                        playbackRate: outgoingRate,
                        effectiveEndSec: durationSec > 0 ? durationSec - (fromClip.trimEnd || 0) : undefined
                    },
                    incoming: {
                        bpm: toClip.bpm, beatOffsetSec: toClip.beatOffsetSec, bpmConfidence: toClip.bpmConfidence,
                        beatGridScore: toClip.beatGridScore,
                        trimStartSec: toClip.trimStart || 0
                    },
                    // Lead più largo del default: l'aggancio deve restare nel futuro anche
                    // dopo load()+play() dell'entrante (latenza assorbita poi dalla
                    // correzione di fase qui sotto).
                    // v1.15.37: durata del mix scelta dall'operatore (corto/medio/lungo).
                    options: { minLeadSec: 0.5, crossfadeBeats: useSettingsStore.getState().automixBeats ?? 8 }
                });

                if (plan.mode === 'classic') {
                    // FALLBACK (Fase D): stessa sequenza del ramo crossfade di play_next.
                    const { crossfadeDuration } = useSettingsStore.getState();
                    debugLog(`Automix: TRANSIZIONE → crossfade classico (${plan.reason}) — ${fromClip.name} → ${toClip.name}, fade ${crossfadeDuration}ms`, 'event');
                    // v1.15.40 (audit 2026-12-11): stesso ordine del ramo a tempo qui sotto.
                    // Prima l'uscente veniva sfumato e messo in coda di stop PRIMA di sapere
                    // se l'entrante sarebbe partito: con un file illeggibile, o un secondo
                    // gesto che annullava il caricamento, restava il silenzio. Ora prima del
                    // caricamento c'è solo il marcatore (serve a playClip per non tagliare
                    // l'uscente); la dissolvenza si arma a entrante partito, e se non parte
                    // l'uscente resta in onda com'era.
                    set(state => ({ fadingClipIds: [...state.fadingClipIds, fromClipId] }));
                    pendingCrossfadeFadeIn = crossfadeDuration;
                    await get().playClip(toClip, undefined, { machine: true });
                    if (seq !== _automixSeq) return superseded();
                    if (!get().activeClips[toClipId]) {
                        set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== fromClipId) }));
                        debugLog(`Automix: partenza di ${toClip.name} fallita — crossfade annullato, uscente in onda`, 'error');
                        return remember({ mode: 'skipped' as const, startFailed: true, reason: i18n.t('automix.skipStartFailed', 'partenza entrante fallita') });
                    }
                    // Dissolvenza e stop programmato solo se l'uscente è ancora QUELLO: se
                    // è stato fermato mentre l'entrante si caricava non c'è nulla da
                    // sfumare, e uno stop armato comunque fermerebbe il brano se l'operatore
                    // lo rilancia nei secondi successivi.
                    if (get().activeClips[fromClipId]?.player === fromPlayer) {
                        fromPlayer.fadeTo(0, crossfadeDuration);
                        clearTransitionTimeout(fromClipId);
                        _transitionTimeouts.set(fromClipId, setTimeout(() => {
                            _transitionTimeouts.delete(fromClipId);
                            get().stopClip(fromClipId);
                            set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== fromClipId) }));
                        }, crossfadeDuration + 200));
                    }
                    _transitionFiredFor.add(fromClipId); // v1.15.40: la catena dell'uscente è servita (vedi applyTransitionAndPlayNext)
                    return remember({ mode: 'classic' as const, reason: plan.reason });
                }

                // BEAT-MATCH (piano B.1-B.5)
                const fadeMs = Math.round(plan.crossfadeSec * 1000);
                debugLog(`Automix: TRANSIZIONE beat-match — ${fromClip.name} → ${toClip.name} | rate ${plan.rate.toFixed(4)} (uscente a ${plan.outgoingRate.toFixed(4)}), aggancio ${plan.anchorBeatSec.toFixed(3)}s, partenza entrante ${plan.incomingStartSec.toFixed(3)}s, fade ${fadeMs}ms`, 'event');

                // v1.10.26 (FIX "transizione secca", riscontro dev): l'uscente va marcato
                // in fadingClipIds PRIMA di playClip — la conflict resolution di colonna
                // dentro playClip FERMA di colpo le altre clip della stessa colonna e
                // salta SOLO quelle in fadingClipIds (v0.13.2). Con il marker messo dopo
                // (v1.10.23) l'uscente veniva stoppato all'istante: niente crossfade.
                // Il fade vero resta armato solo DOPO il successo di playClip: in caso
                // di partenza fallita si rimuove il marker e l'uscente prosegue intatto.
                set(state => ({ fadingClipIds: [...state.fadingClipIds, fromClipId] }));
                pendingCrossfadeFadeIn = fadeMs;
                await get().playClip(toClip, undefined, { machine: true });
                if (seq !== _automixSeq) return superseded(); // v1.15.40
                const toState = get().activeClips[toClipId];
                if (!toState) {
                    // Partenza fallita (load error ecc.): l'uscente resta in onda intatto —
                    // il fade non era ancora stato armato. MAI dead air per un tentativo di mix.
                    set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== fromClipId) }));
                    debugLog(`Automix: partenza di ${toClip.name} fallita — transizione annullata, uscente in onda`, 'error');
                    return remember({ mode: 'skipped' as const, startFailed: true, reason: i18n.t('automix.skipStartFailed', 'partenza entrante fallita') });
                }
                const toPlayer = toState.player;
                toPlayer.setPlaybackRate?.(plan.rate);

                // CORREZIONE DI FASE post-avvio: assorbe TUTTA la latenza reale di
                // load()+play() (decine-centinaia di ms, non schedulabile a priori).
                // Ora che entrambe suonano: quando l'uscente sarà su anchorBeatSec,
                // l'entrante deve trovarsi su incomingStartSec — da lì le griglie
                // restano agganciate dal rate. La seek avviene nei primissimi ms del
                // fade-in (volume ~0) → inudibile.
                // v1.15.37: calcolo spostato nel motore puro (incomingSeekForPhase), che
                // tiene conto anche del rate dell'uscente. Mai posizioni negative: si
                // avanza a beat INTERI dell'entrante (stessa fase).
                const posOutNow = fromPlayer.getCurrentTime();
                toPlayer.seek(incomingSeekForPhase(plan, posOutNow, toClip.bpm as number));

                // Crossfade: l'uscente scende in fadeMs da ORA (l'entrante sta già
                // salendo con il fade-in armato via pendingCrossfadeFadeIn) — rampe
                // simmetriche, stessa struttura del crossfade esistente. Il marker
                // fadingClipIds è già stato messo PRIMA di playClip (v1.10.26).
                // v1.15.40: solo se l'uscente è ancora quello (vedi il ramo classico).
                if (get().activeClips[fromClipId]?.player === fromPlayer) {
                    fromPlayer.fadeTo(0, fadeMs);
                    clearTransitionTimeout(fromClipId);
                    _transitionTimeouts.set(fromClipId, setTimeout(() => {
                        _transitionTimeouts.delete(fromClipId);
                        get().stopClip(fromClipId);
                        set(state => ({ fadingClipIds: state.fadingClipIds.filter(id => id !== fromClipId) }));
                    }, fadeMs + 200));
                }

                // B.5: a uscente terminato, rientro graduale del rate a 1.0 (0.1%/s,
                // inudibile) così i mix successivi non accumulano scostamento.
                startRateRampBack(toClipId, fadeMs + 500);

                _transitionFiredFor.add(fromClipId); // v1.15.40: vedi il ramo classico
                return remember({ mode: 'beatmatched' as const });
            } finally {
                leaveInFlight();
            }
        },

        // v1.4.7 (#14): sync live delle impostazioni clip sul player in onda.
        // Chiamata dal salvataggio di ClipSettingsModal. Ricalcola il fadeOut dinamico
        // di transizione con la stessa logica del play (così un cambio gapless→crossfade
        // a clip in corsa arma il fade al momento giusto, e viceversa), riapplica
        // trim/marker e ricompone il volume effettivo (loudness inclusa).
        // Nota: l'eventuale scaling MIDI velocity del lancio originale non è ricostruibile
        // e viene perso — accettabile, il salvataggio esprime l'intenzione corrente.
        syncActiveClipSettings: (clipId: string) => {
            const active = get().activeClips[clipId];
            if (!active) return;
            // Le clip in fade-out di transizione non vanno riconfigurate (stop schedulato).
            if (get().fadingClipIds.includes(clipId)) return;
            const fresh = getFreshClipById(clipId);
            if (!fresh) return;
            const colId = getColumnForClip(clipId);

            const loudnessGain = computeLoudnessGain(fresh);
            const effectiveVolume = Math.max(0, Math.min(1.5, fresh.volume * loudnessGain));
            const effectiveClip = effectiveVolume !== fresh.volume
                ? { ...fresh, volume: effectiveVolume }
                : fresh;

            let dynFadeOut: number | undefined;
            if (fresh.nextAction === 'play_next' && (fresh.outroMarker || 0) <= 0
                && !fresh.isLooping // v1.4.11 (#27)
                && getNextClipInColumn(clipId)) {
                const { crossfadeDuration, segueDuration } = useSettingsStore.getState();
                const t = resolveTransitionType(fresh, colId);
                if (t === 'crossfade') dynFadeOut = crossfadeDuration;
                else if (t === 'segue') dynFadeOut = segueDuration;
            }
            active.player.updateSettings(
                dynFadeOut !== undefined ? { ...effectiveClip, fadeOut: dynFadeOut } : effectiveClip
            );
            debugLog(`AudioStore: Sync live settings su ${fresh.name} (fadeOut transizione: ${dynFadeOut ?? effectiveClip.fadeOut ?? 0}ms)`, 'info');

            set(state => {
                const cur = state.activeClips[clipId];
                if (!cur) return state;
                const newActive = { ...state.activeClips, [clipId]: { ...cur, clip: effectiveClip } };
                evaluateMix(newActive, undefined, undefined, {
                    fadingClipIds: state.fadingClipIds,
                });
                return { activeClips: newActive };
            });
        },

        // v0.17.0 — Smart Mic: aggiorna lo stato mic e re-valuta il mix
        setMicActive: (active: boolean) => {
            _isMicActiveGlobal = active;
            set({ isMicActive: active });
            const { activeClips } = get();
            // Duck-down (mic attivo): ramp 60ms — deve sentirsi immediato, nessun lag
            // Duck-up (mic silenzioso): ramp 400ms — sfumatura graduale, evita lo scalino netto
            evaluateMix(activeClips, undefined, active ? 60 : 400);
        },

        _syncProgress: () => {
            // ... existing implementation
            set((state) => {
                const updates: Record<string, ActiveClipState> = {};
                let hasUpdates = false;

                Object.entries(state.activeClips).forEach(([id, clipState]) => {
                    const time = clipState.player.getCurrentTime();
                    const duration = clipState.player.getDuration();
                    // AUDIT-ME (2026-05-29): se time/duration non sono finiti (player non
                    // ancora pronto, getCurrentTime → NaN), progress diventava NaN. Poiché
                    // NaN !== NaN, il check sotto era SEMPRE vero → re-render ogni 100ms a
                    // vuoto + ClipCard riceveva progress NaN. Ora progress è sempre finito
                    // e clampato a [0, 1].
                    const rawProgress = duration > 0 && Number.isFinite(time) ? time / duration : 0;
                    const progress = Math.max(0, Math.min(1, rawProgress));

                    if (progress !== clipState.progress) {
                        updates[id] = { ...clipState, progress };
                        hasUpdates = true;
                    }
                });

                if (hasUpdates) {
                    return { activeClips: { ...state.activeClips, ...updates } };
                }
                return state;
            });
        }
    };
});
