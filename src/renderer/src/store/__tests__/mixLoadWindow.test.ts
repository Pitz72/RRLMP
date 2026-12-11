import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// v1.15.40 (audit 2026-12-11) — FINESTRA DI CARICAMENTO di un passaggio.
// Gli altri test attendono ogni playClip e usano un `load` che riesce subito: i
// comandi non si sovrappongono mai. Qui il caricamento si può TENERE FERMO, per
// dare un secondo comando mentre l'entrante non è ancora in onda — è lì che
// nascevano il brano partito sopra il mix, i due brani insieme e il silenzio.
type FakePlayer = {
    path: string; rate: number; time: number; fades: Array<[number, number]>; stopped: boolean;
    preEnd: ((id: string) => void) | null; ended: (() => void) | null;
};
const gate = vi.hoisted(() => ({
    hold: false,
    pending: [] as Array<{ path: string; resolve: () => void }>,
    players: [] as FakePlayer[],
}));
vi.mock('../../engine/StreamPlayer', () => ({
    StreamPlayer: class {
        path = ''; rate = 1; time = 40; fades: Array<[number, number]> = []; stopped = false;
        preEnd: ((id: string) => void) | null = null; ended: (() => void) | null = null;
        constructor() { gate.players.push(this); }
        load(path: string) {
            this.path = path;
            if (path.includes('bad')) return Promise.reject(new Error('decode'));
            if (!gate.hold) return Promise.resolve();
            return new Promise<void>((resolve) => gate.pending.push({ path, resolve }));
        }
        getDuration() { return 240; }
        getCurrentTime() { return this.time; }
        getPlaybackRate() { return this.rate; }
        setPlaybackRate(r: number) { this.rate = r; }
        play() { /* no-op */ }
        stop() { this.stopped = true; }
        cleanup() { /* no-op */ }
        setBus() { /* no-op */ }
        updateSettings() { /* no-op */ }
        fadeTo(v: number, d: number) { this.fades.push([v, d]); }
        isFadingOut() { return false; }
        seek(t: number) { this.time = t; }
        onEnded(cb: () => void) { this.ended = cb; }
        onPreEnd(cb: (id: string) => void) { this.preEnd = cb; }
        onIntroReached() { /* no-op */ }
        onOutroReached() { /* no-op */ }
        onPlaybackError() { /* no-op */ }
        onFadeOutStart() { /* no-op */ }
    },
}));

import { useAudioStore } from '../useAudioStore';
import { useProjectStore } from '../useProjectStore';
import { useSettingsStore } from '../useSettingsStore';
import { useToastStore } from '../useToastStore';
import { makeClip, makeColumn } from './fixtures';

const beat = (bpm: number) => ({ bpm, beatOffsetSec: 0.2, bpmConfidence: 0.8, beatGridScore: 4, bpmCheckedV2: true, bpmCheckedV3: true });
const A = makeClip({ id: 'A', name: 'Brano A', type: 'music', path: 'C:/m/a.mp3', ...beat(124) });
const B = makeClip({ id: 'B', name: 'Brano B', type: 'music', path: 'C:/m/b.mp3', ...beat(120) });
const C = makeClip({ id: 'C', name: 'Brano C', type: 'music', path: 'C:/m/c.mp3', ...beat(118) });
const NOBPM = makeClip({ id: 'N', name: 'Senza BPM', type: 'music', path: 'C:/m/n.mp3' });
const BAD = makeClip({ id: 'X', name: 'Illeggibile', type: 'music', path: 'C:/m/bad.wma' });
const BADBPM = makeClip({ id: 'Y', name: 'Illeggibile a tempo', type: 'music', path: 'C:/m/bad2.wma', ...beat(122) });
const BADNEXT = makeClip({ id: 'Z', name: 'Illeggibile in catena', type: 'music', path: 'C:/m/bad3.wma', nextAction: 'play_next' });
const D = makeClip({ id: 'D', name: 'Brano D', type: 'music', path: 'C:/m/d.mp3', ...beat(121) });
const FX1 = makeClip({ id: 'F1', name: 'Applauso', type: 'sfx', path: 'C:/fx/1.mp3' });
const FX2 = makeClip({ id: 'F2', name: 'Risata', type: 'sfx', path: 'C:/fx/2.mp3' });

const audio = () => useAudioStore.getState();
const playerOf = (id: string) => audio().activeClips[id]?.player as unknown as FakePlayer | undefined;
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const release = async () => { gate.pending.splice(0).forEach((p) => p.resolve()); await flush(); };
const fadedToZero = (p: FakePlayer | undefined) => !!p && p.fades.some((f) => f[0] === 0);

