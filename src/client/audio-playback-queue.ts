/** The subset of `HTMLAudioElement` the queue uses (lets tests supply a fake). */
export interface AudioLike {
    src: string;
    volume: number;
    muted: boolean;
    play(): Promise<void>;
    pause(): void;
    removeAttribute(name: string): void;
    load(): void;
    onended: ((ev: Event) => unknown) | null;
    onerror: ((ev: Event | string) => unknown) | null;
}

export interface QueueItem {
    id: string;
    /** Fetches the audio. Called only when the item reaches the front of the queue. */
    load: () => Promise<Blob>;
}

/**
 * `locked`: the browser blocks audio until the user interacts with the page; call `unlock()` from a
 * click handler. `idle`: ready and waiting. `playing`: a clip is playing.
 */
export type PlaybackState = 'locked' | 'idle' | 'playing';

export type SkipReason = 'muted' | 'backlog';

export interface AudioPlaybackQueueOptions {
    volume?: number;
    muted?: boolean;
    /** Ids already played (e.g. restored from storage), never played again. */
    playedIds?: Iterable<string>;
    maxRemembered?: number;
    onStateChange?: (state: PlaybackState) => void;
    onPlayed?: (id: string) => void;
    /**
     * Most clips allowed to wait behind the one playing. When more arrive, the oldest waiting clips are
     * dropped (reported via `onSkipped` with reason `'backlog'`) so a burst of payments doesn't turn into
     * minutes of non-stop speech. Default: unlimited.
     */
    maxQueue?: number;
    /** A clip dropped without playing: the queue was muted, or the backlog exceeded `maxQueue`. */
    onSkipped?: (id: string, reason: SkipReason) => void;
    onError?: (id: string, error: unknown) => void;
    createAudio?: () => AudioLike;
    createObjectURL?: (blob: Blob) => string;
    revokeObjectURL?: (url: string) => void;
}

/** 50 ms of 8 kHz 16-bit silence as a WAV data URI, played inside a user gesture to unlock audio. */
function silentWavDataUri(): string {
    const samples = 400;
    const bytes = new Uint8Array(44 + samples * 2);
    const view = new DataView(bytes.buffer);
    const ascii = (offset: number, text: string) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
    ascii(0, 'RIFF');
    view.setUint32(4, 36 + samples * 2, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 16000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, samples * 2, true);
    let binary = '';
    bytes.forEach(b => (binary += String.fromCharCode(b)));
    return `data:audio/wav;base64,${btoa(binary)}`;
}

/**
 * Plays announcements one at a time, in arrival order, never twice. Releases each clip's object URL
 * after playback. If the browser blocks autoplay the current clip stays queued until `unlock()`.
 */
export class AudioPlaybackQueue {
    private readonly items: QueueItem[] = [];
    private readonly known = new Set<string>();
    private readonly played: string[] = [];
    private readonly audio: AudioLike;
    private state: PlaybackState = 'locked';
    private pumping = false;
    /** The clip currently being fetched or played; never dropped by backlog trimming. */
    private current: QueueItem | undefined;
    private _volume: number;
    private _muted: boolean;

    constructor(private readonly options: AudioPlaybackQueueOptions = {}) {
        this.audio = (options.createAudio ?? (() => new Audio() as unknown as AudioLike))();
        this._volume = clampVolume(options.volume ?? 1);
        this._muted = options.muted ?? false;
        for (const id of options.playedIds ?? []) this.remember(id);
    }

    get playbackState() {
        return this.state;
    }
    get volume() {
        return this._volume;
    }
    get muted() {
        return this._muted;
    }
    get pending() {
        return this.items.length;
    }

    /** Ids played (or skipped as failed), newest last. Persist these to avoid replays after reload. */
    get playedIds(): readonly string[] {
        return this.played;
    }

    /** Must be called from a user gesture (click / key press) to allow audio playback. */
    async unlock(): Promise<boolean> {
        if (this.state !== 'locked') return true;
        try {
            this.audio.src = silentWavDataUri();
            this.audio.volume = 0;
            await this.audio.play();
            this.audio.pause();
            this.setState('idle');
            void this.pump();
            return true;
        } catch {
            this.setState('locked');
            return false;
        }
    }

