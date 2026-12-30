import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

// Set STB_VORBIS_ENTRY=../dist/index.js to test the built bundle instead
const { StbVorbis } = (await import(
    process.env.STB_VORBIS_ENTRY ?? "../src/index.js"
)) as typeof import("../src/index.js");

const read = (name: string) =>
    new Uint8Array(fs.readFileSync(new URL(`files/${name}`, import.meta.url)));

interface OggPage {
    start: number;
    end: number;
}

const getPages = (file: Uint8Array) => {
    const pages = new Array<OggPage>();
    let start = 0;
    while (start < file.length) {
        const segmentCount = file[start + 26];
        let end = start + 27 + segmentCount;
        for (let index = 0; index < segmentCount; index++) {
            end += file[start + 27 + index];
        }
        pages.push({ start, end });
        start = end;
    }
    return pages;
};

/**
 * Sets the granule position of a page and fixes its CRC. stb_vorbis checks
 * the CRC when it looks for the last page, and ignores pages that fail.
 */
const setGranule = (file: Uint8Array, page: OggPage, granule: number) => {
    const view = new DataView(file.buffer, file.byteOffset);
    view.setBigUint64(page.start + 6, BigInt(granule), true);
    // Ogg CRC32 of the page: polynomial 0x04c11db7, no reflection, no final xor
    // And the checksum field counted as zero
    view.setUint32(page.start + 22, 0, true);
    let crc = 0;
    for (const byte of file.subarray(page.start, page.end)) {
        crc ^= byte << 24;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 0x80_00_00_00 ? (crc << 1) ^ 0x04_c1_1d_b7 : crc << 1;
        }
    }
    view.setUint32(page.start + 22, crc >>> 0, true);
};

/**
 * Builds a stream with two audio pages from stereo.ogg, with the given
 * granule positions.
 */
const twoAudioPages = (firstGranule: number, secondGranule: number) => {
    const file = read("stereo.ogg");
    const pages = getPages(file);
    // Two header pages and one audio page
    assert.equal(pages.length, 3);
    const audio = file.subarray(pages[2].start, pages[2].end);
    const output = new Uint8Array(pages[2].start + audio.length * 2);
    output.set(file.subarray(0, pages[2].start));
    output.set(audio, pages[2].start);
    output.set(audio, pages[2].start + audio.length);
    const [first, second] = getPages(output).slice(2);
    // Clear the end of stream flag on the first copy
    output[first.start + 5] = 0;
    setGranule(output, first, firstGranule);
    setGranule(output, second, secondGranule);
    return output;
};

describe("StbVorbis", () => {
    it("decodes a mono stream", async () => {
        await StbVorbis.ready;
        const audio = StbVorbis.decode(read("mono.ogg"));
        assert.equal(audio.channels.length, 1);
        assert.equal(audio.sampleRate, 8000);
        assert.equal(audio.channels[0].length, 2000);
    });

    it("decodes a stereo stream", async () => {
        await StbVorbis.ready;
        const audio = StbVorbis.decode(read("stereo.ogg"));
        assert.equal(audio.channels.length, 2);
        assert.equal(audio.sampleRate, 8000);
        assert.equal(audio.channels[0].length, 2000);
        assert.equal(audio.channels[1].length, 2000);
    });

    it("outputs audible samples within range", async () => {
        await StbVorbis.ready;
        const [channel] = StbVorbis.decode(read("mono.ogg")).channels;
        let peak = 0;
        for (const sample of channel) {
            assert.ok(Number.isFinite(sample));
            peak = Math.max(peak, Math.abs(sample));
        }
        assert.ok(peak > 0.05 && peak <= 1.5, `unexpected peak ${peak}`);
    });

    it("rejects garbage", async () => {
        await StbVorbis.ready;
        assert.throws(() => StbVorbis.decode(new Uint8Array(256).fill(0x41)));
    });

    it("rejects a truncated stream", async () => {
        await StbVorbis.ready;
        const file = read("mono.ogg");
        assert.throws(() => StbVorbis.decode(file.subarray(0, 100)));
    });

    it("keeps working after failures", async () => {
        await StbVorbis.ready;
        assert.throws(() => StbVorbis.decode(new Uint8Array(0)));
        assert.equal(StbVorbis.decode(read("mono.ogg")).channels.length, 1);
    });

    it("survives corrupted input without crashing the process", async () => {
        await StbVorbis.ready;
        const file = read("stereo.ogg");
        for (let seed = 1; seed <= 200; seed++) {
            const copy = file.slice();
            // Cheap deterministic flips, only the outcome matters
            for (let flip = 0; flip < 4; flip++) {
                const index = (seed * 7919 + flip * 104_729) % copy.length;
                copy[index] ^= 1 << ((seed + flip) % 8);
            }
            try {
                StbVorbis.decode(copy);
            } catch (error) {
                assert.ok(error instanceof Error);
            }
        }
        assert.equal(StbVorbis.decode(file).channels.length, 2);
    });

    // The lengths are what stb_vorbis gives. Libvorbisfile gives 4000, 4048
    // And 4304 for the first three, since it follows the positions exactly.
    describe("granule positions that don't match the audio", () => {
        it("decodes a stream with a normal granule position", async () => {
            await StbVorbis.ready;
            const audio = StbVorbis.decode(twoAudioPages(2000, 4000));
            // Cut to the position of the last page
            assert.equal(audio.channels[0].length, 4000);
        });

        it("decodes a stream that starts late", async () => {
            await StbVorbis.ready;
            const late = StbVorbis.decode(twoAudioPages(12_000, 14_000));
            assert.equal(late.channels.length, 2);
            assert.equal(late.channels[0].length, 4096);
        });

        it("decodes a stream with a gap in the positions", async () => {
            await StbVorbis.ready;
            const gap = StbVorbis.decode(twoAudioPages(2000, 9000));
            // The last position is far ahead, so the padding of the last block stays
            assert.equal(gap.channels[0].length, 4352);
        });

        it("keeps a cut off last page if the position allows it", async () => {
            await StbVorbis.ready;
            const file = twoAudioPages(9000, 12_000);
            const last = getPages(file)[3];
            const cut = file.subarray(
                0,
                last.start + (last.end - last.start) / 2
            );
            const audio = StbVorbis.decode(cut);
            // The first page is the last complete one, and its position cuts nothing
            assert.equal(audio.channels[0].length, 3328);
        });
    });
});
