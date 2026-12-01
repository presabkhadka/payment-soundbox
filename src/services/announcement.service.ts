import { Inject, Injectable } from '@nestjs/common';
import { ID, Logger, Order, PaymentMethod, RequestContext, TransactionalConnection } from '@vendure/core';
import { In, MoreThan, Not } from 'typeorm';

import { loggerCtx, PAYMENT_ANNOUNCER_PLUGIN_OPTIONS, ROUTE_PREFIX } from '../constants';
import { channelIdsInclude, decodeList, encodeChannelIds, PaymentAnnouncement } from '../entities/payment-announcement.entity';
import { AnnouncementFormatError, buildAnnouncementText } from '../formatting/announcement-formatter';
import { AckStage, AnnouncementStatus, PaymentAnnouncementPayload, ResolvedPaymentAnnouncerOptions } from '../types';

/** Codes of the payment methods that settled the order (all payments' methods if none is marked settled). */
function paymentMethodCodes(order: Order): string[] {
    const payments = order.payments ?? [];
    const settled = payments.filter(p => p.state === 'Settled');
    return [...new Set((settled.length ? settled : payments).map(p => p.method).filter(Boolean))];
}

export const idempotencyKeyFor = (orderId: ID) => `payment-settled:${String(orderId)}`;

const STATUS_RANK: Record<AnnouncementStatus, number> = {
    PENDING: 0,
    FAILED: 0,
    PUBLISHED: 1,
    DELIVERED: 2,
    PLAYED: 3,
};

export type CreateResult =
    | { outcome: 'created'; announcement: PaymentAnnouncement }
    | { outcome: 'skipped'; reason: string };

/**
 * Creates and tracks announcements. Every method is safe to call more than once: the unique
 * idempotency key means an order can only ever produce one announcement row.
 */
@Injectable()
export class AnnouncementService {
    constructor(
        private connection: TransactionalConnection,
        @Inject(PAYMENT_ANNOUNCER_PLUGIN_OPTIONS) private options: ResolvedPaymentAnnouncerOptions,
    ) {}

    async createForSettledOrder(ctx: RequestContext, orderId: ID): Promise<CreateResult> {
        const key = idempotencyKeyFor(orderId);
        const repo = this.connection.getRepository(ctx, PaymentAnnouncement);
        if (await repo.exists({ where: { idempotencyKey: key } })) {
            return { outcome: 'skipped', reason: 'already-announced' };
        }
        const order = await this.connection.getRepository(ctx, Order).findOne({
            where: { id: orderId },
            relations: { customer: { user: true }, channels: true, payments: true },
        });
        if (!order) {
            return { outcome: 'skipped', reason: 'order-not-found' };
        }
        // No check on order.state here: the order may legitimately have moved on (e.g. to Shipped) before
        // this subscriber ran. The event already proves it reached PaymentSettled in a committed transaction.
        const isGuest = !order.customer || !order.customer.user;
        if (isGuest && !this.options.allowGuestOrders) {
            return { outcome: 'skipped', reason: 'guest-order' };
        }
        let text: string;
        try {
            text = buildAnnouncementText({
                template: this.options.announcementTemplate,
                firstName: order.customer?.firstName,
                lastName: order.customer?.lastName,
                speakCustomerName: this.options.speakCustomerName,
                guestName: this.options.guestName,
                totalWithTax: order.totalWithTax,
                currencyCode: order.currencyCode,
                orderCode: order.code,
                currencyWords: this.options.currencyWords,
                maxTextLength: this.options.maxTextLength,
            });
        } catch (e) {
            if (e instanceof AnnouncementFormatError) {
                return { outcome: 'skipped', reason: `format: ${e.message}` };
            }
            throw e;
        }
        const channelIds = (order.channels ?? []).map(c => c.id);
        if (!channelIds.length) channelIds.push(ctx.channelId);

        try {
            const announcement = await repo.save(
                new PaymentAnnouncement({
                    // Written by the app, not left to the column's DB default (`now()`): on Postgres the column
                    // has no time zone and TypeORM writes/reads it in the server's local time, so a DB-side
                    // `now()` in another time zone (e.g. a UTC database behind a Kathmandu server) would make
                    // every announcement look hours old, and it would never be dispatched, replayed or served.
                    createdAt: new Date(),
                    idempotencyKey: key,
                    orderId: order.id,
                    orderCode: order.code,
                    channelIds: encodeChannelIds(channelIds),
                    paymentMethods: encodeChannelIds(paymentMethodCodes(order)),
                    text,
                    voice: this.options.voice,
                    status: 'PENDING',
                    deliveredAt: null,
                    playedAt: null,
                    failureReason: null,
                }),
            );
            return { outcome: 'created', announcement };
        } catch (e) {
            // Lost a race with a concurrent handler for the same order: the unique index rejected us.
            if (await repo.exists({ where: { idempotencyKey: key } })) {
                return { outcome: 'skipped', reason: 'already-announced' };
            }
            throw e;
        }
    }

