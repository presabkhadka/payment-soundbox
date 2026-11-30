import { GeneratedAudio } from './text-to-speech-strategy';

/** Lets at most `limit` tasks run at once; the rest wait in FIFO order. */
export class Semaphore {
    private active = 0;
    private readonly waiting: Array<() => void> = [];

    constructor(private readonly limit: number) {}

    async run<T>(task: () => Promise<T>): Promise<T> {
        if (this.active >= this.limit) {
            await new Promise<void>(resolve => this.waiting.push(resolve));
        }
        this.active++;
        try {
            return await task();
        } finally {
            this.active--;
            this.waiting.shift()?.();
        }
    }
}

interface Entry {
    audio: Promise<GeneratedAudio>;
    expiresAt: number;
}

/**
 * Keeps synthesized clips in memory for a short time so that pre-warming and several screens on the
 * same channel share one synthesis. Nothing is written to disk. Failed syntheses are not cached.
 */
export class AudioCache {
    private readonly entries = new Map<string, Entry>();

    constructor(
        private readonly ttlMs: number,
        private readonly maxEntries = 100,
        private readonly now: () => number = Date.now,
    ) {}

    /** Returns the cached clip for `key`, or runs `produce` once and shares the result. */
    get(key: string, produce: () => Promise<GeneratedAudio>): Promise<GeneratedAudio> {
        this.sweep();
        const hit = this.entries.get(key);
        if (hit) return hit.audio;
        const audio = produce();
        this.entries.set(key, { audio, expiresAt: this.now() + this.ttlMs });
        audio.catch(() => {
            if (this.entries.get(key)?.audio === audio) this.entries.delete(key);
        });
        while (this.entries.size > this.maxEntries) {
            this.entries.delete(this.entries.keys().next().value as string);
        }
        return audio;
    }

    has(key: string): boolean {
        this.sweep();
        return this.entries.has(key);
    }

    clear() {
        this.entries.clear();
    }

    private sweep() {
        const now = this.now();
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt <= now) this.entries.delete(key);
        }
    }
}
