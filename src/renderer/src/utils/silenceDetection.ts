// Taglio automatico del silenzio: decide cosa scrivere nella clip dopo un'analisi.
//
// v1.7.1 — un'analisi fallita (rate-limit, timeout, file illeggibile) non viene MAI
// segnata come «controllata»: va ritentata al caricamento successivo.
//
// v1.15.38 — il rilevatore nel main ora taglia solo il silenzio ai bordi del file
// (silenceTrim.ts). Fino alla 1.15.37 una pausa interna poteva diventare il punto
// di partenza o di fine del brano, e quei tagli sono salvati nei progetti. Al primo
// caricamento ogni clip senza silenceCheckedV3 viene rianalizzata e qui si decide:
//   - clip mai analizzata, o senza tagli → si scrive il taglio nuovo;
//   - tagli salvati IDENTICI a ciò che il vecchio rilevatore produce oggi sullo
//     stesso file → li aveva scritti lui: si sostituiscono col taglio nuovo;
//   - tagli salvati diversi → li ha toccati l'operatore: restano com'erano.
//
// v1.15.39 — la stessa analisi misura la durata VERA del file (decodifica completa)
// e la scrive nella clip con durationDecoded: alcuni file dichiarano una durata
// falsa e il mix automatico, la dissolvenza finale e il taglio non scattavano.
// Le clip già ricontrollate dalla 1.15.38 vengono rianalizzate una volta solo per
// la durata (reason 'durationOnly'), senza toccare i tagli.
//
// v1.15.40 — la durata misurata non è più creduta per sempre (audit 2026-12-11).
// Insieme alla durata si salva la «firma» del file misurato (dimensione e data di
// modifica): se al caricamento il file sul disco non è più quello — sostituito con
// lo stesso nome, o misurato mentre era ancora in copia — la clip viene rimisurata.
// Le durate misurate dalla 1.15.39, che non hanno firma, vengono rimisurate una volta.
// Inoltre una durata corretta non lascia più tagli impossibili (inizio + fine oltre
// la durata vera): vengono azzerati, come già fa il caricamento del progetto.

export interface SilenceDetectResult {
    success: boolean;
    data?: {
        trimStart: number;
        trimEnd: number;
        noSilence?: boolean;
        contentStartSec?: number;
        contentEndSec?: number;
        durationSec?: number;
        /** v1.15.40: firma del file misurato (vedi fileSignature.ts nel main). */
        fileSize?: number;
        fileMtimeMs?: number;
        legacy?: { trimStart: number; trimEnd: number } | null;
    } | null;
    error?: string;
}

/** v1.15.40 — firma di un file sul disco, come la restituisce l'IPC `stat-files`. */
export interface FileStat {
    size: number;
    mtimeMs: number;
}

export interface ClipTrimState {
    trimStart?: number;
    trimEnd?: number;
    silenceCheckedV2?: boolean;
    silenceCheckedV3?: boolean;
    duration?: number;
    durationDecoded?: boolean;
    durationFileSize?: number;
    durationFileMtimeMs?: number;
}

export type SilenceDecisionReason =
    | 'failed'          // analisi non riuscita: niente da scrivere, si ritenta
    | 'applied'         // clip nuova o senza tagli: taglio nuovo scritto
    | 'replacedLegacy'  // tagli del vecchio rilevatore sostituiti
    | 'keptManual'      // tagli dell'operatore lasciati com'erano
    | 'durationOnly';   // v1.15.39: clip già ricontrollata, si aggiunge solo la durata misurata

export interface SilenceDecision {
    reason: SilenceDecisionReason;
    /** Campi da scrivere nella clip (assente se l'analisi è fallita). */
    patch?: {
        trimStart?: number;
        trimEnd?: number;
        silenceCheckedV2: true;
        silenceCheckedV3: true;
        duration?: number;
        durationDecoded?: true;
        durationFileSize?: number;
        durationFileMtimeMs?: number;
    };
    /** Solo per replacedLegacy: il taglio vecchio cambiava di più di 50 ms. */
    changed?: boolean;
    /** v1.15.40: i tagli salvati superavano la durata misurata e sono stati azzerati
     *  (la clip sarebbe finita all'istante): correzione vera, il progetto va salvato. */
    trimsReset?: boolean;
    /** v1.15.39: la durata salvata differiva da quella misurata di più di DURATION_FIX_SEC
     *  (intestazione del file sbagliata): vale la pena salvarla e dirlo all'operatore. */
    durationFixed?: boolean;
}

/** v1.15.39 — oltre questo scarto la durata dei metadati si considera sbagliata. */
export const DURATION_FIX_SEC = 0.5;

/** Tolleranza per riconoscere un taglio del vecchio rilevatore (salvato a 3 decimali). */
export const LEGACY_MATCH_TOLERANCE_SEC = 0.0015;

const same = (a: number, b: number): boolean => Math.abs(a - b) <= LEGACY_MATCH_TOLERANCE_SEC;

/** Va chiesta al main anche l'impronta del vecchio rilevatore per questa clip?
 *  Solo prima del gate V3: dopo, i tagli sono già quelli nuovi o dell'operatore.
 *  v1.15.40: anche senza il gate V2, se la clip ha dei tagli (vedi decideSilenceUpdate). */
export function needsLegacyFingerprint(clip: ClipTrimState): boolean {
    return !clip.silenceCheckedV3 && ((clip.trimStart ?? 0) > 0 || (clip.trimEnd ?? 0) > 0);
}

