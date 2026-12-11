import { describe, it, expect } from 'vitest';
import { decideSilenceUpdate, durationMeasureState, needsLegacyFingerprint, needsSilenceAnalysis, resetImpossibleTrims } from '../silenceDetection';

// v1.7.1 — un'analisi fallita non è mai «controllata».
// v1.15.38 — tagli del vecchio rilevatore sostituiti, tagli dell'operatore conservati.

const ok = (trimStart: number, trimEnd: number, legacy?: { trimStart: number; trimEnd: number } | null) => ({
    success: true,
    data: { trimStart, trimEnd, ...(trimStart === 0 && trimEnd === 0 ? { noSilence: true } : {}), ...(legacy !== undefined ? { legacy } : {}) },
});

describe('decideSilenceUpdate', () => {
    it('analisi fallita (rate-limit, timeout) → niente da scrivere, si ritenta', () => {
        expect(decideSilenceUpdate({}, { success: false, error: 'IPC_RATE_LIMITED' })).toEqual({ reason: 'failed' });
        expect(decideSilenceUpdate({}, { success: true, data: null })).toEqual({ reason: 'failed' });
    });

    it('clip nuova → taglio nuovo e entrambi i gate', () => {
        const d = decideSilenceUpdate({}, ok(0.95, 1.85));
        expect(d.reason).toBe('applied');
        expect(d.patch).toEqual({ trimStart: 0.95, trimEnd: 1.85, silenceCheckedV2: true, silenceCheckedV3: true });
    });

    it('nessun silenzio → tagli esplicitamente a zero', () => {
        expect(decideSilenceUpdate({}, ok(0, 0)).patch).toMatchObject({ trimStart: 0, trimEnd: 0 });
    });

    it('caso «Splash! Boing!»: 105,517 s scritti dal vecchio rilevatore → sostituiti con 0', () => {
        const clip = { trimStart: 105.517, trimEnd: 0.19, silenceCheckedV2: true };
        const d = decideSilenceUpdate(clip, ok(0, 0, { trimStart: 105.517, trimEnd: 0.19 }));
        expect(d.reason).toBe('replacedLegacy');
        expect(d.changed).toBe(true);
        expect(d.patch).toMatchObject({ trimStart: 0, trimEnd: 0 });
    });

    it('taglio fatto a mano (diverso dall\'impronta) → resta com\'era', () => {
        const clip = { trimStart: 12.5, trimEnd: 0, silenceCheckedV2: true };
        const d = decideSilenceUpdate(clip, ok(0.05, 0, { trimStart: 0.1, trimEnd: 0 }));
        expect(d.reason).toBe('keptManual');
        expect(d.patch).toEqual({ silenceCheckedV2: true, silenceCheckedV3: true });
    });

    it('impronta non disponibile (vecchio rilevatore fallito) → si conserva, mai si sovrascrive alla cieca', () => {
        const clip = { trimStart: 0.4, trimEnd: 1, silenceCheckedV2: true };
        expect(decideSilenceUpdate(clip, ok(0, 0.5, null)).reason).toBe('keptManual');
        expect(decideSilenceUpdate(clip, ok(0, 0.5)).reason).toBe('keptManual');
    });

    it('clip già analizzata ma con tagli a zero → taglio nuovo', () => {
        const d = decideSilenceUpdate({ trimStart: 0, trimEnd: 0, silenceCheckedV2: true }, ok(0.3, 1.2));
        expect(d.reason).toBe('applied');
        expect(d.patch).toMatchObject({ trimStart: 0.3, trimEnd: 1.2 });
    });

    it('tolleranza: arrotondamenti a 3 decimali contano come la stessa impronta', () => {
        const clip = { trimStart: 0.0561, trimEnd: 0.546, silenceCheckedV2: true };
        const d = decideSilenceUpdate(clip, ok(0.08, 0.29, { trimStart: 0.056, trimEnd: 0.546 }));
        expect(d.reason).toBe('replacedLegacy');
        expect(d.changed).toBe(true);
    });
});

// v1.15.40 (audit 2026-12-11) — clip tagliata a mano in una colonna non analizzata
// (VOCI, JINGLE) e poi spostata in CANZONI o PRE-SHOW: non ha il gate V2.
describe('decideSilenceUpdate — tagli su clip mai analizzate (v1.15.40)', () => {
    it('tagli messi a mano: conservati (prima venivano sovrascritti in silenzio)', () => {
        const clip = { trimStart: 4.2, trimEnd: 1.5 };
        const d = decideSilenceUpdate(clip, ok(0.1, 0.3, { trimStart: 0.12, trimEnd: 0.3 }));
        expect(d.reason).toBe('keptManual');
        expect(d.patch).not.toHaveProperty('trimStart');
        expect(d.patch).not.toHaveProperty('trimEnd');
        expect(d.patch).toMatchObject({ silenceCheckedV2: true, silenceCheckedV3: true });
    });

    it('impronta non disponibile: si conserva, mai si sovrascrive alla cieca', () => {
        expect(decideSilenceUpdate({ trimStart: 4.2 }, ok(0.1, 0.3)).reason).toBe('keptManual');
    });

    it('tagli identici all\'impronta del vecchio rilevatore (progetto più vecchio del gate): sostituiti', () => {
        const clip = { trimStart: 105.517, trimEnd: 0.19 };
        const d = decideSilenceUpdate(clip, ok(0, 0, { trimStart: 105.517, trimEnd: 0.19 }));
        expect(d.reason).toBe('replacedLegacy');
        expect(d.patch).toMatchObject({ trimStart: 0, trimEnd: 0 });
    });

    it('clip senza tagli: taglio nuovo, come sempre', () => {
        expect(decideSilenceUpdate({}, ok(0.95, 1.85)).reason).toBe('applied');
    });
});

