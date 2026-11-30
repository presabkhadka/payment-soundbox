import { In } from 'typeorm';
import {
    mergeConfig,
    Order,
    OrderStateTransitionEvent,
    RequestContext,
    TransactionalConnection,
} from '@vendure/core';
import {
    createTestEnvironment,
    registerInitializer,
    SimpleGraphQLClient,
    SqljsInitializer,
    testConfig,
} from '@vendure/testing';
import { mkdirSync } from 'fs';
import gql from 'graphql-tag';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PaymentAnnouncement, PaymentAnnouncementPayload, PaymentAnnouncerPlugin } from '../src';
import { OrderPaymentSettledListener } from '../src/events/order-payment-settled.listener';
import { AnnouncementAudioService } from '../src/services/announcement-audio.service';

import { authorizeThenSettleHandler, FakeTtsStrategy, initialData, readSse } from './test-helpers';

const dataDir = path.join(__dirname, '__data__');
mkdirSync(dataDir, { recursive: true });
registerInitializer('sqljs', new SqljsInitializer(dataDir));

const ADD_ITEM = gql`
    mutation ($productVariantId: ID!, $quantity: Int!) {
        addItemToOrder(productVariantId: $productVariantId, quantity: $quantity) {
            ... on Order { id }
            ... on ErrorResult { message }
        }
    }
`;
const SET_CUSTOMER = gql`
    mutation ($input: CreateCustomerInput!) {
        setCustomerForOrder(input: $input) {
            ... on Order { id }
            ... on ErrorResult { message }
        }
    }
`;
const SET_ADDRESS = gql`
    mutation ($input: CreateAddressInput!) {
        setOrderShippingAddress(input: $input) {
            ... on Order { id }
        }
    }
`;
const ELIGIBLE_SHIPPING = gql`
    query {
        eligibleShippingMethods { id }
    }
`;
const SET_SHIPPING = gql`
    mutation ($id: [ID!]!) {
        setOrderShippingMethod(shippingMethodId: $id) {
            ... on Order { id }
            ... on ErrorResult { message }
        }
    }
`;
const TRANSITION = gql`
    mutation ($state: String!) {
        transitionOrderToState(state: $state) {
            ... on Order { id state }
            ... on ErrorResult { message }
        }
    }
`;
const ADD_PAYMENT = gql`
    mutation ($input: PaymentInput!) {
        addPaymentToOrder(input: $input) {
            ... on Order { id code state totalWithTax payments { id state } }
            ... on ErrorResult { errorCode message }
        }
    }
`;
const SETTLE_PAYMENT = gql`
    mutation ($id: ID!) {
        settlePayment(id: $id) {
            ... on Payment { id state }
            ... on ErrorResult { message }
        }
    }
`;
const GET_ORDER = gql`
    query ($id: ID!) {
        order(id: $id) { id state payments { state } }
    }
`;
const CUSTOMERS = gql`
    query {
        customers { items { id firstName lastName emailAddress } }
    }
`;
const CREATE_CHANNEL = gql`
    mutation ($input: CreateChannelInput!) {
        createChannel(input: $input) {
            ... on Channel { id token }
            ... on ErrorResult { message }
        }
    }
`;
const CREATE_ROLE = gql`
    mutation ($input: CreateRoleInput!) {
        createRole(input: $input) { id }
    }
`;
const CREATE_ADMIN = gql`
    mutation ($input: CreateAdministratorInput!) {
        createAdministrator(input: $input) { id }
    }
`;

const BASE_URL = `http://localhost:${testConfig.apiOptions.port}`;
const STREAM_URL = `${BASE_URL}/payment-announcer/stream`;

