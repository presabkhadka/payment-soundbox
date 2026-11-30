import {
    ActionBarItem,
    Badge,
    Button,
    DetailPageButton,
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyTitle,
    Label,
    LabeledData,
    LS_KEY_SESSION_TOKEN,
    MultiSelect,
    Page,
    PageActionBar,
    PageBlock,
    PageLayout,
    PageTitle,
    Slider,
    Switch,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    useChannel,
    usePermissions,
} from '@vendure/dashboard';
import React, { useEffect, useMemo, useRef, useState } from 'react';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore provided by the Vendure Dashboard Vite plugin
import { uiConfig } from 'virtual:vendure-ui-config';

import { Announcement, AnnouncementClient, ConnectionStatus, PlaybackState } from '../client';

const SETTINGS_KEY = 'payment-soundbox-settings';
const FILTERS_KEY = 'payment-soundbox-filters';
const PLAYED_KEY = 'payment-soundbox-played';
const MAX_RECENT = 20;
const ALL = '__all__';

interface RecentItem {
    announcement: Announcement;
    status: 'queued' | 'played' | 'muted' | 'skipped';
}

interface FilterOptions {
    channels: Array<{ id: string; code: string; token: string }>;
    paymentMethods: Array<{ code: string; name: string }>;
}

/** Saved per screen. `'all'` stays dynamic: channels and payment methods added later are included. */
interface Filters {
    channels: 'all' | string[]; // channel tokens
    paymentMethods: 'all' | string[]; // payment method codes
}

const apiConfig = () =>
    (uiConfig as { api: { host: string | 'auto'; port: number | 'auto'; channelTokenKey?: string } }).api;

/** Mirrors the Dashboard's own API base URL logic (host/port 'auto' = the page's origin). */
function serverBaseUrl(): string {
    const api = apiConfig();
    const host = api.host !== 'auto' ? api.host : `${location.protocol}//${location.hostname}`;
    const port = api.port === 'auto' ? (location.port ? `:${location.port}` : '') : `:${api.port}`;
    return host + port;
}

function loadJson<T>(key: string, fallback: T, valid: (v: any) => boolean): T {
    try {
        const v = JSON.parse(localStorage.getItem(key) ?? 'null');
        return v != null && valid(v) ? (v as T) : fallback;
    } catch {
        return fallback;
    }
}

const loadSettings = () =>
    loadJson(SETTINGS_KEY, { volume: 1, muted: false }, v => typeof v.volume === 'number');

const isSelection = (v: unknown) => v === 'all' || (Array.isArray(v) && v.every(x => typeof x === 'string'));
const loadFilters = () =>
    loadJson<Filters>(
        FILTERS_KEY,
        { channels: 'all', paymentMethods: 'all' },
        v => isSelection(v.channels) && isSelection(v.paymentMethods),
    );

const channelLabel = (code: string) => (code === '__default_channel__' ? 'Default channel' : code);

/**
 * Multi-select semantics with an "All" entry: picking "All" clears specific choices, picking a specific
 * item while "All" is selected replaces it, and clearing everything means "All".
 */
function nextSelection(previous: 'all' | string[], next: string[]): 'all' | string[] {
    const specific = next.filter(v => v !== ALL);
    if (next.includes(ALL) && (previous !== 'all' || specific.length === 0)) return 'all';
    return specific.length ? specific : 'all';
}

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'critical' | 'progress';

/**
 * Status chip. Built on `Badge` with only the variants shared by Dashboard 3.7 and 3.8
 * (`StatusBadge` only exists from 3.8).
 */
function ToneBadge({ tone, dot, children }: { tone: Tone; dot?: boolean; children: React.ReactNode }) {
    const variant =
        tone === 'success' ? 'success' : tone === 'warning' ? 'warning' : tone === 'critical' ? 'destructive' : 'outline';
    return (
        <Badge variant={variant} className="gap-1.5">
            {dot && <span className="inline-block h-1.5 w-1.5 rounded-full bg-current" aria-hidden />}
            {children}
        </Badge>
    );
}