beforeEach(() => {
    gate.hold = false;
    gate.pending.length = 0;
    audio().stopAll();
    audio().setMixMode(false);
    useAudioStore.setState({ lastAutomix: null, fadingClipIds: [] });
    useSettingsStore.setState({ automixBeats: 8, crossfadeDuration: 2000 });
    useToastStore.setState({ toasts: [] });
    gate.players.length = 0;
    useProjectStore.setState({
        isDirty: false,
        columns: [
            makeColumn('col-music', 'music', [{ ...A }, { ...B }, { ...C }, { ...NOBPM }, { ...BAD }, { ...BADBPM }, { ...BADNEXT }, { ...D }]),
            makeColumn('col-sfx', 'sfx', [{ ...FX1 }, { ...FX2 }]),
        ],
    });
});

afterEach(async () => {
    // Nessun caricamento deve restare appeso tra un test e l'altro.
    gate.hold = false;
    audio().stopAll();
    await release();
});

describe('mix in preparazione — il secondo comando non parte sopra il primo', () => {
    beforeEach(() => audio().setMixMode(true));

    it('mentre l\'entrante si carica lo stato è visibile: chi esce, chi entra', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p = audio().playClip(B);
        await flush();
        expect(audio().mixInFlight).toEqual({ from: 'A', to: 'B' });
        expect(audio().isMusicStartPending()).toBe(true);
        expect(audio().activeClips.B).toBeUndefined();     // non ancora in onda
        await release(); await p;
        expect(audio().mixInFlight).toBeNull();
        expect(audio().isMusicStartPending()).toBe(false);
        expect(audio().activeClips.B).toBeDefined();
    });

    it('un altro brano lanciato a mano nella finestra viene ignorato (prima partiva sopra il mix)', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        const playersBefore = gate.players.length;
        await audio().playClip(C);                          // secondo gesto dell'operatore
        expect(gate.players.length).toBe(playersBefore);    // nessun lettore creato per C
        await release(); await p1;
        expect(audio().activeClips.C).toBeUndefined();
        expect(audio().activeClips.B).toBeDefined();
        expect(audio().fadingClipIds).toEqual(['A']);
        expect(audio().lastAutomix).toMatchObject({ mode: 'beatmatched', from: 'A', to: 'B' });
    });

    it('a mix avviato il comando successivo funziona di nuovo', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        await audio().playClip(C);                          // ignorato
        await release(); await p1;
        gate.hold = false;
        await audio().playClip(C);                          // ora B è in onda: mix B → C
        expect(audio().lastAutomix).toMatchObject({ from: 'B', to: 'C' });
        expect(audio().activeClips.C).toBeDefined();
    });

    it('fermare il brano in onda resta sempre possibile, anche nella finestra', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        await audio().playClip(A);                          // gesto sul brano in onda = stop
        expect(audio().activeClips.A).toBeUndefined();
        await release(); await p1;
    });

    it('la guardia ha una scadenza: un caricamento che non torna non rende sorda la colonna', async () => {
        await audio().playClip(A);
        gate.hold = true;
        void audio().playClip(B);
        await flush();
        const real = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(real + 9000);
        expect(audio().isMusicStartPending()).toBe(false);
        const pendingBefore = gate.pending.length;
        void audio().playClip(C);
        await flush();
        expect(gate.pending.length).toBe(pendingBefore + 1); // C non è stato ignorato
    });

    it('STOP ALL nella finestra libera subito lo stato e non lascia partire nulla', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        audio().stopAll();
        expect(audio().mixInFlight).toBeNull();
        expect(audio().isMusicStartPending()).toBe(false);
        await release(); await p1;
        expect(Object.keys(audio().activeClips)).toEqual([]);
        // …e il passaggio successivo non resta bloccato da «transizione già in corso».
        gate.hold = false;
        await audio().playClip(A);
        await audio().playClip(B);
        expect(audio().lastAutomix).toMatchObject({ mode: 'beatmatched', from: 'A', to: 'B' });
    });
});

