import { AudioPlaybackQueue, AudioPlaybackQueueOptions, PlaybackState, SkipReason } from './audio-playback-queue';
import { createSseParser } from './sse-parser';

/** Same shape as the server's `PaymentAnnouncementPayload`. */
export interface Announcement {
    id: string;
    orderId?: string;
    orderCode: string;
    text: string;
    audioUrl: string;
    contentType: string;
    /** Codes of the payment methods that paid the order. */
    paymentMethods?: string[];
    createdAt: string;
}

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized' | 'stopped';

type MaybePromise<T> = T | Promise<T>;

export interface AnnouncementClientOptions {
    /** Vendure server origin, e.g. `https://shop.example.com`. Use `''` for same-origin. */
    serverUrl: string;
    /** Bearer session token (Vendure `tokenMethod: 'bearer'`). Omit for cookie sessions. */
    getAuthToken?: () => MaybePromise<string | null | undefined>;
    /**
     * Channel tokens of the stores this device announces for. One stream is opened per channel; all of
     * them feed a single playback queue, so clips never overlap and an order in several channels is
     * spoken once.
     */
    getChannelTokens?: () => MaybePromise<string[]>;
    /** @deprecated Use `getChannelTokens`. Single-channel shorthand. */
    getChannelToken?: () => MaybePromise<string | null | undefined>;
    /** Only announcements for which this returns true are queued, acknowledged and reported. */
    filter?: (announcement: Announcement) => boolean;
    /** Header carrying the channel token. Default `vendure-token`. */
    channelTokenKey?: string;
    /** Default `'include'`, so cookie sessions work across origins. */
    credentials?: RequestCredentials;
    /** Remember played ids in `localStorage` under this key, so reloads never replay. `null` disables. */
    storageKey?: string | null;
    reconnectDelayMs?: { initial: number; max: number };
    onAnnouncement?: (announcement: Announcement) => void;
    onConnectionChange?: (status: ConnectionStatus) => void;
    onPlaybackChange?: (state: PlaybackState) => void;
    onPlayed?: (announcement: Announcement) => void;
    /** An announcement that won't be spoken: muted, or dropped because of a backlog (see `maxQueue`). */
    onSkipped?: (announcement: Announcement, reason: SkipReason) => void;
    /**
     * Most announcements waiting to be spoken. During a burst the oldest are dropped (and reported via
     * `onSkipped`) so playback stays current. Default `5`; `Infinity` speaks everything.
     */
    maxQueue?: number;
    onError?: (error: unknown) => void;
    /** Extra queue options (volume, muted, test hooks). */
    playback?: Omit<AudioPlaybackQueueOptions, 'onStateChange' | 'onPlayed' | 'playedIds'>;
    /** Injected for tests. Default: global `fetch`. */
    fetch?: typeof fetch;
}

const STREAM_PATH = '/payment-announcer/stream';
const ackPath = (id: string) => `/payment-announcer/announcements/${encodeURIComponent(id)}/ack`;

/**
 * @description
 * Connects a browser to the payment-announcer stream and plays each announcement once.
 *
 * - Authenticates with the Vendure session (bearer token or cookie) and the channel token.
 * - Reconnects with exponential backoff; ignores ids it has already played.
 * - Sends `delivered` and `played` acknowledgements.
 * - Call `enableSound()` from a click handler: browsers block audio until the user interacts.
 *
 * @example
 * ```ts
 * const client = new AnnouncementClient({
 *     serverUrl: 'https://shop.example.com',
 *     getAuthToken: () => localStorage.getItem('vendure-session-token'),
 *     getChannelToken: () => 'my-store-token',
 * });
 * client.start();
 * button.onclick = () => client.enableSound();
 * ```
 */
interface Stream {
    abort?: AbortController;
    status: ConnectionStatus;
}

export class AnnouncementClient {
    readonly queue: AudioPlaybackQueue;
    private status: ConnectionStatus = 'idle';
    private running = false;
    /** Incremented on every (re)start so loops from a previous configuration exit. */
    private generation = 0;
    private streams = new Map<string, Stream>();
    private channelTokensOverride: string[] | undefined;
    private filter: ((a: Announcement) => boolean) | undefined;
    /** Announcements in flight, with the channel token of the stream they arrived on. */
    private readonly byId = new Map<string, { announcement: Announcement; channelToken?: string }>();

