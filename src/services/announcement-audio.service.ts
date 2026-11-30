import { Inject, Injectable } from '@nestjs/common';
import { Logger } from '@vendure/core';

import { loggerCtx, PAYMENT_ANNOUNCER_PLUGIN_OPTIONS } from '../constants';
import { PaymentAnnouncement } from '../entities/payment-announcement.entity';
import { AudioCache, Semaphore } from '../tts/audio-cache';
import { GeneratedAudio } from '../tts/text-to-speech-strategy';
import { ResolvedPaymentAnnouncerOptions } from '../types';

import { AnnouncementService } from './announcement.service';

/**
 * Produces the audio for an announcement on demand ("serve and go"): clips live in a short in-memory
 * cache and are never persisted. Synthesis is limited to `maxConcurrentSynthesis` jobs per process.
 */
@Injectable()
export class AnnouncementAudioService {
    private readonly cache: AudioCache;
    private readonly semaphore: Semaphore;

    constructor(
        @Inject(PAYMENT_ANNOUNCER_PLUGIN_OPTIONS) private options: ResolvedPaymentAnnouncerOptions,
        private announcementService: AnnouncementService,
    ) {
        this.cache = new AudioCache(options.audioRetentionSeconds * 1000);
        this.semaphore = new Semaphore(options.maxConcurrentSynthesis);
    }

    getAudio(row: PaymentAnnouncement): Promise<GeneratedAudio> {
        return this.cache.get(String(row.id), () => this.semaphore.run(() => this.synthesize(row)));
    }

    /** Starts synthesis in the background so the first GET is served from memory. Never throws. */
    warm(row: PaymentAnnouncement): void {
        this.getAudio(row).catch(() => undefined);
    }

    clear() {
        this.cache.clear();
    }

    private async synthesize(row: PaymentAnnouncement): Promise<GeneratedAudio> {
        const started = Date.now();
        Logger.verbose(`announcement.generation.started id=${row.id}`, loggerCtx);
        try {
            const audio = await this.options.ttsStrategy.synthesize({
                text: row.text,
                voice: row.voice,
                speed: this.options.speed,
            });
            Logger.verbose(
                `announcement.generation.completed id=${row.id} ms=${Date.now() - started} bytes=${audio.buffer.length}`,
                loggerCtx,
            );
            return audio;
        } catch (e) {
            const reason = (e as Error)?.message ?? String(e);
            Logger.error(`announcement.generation.failed id=${row.id} reason=${reason}`, loggerCtx);
            await this.announcementService.markFailed(row.id, reason).catch(() => undefined);
            throw e;
        }
    }
}
