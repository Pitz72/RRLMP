import * as fs from 'fs';

/**
 * v1.15.40 — «Firma» di un file audio: dimensione e data di ultima modifica.
 *
 * Perché esiste (audit 2026-12-11): dalla 1.15.39 la durata di un brano viene
 * misurata decodificando il file e poi creduta per sempre (`durationDecoded`).
 * Se il file veniva sostituito sul disco con lo stesso nome, o era stato misurato
 * mentre era ancora in copia, la durata restava sbagliata: brano tagliato prima
 * della fine, oppure mix automatico che non partiva. Con la firma salvata accanto
 * alla durata, al caricamento del progetto si vede se il file è ancora quello
 * misurato; se non lo è, si rimisura.
 *
 * La data è arrotondata al millisecondo: `mtimeMs` ha una parte frazionaria che
 * non sopravvive in modo affidabile al passaggio per JSON e IPC.
 */
export interface FileSignature {
    size: number;
    mtimeMs: number;
}

/** Firma del file, o null se non è leggibile (assente, cartella, permessi). */
export async function readFileSignature(filePath: string): Promise<FileSignature | null> {
    try {
        const st = await fs.promises.stat(filePath);
        if (!st.isFile()) return null;
        return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    } catch {
        return null;
    }
}

export function sameFileSignature(a: FileSignature | null | undefined, b: FileSignature | null | undefined): boolean {
    return !!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs;
}
