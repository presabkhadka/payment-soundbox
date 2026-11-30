import { describe, expect, it, vi } from 'vitest';

import { Announcement, AnnouncementClient, ConnectionStatus } from './announcement-client';
import { AudioLike, AudioPlaybackQueue, PlaybackState } from './audio-playback-queue';
import { createSseParser, ServerSentEvent } from './sse-parser';

/** Fake <audio>: "plays" for 5 ms; can simulate autoplay blocking and decode errors. */
class FakeAudio implements AudioLike {
    src = '';
    volume = 1;
    muted = false;
    onended: ((ev: Event) => unknown) | null = null;
    onerror: ((ev: Event | string) => unknown) | null = null;
    blocked = false;
    playing = 0;
    maxConcurrent = 0;
    sources: string[] = [];
    breakSrc: string | undefined;

    async play() {
        if (this.blocked) throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
        if (this.src.startsWith('data:')) return; // unlock clip
        this.sources.push(this.src);
        this.playing++;
        this.maxConcurrent = Math.max(this.maxConcurrent, this.playing);
        const src = this.src;
        setTimeout(() => {
            this.playing--;
            if (src === this.breakSrc) this.onerror?.('decode error');
            else this.onended?.(new Event('ended'));
        }, 5);
    }
    pause() {}
    removeAttribute() {
        this.src = '';
    }
    load() {}
}

function makeQueue(audio = new FakeAudio(), extra: Partial<ConstructorParameters<typeof AudioPlaybackQueue>[0]> = {}) {
    let n = 0;
    const revoked: string[] = [];
    const played: string[] = [];
    const states: PlaybackState[] = [];
    const queue = new AudioPlaybackQueue({
        createAudio: () => audio,
        createObjectURL: () => `blob:${++n}`,
        revokeObjectURL: url => revoked.push(url),
        onPlayed: id => played.push(id),
        onStateChange: s => states.push(s),
        ...extra,
    });
    return { queue, audio, revoked, played, states };
}

const blobItem = (id: string) => ({ id, load: async () => new Blob(['x']) });
const until = async (cond: () => boolean, ms = 1000) => {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error('timeout');
        await new Promise(r => setTimeout(r, 2));
    }
};

describe('createSseParser', () => {
    it('parses events across chunk boundaries and ignores comments', () => {
        const events: ServerSentEvent[] = [];
        const feed = createSseParser(e => events.push(e));
        feed('retry: 3000\n\n: ping\n\nid: 1\nevent: announ');
        feed('cement\ndata: {"a":1}\n\r\nid: 2\ndata: x\ndata: y\n\n');
        expect(events).toEqual([
            { id: '1', event: 'announcement', data: '{"a":1}' },
            { id: '2', event: 'message', data: 'x\ny' },
        ]);
    });
});

