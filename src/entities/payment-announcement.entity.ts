import { DeepPartial, EntityId, ID, VendureEntity } from '@vendure/core';
import { Column, Entity, Index } from 'typeorm';

import { AnnouncementStatus } from '../types';

/**
 * @description
 * One spoken announcement for one fully paid order. Holds only the sentence and its delivery state:
 * the audio itself is never stored.
 */
@Entity()
@Index(['createdAt'])
export class PaymentAnnouncement extends VendureEntity {
    constructor(input?: DeepPartial<PaymentAnnouncement>) {
        super(input);
    }

    /** `payment-settled:<orderId>`. The unique index is what guarantees one announcement per order. */
    @Index({ unique: true })
    @Column({ length: 100 })
    idempotencyKey: string;

    @EntityId()
    orderId: ID;

    @Column({ length: 100 })
    orderCode: string;

    /**
     * Channels the order belongs to, stored as `,1,3,` so a channel can be matched with `LIKE '%,3,%'`
     * on every supported database.
     */
    @Column({ length: 500 })
    channelIds: string;

    /** Codes of the payment methods that paid the order, stored as `,cash,card,`. */
    @Column({ length: 500, default: ',,' })
    paymentMethods: string;

    @Column({ length: 500 })
    text: string;

    @Column({ length: 50 })
    voice: string;

    @Index()
    @Column({ type: 'varchar', length: 20 })
    status: AnnouncementStatus;

    @Column({ type: Date, nullable: true })
    deliveredAt: Date | null;

    @Column({ type: Date, nullable: true })
    playedAt: Date | null;

    @Column({ type: 'varchar', length: 255, nullable: true })
    failureReason: string | null;
}

export function encodeChannelIds(ids: ID[]): string {
    return `,${[...new Set(ids.map(String))].join(',')},`;
}

/** Decodes a `,a,b,` list column. */
export function decodeList(encoded: string | null | undefined): string[] {
    return (encoded ?? '').split(',').filter(Boolean);
}

export function channelIdsInclude(encoded: string, channelId: ID): boolean {
    return encoded.includes(`,${String(channelId)},`);
}