interface PlacedOrder {
    id: string;
    code: string;
    state: string;
    totalWithTax: number;
    payments: Array<{ id: string; state: string }>;
}

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 3000): Promise<T> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const value = await fn();
        if (value) return value;
        await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('waitFor timed out');
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('PaymentAnnouncerPlugin', () => {
    const tts = new FakeTtsStrategy();
    const config = mergeConfig(testConfig, {
        paymentOptions: { paymentMethodHandlers: [authorizeThenSettleHandler] },
        plugins: [PaymentAnnouncerPlugin.init({ ttsStrategy: tts, pollIntervalMs: 250 })],
    });
    const { server, adminClient, shopClient } = createTestEnvironment(config);
    const options = () => PaymentAnnouncerPlugin.options;
    let customer: { firstName: string; lastName: string; emailAddress: string };

    const rows = () =>
        server.app.get(TransactionalConnection).rawConnection.getRepository(PaymentAnnouncement);
    const rowForOrder = (order: PlacedOrder) =>
        rows().findOne({ where: { orderCode: order.code } });

    async function placeAuthorizedOrder(client: SimpleGraphQLClient, guest?: boolean): Promise<PlacedOrder> {
        await client.query(ADD_ITEM, { productVariantId: 'T_1', quantity: 1 });
        if (guest) {
            await client.query(SET_CUSTOMER, {
                input: { emailAddress: `guest${Date.now()}@test.com`, firstName: 'Gus', lastName: 'Guest' },
            });
        }
        await client.query(SET_ADDRESS, {
            input: { fullName: 'Test', streetLine1: '1 Test St', city: 'London', postalCode: 'N1', countryCode: 'GB' },
        });
        const { eligibleShippingMethods } = await client.query(ELIGIBLE_SHIPPING);
        await client.query(SET_SHIPPING, { id: [eligibleShippingMethods[0].id] });
        await client.query(TRANSITION, { state: 'ArrangingPayment' });
        const { addPaymentToOrder } = await client.query(ADD_PAYMENT, {
            input: { method: authorizeThenSettleHandler.code, metadata: {} },
        });
        expect(addPaymentToOrder.state).toBe('PaymentAuthorized');
        return addPaymentToOrder;
    }

    async function settle(order: PlacedOrder) {
        const { settlePayment } = await adminClient.query(SETTLE_PAYMENT, { id: order.payments[0].id });
        expect(settlePayment.state).toBe('Settled');
        const { order: after } = await adminClient.query(GET_ORDER, { id: order.id });
        expect(after.state).toBe('PaymentSettled');
    }

    async function newCustomerOrder() {
        await shopClient.asUserWithCredentials(customer.emailAddress, 'test');
        return placeAuthorizedOrder(shopClient);
    }

    beforeAll(async () => {
        await server.init({
            initialData,
            productsCsvPath: path.join(__dirname, 'fixtures/products.csv'),
            customerCount: 2,
        });
        await adminClient.asSuperAdmin();
        const { customers } = await adminClient.query(CUSTOMERS);
        customer = customers.items[0];
    }, 120_000);

    afterAll(async () => {
        await server.destroy();
    });

    beforeEach(async () => {
        tts.calls = [];
        tts.failWith = undefined;
        tts.delayMs = 0;
        tts.maxActive = 0;
        options().enabled = true;
        options().allowGuestOrders = false;
        await adminClient.asSuperAdmin();
    });

    it('does not announce an authorized-only payment, then announces once when it is settled', async () => {
        const order = await newCustomerOrder();
        await sleep(300);
        expect(await rowForOrder(order)).toBeNull();

        await settle(order);
        const row = await waitFor(() => rowForOrder(order));
        expect(row.text).toBe(`${customer.firstName} ${customer.lastName} paid 125 dollars.`);
        expect(row.idempotencyKey).toMatch(/^payment-settled:\d+$/);
        expect(row.voice).toBe('af_heart');
        expect(await rows().count({ where: { orderCode: order.code } })).toBe(1);
    });

    it('streams the announcement to an authorized client, serves the audio once synthesized and records acks', async () => {
        let order!: PlacedOrder;
        const { status, events } = await readSse((url, init) => adminClient.fetch(url, init), STREAM_URL, {
            onOpen: async () => {
                order = await newCustomerOrder();
                await settle(order);
            },
            stop: evts => evts.some(e => JSON.parse(e.data).orderCode === order?.code),
        });
        expect(status).toBe(200);
        const payload: PaymentAnnouncementPayload = JSON.parse(
            events.find(e => JSON.parse(e.data).orderCode === order.code)!.data,
        );
        expect(payload).toMatchObject({
            orderCode: order.code,
            text: `${customer.firstName} ${customer.lastName} paid 125 dollars.`,
            contentType: 'audio/wav',
        });
        expect(payload.audioUrl).toBe(`/payment-announcer/audio/${payload.id}`);
        expect(Object.keys(payload).sort()).toEqual([
            'audioUrl',
            'contentType',
            'createdAt',
            'id',
            'orderCode',
            'orderId',
            'paymentMethods',
            'text',
        ]);
        expect(payload.paymentMethods).toEqual(['test-authorize']);

        const audio = await adminClient.fetch(`${BASE_URL}${payload.audioUrl}`);
        expect(audio.status).toBe(200);
        expect(audio.headers.get('content-type')).toBe('audio/wav');
        expect(audio.headers.get('cache-control')).toBe('private, no-store');
        const bytes = Buffer.from(await audio.arrayBuffer());
        expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
        // pre-warm + GET share one synthesis
        expect(tts.calls.filter(c => c.text === payload.text)).toHaveLength(1);

        const status1 = await waitFor(async () => (await rowForOrder(order))?.status === 'PUBLISHED' || null);
        expect(status1).toBe(true);

        const ack = await adminClient.fetch(`${BASE_URL}/payment-announcer/announcements/${payload.id}/ack`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stage: 'played' }),
        });
        expect(ack.status).toBe(201);
        expect(await ack.json()).toEqual({ id: payload.id, status: 'PLAYED' });
        const played = await rowForOrder(order);
        expect(played?.status).toBe('PLAYED');
        expect(played?.playedAt).toBeTruthy();
        expect(played?.deliveredAt).toBeTruthy();

        // A delivered ack after played does not move the status backwards.
        const late = await adminClient.fetch(`${BASE_URL}/payment-announcer/announcements/${payload.id}/ack`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stage: 'delivered' }),
        });
        expect(await late.json()).toEqual({ id: payload.id, status: 'PLAYED' });

        // Reconnecting does not replay a played announcement.
        const replay = await readSse((url, init) => adminClient.fetch(url, init), STREAM_URL, { timeoutMs: 500 });
        expect(replay.events.map(e => e.id)).not.toContain(payload.id);
    });

    it('replays a recent unplayed announcement to a client that connects later', async () => {
        const order = await newCustomerOrder();
        await settle(order);
        const row = await waitFor(() => rowForOrder(order));
        const { events } = await readSse((url, init) => adminClient.fetch(url, init), STREAM_URL, {
            stop: evts => evts.some(e => e.id === String(row.id)),
        });
        expect(events.map(e => e.id)).toContain(String(row.id));
    });

    it('creates exactly one announcement when the same event is handled repeatedly and concurrently', async () => {
        const order = await newCustomerOrder();
        await settle(order);
        const row = await waitFor(() => rowForOrder(order));
        const listener = server.app.get(OrderPaymentSettledListener);
        const event = new OrderStateTransitionEvent(
            'PaymentAuthorized',
            'PaymentSettled',
            RequestContext.empty(),
            { id: row.orderId } as Order,
        );
        await Promise.all([listener.handle(event), listener.handle(event), listener.handle(event)]);
        expect(await rows().count({ where: { orderCode: order.code } })).toBe(1);
    });

    it('skips guest orders unless allowGuestOrders is on', async () => {
        await shopClient.asAnonymousUser();
        const skipped = await placeAuthorizedOrder(shopClient, true);
        await settle(skipped);
        await sleep(300);
        expect(await rowForOrder(skipped)).toBeNull();

        options().allowGuestOrders = true;
        await shopClient.asAnonymousUser();
        const announced = await placeAuthorizedOrder(shopClient, true);
        await settle(announced);
        const row = await waitFor(() => rowForOrder(announced));
        expect(row.text).toBe('Gus Guest paid 125 dollars.');
    });

    it('does nothing when disabled', async () => {
        options().enabled = false;
        const order = await newCustomerOrder();
        await settle(order);
        await sleep(300);
        expect(await rowForOrder(order)).toBeNull();
    });

    it('a TTS failure leaves the order settled and marks the announcement failed', async () => {
        tts.failWith = new Error('model exploded');
        const order = await newCustomerOrder();
        await settle(order);
        const row = await waitFor(async () => {
            const r = await rowForOrder(order);
            return r?.status === 'FAILED' ? r : null;
        });
        expect(row.failureReason).toBe('model exploded');
        const { order: after } = await adminClient.query(GET_ORDER, { id: order.id });
        expect(after.state).toBe('PaymentSettled');

        const audio = await adminClient.fetch(`${BASE_URL}/payment-announcer/audio/${row.id}`);
        expect(audio.status).toBe(503);

        // A later request retries synthesis once the engine recovers.
        tts.failWith = undefined;
        server.app.get(AnnouncementAudioService).clear();
        const retry = await adminClient.fetch(`${BASE_URL}/payment-announcer/audio/${row.id}`);
        expect(retry.status).toBe(200);
    });

    describe('bursts', () => {
        const collect = (count: number, settleAll: () => Promise<PlacedOrder[]>) => {
            let orders: PlacedOrder[] = [];
            return readSse((url, init) => adminClient.fetch(url, init), STREAM_URL, {
                timeoutMs: 20_000,
                onOpen: async () => {
                    orders = await settleAll();
                },
                stop: evts => {
                    const codes = new Set(orders.map(o => o.code));
                    return orders.length === count && evts.filter(e => codes.has(JSON.parse(e.data).orderCode)).length >= count;
                },
            }).then(result => ({ ...result, orders }));
        };

        it('announces 5 orders settled at the same moment exactly once each, synthesizing one at a time', async () => {
            tts.delayMs = 30;
            const placed: PlacedOrder[] = [];
            for (let i = 0; i < 5; i++) placed.push(await newCustomerOrder());

            const { events, orders } = await collect(5, async () => {
                await Promise.all(placed.map(o => settle(o)));
                return placed;
            });
            const codes = new Set(orders.map(o => o.code));
            const mine = events.filter(e => codes.has(JSON.parse(e.data).orderCode));
            expect(new Set(mine.map(e => e.id)).size).toBe(5);
            expect(mine).toHaveLength(5);
            for (const order of orders) {
                expect(await rows().count({ where: { orderCode: order.code } })).toBe(1);
            }
            await waitFor(async () => tts.calls.length >= 5 || null, 5000);
            expect(tts.maxActive).toBe(1);
            for (const e of mine) {
                const audio = await adminClient.fetch(`${BASE_URL}${JSON.parse(e.data).audioUrl}`);
                expect(audio.status).toBe(200);
            }
        });

        it('announces a burst of 20 orders settled one after another, each exactly once', async () => {
            const { events, orders } = await collect(20, async () => {
                const settled: PlacedOrder[] = [];
                for (let i = 0; i < 20; i++) {
                    const order = await newCustomerOrder();
                    await settle(order);
                    settled.push(order);
                }
                return settled;
            });
            const codes = new Set(orders.map(o => o.code));
            const mine = events.filter(e => codes.has(JSON.parse(e.data).orderCode));
            expect(mine).toHaveLength(20);
            expect(new Set(mine.map(e => JSON.parse(e.data).orderCode))).toEqual(codes);
            expect(await rows().count({ where: { orderCode: In([...codes]) } })).toBe(20);
        }, 120_000);

        it('keeps audio available while a client works through its queue (expiry counts from delivery)', async () => {
            const order = await newCustomerOrder();
            await settle(order);
            const row = await waitFor(() => rowForOrder(order));
            const longAgo = new Date(Date.now() - 10 * 60_000);
            await rows().update({ id: row.id }, { createdAt: longAgo, deliveredAt: null });
            server.app.get(AnnouncementAudioService).clear();

            // created 10 minutes ago and never delivered: expired
            expect((await adminClient.fetch(`${BASE_URL}/payment-announcer/audio/${row.id}`)).status).toBe(410);

            // a client received it just now: fetchable again, for audioRetentionSeconds from now
            await rows().update({ id: row.id }, { deliveredAt: new Date() });
            expect((await adminClient.fetch(`${BASE_URL}/payment-announcer/audio/${row.id}`)).status).toBe(200);

            // and it is replayed to a reconnecting client because it has not been played yet
            const { events } = await readSse((url, init) => adminClient.fetch(url, init), STREAM_URL, {
                stop: evts => evts.some(e => e.id === String(row.id)),
            });
            expect(events.map(e => e.id)).toContain(String(row.id));
        });
    });

    describe('access control', () => {
        let defaultChannelRow: PaymentAnnouncement;
        let otherChannelAdmin: SimpleGraphQLClient;
        let noPermissionAdmin: SimpleGraphQLClient;

        beforeAll(async () => {
            await adminClient.asSuperAdmin();
            const order = await newCustomerOrder();
            await settle(order);
            defaultChannelRow = await waitFor(() => rowForOrder(order));

            const { createChannel } = await adminClient.query(CREATE_CHANNEL, {
                input: {
                    code: 'second-store',
                    token: 'second-store-token',
                    defaultLanguageCode: 'en',
                    pricesIncludeTax: false,
                    defaultCurrencyCode: 'USD',
                    defaultShippingZoneId: 'T_1',
                    defaultTaxZoneId: 'T_1',
                },
            });
            const mk = async (identifier: string, permissions: string[], channelId: string, channelToken: string) => {
                const { createRole } = await adminClient.query(CREATE_ROLE, {
                    input: { code: identifier, description: identifier, permissions, channelIds: [channelId] },
                });
                await adminClient.query(CREATE_ADMIN, {
                    input: {
                        firstName: identifier,
                        lastName: 'Admin',
                        emailAddress: identifier,
                        password: 'test',
                        roleIds: [createRole.id],
                    },
                });
                const client = new SimpleGraphQLClient(
                    config as Required<typeof config>,
                    `${BASE_URL}/${testConfig.apiOptions.adminApiPath}`,
                );
                client.setChannelToken(channelToken);
                await client.asUserWithCredentials(identifier, 'test');
                return client;
            };
            otherChannelAdmin = await mk(
                'pos-second-store',
                ['ReceivePaymentAnnouncements'],
                createChannel.id,
                createChannel.token,
            );
            noPermissionAdmin = await mk('catalog-only', ['ReadCatalog'], 'T_1', 'e2e-default-channel');
        });

        it('rejects anonymous clients', async () => {
            const res = await fetch(STREAM_URL);
            expect(res.status).toBe(403);
            const audio = await fetch(`${BASE_URL}/payment-announcer/audio/${defaultChannelRow.id}`);
            expect(audio.status).toBe(403);
        });

        it('rejects administrators without the ReceivePaymentAnnouncements permission', async () => {
            const { status } = await readSse((url, init) => noPermissionAdmin.fetch(url, init), STREAM_URL);
            expect(status).toBe(403);
        });

        it("hides other channels' announcements and audio", async () => {
            const audio = await otherChannelAdmin.fetch(`${BASE_URL}/payment-announcer/audio/${defaultChannelRow.id}`);
            expect(audio.status).toBe(404);
            const ack = await otherChannelAdmin.fetch(
                `${BASE_URL}/payment-announcer/announcements/${defaultChannelRow.id}/ack`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"stage":"played"}' },
            );
            expect(ack.status).toBe(404);

            let order!: PlacedOrder;
            const { status, events } = await readSse(
                (url, init) => otherChannelAdmin.fetch(url, init),
                STREAM_URL,
                {
                    timeoutMs: 1500,
                    onOpen: async () => {
                        order = await newCustomerOrder();
                        await settle(order);
                    },
                },
            );
            expect(status).toBe(200);
            await waitFor(() => rowForOrder(order));
            expect(events).toHaveLength(0);
        });

        it('lists the channels and payment methods a user may filter on', async () => {
            const res = await adminClient.fetch(`${BASE_URL}/payment-announcer/filter-options`);
            expect(res.status).toBe(200);
            const options = await res.json();
            expect(options.channels.map((c: { code: string }) => c.code).sort()).toEqual(['__default_channel__', 'second-store']);
            expect(options.channels.find((c: { code: string }) => c.code === 'second-store').token).toBe('second-store-token');
            expect(options.paymentMethods).toEqual([{ code: 'test-authorize', name: 'Test authorize' }]);

            const other = await (await otherChannelAdmin.fetch(`${BASE_URL}/payment-announcer/filter-options`)).json();
            expect(other.channels).toEqual([{ id: expect.any(String), code: 'second-store', token: 'second-store-token' }]);
            expect(other.paymentMethods).toEqual([]); // no payment method is assigned to the second store

            const denied = await noPermissionAdmin.fetch(`${BASE_URL}/payment-announcer/filter-options`);
            expect(denied.status).toBe(403);
        });

        it('rejects malformed ack stages', async () => {
            const res = await adminClient.fetch(
                `${BASE_URL}/payment-announcer/announcements/${defaultChannelRow.id}/ack`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"stage":"bogus"}' },
            );
            expect(res.status).toBe(400);
        });
    });
});