    /** True if this id is queued, playing, or was already played/skipped. */
    has(id: string): boolean {
        return this.known.has(id);
    }

    /** Adds a clip. Returns false if this id was already queued or played. */
    enqueue(item: QueueItem): boolean {
        if (this.known.has(item.id)) return false;
        this.known.add(item.id);
        this.items.push(item);
        this.trimBacklog();
        void this.pump();
        return true;
    }

    private trimBacklog() {
        const max = this.options.maxQueue ?? Infinity;
        let waiting = this.items.filter(i => i !== this.current);
        while (waiting.length > max) {
            const dropped = waiting[0];
            this.items.splice(this.items.indexOf(dropped), 1);
            this.finish(dropped.id);
            this.options.onSkipped?.(dropped.id, 'backlog');
            waiting = waiting.slice(1);
        }
    }

    setVolume(volume: number) {
        this._volume = clampVolume(volume);
        this.audio.volume = this._volume;
    }

    /** While muted, queued clips are skipped (marked played) rather than piling up. */
    setMuted(muted: boolean) {
        this._muted = muted;
        this.audio.muted = muted;
        if (!muted) void this.pump();
    }

    dispose() {
        this.items.length = 0;
        this.audio.pause();
        this.audio.onended = null;
        this.audio.onerror = null;
    }

    private async pump() {
        if (this.pumping || this.state === 'locked') return;
        this.pumping = true;
        try {
            while (this.items.length && !this.isLocked()) {
                const item = this.items[0];
                if (this._muted) {
                    this.items.shift();
                    this.finish(item.id);
                    this.options.onSkipped?.(item.id, 'muted');
                    continue;
                }
                this.current = item;
                const outcome = await this.playItem(item).finally(() => (this.current = undefined));
                if (outcome === 'blocked') {
                    this.setState('locked'); // keep the item queued until unlock()
                    break;
                }
                this.items.shift();
                if (outcome === 'played') {
                    this.finish(item.id);
                    this.options.onPlayed?.(item.id);
                }
            }
        } finally {
            this.pumping = false;
            if (this.state === 'playing') this.setState('idle');
        }
    }

    private async playItem(item: QueueItem): Promise<'played' | 'blocked' | 'failed'> {
        let url: string | undefined;
        const revoke = this.options.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));
        try {
            const blob = await item.load();
            url = (this.options.createObjectURL ?? ((b: Blob) => URL.createObjectURL(b)))(blob);
            this.setState('playing');
            this.audio.volume = this._volume;
            this.audio.muted = this._muted;
            const ended = new Promise<void>((resolve, reject) => {
                this.audio.onended = () => resolve();
                this.audio.onerror = () => reject(new Error('Audio playback failed'));
            });
            this.audio.src = url;
            await this.audio.play();
            await ended;
            return 'played';
        } catch (error) {
            if ((error as { name?: string })?.name === 'NotAllowedError') {
                return 'blocked';
            }
            this.finish(item.id); // don't retry a broken clip forever
            this.options.onError?.(item.id, error);
            return 'failed';
        } finally {
            this.audio.onended = null;
            this.audio.onerror = null;
            if (url) {
                this.audio.removeAttribute('src');
                this.audio.load();
                revoke(url);
            }
        }
    }

    private finish(id: string) {
        this.played.push(id);
        const max = this.options.maxRemembered ?? 200;
        while (this.played.length > max) {
            const old = this.played.shift()!;
            this.known.delete(old);
        }
    }

    private remember(id: string) {
        this.known.add(id);
        this.finish(id);
    }

    /** A method (not an inline check) because `state` changes across awaits. */
    private isLocked() {
        return this.state === 'locked';
    }

    private setState(state: PlaybackState) {
        if (state === this.state) return;
        this.state = state;
        this.options.onStateChange?.(state);
    }
}

function clampVolume(v: number) {
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}