    /** Distinct payment methods (code + translated name) assigned to any of the given channels. */
    async findPaymentMethods(ctx: RequestContext, channelIds: ID[]): Promise<Array<{ code: string; name: string }>> {
        if (!channelIds.length) return [];
        const methods = await this.connection.rawConnection.getRepository(PaymentMethod).find({
            where: { channels: { id: In(channelIds) } },
            relations: { translations: true },
            order: { id: 'ASC' },
        });
        const byCode = new Map<string, string>();
        for (const m of methods) {
            if (byCode.has(m.code)) continue;
            const t =
                m.translations.find(tr => tr.languageCode === ctx.languageCode) ??
                m.translations.find(tr => tr.languageCode === ctx.channel?.defaultLanguageCode) ??
                m.translations[0];
            byCode.set(m.code, t?.name || m.code);
        }
        return [...byCode].map(([code, name]) => ({ code, name }));
    }

    findOne(id: ID): Promise<PaymentAnnouncement | null> {
        return this.repo().findOne({ where: { id } });
    }

    /** Rows created after `since`, oldest first. Used by the dispatcher in every server process. */
    findCreatedSince(since: Date, limit = 100): Promise<PaymentAnnouncement[]> {
        return this.repo().find({
            where: { createdAt: MoreThan(since) },
            order: { createdAt: 'ASC' },
            take: limit,
        });
    }

    /**
     * Not-yet-played rows of one channel that are still fetchable, for (re)connecting clients. Newest 50,
     * returned oldest first.
     */
    async findReplayable(channelId: ID): Promise<PaymentAnnouncement[]> {
        const since = new Date(Date.now() - this.options.audioRetentionSeconds * 1000);
        const rows = await this.repo().find({
            where: [
                { createdAt: MoreThan(since), status: Not('PLAYED') },
                { deliveredAt: MoreThan(since), status: Not('PLAYED') },
            ],
            order: { createdAt: 'DESC' },
            take: 50,
        });
        return rows.reverse().filter(row => channelIdsInclude(row.channelIds, channelId));
    }

    /**
     * The audio stays fetchable for `audioRetentionSeconds` after a client acknowledged receiving the
     * announcement (or after creation, if nobody has yet). A client working through a long queue therefore
     * isn't refused audio just because the announcement was created a while ago.
     */
    isExpired(row: PaymentAnnouncement): boolean {
        const since = (row.deliveredAt ?? row.createdAt).getTime();
        return since < Date.now() - this.options.audioRetentionSeconds * 1000;
    }

    async markPublished(ids: ID[]) {
        if (!ids.length) return;
        await this.repo().update({ id: In(ids), status: 'PENDING' }, { status: 'PUBLISHED' });
    }

    async markFailed(id: ID, reason: string) {
        await this.repo().update(
            { id, status: In(['PENDING', 'PUBLISHED']) },
            { status: 'FAILED', failureReason: reason.slice(0, 255) },
        );
    }

    /** Records a client acknowledgement. Status only moves forward; repeated acks are no-ops. */
    async acknowledge(row: PaymentAnnouncement, stage: AckStage): Promise<AnnouncementStatus> {
        const target: AnnouncementStatus = stage === 'played' ? 'PLAYED' : 'DELIVERED';
        if (STATUS_RANK[row.status] >= STATUS_RANK[target]) return row.status;
        const now = new Date();
        await this.repo().update(
            { id: row.id },
            {
                status: target,
                deliveredAt: row.deliveredAt ?? now,
                ...(target === 'PLAYED' ? { playedAt: now } : {}),
            },
        );
        Logger.verbose(`announcement.${stage === 'played' ? 'playback' : 'delivery'}.acknowledged id=${row.id}`, loggerCtx);
        return target;
    }

    toPayload(row: PaymentAnnouncement): PaymentAnnouncementPayload {
        return {
            id: String(row.id),
            orderId: String(row.orderId),
            orderCode: row.orderCode,
            text: row.text,
            audioUrl: `/${ROUTE_PREFIX}/audio/${String(row.id)}`,
            contentType: 'audio/wav',
            paymentMethods: decodeList(row.paymentMethods),
            createdAt: row.createdAt.toISOString(),
        };
    }

    private repo() {
        return this.connection.rawConnection.getRepository(PaymentAnnouncement);
    }
}
