import { describe, it, expect, vi } from 'vitest';
import { exitForUpdate, UPDATE_EXIT_DELAY_MS, type UpdateExitDeps } from '../updateExit';

// v1.15.41 — uscita del programma dopo «Riavvia e installa». L'11/12/2026 il
// programma è rimasto in memoria senza finestra e l'installatore si è arenato:
// l'uscita ora non passa dallo spegnimento ordinato e non può essere fermata da
// un passo che fallisce.
function setup(over: Partial<UpdateExitDeps> = {}) {
    const order: string[] = [];
    let timer: { fn: () => void; ms: number } | null = null;
    const logs: string[] = [];
    const deps: UpdateExitDeps = {
        flushStorage: () => { order.push('flush'); },
        cleanup: () => { order.push('cleanup'); },
        closeWindows: () => { order.push('close'); },
        killSelf: () => { order.push('kill'); },
        fallbackExit: () => { order.push('fallback'); },
        setTimer: (fn, ms) => { order.push('timer'); timer = { fn, ms }; return 0; },
        log: (m) => { logs.push(m); },
        ...over,
    };
    return { deps, order, logs, fire: () => timer!.fn(), delay: () => timer!.ms };
}

describe('exitForUpdate', () => {
    it('arma il timer dell\'uscita PRIMA di ogni altro passo', () => {
        const t = setup();
        exitForUpdate(t.deps);
        expect(t.order).toEqual(['timer', 'flush', 'cleanup', 'close']);
        expect(t.delay()).toBe(UPDATE_EXIT_DELAY_MS);
    });

    it('allo scadere termina il processo; il ripiego viene comunque tentato', () => {
        const t = setup();
        exitForUpdate(t.deps);
        t.fire();
        expect(t.order.slice(-2)).toEqual(['kill', 'fallback']);
    });

    it('un passo che lancia un\'eccezione non ferma gli altri né l\'uscita', () => {
        const t = setup({ flushStorage: () => { throw new Error('disco pieno'); }, cleanup: () => { throw new Error('server già chiuso'); } });
        expect(() => exitForUpdate(t.deps)).not.toThrow();
        expect(t.order).toEqual(['timer', 'close']);     // la finestra si chiude lo stesso
        expect(t.logs).toHaveLength(2);
        t.fire();
        expect(t.order.slice(-2)).toEqual(['kill', 'fallback']);
    });

    it('se la terminazione fallisce si passa all\'uscita di ripiego, senza eccezioni', () => {
        const fallback = vi.fn();
        const t = setup({ killSelf: () => { throw new Error('EPERM'); }, fallbackExit: fallback });
        exitForUpdate(t.deps);
        expect(() => t.fire()).not.toThrow();
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it('il ritardo si può scegliere', () => {
        const t = setup();
        exitForUpdate(t.deps, 50);
        expect(t.delay()).toBe(50);
    });
});
