import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AutomixView } from '../AutomixView';
import { useAudioStore } from '../../../store/useAudioStore';
import { useProjectStore } from '../../../store/useProjectStore';
import { useToastStore } from '../../../store/useToastStore';
import { makeClip, makeColumn } from '../../../store/__tests__/fixtures';

// v1.15.40 (audit 2026-12-11) — la vista MIX nella finestra di caricamento.
// Mentre l'entrante si carica l'uscente è già «in uscita» e l'entrante non è ancora
// in onda: prima il deck restava vuoto e al posto di TRANSIZIONE compariva START,
// così il secondo clic di un doppio clic lanciava il primo brano della scaletta.
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = makeClip({ id: 'A', name: 'Brano A', type: 'music', path: 'C:/m/a.mp3', duration: 240 });
const B = makeClip({ id: 'B', name: 'Brano B', type: 'music', path: 'C:/m/b.mp3', duration: 240 });
const C = makeClip({ id: 'C', name: 'Brano C', type: 'music', path: 'C:/m/c.mp3', duration: 240 });

// Lettore finto: posizione fissa, così il ciclo di avanzamento dello store non
// produce aggiornamenti durante il test.
const fakePlayer = () => ({
    getDuration: () => 240, getCurrentTime: () => 40,
    stop() { /* no-op */ }, cleanup() { /* no-op */ }, fadeTo() { /* no-op */ }, isFadingOut: () => false,
});
const onAir = (clip: typeof A) => ({ player: fakePlayer(), isPlaying: true, progress: 40 / 240, clip });

let container: HTMLDivElement;
let root: Root;
const original = {
    playClip: useAudioStore.getState().playClip,
    automixTransition: useAudioStore.getState().automixTransition,
    isMusicStartPending: useAudioStore.getState().isMusicStartPending,
    isClipLoading: useAudioStore.getState().isClipLoading,
};

const render = (isOpen = true) => act(() => { root.render(React.createElement(AutomixView, { isOpen, onClose: () => { /* no-op */ } })); });
const bigButton = () => container.querySelector('button.amx-big') as HTMLButtonElement;
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const rowOf = (name: string) => Array.from(container.querySelectorAll('.amx-row')).find((r) => r.textContent?.includes(name)) as HTMLElement;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useProjectStore.setState({ isDirty: false, columns: [makeColumn('col-music', 'music', [{ ...A }, { ...B }, { ...C }])] });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useAudioStore.setState({ ...original, activeClips: {}, fadingClipIds: [], mixInFlight: null } as any);
});

describe('vista MIX — passaggio in preparazione', () => {
    it('in onda resta l\'uscente e il pulsante resta TRANSIZIONE (non compare START)', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: ['A'], mixInFlight: { from: 'A', to: 'B' } } as any);
        render();
        expect(bigButton().textContent).not.toContain('START');
        expect(container.querySelector('.amx-deck.onair .amx-deck-title')?.textContent).toBe('Brano A');
        expect(container.querySelector('.amx-deck.next .amx-deck-title')?.textContent).toBe('Brano B');
    });

    it('il prossimo mostrato è il brano che sta entrando, anche se non è quello dopo in scaletta', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: ['A'], mixInFlight: { from: 'A', to: 'C' } } as any);
        render();
        expect(container.querySelector('.amx-deck.next .amx-deck-title')?.textContent).toBe('Brano C');
    });

    it('senza passaggio in preparazione un brano che sta solo uscendo non è «in onda»: START (come prima)', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: ['A'], mixInFlight: null } as any);
        render();
        expect(bigButton().textContent).toContain('START');
    });
});