describe('passaggio superato o fermo — non tocca quello che viene dopo', () => {
    beforeEach(() => audio().setMixMode(true));

    it('STOP ALL e nuovo mix mentre il vecchio caricamento è ancora appeso: il nuovo resta intatto', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);                     // mix A → B, B appeso
        await flush();
        audio().stopAll();
        gate.hold = false;
        await audio().playClip(A);                          // si riparte
        gate.hold = true;
        const p2 = audio().playClip(C);                     // nuovo mix A → C, in preparazione
        await flush();
        expect(audio().mixInFlight).toEqual({ from: 'A', to: 'C' });
        // Il vecchio caricamento di B torna solo adesso.
        gate.pending.filter((x) => x.path.endsWith('b.mp3')).forEach((x) => x.resolve());
        await flush(); await p1;
        expect(audio().mixInFlight).toEqual({ from: 'A', to: 'C' }); // non spento dal passaggio vecchio
        expect(audio().fadingClipIds).toContain('A');                // marcatore del nuovo mix intatto
        expect(audio().activeClips.B).toBeUndefined();
        await release(); await p2;
        expect(audio().lastAutomix).toMatchObject({ mode: 'beatmatched', from: 'A', to: 'C' });
        expect(audio().fadingClipIds).toEqual(['A']);
    });

    it('caricamento fermo da oltre 8 secondi: il passaggio viene abbandonato e il comando nuovo diventa un mix vero', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        const real = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(real + 9000);
        const p2 = audio().playClip(C);
        await flush();
        expect(audio().mixInFlight).toEqual({ from: 'A', to: 'C' });  // A → B abbandonato, parte A → C
        await release(); await p1; await p2;
        expect(audio().activeClips.B).toBeUndefined();      // il caricamento appeso è stato scartato
        expect(audio().activeClips.C).toBeDefined();
        expect(audio().fadingClipIds).toEqual(['A']);       // un solo brano in uscita, uno in entrata
        expect(audio().lastAutomix).toMatchObject({ mode: 'beatmatched', from: 'A', to: 'C' });
    });

    it('caricamento fermo: anche TRANSIZIONE e PROSSIMO tornano a funzionare', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        const real = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(real + 9000);
        const p2 = audio().automixTransition('A', 'C');
        await flush();
        await release(); await p1;
        expect((await p2).mode).toBe('beatmatched');
        expect(audio().activeClips.B).toBeUndefined();
    });
});

describe('crossfade classico — mai silenzio se l\'entrante non parte', () => {
    beforeEach(() => audio().setMixMode(true));

    it('la dissolvenza dell\'uscente si arma solo a entrante partito', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p = audio().playClip(NOBPM);
        await flush();
        expect(audio().fadingClipIds).toContain('A');       // marcatore: serve a non tagliarlo
        expect(fadedToZero(playerOf('A'))).toBe(false);     // ma suona ancora a volume pieno
        await release(); await p;
        expect(playerOf('A')!.fades.at(-1)).toEqual([0, 2000]);
        expect(audio().activeClips.N).toBeDefined();
        expect(audio().lastAutomix).toMatchObject({ mode: 'classic', reason: 'missing-bpm' });
    });

    it('file illeggibile: l\'uscente resta in onda intatto (prima sfumava nel silenzio)', async () => {
        await audio().playClip(A);
        await audio().playClip(BAD);
        expect(audio().activeClips.X).toBeUndefined();
        expect(audio().activeClips.A).toBeDefined();
        expect(audio().fadingClipIds).toEqual([]);
        expect(fadedToZero(playerOf('A'))).toBe(false);
        expect(playerOf('A')!.stopped).toBe(false);
        expect(audio().lastAutomix).toMatchObject({ mode: 'skipped', from: 'A', to: 'X' });
    });

    it('stesso esito nel ramo a tempo (già protetto, ora verificato)', async () => {
        await audio().playClip(A);
        await audio().playClip(BADBPM);
        expect(audio().activeClips.A).toBeDefined();
        expect(audio().fadingClipIds).toEqual([]);
        expect(fadedToZero(playerOf('A'))).toBe(false);
        expect(audio().lastAutomix).toMatchObject({ mode: 'skipped', to: 'Y' });
    });

    it('secondo gesto sull\'entrante (annulla il caricamento): l\'uscente resta in onda', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(NOBPM);
        await flush();
        await audio().playClip(NOBPM);                      // regola 1.4.9: annulla il lancio
        await release(); await p1;
        expect(audio().activeClips.N).toBeUndefined();
        expect(audio().activeClips.A).toBeDefined();
        expect(audio().fadingClipIds).toEqual([]);
        expect(fadedToZero(playerOf('A'))).toBe(false);
        expect(audio().lastAutomix).toMatchObject({ mode: 'skipped', from: 'A', to: 'N' });
    });
});