    constructor(private readonly options: AnnouncementClientOptions) {
        this.filter = options.filter;
        this.queue = new AudioPlaybackQueue({
            maxQueue: options.maxQueue ?? 5,
            ...options.playback,
            playedIds: this.loadPlayed(),
            onStateChange: state => options.onPlaybackChange?.(state),
            onPlayed: id => this.handlePlayed(id),
            onSkipped: (id, reason) => {
                // Not played, so no "played" ack, but never replayed either.
                const entry = this.byId.get(id);
                this.byId.delete(id);
                this.savePlayed();
                options.playback?.onSkipped?.(id, reason);
                if (entry) options.onSkipped?.(entry.announcement, reason);
            },
            onError: (id, error) => {
                this.byId.delete(id);
                this.savePlayed();
                options.playback?.onError?.(id, error);
                options.onError?.(error);
            },
        });
    }

    get connectionStatus() {
        return this.status;
    }

    start() {
        if (this.running) return;
        this.running = true;
        void this.openStreams(++this.generation);
    }

    /** Closes every stream. Played ids and the playback queue are kept. */
    stop() {
        this.running = false;
        this.generation++;
        for (const stream of this.streams.values()) stream.abort?.abort();
        this.streams.clear();
        this.setStatus('stopped');
    }

    dispose() {
        this.stop();
        this.queue.dispose();
    }

    /** Listens to a different set of channels from now on (reconnects; nothing is replayed). */
    setChannelTokens(tokens: string[]) {
        this.channelTokensOverride = [...tokens];
        this.restart();
    }

    /** Changes which announcements are accepted. Reconnects so recent unplayed ones are re-evaluated. */
    setFilter(filter: ((announcement: Announcement) => boolean) | undefined) {
        this.filter = filter;
        this.restart();
    }

    private restart() {
        if (!this.running) return;
        this.stop();
        this.start();
    }

    private async resolveChannelTokens(): Promise<Array<string | undefined>> {
        if (this.channelTokensOverride) return this.channelTokensOverride;
        if (this.options.getChannelTokens) return [...new Set(await this.options.getChannelTokens())];
        if (this.options.getChannelToken) return [(await this.options.getChannelToken()) ?? undefined];
        return [undefined]; // the server's default channel
    }

    private async openStreams(generation: number) {
        let tokens: Array<string | undefined>;
        try {
            tokens = await this.resolveChannelTokens();
        } catch (error) {
            this.options.onError?.(error);
            tokens = [];
        }
        if (generation !== this.generation) return;
        if (!tokens.length) {
            this.setStatus('idle'); // nothing to listen to
            return;
        }
        for (const token of tokens) {
            const stream: Stream = { status: 'connecting' };
            this.streams.set(token ?? '', stream);
            void this.loop(generation, token, stream);
        }
        this.updateStatus();
    }

    private async loop(generation: number, channelToken: string | undefined, stream: Stream) {
        const { initial, max } = this.options.reconnectDelayMs ?? { initial: 1000, max: 30_000 };
        const live = () => this.running && generation === this.generation;
        let delay = initial;
        while (live()) {
            let wait = delay;
            try {
                const outcome = await this.connectOnce(channelToken, stream, () => {
                    delay = initial;
                    this.setStreamStatus(stream, 'connected');
                });
                if (outcome === 'unauthorized') {
                    this.setStreamStatus(stream, 'unauthorized');
                    wait = max;
                }
            } catch (error) {
                if (!live()) break;
                this.options.onError?.(error);
            }
            if (!live()) break;
            if (stream.status !== 'unauthorized') this.setStreamStatus(stream, 'reconnecting');
            await sleep(wait * (0.8 + Math.random() * 0.4));
            delay = Math.min(max, delay * 2);
        }
    }

    /** Call from a user gesture. Resolves to false if the browser still blocks audio. */
    enableSound() {
        return this.queue.unlock();
    }

