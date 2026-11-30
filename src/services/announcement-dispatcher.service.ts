import { Inject, Injectable } from '@nestjs/common';
import { ID, Logger } from '@vendure/core';

import { loggerCtx, PAYMENT_ANNOUNCER_PLUGIN_OPTIONS } from '../constants';
import { SseAnnouncementTransport } from '../transport/sse-announcement-transport';
import { ResolvedPaymentAnnouncerOptions } from '../types';

import { AnnouncementService } from './announcement.service';

/**
 * Moves new announcement rows from the database to the clients connected to *this* server process.
 *
 * Reading from the database (rather than passing events in memory) means announcements created in the
 * worker or on another server instance still reach every client. Local events call `nudge()` so the
 * usual case is delivered immediately rather than on the next poll.
 */
@Injectable()
export class AnnouncementDispatcher {
    private timer: NodeJS.Timeout | undefined;
    private running: Promise<void> | undefined;
    private pollAgain = false;
    /** Row ids already dispatched by this process, with the time they were seen. */
    private readonly dispatched = new Map<string, number>();
    private readonly lookbackMs: number;

    constructor(
        @Inject(PAYMENT_ANNOUNCER_PLUGIN_OPTIONS) private options: ResolvedPaymentAnnouncerOptions,
        private announcementService: AnnouncementService,
        private transport: SseAnnouncementTransport,
    ) {
        // Covers clock skew between instances and coarse timestamp precision (e.g. MySQL seconds).
        this.lookbackMs = Math.max(30_000, options.pollIntervalMs * 5);
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.nudge(), this.options.pollIntervalMs);
        this.timer.unref?.();
        this.nudge();
    }

    async stop() {
        clearInterval(this.timer);
        this.timer = undefined;
        await this.running;
    }

    /** Checks for new rows now. Calls made while a check is running trigger one more check. */
    nudge(): Promise<void> {
        if (this.running) {
            this.pollAgain = true;
            return this.running;
        }
        this.running = (async () => {
            do {
                this.pollAgain = false;
                await this.poll().catch(e =>
                    Logger.warn(`announcement.dispatch.failed reason=${(e as Error).message}`, loggerCtx),
                );
            } while (this.pollAgain);
        })().finally(() => (this.running = undefined));
        return this.running;
    }

    private async poll() {
        const now = Date.now();
        const rows = await this.announcementService.findCreatedSince(new Date(now - this.lookbackMs));
        const published: ID[] = [];
        for (const row of rows) {
            const key = String(row.id);
            if (this.dispatched.has(key)) continue;
            this.dispatched.set(key, now);
            if (row.status === 'PLAYED' || this.announcementService.isExpired(row)) continue;
            const channelIds = row.channelIds.split(',').filter(Boolean);
            const reached = this.transport.publish(channelIds, this.announcementService.toPayload(row));
            if (reached > 0) {
                published.push(row.id);
                Logger.verbose(`announcement.published id=${row.id} clients=${reached}`, loggerCtx);
            }
        }
        await this.announcementService.markPublished(published);
        for (const [key, seenAt] of this.dispatched) {
            if (seenAt < now - this.lookbackMs * 2) this.dispatched.delete(key);
        }
    }
}