describe('PROSSIMO dal telefono (requestMixNext)', () => {
    it('doppio tocco durante il caricamento: il secondo è ignorato, il mix è uno solo', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const r1 = audio().requestMixNext();
        await flush();
        const r2 = audio().requestMixNext();
        expect(r1).toMatchObject({ outcome: 'mix', clip: { id: 'B' } });
        expect(r2.outcome).toBe('ignored');
        await release();
        expect(audio().activeClips.B).toBeDefined();
        expect(audio().fadingClipIds).toEqual(['A']);
        expect(audio().activeClips.C).toBeUndefined();
        expect(playerOf('A')!.stopped).toBe(false);
    });

    it('nulla in onda, doppio tocco: il primo brano parte una volta sola (prima il secondo tocco annullava la partenza)', async () => {
        gate.hold = true;
        const r1 = audio().requestMixNext();
        await flush();
        const r2 = audio().requestMixNext();
        expect(r1).toMatchObject({ outcome: 'start', clip: { id: 'A' } });
        expect(r2.outcome).toBe('ignored');
        await release();
        expect(Object.keys(audio().activeClips)).toEqual(['A']);
    });

    it('caricamento fermo oltre 8 secondi: PROSSIMO non ferma il brano in onda e non torna al primo', async () => {
        await audio().playClip(A);                          // A è anche il PRIMO brano della scaletta
        gate.hold = true;
        audio().requestMixNext();                           // mix A → B, B appeso
        await flush();
        const real = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(real + 9000);
        const r = audio().requestMixNext();
        await flush();
        expect(r).toMatchObject({ outcome: 'mix', clip: { id: 'B' } }); // il prossimo resta quello dopo A
        expect(audio().activeClips.A).toBeDefined();
        expect(playerOf('A')!.stopped).toBe(false);
        await release();
        expect(audio().activeClips.B).toBeDefined();
        expect(audio().fadingClipIds).toEqual(['A']);
    });

    it('fine scaletta', async () => {
        await audio().playClip(D);
        expect(audio().requestMixNext().outcome).toBe('end');
        expect(audio().activeClips.D).toBeDefined();
    });
});

describe('uscente che sparisce nella finestra — il brano di soccorso parte', () => {
    beforeEach(() => audio().setMixMode(true));

    it('uscente fermato (o finito) mentre l\'entrante si carica: un altro brano lanciato a mano non viene ignorato', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        audio().stopClip('A');                              // in onda non c'è più nulla
        const p2 = audio().playClip(C);                     // soccorso
        await flush();
        expect(gate.pending.some((x) => x.path.endsWith('c.mp3'))).toBe(true);
        expect(audio().mixInFlight).toBeNull();             // il passaggio A → B è abbandonato
        await release(); await p1; await p2;
        expect(Object.keys(audio().activeClips)).toEqual(['C']); // e B, appeso, è stato scartato
    });

    it('uscente fermato nella finestra: nessuno stop programmato lo ferma se viene rilanciato', async () => {
        useSettingsStore.setState({ crossfadeDuration: 50 });
        await audio().playClip(A);
        gate.hold = true;
        const p = audio().playClip(NOBPM);
        await flush();
        audio().stopClip('A');
        await release(); await p;
        expect(audio().activeClips.N).toBeDefined();
        gate.hold = false;
        audio().setMixMode(false);
        await audio().playClip(A);                          // l'operatore rimette A
        await new Promise((r) => setTimeout(r, 400));       // oltre crossfade + 200 ms
        expect(audio().activeClips.A).toBeDefined();
    });
});

describe('entrante in play_next che non parte — l\'uscente resta in onda', () => {
    beforeEach(() => audio().setMixMode(true));

    it('la catena non avanza da sola tagliando il brano in onda', async () => {
        await audio().playClip(A);
        await audio().playClip(BADNEXT);                    // illeggibile, e in play_next verso D
        await new Promise((r) => setTimeout(r, 80));        // oltre i 20 ms del sequencer
        expect(audio().activeClips.A).toBeDefined();
        expect(playerOf('A')!.stopped).toBe(false);
        expect(audio().activeClips.D).toBeUndefined();
        expect(audio().fadingClipIds).toEqual([]);
        expect(audio().lastAutomix).toMatchObject({ mode: 'skipped', from: 'A', to: 'Z' });
    });
});