    /** Resolves when the stream ends. Calls `onOpen` once the server accepted the connection. */
    private async connectOnce(
        channelToken: string | undefined,
        stream: Stream,
        onOpen: () => void,
    ): Promise<'closed' | 'unauthorized'> {
        stream.abort = new AbortController();
        const res = await this.request(
            STREAM_PATH,
            { signal: stream.abort.signal, headers: { Accept: 'text/event-stream' } },
            channelToken,
        );
        if (res.status === 401 || res.status === 403) {
            await res.body?.cancel();
            return 'unauthorized';
        }
        if (!res.ok || !res.body) {
            throw new Error(`Announcement stream failed with HTTP ${res.status}`);
        }
        onOpen();
        const parse = createSseParser(event => {
            if (event.event !== 'announcement') return;
            try {
                this.receive(JSON.parse(event.data) as Announcement, channelToken);
            } catch (error) {
                this.options.onError?.(error);
            }
        });
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) return 'closed';
                parse(value);
            }
        } catch (error) {
            if ((error as Error)?.name === 'AbortError') return 'closed';
            throw error;
        }
    }

    private receive(announcement: Announcement, channelToken: string | undefined) {
        if (!announcement?.id || !announcement.audioUrl) return;
        if (this.queue.has(announcement.id)) return; // already queued, played or skipped (any channel)
        if (this.filter && !this.filter(announcement)) return; // not for this screen
        // Register first: enqueue() may immediately drop older clips (or this one) for backlog reasons.
        this.byId.set(announcement.id, { announcement, channelToken });
        this.options.onAnnouncement?.(announcement);
        void this.ack(announcement.id, 'delivered', channelToken);
        this.queue.enqueue({
            id: announcement.id,
            load: async () => {
                const res = await this.request(announcement.audioUrl, {}, channelToken);
                if (!res.ok) throw new Error(`Audio request failed with HTTP ${res.status}`);
                return res.blob();
            },
        });
    }

    private handlePlayed(id: string) {
        const entry = this.byId.get(id);
        this.byId.delete(id);
        this.savePlayed();
        void this.ack(id, 'played', entry?.channelToken);
        if (entry) this.options.onPlayed?.(entry.announcement);
    }

    private async ack(id: string, stage: 'delivered' | 'played', channelToken: string | undefined) {
        try {
            await this.request(
                ackPath(id),
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stage }) },
                channelToken,
            );
        } catch {
            // acks are best-effort
        }
    }

    private async request(path: string, init: RequestInit, channelToken: string | undefined): Promise<Response> {
        const headers = new Headers(init.headers);
        const token = await this.options.getAuthToken?.();
        if (token) headers.set('Authorization', `Bearer ${token}`);
        if (channelToken) headers.set(this.options.channelTokenKey ?? 'vendure-token', channelToken);
        const doFetch = this.options.fetch ?? fetch;
        return doFetch(`${this.options.serverUrl.replace(/\/$/, '')}${path}`, {
            ...init,
            headers,
            credentials: this.options.credentials ?? 'include',
        });
    }

    private setStreamStatus(stream: Stream, status: ConnectionStatus) {
        stream.status = status;
        this.updateStatus();
    }

    /** Overall status: unauthorized if any stream is refused, connected only when all are connected. */
    private updateStatus() {
        if (!this.running) return;
        const statuses = [...this.streams.values()].map(s => s.status);
        if (!statuses.length) return;
        if (statuses.includes('unauthorized')) this.setStatus('unauthorized');
        else if (statuses.every(s => s === 'connected')) this.setStatus('connected');
        else if (statuses.includes('reconnecting')) this.setStatus('reconnecting');
        else this.setStatus('connecting');
    }

    private setStatus(status: ConnectionStatus) {
        if (status === this.status) return;
        this.status = status;
        this.options.onConnectionChange?.(status);
    }

    private loadPlayed(): string[] {
        if (!this.options.storageKey || typeof localStorage === 'undefined') return [];
        try {
            const value = JSON.parse(localStorage.getItem(this.options.storageKey) ?? '[]');
            return Array.isArray(value) ? value.map(String) : [];
        } catch {
            return [];
        }
    }

    private savePlayed() {
        if (!this.options.storageKey || typeof localStorage === 'undefined') return;
        try {
            localStorage.setItem(this.options.storageKey, JSON.stringify(this.queue.playedIds.slice(-200)));
        } catch {
            // storage full or unavailable: replays are still prevented for this page's lifetime
        }
    }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