describe('needsLegacyFingerprint', () => {
    it('solo per clip già analizzate con almeno un taglio, e mai dopo il gate V3', () => {
        expect(needsLegacyFingerprint({})).toBe(false);
        expect(needsLegacyFingerprint({ silenceCheckedV2: true })).toBe(false);
        expect(needsLegacyFingerprint({ silenceCheckedV2: true, trimEnd: 0.2 })).toBe(true);
        // v1.15.40: anche senza gate V2, se ci sono tagli (messi a mano in una colonna
        // non analizzata, o da un rilevatore precedente al gate): serve l'impronta per decidere.
        expect(needsLegacyFingerprint({ trimStart: 3 })).toBe(true);
        expect(needsLegacyFingerprint({ silenceCheckedV2: true, silenceCheckedV3: true, trimEnd: 0.2 })).toBe(false);
    });
});

// v1.15.39 — durata misurata decodificando il file (alcuni FLAC dichiarano il falso).
const withDuration = (trimStart: number, trimEnd: number, durationSec: number) => ({
    success: true,
    data: { trimStart, trimEnd, ...(trimStart === 0 && trimEnd === 0 ? { noSilence: true } : {}), durationSec },
});

describe('decideSilenceUpdate — durata misurata (v1.15.39)', () => {
    it('clip nuova: taglio e durata misurata insieme', () => {
        const d = decideSilenceUpdate({}, withDuration(0.2, 0, 101.70312));
        expect(d.patch).toMatchObject({ trimStart: 0.2, trimEnd: 0, duration: 101.703, durationDecoded: true });
    });

    it('«Baciami Alfredo»: 321,07 s dichiarati, 101,70 veri → durata corretta e segnalata', () => {
        const clip = { duration: 321.0667, silenceCheckedV2: true, silenceCheckedV3: true, trimStart: 0.2, trimEnd: 0 };
        const d = decideSilenceUpdate(clip, withDuration(0.2, 0, 101.703));
        expect(d.reason).toBe('durationOnly');
        expect(d.durationFixed).toBe(true);
        expect(d.patch).toEqual({ silenceCheckedV2: true, silenceCheckedV3: true, duration: 101.703, durationDecoded: true });
    });

    it('clip già ricontrollata dalla 1.15.38: i tagli non si toccano, anche se il calcolo dà altro', () => {
        const clip = { duration: 210, silenceCheckedV2: true, silenceCheckedV3: true, trimStart: 12.5, trimEnd: 3 };
        const d = decideSilenceUpdate(clip, withDuration(0.05, 0.4, 209.97));
        expect(d.patch).not.toHaveProperty('trimStart');
        expect(d.patch).not.toHaveProperty('trimEnd');
        expect(d.durationFixed).toBe(false); // 30 ms di scarto: normale (ritardo del codificatore)
    });

    it('needsSilenceAnalysis: senza V3 o senza durata misurata, mai per file mancanti', () => {
        expect(needsSilenceAnalysis({})).toBe(true);
        expect(needsSilenceAnalysis({ silenceCheckedV3: true })).toBe(true);
        expect(needsSilenceAnalysis({ silenceCheckedV3: true, durationDecoded: true })).toBe(false);
        expect(needsSilenceAnalysis({ isMissing: true })).toBe(false);
    });
});

// v1.15.40 (audit 2026-12-11) — la durata misurata non è più creduta per sempre:
// vale finché il file sul disco è quello misurato (firma = dimensione + data di modifica).
const SIG = { size: 4_812_330, mtimeMs: 1_794_000_000_000 };
const measuredClip = { silenceCheckedV2: true, silenceCheckedV3: true, duration: 201.4, durationDecoded: true };
const signedClip = { ...measuredClip, durationFileSize: SIG.size, durationFileMtimeMs: SIG.mtimeMs };

