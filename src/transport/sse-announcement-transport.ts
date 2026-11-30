import { Injectable } from '@nestjs/common';
import { ID } from '@vendure/core';

import { PaymentAnnouncementPayload } from '../types';

export type AnnouncementListener = (payload: PaymentAnnouncementPayload) => void;

/**
 * @description
 * Delivers announcements to connected playback clients. The SSE implementation below is the default;
 * the interface keeps delivery separate from generation and storage.
 */
export interface AnnouncementTransport {
    /** Registers a client for one channel. Returns an unsubscribe function. */
    subscribe(channelId: ID, listener: AnnouncementListener): () => void;
    /** Sends to every client subscribed to any of `channelIds`. Returns how many clients it reached. */
    publish(channelIds: ID[], payload: PaymentAnnouncementPayload): number;
    clientCount(): number;
}

/** In-process registry of open SSE connections, grouped by channel. */
@Injectable()
export class SseAnnouncementTransport implements AnnouncementTransport {
    private readonly listeners = new Map<string, Set<AnnouncementListener>>();

    subscribe(channelId: ID, listener: AnnouncementListener) {
        const key = String(channelId);
        const set = this.listeners.get(key) ?? new Set();
        set.add(listener);
        this.listeners.set(key, set);
        return () => {
            set.delete(listener);
            if (!set.size) this.listeners.delete(key);
        };
    }

    publish(channelIds: ID[], payload: PaymentAnnouncementPayload): number {
        let reached = 0;
        for (const channelId of new Set(channelIds.map(String))) {
            for (const listener of this.listeners.get(channelId) ?? []) {
                try {
                    listener(payload);
                    reached++;
                } catch {
                    // a broken connection must not stop delivery to the others
                }
            }
        }
        return reached;
    }

    clientCount() {
        let count = 0;
        for (const set of this.listeners.values()) count += set.size;
        return count;
    }
}
