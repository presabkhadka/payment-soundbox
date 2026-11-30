import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { EventBus, Logger, OrderStateTransitionEvent, ProcessContext } from '@vendure/core';

import { loggerCtx, PAYMENT_ANNOUNCER_PLUGIN_OPTIONS } from '../constants';
import { AnnouncementAudioService } from '../services/announcement-audio.service';
import { AnnouncementDispatcher } from '../services/announcement-dispatcher.service';
import { AnnouncementService } from '../services/announcement.service';
import { ResolvedPaymentAnnouncerOptions } from '../types';

/**
 * Listens for orders becoming fully paid. Runs after the payment transaction has committed (the
 * EventBus guarantees that) and never throws back into Vendure: an announcement failure cannot affect
 * the order or its payments.
 */
@Injectable()
export class OrderPaymentSettledListener implements OnApplicationBootstrap, OnApplicationShutdown {
    private subscription: { unsubscribe(): void } | undefined;

    constructor(
        @Inject(PAYMENT_ANNOUNCER_PLUGIN_OPTIONS) private options: ResolvedPaymentAnnouncerOptions,
        private eventBus: EventBus,
        private processContext: ProcessContext,
        private announcementService: AnnouncementService,
        private audioService: AnnouncementAudioService,
        private dispatcher: AnnouncementDispatcher,
    ) {}

    onApplicationBootstrap() {
        this.subscription = this.eventBus.ofType(OrderStateTransitionEvent).subscribe(event => {
            if (event.toState === 'PaymentSettled' && event.fromState !== 'PaymentSettled') {
                void this.handle(event);
            }
        });
    }

    onApplicationShutdown() {
        this.subscription?.unsubscribe();
    }

    /** @internal exposed for tests */
    async handle(event: OrderStateTransitionEvent): Promise<void> {
        if (!this.options.enabled) return;
        try {
            const result = await this.announcementService.createForSettledOrder(event.ctx, event.order.id);
            if (result.outcome === 'skipped') {
                Logger.verbose(`announcement.skipped order=${event.order.id} reason=${result.reason}`, loggerCtx);
                return;
            }
            const row = result.announcement;
            Logger.info(`announcement.created id=${row.id} order=${row.orderId}`, loggerCtx);
            if (this.processContext.isServer) {
                if (this.options.prewarmAudio) this.audioService.warm(row);
                void this.dispatcher.nudge();
            }
        } catch (e) {
            Logger.error(
                `announcement.failed order=${event.order?.id} reason=${(e as Error)?.message ?? String(e)}`,
                loggerCtx,
            );
        }
    }
}