describe('durationMeasureState — la misura vale ancora per il file sul disco?', () => {
    it('nessuna durata misurata', () => {
        expect(durationMeasureState({}, SIG)).toBe('none');
    });

    it('firma identica → valida', () => {
        expect(durationMeasureState(signedClip, { ...SIG })).toBe('valid');
    });

    it('file sostituito con lo stesso nome (dimensione diversa) → scaduta', () => {
        expect(durationMeasureState(signedClip, { size: SIG.size + 91_204, mtimeMs: SIG.mtimeMs })).toBe('stale');
    });

    it('misurato mentre era in copia (stessa dimensione, data cambiata a copia finita) → scaduta', () => {
        expect(durationMeasureState(signedClip, { size: SIG.size, mtimeMs: SIG.mtimeMs - 86_400_000 })).toBe('stale');
    });

    it('misurata dalla 1.15.39, senza firma → da rimisurare una volta', () => {
        expect(durationMeasureState(measuredClip, SIG)).toBe('unsigned');
    });

    it('file non leggibile in questo momento → nessuna prova contraria, resta valida', () => {
        expect(durationMeasureState(signedClip, null)).toBe('valid');
        expect(durationMeasureState(measuredClip, undefined)).toBe('valid');
    });

    it('firma salvata corrotta (non numerica) → trattata come assente', () => {
        const corrupt = { ...measuredClip, durationFileSize: '4812330' as unknown as number, durationFileMtimeMs: SIG.mtimeMs };
        expect(durationMeasureState(corrupt, SIG)).toBe('unsigned');
    });
});

describe('needsSilenceAnalysis con la firma del file (v1.15.40)', () => {
    it('file invariato → niente da rifare', () => {
        expect(needsSilenceAnalysis(signedClip, SIG)).toBe(false);
    });

    it('file cambiato o misura senza firma → si rimisura', () => {
        expect(needsSilenceAnalysis(signedClip, { size: 1, mtimeMs: SIG.mtimeMs })).toBe(true);
        expect(needsSilenceAnalysis(measuredClip, SIG)).toBe(true);
    });

    it('file mancante → mai', () => {
        expect(needsSilenceAnalysis({ ...signedClip, isMissing: true }, { size: 1, mtimeMs: 1 })).toBe(false);
    });
});

const withSignature = (trimStart: number, trimEnd: number, durationSec: number) => ({
    success: true,
    data: { trimStart, trimEnd, ...(trimStart === 0 && trimEnd === 0 ? { noSilence: true } : {}), durationSec, fileSize: SIG.size, fileMtimeMs: SIG.mtimeMs },
});

describe('decideSilenceUpdate — firma e tagli coerenti (v1.15.40)', () => {
    it('con la durata si salva la firma del file misurato', () => {
        const d = decideSilenceUpdate({}, withSignature(0.2, 0, 180.5));
        expect(d.patch).toMatchObject({ duration: 180.5, durationDecoded: true, durationFileSize: SIG.size, durationFileMtimeMs: SIG.mtimeMs });
    });

    it('file sostituito: durata nuova e firma nuova, i tagli restano (li controlla l\'operatore)', () => {
        const clip = { ...signedClip, durationFileSize: 1, trimStart: 1.5, trimEnd: 2 };
        const d = decideSilenceUpdate(clip, withSignature(0, 0, 248.75));
        expect(d.reason).toBe('durationOnly');
        expect(d.durationFixed).toBe(true);
        expect(d.trimsReset).toBeUndefined();
        expect(d.patch).toEqual({ silenceCheckedV2: true, silenceCheckedV3: true, duration: 248.75, durationDecoded: true, durationFileSize: SIG.size, durationFileMtimeMs: SIG.mtimeMs });
    });

    it('taglio finale oltre la durata vera (messo quando il file dichiarava 321 s): azzerato, non «fine all\'istante»', () => {
        const clip = { duration: 321.0667, silenceCheckedV2: true, silenceCheckedV3: true, trimStart: 0.2, trimEnd: 250 };
        const d = decideSilenceUpdate(clip, withSignature(0.2, 0, 101.703));
        expect(d.reason).toBe('durationOnly');
        expect(d.trimsReset).toBe(true);
        expect(d.patch).toMatchObject({ trimStart: 0, trimEnd: 0, duration: 101.703 });
    });

    it('stessa regola per i tagli fatti a mano prima del gate V3', () => {
        const clip = { duration: 321, silenceCheckedV2: true, trimStart: 40, trimEnd: 70 };
        const d = decideSilenceUpdate(clip, { ...withSignature(0, 0, 101.703), data: { ...withSignature(0, 0, 101.703).data, legacy: { trimStart: 0.1, trimEnd: 0 } } });
        expect(d.reason).toBe('keptManual');
        expect(d.trimsReset).toBe(true);
        expect(d.patch).toMatchObject({ trimStart: 0, trimEnd: 0 });
    });

    it('resetImpossibleTrims: solo quando inizio + fine arrivano alla durata', () => {
        expect(resetImpossibleTrims(0.2, 3, 101.7)).toBeNull();
        expect(resetImpossibleTrims(0, 0, 101.7)).toBeNull();
        expect(resetImpossibleTrims(50, 51.7, 101.7)).toEqual({ trimStart: 0, trimEnd: 0 });
        expect(resetImpossibleTrims(0, 250, 101.7)).toEqual({ trimStart: 0, trimEnd: 0 });
        expect(resetImpossibleTrims(5, 5, undefined)).toBeNull(); // durata non misurata: non si decide
        expect(resetImpossibleTrims(5, 5, 0)).toBeNull();
    });
});