describe('brano in play_next che esce con un mix — la sua catena non scavalca la scelta dell\'operatore', () => {
    const chain = () => useProjectStore.setState({
        isDirty: false,
        columns: [makeColumn('col-music', 'music', [{ ...A, nextAction: 'play_next' as const }, { ...B }, { ...C }, { ...BAD }])],
    });
    beforeEach(() => { chain(); audio().setMixMode(true); });

    it('mix manuale A → C negli ultimi secondi di A: il PreEnd di A non lancia B sopra C', async () => {
        await audio().playClip({ ...A, nextAction: 'play_next' });
        await audio().playClip(C);                          // l'operatore sceglie C, non il successivo
        playerOf('A')!.preEnd?.('A');                       // A arriva al suo punto di transizione
        await flush();
        await new Promise((r) => setTimeout(r, 60));
        expect(audio().activeClips.B).toBeUndefined();
        expect(audio().activeClips.C).toBeDefined();
        expect(playerOf('C')!.stopped).toBe(false);
    });

    it('lo stesso mentre il mix è ancora in preparazione', async () => {
        await audio().playClip({ ...A, nextAction: 'play_next' });
        gate.hold = true;
        const p = audio().playClip(C);
        await flush();
        playerOf('A')!.preEnd?.('A');
        await flush();
        expect(gate.pending.some((x) => x.path.endsWith('b.mp3'))).toBe(false); // B non viene nemmeno caricato
        await release(); await p;
        expect(audio().activeClips.C).toBeDefined();
        expect(audio().activeClips.B).toBeUndefined();
    });

    it('a fine brano, dopo un mix riuscito, il ripiego non rilancia il successivo', async () => {
        await audio().playClip({ ...A, nextAction: 'play_next' });
        await audio().playClip(C);
        playerOf('A')!.ended?.();                           // A finisce mentre sfuma
        await new Promise((r) => setTimeout(r, 60));
        expect(audio().activeClips.B).toBeUndefined();
        expect(audio().activeClips.C).toBeDefined();
    });

    it('mix fallito (entrante illeggibile): a fine brano la catena prosegue col successivo', async () => {
        await audio().playClip({ ...A, nextAction: 'play_next' });
        await audio().playClip(BAD);                        // non parte: A resta in onda
        expect(audio().activeClips.A).toBeDefined();
        playerOf('A')!.ended?.();                           // fine naturale di A
        await new Promise((r) => setTimeout(r, 60));
        expect(audio().activeClips.B).toBeDefined();        // play_next: niente silenzio
    });
});

describe('loadClip — non riscrive ciò che l\'analisi ha appena misurato', () => {
    it('durata misurata e tagli scritti nel frattempo restano', async () => {
        const snapshot = { ...B, duration: 0 };             // fotografia di quando la clip è stata aggiunta
        useProjectStore.getState().updateClip('col-music', 'B', { duration: 101.703, durationDecoded: true, trimStart: 1.2, trimEnd: 0.8 }, { runtime: true });
        await audio().loadClip(snapshot);
        const now = useProjectStore.getState().columns.find((c) => c.id === 'col-music')!.clips.find((c) => c.id === 'B')!;
        expect(now.duration).toBe(101.703);                 // non i 240 s dell'elemento audio
        expect(now.trimStart).toBe(1.2);
        expect(now.trimEnd).toBe(0.8);
    });
});

describe('due lanci a mano nella stessa colonna — vince l\'ultimo, mai due brani insieme', () => {
    it('modalità MIX, nulla in onda: il primo caricamento viene scartato', async () => {
        audio().setMixMode(true);
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        const p2 = audio().playClip(C);
        await release(); await p1; await p2;
        expect(audio().activeClips.B).toBeUndefined();
        expect(audio().activeClips.C).toBeDefined();
    });

    it('modalità MIX spenta: stesso comportamento', async () => {
        await audio().playClip(A);
        gate.hold = true;
        const p1 = audio().playClip(B);                     // taglia A, B in caricamento
        await flush();
        const p2 = audio().playClip(C);
        await release(); await p1; await p2;
        expect(Object.keys(audio().activeClips)).toEqual(['C']);
    });

    it('i pad FX restano polifonici: due effetti lanciati insieme suonano entrambi', async () => {
        gate.hold = true;
        const p1 = audio().playClip(FX1);
        await flush();
        const p2 = audio().playClip(FX2);
        await release(); await p1; await p2;
        expect(audio().activeClips.F1).toBeDefined();
        expect(audio().activeClips.F2).toBeDefined();
    });

    it('un lancio macchina non annulla il caricamento chiesto dall\'operatore', async () => {
        gate.hold = true;
        const p1 = audio().playClip(B);
        await flush();
        const p2 = audio().playClip(C, undefined, { machine: true });
        await release(); await p1; await p2;
        expect(audio().activeClips.B).toBeDefined();
    });
});