describe('AudioPlaybackQueue', () => {
    it('stays locked until unlocked, then plays clips one at a time in order', async () => {
        const { queue, audio, played, states } = makeQueue();
        queue.enqueue(blobItem('a'));
        queue.enqueue(blobItem('b'));
        queue.enqueue(blobItem('c'));
        await new Promise(r => setTimeout(r, 20));
        expect(played).toEqual([]);
        expect(queue.playbackState).toBe('locked');

        await queue.unlock();
        await until(() => played.length === 3);
        expect(played).toEqual(['a', 'b', 'c']);
        expect(audio.maxConcurrent).toBe(1);
        expect(states).toContain('playing');
        await until(() => queue.playbackState === 'idle');
    });

    it('ignores duplicate ids, including ids played before a reload', async () => {
        const { queue, played } = makeQueue(new FakeAudio(), { playedIds: ['old'] });
        await queue.unlock();
        expect(queue.enqueue(blobItem('old'))).toBe(false);
        expect(queue.enqueue(blobItem('a'))).toBe(true);
        expect(queue.enqueue(blobItem('a'))).toBe(false);
        await until(() => played.length === 1);
        expect(queue.enqueue(blobItem('a'))).toBe(false);
        expect(played).toEqual(['a']);
    });

    it('releases every object URL after playback, including failed ones', async () => {
        const audio = new FakeAudio();
        audio.breakSrc = 'blob:2';
        const errors: string[] = [];
        const { queue, revoked, played } = makeQueue(audio, { onError: id => errors.push(id) });
        await queue.unlock();
        ['a', 'b', 'c'].forEach(id => queue.enqueue(blobItem(id)));
        await until(() => played.length + errors.length === 3);
        expect(revoked).toEqual(['blob:1', 'blob:2', 'blob:3']);
        expect(errors).toEqual(['b']);
        expect(played).toEqual(['a', 'c']);
    });

    it('skips a clip whose audio cannot be fetched and carries on', async () => {
        const errors: string[] = [];
        const { queue, played } = makeQueue(new FakeAudio(), { onError: id => errors.push(id) });
        await queue.unlock();
        queue.enqueue({ id: 'bad', load: () => Promise.reject(new Error('HTTP 503')) });
        queue.enqueue(blobItem('good'));
        await until(() => played.length === 1);
        expect(errors).toEqual(['bad']);
        expect(played).toEqual(['good']);
    });

    it('keeps the clip queued when the browser blocks autoplay, and plays it after unlock', async () => {
        const audio = new FakeAudio();
        const { queue, played } = makeQueue(audio);
        await queue.unlock();
        audio.blocked = true;
        queue.enqueue(blobItem('a'));
        await until(() => queue.playbackState === 'locked');
        expect(queue.pending).toBe(1);

        audio.blocked = false;
        await queue.unlock();
        await until(() => played.length === 1);
        expect(played).toEqual(['a']);
    });

    it('drops the oldest waiting clips beyond maxQueue but never the one playing', async () => {
        const skipped: Array<[string, string]> = [];
        const { queue, played } = makeQueue(new FakeAudio(), {
            maxQueue: 2,
            onSkipped: (id, reason) => skipped.push([id, reason]),
        });
        await queue.unlock();
        queue.enqueue(blobItem('1')); // starts playing immediately
        await new Promise(r => setTimeout(r, 1));
        ['2', '3', '4', '5'].forEach(id => queue.enqueue(blobItem(id)));
        expect(skipped).toEqual([
            ['2', 'backlog'],
            ['3', 'backlog'],
        ]);
        await until(() => played.length === 3);
        expect(played).toEqual(['1', '4', '5']);
        expect(queue.enqueue(blobItem('2'))).toBe(false); // dropped clips are never replayed
    });

    it('keeps only the newest maxQueue clips while sound is still locked', async () => {
        const skipped: string[] = [];
        const { queue, played } = makeQueue(new FakeAudio(), { maxQueue: 3, onSkipped: id => skipped.push(id) });
        for (let i = 1; i <= 10; i++) queue.enqueue(blobItem(String(i)));
        expect(queue.pending).toBe(3);
        expect(skipped).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        await queue.unlock();
        await until(() => played.length === 3);
        expect(played).toEqual(['8', '9', '10']);
    });

    it('applies volume, and skips clips while muted', async () => {
        const audio = new FakeAudio();
        const { queue, played } = makeQueue(audio);
        await queue.unlock();
        queue.setVolume(3);
        expect(queue.volume).toBe(1);
        queue.setVolume(0.4);
        queue.setMuted(true);
        queue.enqueue(blobItem('quiet'));
        await new Promise(r => setTimeout(r, 20));
        expect(played).toEqual([]);
        expect(queue.playedIds).toContain('quiet');
        queue.setMuted(false);
        queue.enqueue(blobItem('loud'));
        await until(() => played.length === 1);
        expect(audio.volume).toBe(0.4);
    });
});

/** A fetch that serves SSE streams from a script and records every request. */
function fakeServer() {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    const streamTokens: Array<string | null> = [];
    let streamStatus = 200;
    const encoder = new TextEncoder();
    const fetchFn = vi.fn(async (url: string, init: RequestInit = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/payment-announcer/stream')) {
            if (streamStatus !== 200) return new Response('no', { status: streamStatus });
            streamTokens.push(new Headers(init.headers).get('vendure-token'));
            const body = new ReadableStream<Uint8Array>({
                start: c => void streams.push(c),
                cancel: () => undefined,
            });
            (init.signal as AbortSignal | undefined)?.addEventListener('abort', () => {
                try {
                    streams.at(-1)?.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                } catch {
                    /* already closed */
                }
            });
            return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (url.includes('/audio/')) return new Response(new Blob(['RIFF']), { status: 200 });
        return new Response('{}', { status: 201 });
    });
    return {
        fetch: fetchFn as unknown as typeof fetch,
        requests,
        streams,
        streamTokens,
        setStreamStatus: (s: number) => (streamStatus = s),
        send(i: number, a: Announcement) {
            streams[i].enqueue(encoder.encode(`id: ${a.id}\nevent: announcement\ndata: ${JSON.stringify(a)}\n\n`));
        },
        close(i: number) {
            streams[i].close();
        },
    };
}

const announcement = (id: string): Announcement => ({
    id,
    orderCode: `ORD${id}`,
    text: `Alex paid ${id} dollars.`,
    audioUrl: `/payment-announcer/audio/${id}`,
    contentType: 'audio/wav',
    createdAt: new Date().toISOString(),
});

