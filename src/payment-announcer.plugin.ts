import { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Injector, PluginCommonModule, ProcessContext, Type, VendurePlugin } from '@vendure/core';

import { PaymentAnnouncerController } from './api/payment-announcer.controller';
import { PAYMENT_ANNOUNCER_PLUGIN_OPTIONS } from './constants';
import { PaymentAnnouncement } from './entities/payment-announcement.entity';
import { OrderPaymentSettledListener } from './events/order-payment-settled.listener';
import { resolveOptions } from './options';
import { receivePaymentAnnouncementsPermission } from './permissions';
import { AnnouncementAudioService } from './services/announcement-audio.service';
import { AnnouncementDispatcher } from './services/announcement-dispatcher.service';
import { AnnouncementService } from './services/announcement.service';
import { SseAnnouncementTransport } from './transport/sse-announcement-transport';
import { PaymentAnnouncerOptions, ResolvedPaymentAnnouncerOptions } from './types';

/**
 * @description
 * Speaks fully paid orders out loud ("Alex Morgan paid 125 dollars.") on connected POS or Dashboard
 * browsers, using a local Kokoro text-to-speech model. Audio is generated on the server, served once
 * and never stored.
 *
 * Adds the `ReceivePaymentAnnouncements` permission, the `/payment-announcer/*` REST endpoints and a
 * "Soundbox" page to the Dashboard.
 *
 * @example
 * ```ts
 * plugins: [
 *     PaymentAnnouncerPlugin.init({ voice: 'af_heart', allowGuestOrders: true }),
 * ]
 * ```
 *
 * @category Plugin
 */
@VendurePlugin({
    imports: [PluginCommonModule],
    entities: [PaymentAnnouncement],
    controllers: [PaymentAnnouncerController],
    providers: [
        { provide: PAYMENT_ANNOUNCER_PLUGIN_OPTIONS, useFactory: () => PaymentAnnouncerPlugin.options },
        AnnouncementService,
        AnnouncementAudioService,
        AnnouncementDispatcher,
        SseAnnouncementTransport,
        OrderPaymentSettledListener,
    ],
    configuration: config => {
        config.authOptions.customPermissions.push(receivePaymentAnnouncementsPermission);
        return config;
    },
    compatibility: '^3.7.0',
    dashboard: './dashboard/index.tsx',
})
export class PaymentAnnouncerPlugin implements OnApplicationBootstrap, OnApplicationShutdown {
    /** @internal */
    static options: ResolvedPaymentAnnouncerOptions = resolveOptions({});

    /** @internal */
    constructor(
        private moduleRef: ModuleRef,
        private processContext: ProcessContext,
        private dispatcher: AnnouncementDispatcher,
    ) {}

    static init(options: PaymentAnnouncerOptions = {}): Type<PaymentAnnouncerPlugin> {
        this.options = resolveOptions(options);
        return PaymentAnnouncerPlugin;
    }

    /** @internal */
    async onApplicationBootstrap() {
        await PaymentAnnouncerPlugin.options.ttsStrategy.init?.(new Injector(this.moduleRef));
        if (this.processContext.isServer) {
            this.dispatcher.start();
        }
    }

    /** @internal */
    async onApplicationShutdown() {
        await this.dispatcher.stop();
        await PaymentAnnouncerPlugin.options.ttsStrategy.destroy?.();
    }
}
