// v1.15.34 — Note brevi della schermata «Novità» (standard di distribuzione 2.0, §4).
//
// Una voce per versione, in italiano e inglese: poche righe su ciò che l'utente
// nota in regia. Il changelog completo resta in docs/changelogs e nella pagina
// della release. Una versione senza voce mostra il testo generico
// (modal.whatsNew.fallback) con il link alle note complete.

export interface WhatsNewEntry {
    it: string[];
    en: string[];
}

export const WHATS_NEW: Record<string, WhatsNewEntry> = {
    '1.15.41': {
        it: [
            'Aggiornamento su Windows: dopo «Riavvia e installa» il programma si chiude sempre. In un caso restava in memoria senza finestra e l’installazione si fermava su «non può essere chiuso».',
            'L’installatore ora chiude da sé un programma rimasto aperto o bloccato, senza chiederti di farlo a mano.',
        ],
        en: [
            'Updating on Windows: after "Restart and install" the program always closes. In one case it stayed in memory without a window and the installation stopped on "cannot be closed".',
            'The installer now closes by itself a program left open or stuck, without asking you to do it by hand.',
        ],
    },
    '1.15.40': {
        it: [
            'Modalità MIX: un doppio tocco o un doppio clic non fa più partire un altro brano sopra il mix. Vale per PROSSIMO dal telefono, TRANSIZIONE, START e le righe della scaletta.',
            'Due brani lanciati a mano uno dopo l’altro nella stessa colonna: va in onda solo l’ultimo. Prima potevano suonare insieme.',
            'Crossfade classico: se il brano successivo non parte (file illeggibile), quello in onda resta in onda. Prima sfumava nel silenzio.',
            'Telefono: un comando arrivato in ritardo (Wi-Fi bloccato) non viene più eseguito fuori tempo; la pressione lunga su un pad manda un solo comando; i brani con file mancante sono segnalati; il doppio tocco su PLAY non annulla più il lancio.',
            '«Auto a fine brano» si spegne chiudendo la vista MIX. Se il brano successivo non parte, prova quello dopo.',
            'I tagli fatti a mano non vengono più sovrascritti quando una clip viene spostata in CANZONI o PRE-SHOW.',
            'La durata misurata dei brani viene ricontrollata quando il file sul disco cambia. Alla prima apertura di ogni progetto le durate di CANZONI e PRE-SHOW vengono rimisurate una volta: salva il progetto per non ripeterlo.',
            'Controllo Remoto: aggiornato il componente di rete, che aveva una vulnerabilità nota.',
        ],
        en: [
            'MIX mode: a double tap or a double click no longer starts another track on top of the mix. This applies to NEXT from the phone, TRANSITION, START and the playlist rows.',
            'Two tracks launched by hand one after the other in the same column: only the last one goes on air. Before, they could play together.',
            'Classic crossfade: if the next track does not start (unreadable file), the one on air stays on air. Before, it faded into silence.',
            'Phone: a command that arrives late (stalled Wi-Fi) is no longer carried out of time; a long press on a pad sends a single command; tracks with a missing file are marked; a double tap on PLAY no longer cancels the launch.',
            '"Auto at end of track" turns off when the MIX view is closed. If the next track does not start, it tries the one after.',
            'Manual trims are no longer overwritten when a clip is moved to SONGS or PRE-SHOW.',
            'The measured duration of tracks is checked again when the file on disk changes. The first time each project is opened, the durations of SONGS and PRE-SHOW are measured again once: save the project so it is not repeated.',
            'Remote Control: the network component, which had a known vulnerability, has been updated.',
        ],
    },
    '1.15.39': {
        it: [
            'Modalità MIX, «Auto a fine brano»: il mix parte sempre in tempo. Prima su alcuni brani si fermava alla fine senza mixarsi col successivo.',
            'Quando il passaggio è un crossfade classico, il brano uscente si sente fin quasi alla fine (prima ne andavano persi alcuni secondi).',
            'Alcuni file dichiarano una durata falsa (es. 5:21 invece di 1:42): ora la durata vera viene misurata. La dissolvenza finale e il tempo che manca sono giusti.',
        ],
        en: [
            'MIX mode, "Auto at end of track": the mix always starts in time. Before, some tracks stopped at the end without mixing into the next one.',
            'When the change is a classic crossfade, the outgoing track plays almost to its end (a few seconds used to be lost).',
            'Some files declare a false duration (e.g. 5:21 instead of 1:42): the real duration is now measured. The fade-out and the remaining time are correct.',
        ],
    },
    '1.15.38': {
        it: [
            'Taglio automatico del silenzio riscritto: una pausa dentro la canzone poteva far partire il brano da metà o toglierne la fine. Ora si taglia solo il silenzio all’inizio e alla fine del file.',
            'Dissolvenze finali e attacchi morbidi non vengono più tagliati.',
            'Alla prima apertura dei progetti i tagli automatici vengono ricalcolati; quelli fatti a mano restano come sono. Salva il progetto per conservare la correzione.',
            'Smart Cues: il marker di outro non cade più su una pausa interna (in PRE-SHOW faceva partire il brano dopo).',
            'Telefono: i nomi lunghi dei pad non si spezzano più a metà parola.',
        ],
        en: [
            'Automatic silence trim rewritten: a pause inside a song could start the track halfway through or cut off its ending. Now only the silence at the start and end of the file is trimmed.',
            'Fade-outs and soft attacks are no longer cut.',
            'The first time a project is opened, automatic trims are recalculated; trims you set by hand stay as they are. Save the project to keep the fix.',
            'Smart Cues: the outro marker no longer lands on a pause inside the track (in PRE-SHOW it started the next track).',
            'Phone: long pad names no longer break in the middle of a word.',
        ],
    },
    '1.15.37': {
        it: [
            'Pad FX dal telefono: il Controllo Remoto mostra la cartwall con i suoi colori, e il pad parte appena lo tocchi. QR code nelle Impostazioni, PIN che non cambia più a ogni avvio.',
            'Modalità MIX: con la vista MIX aperta ogni cambio di brano è un mix, anche quando lo fai tu (clic, tasto, MIDI, telefono). Dal telefono: MIX acceso/spento e un grande PROSSIMO.',
            'Durata del mix a scelta: corto (4 beat) per classifiche veloci e medley, medio, lungo.',
            'Mix a tempo corretto: il primo battito dei brani era sbagliato fino a 90 ms e i passaggi rapidi uscivano sfasati. I brani vengono rianalizzati una volta, da soli.',
            'I brani senza un ritmo regolare passano con un crossfade, mai con battute agganciate a caso.',
            'Barra in alto riorganizzata: progetto e registrazione a sinistra, console audio al centro, diretta e orologio a destra; più grande sugli schermi Full HD.',
        ],
        en: [
            'FX pads from your phone: Remote Control shows the cartwall in its colours, and a pad fires the moment you touch it. QR code in Settings, and the PIN no longer changes at every launch.',
            'MIX mode: with the MIX view open every track change is a mix, even when you make it yourself (click, key, MIDI, phone). From the phone: MIX on/off and a large NEXT button.',
            'Choose the mix length: short (4 beats) for fast chart countdowns and medleys, medium, long.',
            'Beat-matched mixing fixed: the first beat of tracks could be up to 90 ms off and fast changes came out of phase. Tracks are analysed again once, automatically.',
            'Tracks without a steady beat change with a crossfade, never with beats locked at random.',
            'Top bar reorganised: project and recording on the left, audio console in the centre, live controls and clock on the right; larger on Full HD screens.',
        ],
    },
    '1.15.36': {
        it: [
            'Interfaccia nuova, «Pad luminosi»: la board è una superficie con tasti in rilievo e la clip in onda si accende del colore della sua colonna.',
            'Il display IN ONDA mostra l’avanzamento vero con LED: ciano durante l’intro, ambra dall’outro in poi.',
            'Testi più grandi e contrasto verificato su tutte le schermate; le impostazioni disattivate ora si leggono.',
            'I caratteri sono inclusi nel programma e funzionano anche senza rete.',
            'Comprende le correzioni della 1.15.35: Ctrl+R non ricarica più, i controller MIDI funzionano, la registrazione non si perde chiudendo.',
        ],
        en: [
            'New "Backlit Pads" interface: the board is a surface of raised keys and the clip on air lights up in its column’s colour.',
            'The ON AIR display shows the real progress with LEDs: cyan during the intro, amber from the outro on.',
            'Larger text and contrast checked on every screen; disabled settings are now readable.',
            'Fonts are bundled with the program and work offline too.',
            'Includes the 1.15.35 fixes: Ctrl+R no longer reloads, MIDI controllers work, the recording is not lost on quit.',
        ],
    },
    '1.15.35': {
        it: [
            'Ctrl+R non ricarica più l’interfaccia: in diretta fermava tutto.',
            'I controller MIDI tornano a funzionare (lanci, MIDI Learn, comandi globali).',
            'Chiudendo il programma con una registrazione in corso o non esportata, ora viene chiesta conferma.',
            'L’esportazione con audio non sovrascrive più i file già archiviati con lo stesso nome.',
            'Una clip che non si può riprodurre mostra un avviso e la sequenza passa alla successiva.',
        ],
        en: [
            'Ctrl+R no longer reloads the interface: on air it stopped everything.',
            'MIDI controllers work again (launching, MIDI Learn, global commands).',
            'Quitting with a recording running or not yet exported now asks for confirmation.',
            'Export with audio no longer overwrites archived files with the same name.',
            'A clip that cannot be played shows a message and the sequence moves on to the next one.',
        ],
    },
    '1.15.34': {
        it: [
            'Limiter del master corretto: non alza più di mezzo decibel tutto il programma e tiene davvero il tetto impostato. Prima, con segnali molto forti, poteva superare 0 dBFS.',
            'Glue Multibanda ritarato di conseguenza: con il Glue acceso il livello resta quello di prima.',
            'Questa finestra: dopo ogni aggiornamento riassume le novità, una volta sola.',
        ],
        en: [
            'Master limiter fixed: it no longer raises the whole programme by half a decibel, and it really holds the ceiling you set. Before, very loud signals could go above 0 dBFS.',
            'Multiband Glue recalibrated to match: with the Glue on, the level stays where it was.',
            'This window: after every update it sums up what is new, just once.',
        ],
    },
};

/** Note della versione nella lingua dell'interfaccia (inglese per ogni lingua diversa dall'italiano). */
export function whatsNewFor(version: string, language: string): string[] | null {
    const entry = WHATS_NEW[version];
    if (!entry) return null;
    return language.toLowerCase().startsWith('it') ? entry.it : entry.en;
}

export const releasePageUrl = (version: string): string =>
    `https://github.com/Pitz72/RRLMP/releases/tag/v${version}`;