describe('AnnouncementClient', () => {
    function makeClient(server: ReturnType<typeof fakeServer>, audio = new FakeAudio()) {
        const statuses: ConnectionStatus[] = [];
        const played: string[] = [];
        let n = 0;
        const client = new AnnouncementClient({
            serverUrl: 'https://shop.test/',
            getAuthToken: () => 'session-123',
            getChannelToken: async () => 'store-a',
            fetch: server.fetch,
            storageKey: null,
            reconnectDelayMs: { initial: 5, max: 20 },
            onConnectionChange: s => statuses.push(s),
            onPlayed: a => played.push(a.id),
            playback: {
                createAudio: () => audio,
                createObjectURL: () => `blob:${++n}`,
                revokeObjectURL: () => undefined,
            },
        });
        return { client, statuses, played };
    }

    it('authenticates, plays announcements and acknowledges delivery and playback', async () => {
        const server = fakeServer();
        const { client, played, statuses } = makeClient(server);
        client.start();
        await until(() => server.streams.length === 1);
        await client.enableSound();
        server.send(0, announcement('7'));
        await until(() => played.length === 1);

        const stream = server.requests[0];
        expect(stream.url).toBe('https://shop.test/payment-announcer/stream');
        const headers = new Headers(stream.init.headers);
        expect(headers.get('authorization')).toBe('Bearer session-123');
        expect(headers.get('vendure-token')).toBe('store-a');
        expect(stream.init.credentials).toBe('include');

        await until(() => server.requests.filter(r => r.url.endsWith('/ack')).length === 2);
        const acks = server.requests.filter(r => r.url.endsWith('/announcements/7/ack')).map(r => JSON.parse(r.init.body as string));
        expect(acks).toEqual([{ stage: 'delivered' }, { stage: 'played' }]);
        expect(server.requests.some(r => r.url === 'https://shop.test/payment-announcer/audio/7')).toBe(true);
        expect(statuses).toContain('connected');
        client.dispose();
        expect(client.connectionStatus).toBe('stopped');
    });

    it('reconnects after the stream drops and does not replay an announcement it already played', async () => {
        const server = fakeServer();
        const { client, played, statuses } = makeClient(server);
        client.start();
        await until(() => server.streams.length === 1);
        await client.enableSound();
        server.send(0, announcement('1'));
        await until(() => played.length === 1);

        server.close(0);
        await until(() => server.streams.length === 2);
        expect(statuses).toContain('reconnecting');
        server.send(1, announcement('1')); // server replays it
        server.send(1, announcement('2'));
        await until(() => played.length === 2);
        expect(played).toEqual(['1', '2']);
        expect(server.requests.filter(r => r.url.endsWith('/audio/1'))).toHaveLength(1);
        client.dispose();
    });

    it('remembers clips skipped while muted without acknowledging them as played', async () => {
        const store = new Map<string, string>();
        vi.stubGlobal('localStorage', {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => void store.set(k, v),
        });
        try {
            const server = fakeServer();
            const skipped: string[] = [];
            const client = new AnnouncementClient({
                serverUrl: 'https://shop.test',
                fetch: server.fetch,
                storageKey: 'played',
                reconnectDelayMs: { initial: 5, max: 20 },
                playback: { muted: true, createAudio: () => new FakeAudio(), onSkipped: id => skipped.push(id) },
            });
            client.start();
            await until(() => server.streams.length === 1);
            await client.enableSound();
            server.send(0, announcement('9'));
            await until(() => skipped.length === 1);
            expect(JSON.parse(store.get('played')!)).toEqual(['9']);
            await new Promise(r => setTimeout(r, 20));
            const acks = server.requests.filter(r => r.url.endsWith('/ack')).map(r => JSON.parse(r.init.body as string));
            expect(acks).toEqual([{ stage: 'delivered' }]);
            client.dispose();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('defaults to a backlog of 5 and reports dropped announcements', async () => {
        const server = fakeServer();
        const skipped: Array<[string, string]> = [];
        const played: string[] = [];
        const client = new AnnouncementClient({
            serverUrl: 'https://shop.test',
            fetch: server.fetch,
            storageKey: null,
            reconnectDelayMs: { initial: 5, max: 20 },
            onSkipped: (a, reason) => skipped.push([a.id, reason]),
            onPlayed: a => played.push(a.id),
            playback: { createAudio: () => new FakeAudio(), createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined },
        });
        client.start();
        await until(() => server.streams.length === 1);
        for (let i = 1; i <= 20; i++) server.send(0, announcement(String(i)));
        await until(() => skipped.length === 15);
        expect(skipped.map(([id]) => id)).toEqual(Array.from({ length: 15 }, (_, i) => String(i + 1)));
        expect(skipped.every(([, reason]) => reason === 'backlog')).toBe(true);
        await client.enableSound();
        await until(() => played.length === 5);
        expect(played).toEqual(['16', '17', '18', '19', '20']);
        // every announcement was acknowledged as delivered, only the spoken ones as played
        await until(() => server.requests.filter(r => r.url.endsWith('/ack')).length === 25);
        client.dispose();
    });

    describe('multiple channels', () => {
        const makeMulti = (server: ReturnType<typeof fakeServer>, extra: Partial<ConstructorParameters<typeof AnnouncementClient>[0]> = {}) => {
            const played: string[] = [];
            const announced: string[] = [];
            const audio = new FakeAudio();
            const client = new AnnouncementClient({
                serverUrl: 'https://shop.test',
                getChannelTokens: () => ['ktm', 'pkr'],
                fetch: server.fetch,
                storageKey: null,
                reconnectDelayMs: { initial: 5, max: 20 },
                onPlayed: a => played.push(a.id),
                onAnnouncement: a => announced.push(a.id),
                playback: { createAudio: () => audio, createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined },
                ...extra,
            });
            return { client, played, announced, audio };
        };
        const tokenOf = (r: { init: RequestInit }) => new Headers(r.init.headers).get('vendure-token');

        it('opens one stream per channel into a single queue and speaks an order in both channels once', async () => {
            const server = fakeServer();
            const { client, played, audio } = makeMulti(server);
            client.start();
            await until(() => server.streams.length === 2);
            expect([...server.streamTokens].sort()).toEqual(['ktm', 'pkr']);
            await until(() => client.connectionStatus === 'connected');
            await client.enableSound();
            const ktm = server.streamTokens.indexOf('ktm');
            const pkr = server.streamTokens.indexOf('pkr');
            server.send(ktm, announcement('1'));
            server.send(pkr, announcement('2'));
            server.send(pkr, announcement('1')); // same order, also in the other channel
            await until(() => played.length === 2);
            await new Promise(r => setTimeout(r, 20));
            expect(played).toEqual(['1', '2']);
            expect(audio.maxConcurrent).toBe(1);
            // audio + acks use the channel the announcement arrived on
            const forId = (id: string) => server.requests.filter(r => r.url.includes(`/${id}`));
            expect(forId('1').map(tokenOf).every(t => t === 'ktm')).toBe(true);
            expect(forId('2').map(tokenOf).every(t => t === 'pkr')).toBe(true);
            client.dispose();
        });

        it('ignores announcements rejected by the filter: not queued, acknowledged or reported', async () => {
            const server = fakeServer();
            const { client, played, announced } = makeMulti(server, {
                getChannelTokens: () => ['ktm'],
                filter: a => (a.paymentMethods ?? []).includes('cash'),
            });
            client.start();
            await until(() => server.streams.length === 1);
            await client.enableSound();
            server.send(0, { ...announcement('1'), paymentMethods: ['card'] });
            server.send(0, { ...announcement('2'), paymentMethods: ['cash'] });
            await until(() => played.length === 1);
            expect(played).toEqual(['2']);
            expect(announced).toEqual(['2']);
            expect(server.requests.some(r => r.url.includes('/1'))).toBe(false);
            client.dispose();
        });

        it('switches channels on setChannelTokens without replaying what was played', async () => {
            const server = fakeServer();
            const { client, played } = makeMulti(server, { getChannelTokens: () => ['ktm'] });
            client.start();
            await until(() => server.streams.length === 1);
            await client.enableSound();
            server.send(0, announcement('1'));
            await until(() => played.length === 1);

            client.setChannelTokens(['ktm', 'pkr']);
            await until(() => server.streams.length === 3);
            expect(server.streamTokens.slice(1).sort()).toEqual(['ktm', 'pkr']);
            server.send(1, announcement('1')); // replayed by the server after reconnect
            server.send(2, announcement('3'));
            await until(() => played.length === 2);
            await new Promise(r => setTimeout(r, 20));
            expect(played).toEqual(['1', '3']);
            client.dispose();
        });

        it('is idle when there are no channels to listen to', async () => {
            const server = fakeServer();
            const { client } = makeMulti(server, { getChannelTokens: () => [] });
            client.start();
            await new Promise(r => setTimeout(r, 20));
            expect(server.streams).toHaveLength(0);
            expect(client.connectionStatus).toBe('idle');
            client.dispose();
        });
    });

    it('reports unauthorized and keeps retrying slowly', async () => {
        const server = fakeServer();
        server.setStreamStatus(403);
        const { client, statuses } = makeClient(server);
        client.start();
        await until(() => statuses.includes('unauthorized'));
        server.setStreamStatus(200);
        await until(() => server.streams.length === 1, 2000);
        await until(() => client.connectionStatus === 'connected');
        client.dispose();
    });
});