/**
 * v1.15.40 — la durata misurata di questa clip vale ancora per il file che c'è ora
 * sul disco?
 *   'none'     non c'è una durata misurata;
 *   'valid'    la firma salvata coincide con quella del file (o il file non si è
 *              potuto leggere: senza prova contraria la misura resta valida);
 *   'unsigned' misurata dalla 1.15.39, che non salvava la firma: da rimisurare una volta;
 *   'stale'    il file è cambiato dopo la misura: da rimisurare.
 */
export type DurationMeasureState = 'none' | 'valid' | 'unsigned' | 'stale';

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function durationMeasureState(clip: ClipTrimState, stat: FileStat | null | undefined): DurationMeasureState {
    if (!clip.durationDecoded) return 'none';
    if (!stat || !isNum(stat.size) || !isNum(stat.mtimeMs)) return 'valid';
    if (!isNum(clip.durationFileSize) || !isNum(clip.durationFileMtimeMs)) return 'unsigned';
    return clip.durationFileSize === stat.size && clip.durationFileMtimeMs === stat.mtimeMs ? 'valid' : 'stale';
}

/** Va (ri)analizzata al caricamento? Senza gate V3, senza durata misurata, oppure
 *  (v1.15.40, se si passa la firma del file) con una durata misurata su un altro file. */
export function needsSilenceAnalysis(clip: ClipTrimState & { isMissing?: boolean }, stat?: FileStat | null): boolean {
    if (clip.isMissing) return false;
    if (!clip.silenceCheckedV3 || !clip.durationDecoded) return true;
    const state = durationMeasureState(clip, stat);
    return state === 'unsigned' || state === 'stale';
}

/**
 * v1.15.40 — tagli incoerenti con la durata vera: se inizio + fine arrivano alla
 * durata o la superano, il lettore calcola una fine effettiva a zero e la clip
 * finisce all'istante (in loop: riavvii continui). Il caricamento del progetto li
 * azzera già (regola M7 in useProjectStore); qui la stessa regola vale nel momento
 * in cui la durata viene corretta. Ritorna i tagli azzerati, o null se vanno bene.
 */
export function resetImpossibleTrims(trimStart: number, trimEnd: number, duration: number | undefined): { trimStart: 0; trimEnd: 0 } | null {
    if (duration === undefined || !(duration > 0)) return null;
    if (trimStart <= 0 && trimEnd <= 0) return null;
    return (trimStart + trimEnd) >= duration ? { trimStart: 0, trimEnd: 0 } : null;
}

export function decideSilenceUpdate(clip: ClipTrimState, result: SilenceDetectResult): SilenceDecision {
    if (!result.success || !result.data) return { reason: 'failed' };

    const d = result.data;
    const next = { trimStart: d.noSilence ? 0 : d.trimStart, trimEnd: d.noSilence ? 0 : d.trimEnd };
    const flags = { silenceCheckedV2: true as const, silenceCheckedV3: true as const };

    // v1.15.39: durata misurata decodificando il file (vera anche quando l'intestazione mente).
    const measured = d.durationSec !== undefined && d.durationSec > 0 ? Math.round(d.durationSec * 1000) / 1000 : undefined;
    // v1.15.40: con la durata si salva la firma del file su cui è stata misurata.
    const signature = isNum(d.fileSize) && isNum(d.fileMtimeMs) ? { durationFileSize: d.fileSize, durationFileMtimeMs: d.fileMtimeMs } : {};
    const durationPatch = measured !== undefined ? { duration: measured, durationDecoded: true as const, ...signature } : {};
    const durationFixed = measured !== undefined && !(Math.abs((clip.duration ?? 0) - measured) <= DURATION_FIX_SEC);

    const storedStart = clip.trimStart ?? 0;
    const storedEnd = clip.trimEnd ?? 0;
    // v1.15.40: i tagli che restano com'erano (qui sotto: durationOnly e keptManual)
    // devono stare dentro la durata misurata, altrimenti si azzerano.
    const reset = resetImpossibleTrims(storedStart, storedEnd, measured);
    const keepTrims = reset ? { ...reset } : {};
    const trimsReset = reset ? { trimsReset: true as const } : {};

    // Clip già ricontrollata dalla 1.15.38: i suoi tagli sono già quelli nuovi (o
    // dell'operatore) e non si toccano; manca solo la durata misurata.
    if (clip.silenceCheckedV3) {
        return { reason: 'durationOnly', patch: { ...flags, ...durationPatch, ...keepTrims }, durationFixed, ...trimsReset };
    }

    // v1.15.40 (audit 2026-12-11): una clip SENZA gate V2 ma con dei tagli non è «mai
    // analizzata, quindi da tagliare»: l'analisi automatica mette sempre il gate quando
    // scrive, perciò quei tagli li ha messi l'operatore (clip tagliata a mano in VOCI o
    // JINGLE, colonne non analizzate, e poi spostata in CANZONI o PRE-SHOW) oppure un
    // rilevatore precedente al gate. Prima venivano sovrascritti in silenzio al primo
    // caricamento. Ora valgono le stesse regole delle clip già analizzate: sostituiti
    // solo se identici all'impronta del vecchio rilevatore, altrimenti conservati.
    if (storedStart === 0 && storedEnd === 0) {
        return { reason: 'applied', patch: { ...next, ...flags, ...durationPatch }, durationFixed };
    }

    const legacy = d.legacy;
    if (legacy && same(storedStart, legacy.trimStart) && same(storedEnd, legacy.trimEnd)) {
        const changed = Math.abs(storedStart - next.trimStart) > 0.05 || Math.abs(storedEnd - next.trimEnd) > 0.05;
        return { reason: 'replacedLegacy', patch: { ...next, ...flags, ...durationPatch }, changed, durationFixed };
    }

    return { reason: 'keptManual', patch: { ...flags, ...durationPatch, ...keepTrims }, durationFixed, ...trimsReset };
}
