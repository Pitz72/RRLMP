/**
 * v1.15.41 — uscita del programma dopo «Riavvia e installa» (Windows).
 *
 * Perché esiste: l'11/12/2026, aggiornando dalla 1.15.39 alla 1.15.40, il programma
 * è rimasto in memoria senza finestra, con il thread principale fermo, e
 * l'installatore si è arenato su «non può essere chiuso». Le finestre erano state
 * chiuse, ma l'uscita ordinata (app.quit) non è mai arrivata in fondo. La causa del
 * blocco non è nota; un thread principale bloccato non può salvarsi da solo, quindi
 * l'unica uscita che non può incagliarsi è quella che NON passa dallo spegnimento
 * ordinato: il processo termina se stesso.
 *
 * Qui non c'è nulla da salvare con calma: l'utente ha già confermato (e, se voleva,
 * salvato il progetto) prima di arrivare a questo punto, e le preferenze vengono
 * scritte su disco esplicitamente prima di uscire.
 *
 * Ordine:
 *   1. si arma SUBITO il timer dell'uscita, prima di qualunque altra cosa: se uno
 *      dei passi successivi lancia un'eccezione, l'uscita avviene comunque;
 *   2. scrittura su disco delle preferenze, pulizia (FFmpeg, server del Controllo
 *      Remoto), chiusura delle finestre — ognuno protetto, nessuno può fermare gli altri;
 *   3. allo scadere: il processo termina se stesso; se per qualche motivo è ancora
 *      vivo, si ripiega sull'uscita normale.
 *
 * Se il blocco avvenisse dentro uno dei passi del punto 2 (codice nativo), il timer
 * non potrebbe scattare: per quel caso c'è la chiusura forzata fatta dall'installatore
 * (build/installer.nsh).
 *
 * Le dipendenze sono iniettate: il modulo non importa Electron e si prova da solo.
 */
export interface UpdateExitDeps {
    /** Scrive su disco le preferenze non ancora scritte (localStorage). */
    flushStorage: () => void;
    /** Ferma ciò che non deve sopravvivere al programma (FFmpeg, server remoto). */
    cleanup: () => void;
    /** Chiude le finestre senza passare da conferme. */
    closeWindows: () => void;
    /** Termina il processo senza spegnimento ordinato. */
    killSelf: () => void;
    /** Ripiego se killSelf non ha avuto effetto. */
    fallbackExit: () => void;
    setTimer: (fn: () => void, ms: number) => unknown;
    log?: (message: string) => void;
}

/** Tempo lasciato all'installatore per partire e alle preferenze per arrivare su disco. */
export const UPDATE_EXIT_DELAY_MS = 400;

export function exitForUpdate(deps: UpdateExitDeps, delayMs: number = UPDATE_EXIT_DELAY_MS): void {
    deps.setTimer(() => {
        try { deps.killSelf(); } catch (err) { deps.log?.(`[UpdateExit] terminazione fallita: ${String(err)}`); }
        try { deps.fallbackExit(); } catch (err) { deps.log?.(`[UpdateExit] uscita di ripiego fallita: ${String(err)}`); }
    }, delayMs);

    const steps: Array<[string, () => void]> = [
        ['scrittura delle preferenze', deps.flushStorage],
        ['pulizia', deps.cleanup],
        ['chiusura delle finestre', deps.closeWindows],
    ];
    for (const [name, step] of steps) {
        try { step(); } catch (err) { deps.log?.(`[UpdateExit] ${name} fallita: ${String(err)}`); }
    }
}