const connectionBadge: Record<ConnectionStatus, { label: string; tone: Tone }> = {
    idle: { label: 'No channel selected', tone: 'neutral' },
    connecting: { label: 'Connecting', tone: 'progress' },
    connected: { label: 'Listening', tone: 'success' },
    reconnecting: { label: 'Reconnecting', tone: 'warning' },
    unauthorized: { label: 'Not allowed', tone: 'critical' },
    stopped: { label: 'Stopped', tone: 'neutral' },
};

const recentBadge: Record<RecentItem['status'], { label: string; tone: Tone }> = {
    queued: { label: 'Queued', tone: 'progress' },
    played: { label: 'Played', tone: 'success' },
    muted: { label: 'Muted', tone: 'neutral' },
    skipped: { label: 'Skipped (backlog)', tone: 'warning' },
};

export function SoundboxPage() {
    const { activeChannel } = useChannel();
    const { hasPermissions } = usePermissions();
    const allowed = hasPermissions(['ReceivePaymentAnnouncements']);
    const clientRef = useRef<AnnouncementClient | null>(null);
    /** Channel tokens the running client listens to, to detect selection changes. */
    const appliedTokens = useRef<string | null>(null);
    const [connection, setConnection] = useState<ConnectionStatus>('idle');
    const [playback, setPlayback] = useState<PlaybackState>('locked');
    const [recent, setRecent] = useState<RecentItem[]>([]);
    const [settings, setSettings] = useState(loadSettings);
    const [filters, setFilters] = useState<Filters>(loadFilters);
    const [options, setOptions] = useState<FilterOptions | null>(null);
    const [optionsError, setOptionsError] = useState<string | null>(null);

    // Tokens to listen to and the payment-method filter, derived from the saved selection.
    const channelTokens = useMemo(() => {
        const available = options?.channels.map(c => c.token) ?? [];
        return filters.channels === 'all' ? available : filters.channels.filter(t => available.includes(t));
    }, [options, filters.channels]);
    const methodFilter = useMemo(() => {
        const methods = filters.paymentMethods;
        if (methods === 'all') return undefined;
        return (a: Announcement) => (a.paymentMethods ?? []).some(m => methods.includes(m));
    }, [filters.paymentMethods]);

    const setStatus = (id: string, status: RecentItem['status']) =>
        setRecent(items => items.map(i => (i.announcement.id === id ? { ...i, status } : i)));

    // Which channels and payment methods this user can choose from.
    const activeToken = activeChannel?.token;
    useEffect(() => {
        if (!allowed || !activeToken) return;
        let cancelled = false;
        const headers = new Headers();
        const session = localStorage.getItem(LS_KEY_SESSION_TOKEN);
        if (session) headers.set('Authorization', `Bearer ${session}`);
        headers.set(apiConfig().channelTokenKey ?? 'vendure-token', activeToken);
        fetch(`${serverBaseUrl()}/payment-announcer/filter-options`, { headers, credentials: 'include' })
            .then(async res => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return (await res.json()) as FilterOptions;
            })
            .then(o => !cancelled && (setOptions(o), setOptionsError(null)))
            .catch(e => !cancelled && setOptionsError(String(e?.message ?? e)));
        return () => {
            cancelled = true;
        };
    }, [allowed, activeToken]);

    // One client for the page's lifetime; filter changes reconnect it without recreating it.
    useEffect(() => {
        if (!allowed || !options) return;
        const { volume, muted } = loadSettings();
        const client = new AnnouncementClient({
            serverUrl: serverBaseUrl(),
            getAuthToken: () => localStorage.getItem(LS_KEY_SESSION_TOKEN),
            getChannelTokens: () => channelTokens,
            filter: methodFilter,
            channelTokenKey: apiConfig().channelTokenKey ?? 'vendure-token',
            storageKey: PLAYED_KEY,
            playback: { volume, muted },
            onConnectionChange: setConnection,
            onPlaybackChange: setPlayback,
            onAnnouncement: announcement =>
                setRecent(items => [{ announcement, status: 'queued' as const }, ...items].slice(0, MAX_RECENT)),
            onPlayed: announcement => setStatus(announcement.id, 'played'),
            onSkipped: (announcement, reason) => setStatus(announcement.id, reason === 'muted' ? 'muted' : 'skipped'),
        });
        clientRef.current = client;
        appliedTokens.current = channelTokens.join(',');
        setPlayback(client.queue.playbackState);
        client.start();
        // Browsers only require one interaction per page load ("sticky activation"). If the user has
        // already clicked anywhere in this tab, e.g. before navigating here, sound can start right away.
        const activation = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
        if (activation?.hasBeenActive) {
            void client.enableSound();
        }
        return () => {
            client.dispose();
            clientRef.current = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [allowed, options]);

    // Apply filter changes to the running client.
    useEffect(() => {
        const key = channelTokens.join(',');
        if (clientRef.current && appliedTokens.current !== key) {
            clientRef.current.setChannelTokens(channelTokens);
            appliedTokens.current = key;
        }
    }, [channelTokens]);
    const firstFilter = useRef(true);
    useEffect(() => {
        if (firstFilter.current) {
            firstFilter.current = false;
            return;
        }
        clientRef.current?.setFilter(methodFilter);
    }, [methodFilter]);

    const updateSettings = (next: { volume: number; muted: boolean }) => {
        setSettings(next);
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
        clientRef.current?.queue.setVolume(next.volume);
        clientRef.current?.queue.setMuted(next.muted);
    };

    const updateFilters = (next: Filters) => {
        setFilters(next);
        localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
    };

    const channelItems = [
        { value: ALL, label: 'All channels' },
        ...(options?.channels ?? []).map(c => ({ value: c.token, label: channelLabel(c.code) })),
    ];
    const methodItems = [
        { value: ALL, label: 'All payment methods' },
        ...(options?.paymentMethods ?? []).map(m => ({ value: m.code, label: m.name })),
    ];
    const channelSummary =
        filters.channels === 'all'
            ? 'all your channels'
            : (options?.channels ?? [])
                  .filter(c => (filters.channels as string[]).includes(c.token))
                  .map(c => channelLabel(c.code))
                  .join(', ') || 'no channel';
    const methodSummary =
        filters.paymentMethods === 'all'
            ? 'any payment method'
            : (options?.paymentMethods ?? [])
                  .filter(m => (filters.paymentMethods as string[]).includes(m.code))
                  .map(m => m.name)
                  .join(', ') || (filters.paymentMethods as string[]).join(', ');

    const soundBlocked = playback === 'locked';
    const methodName = (code: string) => options?.paymentMethods.find(m => m.code === code)?.name ?? code;
    const badge = optionsError
        ? { label: 'Settings unavailable', tone: 'critical' as Tone }
        : !options
          ? { label: 'Loading', tone: 'progress' as Tone }
          : connectionBadge[connection];

    return (
        <Page pageId="payment-soundbox">
            <PageTitle>Soundbox</PageTitle>
            {allowed && (
                <PageActionBar>
                    <ActionBarItem itemId="soundbox-connection">
                        <ToneBadge tone={badge.tone} dot>
                            {badge.label}
                        </ToneBadge>
                    </ActionBarItem>
                    {soundBlocked && (
                        <ActionBarItem itemId="soundbox-enable-sound">
                            <Button type="button" onClick={() => void clientRef.current?.enableSound()}>
                                Enable sound
                            </Button>
                        </ActionBarItem>
                    )}
                </PageActionBar>
            )}
            {/* PageLayout only keeps direct PageBlock children (or ones inside a Fragment), so blocks
                must not be wrapped in PermissionGuard or any other component. */}
            <PageLayout>
                {!allowed ? (
                    <PageBlock column="main" blockId="soundbox-forbidden">
                        <Empty>
                            <EmptyHeader>
                                <EmptyTitle>No access</EmptyTitle>
                                <EmptyDescription>
                                    You need the ReceivePaymentAnnouncements permission to use the Soundbox.
                                </EmptyDescription>
                            </EmptyHeader>
                        </Empty>
                    </PageBlock>
                ) : (
                    <>
                        <PageBlock column="main" blockId="soundbox-recent" title="Recent announcements">
                            {recent.length === 0 ? (
                                <Empty>
                                    <EmptyHeader>
                                        <EmptyTitle>No announcements yet</EmptyTitle>
                                        <EmptyDescription>
                                            Keep this page open on the counter computer. Paid orders matching the
                                            settings on the right are announced out loud and listed here.
                                        </EmptyDescription>
                                    </EmptyHeader>
                                </Empty>
                            ) : (
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Time</TableHead>
                                            <TableHead>Announcement</TableHead>
                                            <TableHead>Order</TableHead>
                                            <TableHead>Payment method</TableHead>
                                            <TableHead>Status</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {recent.map(({ announcement, status }) => (
                                            <TableRow key={announcement.id}>
                                                <TableCell className="tabular-nums text-muted-foreground">
                                                    {new Date(announcement.createdAt).toLocaleTimeString()}
                                                </TableCell>
                                                <TableCell>{announcement.text}</TableCell>
                                                <TableCell>
                                                    <DetailPageButton
                                                        href={
                                                            announcement.orderId
                                                                ? `/orders/${announcement.orderId}`
                                                                : undefined
                                                        }
                                                        label={announcement.orderCode}
                                                    />
                                                </TableCell>
                                                <TableCell>
                                                    {(announcement.paymentMethods ?? []).map(methodName).join(', ') ||
                                                        '—'}
                                                </TableCell>
                                                <TableCell>
                                                    <ToneBadge tone={recentBadge[status].tone}>
                                                        {recentBadge[status].label}
                                                    </ToneBadge>
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            )}
                        </PageBlock>
                        <PageBlock column="side" blockId="soundbox-playback" title="Playback">
                            <div className="flex flex-col gap-4">
                                <LabeledData
                                    label="Sound"
                                    value={
                                        soundBlocked
                                            ? 'Blocked by the browser until you click Enable sound'
                                            : settings.muted
                                              ? 'Muted'
                                              : playback === 'playing'
                                                ? 'Playing announcement…'
                                                : 'On'
                                    }
                                />
                                <div className="flex flex-col gap-2">
                                    <div className="flex items-center justify-between">
                                        <Label>Volume</Label>
                                        <span className="text-sm tabular-nums text-muted-foreground">
                                            {Math.round(settings.volume * 100)}%
                                        </span>
                                    </div>
                                    <Slider
                                        min={0}
                                        max={100}
                                        step={5}
                                        value={[Math.round(settings.volume * 100)]}
                                        onValueChange={(v: number | readonly number[]) =>
                                            updateSettings({
                                                ...settings,
                                                volume: (Array.isArray(v) ? v[0] : (v as number)) / 100,
                                            })
                                        }
                                    />
                                </div>
                                <div className="flex items-center justify-between">
                                    <Label htmlFor="soundbox-mute">Mute</Label>
                                    <Switch
                                        id="soundbox-mute"
                                        checked={settings.muted}
                                        onCheckedChange={(muted: boolean) => updateSettings({ ...settings, muted })}
                                    />
                                </div>
                            </div>
                        </PageBlock>
                        <PageBlock
                            column="side"
                            blockId="soundbox-filters"
                            title="Announce"
                            description="Saved on this computer. Other Soundbox screens keep their own choice."
                        >
                            <div className="flex flex-col gap-4">
                                <div className="flex flex-col gap-2">
                                    <Label>Channels</Label>
                                    <MultiSelect
                                        multiple
                                        items={channelItems}
                                        value={filters.channels === 'all' ? [ALL] : filters.channels}
                                        onChange={(next: string[]) =>
                                            updateFilters({ ...filters, channels: nextSelection(filters.channels, next) })
                                        }
                                        placeholder="All channels"
                                    />
                                </div>
                                <div className="flex flex-col gap-2">
                                    <Label>Payment methods</Label>
                                    <MultiSelect
                                        multiple
                                        items={methodItems}
                                        value={filters.paymentMethods === 'all' ? [ALL] : filters.paymentMethods}
                                        onChange={(next: string[]) =>
                                            updateFilters({
                                                ...filters,
                                                paymentMethods: nextSelection(filters.paymentMethods, next),
                                            })
                                        }
                                        placeholder="All payment methods"
                                    />
                                </div>
                                <p className="text-xs text-muted-foreground">
                                    Announcing orders in <strong>{channelSummary}</strong> paid with{' '}
                                    <strong>{methodSummary}</strong>.
                                </p>
                            </div>
                        </PageBlock>
                    </>
                )}
            </PageLayout>
        </Page>
    );
}
