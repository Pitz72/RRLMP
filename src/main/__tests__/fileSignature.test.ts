import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readFileSignature, sameFileSignature } from '../fileSignature';

// v1.15.40 (audit 2026-12-11) — firma del file su cui è stata misurata la durata.
// File veri in una cartella temporanea: qui conta il comportamento del filesystem.
let dir = '';
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrlmp-sig-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('readFileSignature', () => {
    it('dimensione e data di modifica, con la data intera in millisecondi', async () => {
        const f = path.join(dir, 'a.bin');
        fs.writeFileSync(f, Buffer.alloc(1234));
        const sig = await readFileSignature(f);
        expect(sig).not.toBeNull();
        expect(sig!.size).toBe(1234);
        expect(Number.isInteger(sig!.mtimeMs)).toBe(true);
    });

    it('due letture dello stesso file danno la stessa firma', async () => {
        const f = path.join(dir, 'b.bin');
        fs.writeFileSync(f, Buffer.alloc(64));
        expect(sameFileSignature(await readFileSignature(f), await readFileSignature(f))).toBe(true);
    });

    it('file sostituito con lo stesso nome → firma diversa (dimensione)', async () => {
        const f = path.join(dir, 'c.bin');
        fs.writeFileSync(f, Buffer.alloc(1000));
        const before = await readFileSignature(f);
        fs.writeFileSync(f, Buffer.alloc(1500));
        expect(sameFileSignature(before, await readFileSignature(f))).toBe(false);
    });

    it('stessa dimensione ma data di modifica diversa → firma diversa', async () => {
        const f = path.join(dir, 'd.bin');
        fs.writeFileSync(f, Buffer.alloc(1000));
        const before = await readFileSignature(f);
        const later = new Date(Date.now() + 60_000);
        fs.utimesSync(f, later, later);
        const after = await readFileSignature(f);
        expect(after!.size).toBe(before!.size);
        expect(sameFileSignature(before, after)).toBe(false);
    });

    it('file assente o cartella → null, mai un\'eccezione', async () => {
        expect(await readFileSignature(path.join(dir, 'non-esiste.mp3'))).toBeNull();
        expect(await readFileSignature(dir)).toBeNull();
    });
});

describe('sameFileSignature', () => {
    it('una firma mancante non è mai «uguale»', () => {
        const s = { size: 1, mtimeMs: 2 };
        expect(sameFileSignature(null, s)).toBe(false);
        expect(sameFileSignature(s, undefined)).toBe(false);
        expect(sameFileSignature(null, null)).toBe(false);
        expect(sameFileSignature(s, { ...s })).toBe(true);
    });
});
