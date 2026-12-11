import React, { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/useProjectStore';
import { useAudioStore } from '../../store/useAudioStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { assessCompatibility, autoTransitionLeadSec, findMixNext, findMixOnAir, remainingToEffectiveEndSec, AUTOMIX_BEAT_CHOICES } from '../../engine/automixEngine';
import { toast } from '../../store/useToastStore';
import { debugLog } from '../../store/useDebugStore';
import { Square, X, Disc3, Music2, Play, Shuffle } from 'lucide-react';
import { formatBpm } from '../../utils/bpmDetection';

// AUTOMIX SECTION — Fase C1 (v1.10.22) + C2 deck/transizione (v1.10.23) +
// auto a fine brano (v1.10.24). v1.10.25: restyling in linguaggio Spectrum
// (riscontro utente: "manca un po' di estetica in linea con Spectrum Live") —
// SOLO markup/classi, logica invariata. Le classi .amx-* vivono in spectrum.css
// e riusano il vocabolario del tema: deck IN ONDA = .hero, righe = .clip,
// pulsantone = .btn-green, toggle = .tgl, chiusura = .ov-x, STOP ALL = .stop.
//
// Scelte deliberate (invariate):
// - z-30: sopra la board, SOTTO pad FX (40) / Keymapping (50) / modali .ov (200)
//   → gli FX restano utilizzabili anche dentro l'automix.
// - ESC NON chiude la vista: resta Emergency Stop globale (criterio 4 del piano).
// - STOP ALL sempre raggiungibile nell'header.

interface AutomixViewProps {
    isOpen: boolean;
    onClose: () => void;
}

const formatTime = (seconds: number) => {
    if (!isFinite(seconds) || seconds <= 0) return '--:--';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
};

/** Pallino di compatibilità col brano PRECEDENTE in scaletta (semantica C1). */
const CompatDot: React.FC<{ level: 'green' | 'yellow' | 'red'; label: string }> = ({ level, label }) => (
    <span className="amx-compat" title={label}>
        <span className={`amx-dot ${level === 'green' ? 'g' : level === 'yellow' ? 'y' : 'r'}`} />
        <span>{label}</span>
    </span>
);

// Mappa reason → [chiave i18n, default IT]. Risolta con t() ai punti d'uso
// (dentro il componente), perché a livello di modulo t non è in scope.
const REASON_LABEL: Record<string, [string, string]> = {
    'missing-bpm': ['automix.reason.missingBpm', 'BPM mancante → crossfade classico'],
    'missing-offset': ['automix.reason.noBeat', 'beat non rilevato → crossfade classico'],
    'low-confidence': ['automix.reason.lowConfidence', 'beat incerto → crossfade classico'],
    'rate-cap': ['automix.reason.rateCap', 'tempi troppo diversi → crossfade classico'],
    'no-beat-available': ['automix.reason.noBeatAvailable', 'aggancio non disponibile → crossfade classico'],
};

/** v1.15.40 — «Auto a fine brano»: quanti brani di fila provare se quello dopo non parte. */
const AUTO_MAX_ATTEMPTS = 3;

export const AutomixView: React.FC<AutomixViewProps> = ({ isOpen, onClose }) => {
    const { t } = useTranslation();
    const columns = useProjectStore(s => s.columns);
    const activeClips = useAudioStore(s => s.activeClips);
    const fadingClipIds = useAudioStore(s => s.fadingClipIds);
    const stopAll = useAudioStore(s => s.stopAll);
    const playClip = useAudioStore(s => s.playClip);
    const automixTransition = useAudioStore(s => s.automixTransition);
    const lastAutomix = useAudioStore(s => s.lastAutomix);
    // v1.15.40: passaggio in preparazione (l'entrante si sta caricando)
    const mixInFlight = useAudioStore(s => s.mixInFlight);
    // v1.15.37: durata del mix scelta dall'operatore (corto 4 / medio 8 / lungo 16 beat)
    const automixBeats = useSettingsStore(s => s.automixBeats) ?? 8;
    const setAutomixBeats = useSettingsStore(s => s.setAutomixBeats);

    // Auto a fine brano (richiesta utente 2026-07-02) — DEFAULT OFF e attiva SOLO
    // a vista aperta: chiudere la vista disattiva l'automazione (l'automix è
    // un'eccezione controllata alla filosofia NO automazione dello show).
    const [autoMode, setAutoMode] = useState(false);
    // v1.15.40: chiudere la vista SPEGNE davvero l'automatismo. Il componente resta
    // montato anche da chiuso, quindi l'interruttore restava acceso: riaprendo la
    // vista (anche dal telefono, con «MIX acceso») i brani tornavano a mixarsi da
    // soli senza che nessuno l'avesse chiesto.
    useEffect(() => {
        if (!isOpen) setAutoMode(false);
    }, [isOpen]);
    // Anti re-trigger: una sola auto-transizione per clip in onda.
    const autoFiredRef = useRef<Set<string>>(new Set());

    // NB: derivazioni PRIMA dell'early-return — gli hook sotto ne dipendono.
    const musicCol = columns.find(c => c.type === 'music');
    const clips = musicCol?.clips ?? [];

    // Deck: "in onda" = clip Music attiva NON in fade-out di transizione (durante
    // il crossfade l'uscente è in fadingClipIds → il deck mostra subito l'entrante).
    // v1.15.40: mentre l'entrante si carica l'uscente è già marcato «in uscita» e
    // l'entrante non è ancora attivo. Prima in quell'istante il deck restava vuoto e
    // al posto di TRANSIZIONE compariva START: il secondo clic di un doppio clic
    // faceva partire il primo brano della scaletta sopra il mix. Ora, finché il
    // passaggio è in preparazione, in onda resta l'uscente (è ancora lui che suona).
    const currentClip = findMixOnAir(clips, id => !!activeClips[id], fadingClipIds, mixInFlight);
    // v1.15.37: il prossimo è il primo brano DOPO quello in onda con un file
    // (in una classifica veloce un file mancante si salta, non ferma la sequenza).
    // v1.15.40: con un passaggio in preparazione il prossimo è il brano che sta entrando.
    const incomingClip = mixInFlight && currentClip?.id === mixInFlight.from
        ? clips.find(c => c.id === mixInFlight.to) ?? null
        : null;
    const nextClip = currentClip ? (incomingClip ?? findMixNext(clips, currentClip.id)) : null;
    const currentState = currentClip ? activeClips[currentClip.id] : null;

    // v1.15.39: durata dal lettore (che usa quella misurata decodificando il file,
    // vedi StreamPlayer.getDuration), e tempo che manca alla FINE EFFETTIVA
    // (durata − trimEnd): è lì che il lettore si ferma. Prima si contava fino alla
    // fine grezza e con la durata dei metadati, che in alcuni FLAC è sbagliata
    // («Baciami Alfredo»: 5:21 dichiarati, 1:42 veri → il mix non partiva mai).
    const currentDuration = (currentState?.player.getDuration() || currentClip?.duration) || 0;
    const currentTime = currentState ? currentState.progress * currentDuration : 0;
    const remaining = remainingToEffectiveEndSec(currentTime, currentDuration, currentClip?.trimEnd ?? 0);

    // Reset dell'anti re-trigger quando non c'è più nulla in onda (nuovo giro di
    // playlist → le clip possono ri-transizionare in auto).
    // v1.15.40: e quando in onda arriva un ALTRO brano, quello di prima torna
    // disponibile. Prima il reset avveniva per caso a ogni passaggio (per un istante
    // «non c'era nulla in onda»), ed era anche ciò che faceva ripartire a raffica un
    // tentativo fallito. Ora che in quell'istante in onda resta l'uscente, il reset
    // è esplicito: un brano che torna in onda più tardi può mixarsi di nuovo da solo.
    const prevClipIdRef = useRef<string | null>(null);
    const currentClipId = currentClip?.id ?? null;
    useEffect(() => {
        const prev = prevClipIdRef.current;
        if (prev && prev !== currentClipId) autoFiredRef.current.delete(prev);
        if (!currentClipId) autoFiredRef.current.clear();
        prevClipIdRef.current = currentClipId;
    }, [currentClipId]);

    // AUTO A FINE BRANO: quando mancano (durata del fade + margine) secondi alla
    // fine effettiva, parte la STESSA transizione del pulsantone. Guardie: vista
    // aperta, auto ON, durata nota, prossimo presente e non mancante, one-shot per clip.
    useEffect(() => {
        if (!isOpen || !autoMode || !currentClip || !nextClip || nextClip.isMissing) return;
        if (mixInFlight) return; // v1.15.40: un passaggio è già in preparazione
        if (currentDuration <= 0 || currentTime <= 0) return;
        if (autoFiredRef.current.has(currentClip.id)) return;
        // v1.15.39: anticipo diverso per mix a tempo (N beat + 2,5 s di margine per
        // l'aggancio) e crossfade classico (durata del crossfade + 1 s): vedi
        // autoTransitionLeadSec in automixEngine.ts.
        const { leadSec: thresholdSec } = autoTransitionLeadSec(
            currentClip, nextClip, automixBeats, useSettingsStore.getState().crossfadeDuration / 1000
        );
        if (remaining <= thresholdSec) {
            autoFiredRef.current.add(currentClip.id);
            debugLog(`Automix: AUTO-transizione a fine brano — ${currentClip.name} (-${remaining.toFixed(1)}s) → ${nextClip.name}`, 'event');
            // v1.15.40: se il brano successivo non parte (file illeggibile) si prova quello
            // dopo, fino a AUTO_MAX_ATTEMPTS brani. Prima il tentativo era uno solo: il
            // brano in onda arrivava alla fine e restava il silenzio, con l'automatismo
            // acceso e altri brani buoni in scaletta.
            const fromId = currentClip.id;
            const first = nextClip;
            void (async () => {
                let candidate: typeof first | null = first;
                for (let attempt = 0; attempt < AUTO_MAX_ATTEMPTS && candidate; attempt++) {
                    const result = await automixTransition(fromId, candidate.id);
                    if (result.mode !== 'skipped' || result.superseded) return;
                    if (!result.startFailed) {
                        toast(t('automix.autoTransitionSkipped', 'Auto-transizione non eseguita: {{v}}', { v: result.reason ?? t('automix.invalidState', 'stato non valido') }), 'warning');
                        return;
                    }
                    const list = useProjectStore.getState().columns.find(c => c.type === 'music')?.clips ?? [];
                    const after: typeof first | null = findMixNext(list, candidate.id);
                    debugLog(`Automix: ${candidate.name} non parte — ${after ? `provo ${after.name}` : 'nessun altro brano in scaletta'}`, 'error');
                    candidate = after;
                }
                toast(t('automix.autoNoPlayableNext', 'Auto a fine brano: nessun brano successivo riproducibile.'), 'warning');
            })();
        }
    }, [isOpen, autoMode, currentClip, nextClip, remaining, currentDuration, currentTime, automixTransition, automixBeats, mixInFlight]);

    if (!isOpen) return null;

    // Colore della colonna Music → border-left delle righe (stesso linguaggio .clip della board)
    const colColor = musicCol?.customColor ?? musicCol?.color ?? '#EF4444';

    const nextCompat = currentClip && nextClip ? assessCompatibility(currentClip, nextClip) : null;
    const nextCompatLabel = nextCompat
        ? (nextCompat.rate !== undefined
            ? t('automix.mixInTempo', 'mix a tempo (rate {{v}})', { v: nextCompat.rate.toFixed(3) })
            : (REASON_LABEL[nextCompat.reason ?? '']
                ? t(REASON_LABEL[nextCompat.reason!][0], REASON_LABEL[nextCompat.reason!][1])
                : t('automix.classicCrossfade', 'crossfade classico')))
        : '';

    // v1.15.40: START, TRANSIZIONE e le righe della scaletta sono comandi «avanti»,
    // non interruttori. Se un brano sta già per andare in onda (mix in preparazione o
    // caricamento in corso) il secondo clic di un doppio clic non fa nulla: prima
    // annullava la partenza o lanciava un altro brano.
    const handleStart = () => {
        if (useAudioStore.getState().isMusicStartPending()) return;
        const first = clips.find(c => !c.isMissing);
        if (!first) return;
        void playClip(first);
    };

    const handleTransition = async () => {
        if (!currentClip || !nextClip) return;
        if (useAudioStore.getState().isMusicStartPending()) return;
        const result = await automixTransition(currentClip.id, nextClip.id);
        // v1.15.40: un passaggio superato da STOP ALL non è un errore da segnalare.
        if (result.mode === 'skipped' && !result.superseded) {
            toast(t('automix.transitionSkipped', 'Transizione non eseguita: {{v}}', { v: result.reason ?? t('automix.invalidState', 'stato non valido') }), 'warning');
        }
    };

    // v1.15.37: clic su una riga della scaletta = passa a QUEL brano con il mix
    // (in modalità MIX playClip mixa da sé; nulla in onda = parte e basta). Le
    // righe già in onda o in uscita non reagiscono: un clic lì non deve fermarle.
    const handlePick = (clipId: string) => {
        const clip = clips.find(c => c.id === clipId);
        if (!clip || clip.isMissing || activeClips[clip.id]) return;
        // v1.15.40: il secondo clic sulla STESSA riga, mentre il brano si carica, non fa
        // nulla (prima annullava il lancio). Una riga diversa passa: è una scelta precisa
        // dell'operatore, e playClip decide (ignorata se c'è un mix da proteggere,
        // eseguita se in onda non c'è più nulla).
        if (useAudioStore.getState().isClipLoading(clip.id)) return;
        void playClip(clip);
    };

    // Esito dell'ultimo mix, per capire subito se è andato a tempo
    const lastAutomixLabel = lastAutomix
        ? (lastAutomix.mode === 'beatmatched'
            ? t('automix.lastBeatmatched', 'Ultimo passaggio: mix a tempo')
            : lastAutomix.mode === 'classic'
                ? t('automix.lastClassic', 'Ultimo passaggio: crossfade classico ({{v}})', {
                    v: REASON_LABEL[lastAutomix.reason ?? ''] ? t(REASON_LABEL[lastAutomix.reason!][0], REASON_LABEL[lastAutomix.reason!][1]) : (lastAutomix.reason ?? '')
                })
                : t('automix.lastSkipped', 'Ultimo passaggio non eseguito: {{v}}', { v: lastAutomix.reason ?? '' }))
        : '';

    return (
        <div className="amx" style={{ '--col-color': colColor } as React.CSSProperties}>
            {/* HEADER */}
            <div className="amx-head">
                <div className="amx-brand">
                    <div className="amx-ico"><Disc3 size={20} /></div>
                    <div>
                        <div className="amx-name">AUTOMIX</div>
                        <div className="amx-sub">{t('automix.autoMixOnBpm', 'Mix automatico sui BPM')} · {musicCol?.title ?? 'Music'}</div>
                    </div>
                </div>
                <div className="flex items-center gap-3">
                    <button
                        onClick={stopAll}
                        className="stop"
                        title={t('automix.stopAllTitle', "Ferma tutto (come in board — ESC resta l'Emergency Stop)")}
                    >
                        <Square fill="currentColor" /> STOP ALL
                    </button>
                    <button onClick={onClose} className="ov-x" title={t('automix.backToBoard', 'Torna alla board')}>
                        <X size={16} />
                    </button>
                </div>
            </div>

            {/* DECK — IN ONDA | TRANSIZIONE | PROSSIMO */}
            <div className="amx-deckrow">
                {/* IN ONDA (linguaggio .hero) */}
                <div className={`amx-deck ${currentClip ? 'onair' : ''}`}>
                    <div className="amx-deck-label">{t('automix.onAir', 'IN ONDA')}</div>
                    {currentClip ? (
                        <>
                            <div className="amx-deck-title">{currentClip.name}</div>
                            <div className="amx-deck-meta">
                                <span className={`amx-bpm ${currentClip.bpm ? '' : 'off'}`}>{currentClip.bpm ? `${formatBpm(currentClip.bpm)} BPM` : 'NO BPM'}</span>
                                <span>{formatTime(currentTime)} / {formatTime(currentDuration)}</span>
                                <span className={`amx-remain ${remaining < 20 ? 'warn' : ''}`}>-{formatTime(remaining)}</span>
                            </div>
                            <div className="amx-prog">
                                <i style={{ width: `${currentDuration > 0 ? Math.min(100, (currentTime / currentDuration) * 100) : 0}%` }} />
                            </div>
                        </>
                    ) : (
                        <p className="amx-deck-empty">{t('automix.nothingOnAir', 'Niente in onda — premi START per partire dal primo brano.')}</p>
                    )}
                </div>

                {/* PULSANTONE + AUTO */}
                <div className="amx-center">
                    {currentClip ? (
                        <>
                            <button
                                onClick={() => void handleTransition()}
                                disabled={!nextClip || nextClip.isMissing}
                                className="amx-big"
                                title={nextClip ? t('automix.mixTowards', 'Mixa verso: {{v}}', { v: nextClip.name }) : t('automix.endOfPlaylist', 'Fine scaletta')}
                            >
                                <Shuffle size={18} /> {t('automix.transition', 'TRANSIZIONE')}
                            </button>
                            <p className="amx-hint">
                                {nextClip ? (nextClip.isMissing ? t('automix.nextFileMissing', 'prossimo file MANCANTE') : nextCompatLabel) : t('automix.endOfPlaylistLower', 'fine scaletta')}
                            </p>
                        </>
                    ) : (
                        <button
                            onClick={handleStart}
                            disabled={clips.every(c => c.isMissing)}
                            className="amx-big"
                        >
                            <Play size={18} fill="currentColor" /> START
                        </button>
                    )}
                    {/* v1.15.37: durata del mix — corto per classifiche e medley a passaggi rapidi */}
                    <div className="amx-len" role="group" aria-label={t('automix.mixLength', 'Durata del mix')}>
                        <span className="amx-len-lbl">{t('automix.mixLength', 'Durata del mix')}</span>
                        <div className="amx-len-btns">
                            {AUTOMIX_BEAT_CHOICES.map((beats) => (
                                <button
                                    key={beats}
                                    type="button"
                                    onClick={() => setAutomixBeats(beats)}
                                    className={`seg ${automixBeats === beats ? 'on' : ''}`}
                                    aria-pressed={automixBeats === beats}
                                    title={t('automix.mixLengthBeats', '{{n}} beat', { n: beats })}
                                >
                                    {beats === 4 ? t('automix.lenShort', 'CORTO') : beats === 8 ? t('automix.lenMedium', 'MEDIO') : t('automix.lenLong', 'LUNGO')}
                                    <span className="amx-len-n">{t('automix.mixLengthBeats', '{{n}} beat', { n: beats })}</span>
                                </button>
                            ))}
                        </div>
                    </div>
                    {lastAutomixLabel && (
                        <p className={`amx-last ${lastAutomix?.mode === 'beatmatched' ? 'ok' : 'warn'}`} role="status">{lastAutomixLabel}</p>
                    )}
                    {/* AUTO A FINE BRANO (default OFF, attiva solo a vista aperta) — toggle .tgl del tema */}
                    <label className="tgl" title={t('automix.autoEndTitle', 'Quando il brano sta per finire, la transizione parte da sola (stessa logica del pulsante). Si disattiva chiudendo la vista.')}>
                        <span className="tgl-lbl" style={autoMode ? { color: '#4ade80', fontWeight: 700 } : undefined}>{t('automix.autoAtEnd', 'Auto a fine brano')}</span>
                        <div onClick={() => setAutoMode(v => !v)} className={`tgl-track ${autoMode ? 'on' : ''}`}>
                            <div className="tgl-knob" />
                        </div>
                    </label>
                </div>

                {/* PROSSIMO (linguaggio .hero-next) */}
                <div className="amx-deck next">
                    <div className="amx-deck-label">{t('automix.next', 'PROSSIMO')}</div>
                    {nextClip ? (
                        <>
                            <div className="amx-deck-title">{nextClip.name}</div>
                            <div className="amx-deck-meta">
                                <span className={`amx-bpm ${nextClip.bpm ? '' : 'off'}`}>{nextClip.bpm ? `${formatBpm(nextClip.bpm)} BPM` : 'NO BPM'}</span>
                                <span>{formatTime(nextClip.duration || 0)}</span>
                            </div>
                            {nextCompat && (
                                <div style={{ marginTop: 10 }}>
                                    <CompatDot level={nextCompat.level} label={nextCompatLabel} />
                                </div>
                            )}
                        </>
                    ) : (
                        <p className="amx-deck-empty">{currentClip ? t('automix.endNoTrackAfter', 'Fine scaletta — nessun brano dopo questo.') : t('automix.nextAppearsHere', 'Il prossimo brano compare qui a playlist avviata.')}</p>
                    )}
                </div>
            </div>

            {/* SCALETTA (righe in linguaggio .clip) */}
            <div className="amx-list">
                {clips.length === 0 ? (
                    <div className="amx-empty">
                        <Music2 size={40} />
                        <p style={{ fontSize: 13 }}>{t('automix.noTracksInPlaylist', 'Nessun brano in scaletta.')}</p>
                        <p style={{ fontSize: 11 }}>{t('automix.dragTracksHint', "Trascina i brani nella colonna Music della board: l'elenco compare qui nello stesso ordine.")}</p>
                    </div>
                ) : (
                    <div className="amx-list-inner">
                        {clips.map((clip, i) => {
                            const isPlaying = !!activeClips[clip.id] && !fadingClipIds.includes(clip.id);
                            const prev = i > 0 ? clips[i - 1] : null;
                            const compat = prev ? assessCompatibility(prev, clip) : null;
                            const compatLabel = compat
                                ? (compat.rate !== undefined
                                    ? t('automix.mixInTempo', 'mix a tempo (rate {{v}})', { v: compat.rate.toFixed(3) })
                                    : (REASON_LABEL[compat.reason ?? '']
                                        ? t(REASON_LABEL[compat.reason!][0], REASON_LABEL[compat.reason!][1])
                                        : t('automix.classicCrossfade', 'crossfade classico')))
                                : t('automix.firstTrack', 'primo brano');
                            // v1.15.37: riga cliccabile (mouse, Invio, Spazio) se il brano non è
                            // già in onda o in uscita e ha il file
                            const pickable = !activeClips[clip.id] && !clip.isMissing;
                            const pickTitle = currentClip
                                ? t('automix.rowMixTo', 'Mixa verso questo brano')
                                : t('automix.rowStart', 'Fai partire questo brano');
                            return (
                                <div
                                    key={clip.id}
                                    className={`amx-row ${isPlaying ? 'live' : ''} ${pickable ? 'pick' : ''}`}
                                    role={pickable ? 'button' : undefined}
                                    tabIndex={pickable ? 0 : undefined}
                                    title={pickable ? pickTitle : undefined}
                                    aria-label={pickable ? `${pickTitle}: ${clip.name}` : undefined}
                                    onClick={pickable ? () => handlePick(clip.id) : undefined}
                                    onKeyDown={pickable ? (e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            e.stopPropagation(); // Spazio/Invio non devono arrivare alle hotkey della regia
                                            handlePick(clip.id);
                                        }
                                    } : undefined}
                                >
                                    <span className="amx-num">{i + 1}</span>
                                    <div className="amx-row-main">
                                        <div className="amx-row-title">{clip.name}</div>
                                        {compat
                                            ? <CompatDot level={compat.level} label={compatLabel} />
                                            : <div className="amx-compat"><span>{t('automix.firstTrackStart', '▶ primo brano — parte con START')}</span></div>}
                                    </div>
                                    <span className="amx-time">{formatTime(clip.duration || 0)}</span>
                                    <span
                                        className={`amx-bpm ${clip.bpm ? '' : 'off'}`}
                                        title={clip.bpm ? t('automix.confidence', 'Confidence {{v}}', { v: clip.bpmConfidence ?? '—' }) : t('automix.bpmNotDetected', 'BPM non rilevato')}
                                    >
                                        {clip.bpm ? `${formatBpm(clip.bpm)} BPM` : 'NO BPM'}
                                    </span>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
};