describe('vista MIX — «Auto a fine brano»', () => {
    // Brano a 2 secondi dalla fine: sotto l'anticipo del crossfade classico (2 s + 1 s).
    const nearEnd = (clip: typeof A) => ({
        player: { ...fakePlayer(), getCurrentTime: () => 238 }, isPlaying: true, progress: 238 / 240, clip,
    });
    const autoOn = () => { (container.querySelector('.tgl-track') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); };

    it('brano successivo che non parte: un solo tentativo, non una raffica', async () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'skipped', reason: 'partenza entrante fallita' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: nearEnd(A) }, fadingClipIds: [], mixInFlight: null, automixTransition: mix } as any);
        render();
        await act(async () => { autoOn(); });
        expect(mix).toHaveBeenCalledTimes(1);
        // La finestra del tentativo: uscente marcato, passaggio in preparazione…
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await act(async () => { useAudioStore.setState({ fadingClipIds: ['A'], mixInFlight: { from: 'A', to: 'B' } } as any); });
        // …poi l'entrante non parte: marcatore tolto, l'uscente è di nuovo in onda.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await act(async () => { useAudioStore.setState({ fadingClipIds: [], mixInFlight: null } as any); });
        expect(mix).toHaveBeenCalledTimes(1);
    });

    it('chiudere la vista spegne l\'automatismo: riaprendola è spento', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: [], mixInFlight: null } as any);
        render();
        await act(async () => { autoOn(); });
        expect(container.querySelector('.tgl-track')!.classList.contains('on')).toBe(true);
        render(false);                                      // vista chiusa (anche dal telefono, «MIX spento»)
        render(true);                                       // riaperta
        expect(container.querySelector('.tgl-track')!.classList.contains('on')).toBe(false);
    });

    it('brano successivo illeggibile: prova quello dopo invece di lasciare il silenzio a fine brano', async () => {
        const mix = vi.fn()
            .mockResolvedValueOnce({ mode: 'skipped', startFailed: true, reason: 'partenza entrante fallita' })
            .mockResolvedValueOnce({ mode: 'classic' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: nearEnd(A) }, fadingClipIds: [], mixInFlight: null, automixTransition: mix } as any);
        useToastStore.setState({ toasts: [] });
        render();
        await act(async () => { autoOn(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(mix.mock.calls).toEqual([['A', 'B'], ['A', 'C']]);
        expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it('nessun brano successivo riproducibile: lo dice una volta, senza riprovare all\'infinito', async () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'skipped', startFailed: true, reason: 'partenza entrante fallita' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: nearEnd(A) }, fadingClipIds: [], mixInFlight: null, automixTransition: mix } as any);
        useToastStore.setState({ toasts: [] });
        render();
        await act(async () => { autoOn(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
        expect(mix.mock.calls).toEqual([['A', 'B'], ['A', 'C']]); // B, poi C; dopo C la scaletta è finita
        expect(useToastStore.getState().toasts).toHaveLength(1);
    });

    it('non parte mentre un passaggio è già in preparazione', async () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'classic' });
        // A è a fine brano, ma l'operatore ha appena chiesto A → C e C si sta caricando.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: nearEnd(A) }, fadingClipIds: ['A'], mixInFlight: { from: 'A', to: 'C' }, automixTransition: mix } as any);
        render();
        await act(async () => { autoOn(); });
        expect(mix).not.toHaveBeenCalled();
    });

    it('un brano che torna in onda più tardi può mixarsi di nuovo da solo', async () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'classic' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: nearEnd(A) }, fadingClipIds: [], mixInFlight: null, automixTransition: mix } as any);
        render();
        await act(async () => { autoOn(); });
        expect(mix).toHaveBeenCalledTimes(1);
        expect(mix).toHaveBeenLastCalledWith('A', 'B');
        // B va in onda, A esce.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await act(async () => { useAudioStore.setState({ activeClips: { A: nearEnd(A), B: onAir(B) }, fadingClipIds: ['A'] } as any); });
        expect(mix).toHaveBeenCalledTimes(1);
        // Più tardi l'operatore rimette A, che arriva di nuovo a fine brano.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await act(async () => { useAudioStore.setState({ activeClips: { A: nearEnd(A) }, fadingClipIds: [] } as any); });
        expect(mix).toHaveBeenCalledTimes(2);
        expect(mix).toHaveBeenLastCalledWith('A', 'B');
    });
});

describe('vista MIX — il secondo clic di un doppio clic non fa nulla', () => {
    it('TRANSIZIONE: ignorato mentre un brano sta per andare in onda', () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'beatmatched' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: ['A'], mixInFlight: { from: 'A', to: 'B' }, automixTransition: mix, isMusicStartPending: () => true } as any);
        render();
        click(bigButton());
        expect(mix).not.toHaveBeenCalled();
    });

    it('TRANSIZIONE: eseguito quando nulla è in preparazione', async () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'beatmatched' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: [], mixInFlight: null, automixTransition: mix, isMusicStartPending: () => false } as any);
        render();
        await act(async () => { bigButton().dispatchEvent(new MouseEvent('click', { bubbles: true })); });
        expect(mix).toHaveBeenCalledWith('A', 'B');
    });

    it('START: ignorato mentre il primo brano si sta caricando (prima annullava la partenza)', () => {
        const play = vi.fn().mockResolvedValue(undefined);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: {}, fadingClipIds: [], mixInFlight: null, playClip: play, isMusicStartPending: () => true } as any);
        render();
        expect(bigButton().textContent).toContain('START');
        click(bigButton());
        expect(play).not.toHaveBeenCalled();
    });

    it('riga della scaletta: il secondo clic sulla stessa riga non fa nulla, una riga diversa passa', () => {
        const play = vi.fn().mockResolvedValue(undefined);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: [], mixInFlight: null, playClip: play, isClipLoading: (id: string) => id === 'C' } as any);
        render();
        click(rowOf('Brano C'));                            // C si sta già caricando: doppio clic
        expect(play).not.toHaveBeenCalled();
        click(rowOf('Brano B'));                            // scelta diversa: decide playClip
        expect(play).toHaveBeenCalledTimes(1);
        expect(play.mock.calls[0][0]).toMatchObject({ id: 'B' });
    });

    it('un passaggio superato da STOP ALL non mostra un avviso; uno fallito sì', async () => {
        const mix = vi.fn().mockResolvedValue({ mode: 'skipped', reason: 'stato non valido', superseded: true });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useAudioStore.setState({ activeClips: { A: onAir(A) }, fadingClipIds: [], mixInFlight: null, automixTransition: mix, isMusicStartPending: () => false } as any);
        useToastStore.setState({ toasts: [] });
        render();
        await act(async () => { bigButton().dispatchEvent(new MouseEvent('click', { bubbles: true })); });
        expect(useToastStore.getState().toasts).toHaveLength(0);
        mix.mockResolvedValue({ mode: 'skipped', reason: 'partenza entrante fallita' });
        await act(async () => { bigButton().dispatchEvent(new MouseEvent('click', { bubbles: true })); });
        expect(useToastStore.getState().toasts).toHaveLength(1);
    });
});
