/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import proxyquire from 'proxyquire';
import type { SamartHomeHandyBis } from '../../main';

describe('notifications-service (sendNotificationViaSupabase)', () => {
    let getAuthenticatedSupabaseClientStub: sinon.SinonStub;
    let invokeStub: sinon.SinonStub;
    let sendNotificationViaSupabase: (
        adapter: SamartHomeHandyBis,
        deviceId: string,
        content: unknown,
    ) => Promise<boolean>;

    beforeEach(() => {
        invokeStub = sinon.stub().resolves({ data: { sent: true }, error: null });
        getAuthenticatedSupabaseClientStub = sinon.stub().returns({
            functions: {
                invoke: invokeStub,
            },
        });

        const mod = proxyquire('./notifications-service', {
            './supabase-service': {
                getAuthenticatedSupabaseClient: getAuthenticatedSupabaseClientStub,
            },
        });

        sendNotificationViaSupabase = mod.sendNotificationViaSupabase;
    });

    afterEach(() => {
        sinon.restore();
    });

    function createAdapterMock(configOverrides: Record<string, unknown> = {}): {
        adapter: SamartHomeHandyBis;
        getStateAsync: sinon.SinonStub;
        setStateAsync: sinon.SinonStub;
        log: { info: sinon.SinonStub; warn: sinon.SinonStub; debug: sinon.SinonStub; error: sinon.SinonStub };
    } {
        const getStateAsync = sinon.stub().resolves(null);
        const setStateAsync = sinon.stub().resolves();
        const log = {
            info: sinon.stub(),
            warn: sinon.stub(),
            debug: sinon.stub(),
            error: sinon.stub(),
        };

        const adapter = {
            config: {
                userUUID: 'user-uuid-123',
                supabaseUrl: 'https://example.supabase.co',
                supabaseAnonKey: 'anon-key',
                ...configOverrides,
            },
            getStateAsync,
            setStateAsync,
            log,
        } as unknown as SamartHomeHandyBis;

        return { adapter, getStateAsync, setStateAsync, log };
    }

    it('should abort and return false when userUUID is missing in adapter config', async () => {
        // Tests that notifications are not queued or sent when the adapter has no Supabase userUUID configured.
        // Why: Without a userUUID the Supabase tickle edge function cannot route the push notification.
        const mock = createAdapterMock({ userUUID: '' });

        const result = await sendNotificationViaSupabase(mock.adapter, 'dev1', 'Hello');

        expect(result).to.be.false;
        expect(mock.log.warn.calledOnce).to.be.true;
        expect(mock.setStateAsync.called).to.be.false;
        expect(invokeStub.called).to.be.false;
    });

    it('should reject empty string, null, and malformed structured payloads', async () => {
        // Tests strict payload validation for empty strings, null values, and incomplete objects.
        // Why: Protects protobuf serialization and mobile clients from malformed notification entries.
        const mock = createAdapterMock();

        expect(await sendNotificationViaSupabase(mock.adapter, 'dev1', '   ')).to.be.false;
        expect(await sendNotificationViaSupabase(mock.adapter, 'dev1', null)).to.be.false;
        expect(
            await sendNotificationViaSupabase(mock.adapter, 'dev1', {
                id: '1',
                title: 'Alert',
                body: 'Missing valid ts',
                ts: 0,
                group: false,
                data: [],
            }),
        ).to.be.false;
        expect(
            await sendNotificationViaSupabase(mock.adapter, 'dev1', {
                id: '1',
                title: 'Alert',
                body: 'Non-string data item',
                ts: Date.now(),
                group: false,
                data: [123],
            }),
        ).to.be.false;

        expect(mock.setStateAsync.called).to.be.false;
        expect(invokeStub.called).to.be.false;
    });

    it('should normalize a plain string notification, persist it to the queue, and invoke the edge function', async () => {
        // Tests the full happy path for a plain text notification: normalization, queue state persistence,
        // and invoking the Supabase "send-notification" tickle function.
        // Why: Verifies the core tickle notification pattern that stores payload locally and wakes the phone via Supabase.
        const mock = createAdapterMock();

        const result = await sendNotificationViaSupabase(mock.adapter, 'phone-1', '  Motion detected  ');

        expect(result).to.be.true;
        expect(mock.setStateAsync.calledOnce).to.be.true;
        expect(mock.setStateAsync.firstCall.args[0]).to.equal('devices.phone-1.notification_queue');
        expect(mock.setStateAsync.firstCall.args[2]).to.be.true;

        const savedQueue = JSON.parse(mock.setStateAsync.firstCall.args[1]);
        expect(savedQueue).to.have.lengthOf(1);
        expect(savedQueue[0].title).to.equal('Notification');
        expect(savedQueue[0].body).to.equal('Motion detected');
        expect(savedQueue[0].group).to.be.false;

        expect(
            invokeStub.calledOnceWithExactly('send-notification', {
                body: { user_id: 'user-uuid-123', device_id: 'phone-1' },
            }),
        ).to.be.true;
    });

    it('should cap the notification queue at 250 entries by dropping the oldest items', async () => {
        // Tests that appending a strict notification object to a full 250-item queue drops the oldest entry.
        // Why: Prevents unbounded ioBroker state growth when a target device stays offline for a long time.
        const mock = createAdapterMock();
        const existingQueue = Array.from({ length: 250 }, (_, idx) => ({
            id: `old-${idx}`,
            title: 'Old',
            body: `Body ${idx}`,
            ts: 1000 + idx,
            group: false,
            data: [],
            locked: false,
        }));
        mock.getStateAsync
            .withArgs('devices.phone-1.notification_queue')
            .resolves({ val: JSON.stringify(existingQueue) });

        const result = await sendNotificationViaSupabase(mock.adapter, 'phone-1', {
            id: 'newest-id',
            title: 'New Alert',
            body: 'Window opened',
            ts: 999999,
            group: true,
            groupKey: 'security',
            locked: true,
            data: ['room:kitchen'],
        });

        expect(result).to.be.true;
        const savedQueue = JSON.parse(mock.setStateAsync.firstCall.args[1]);
        expect(savedQueue).to.have.lengthOf(250);
        expect(savedQueue[0].id).to.equal('old-1');
        expect(savedQueue[249].id).to.equal('newest-id');
        expect(savedQueue[249].groupKey).to.equal('security');
        expect(savedQueue[249].locked).to.be.true;
        expect(mock.log.warn.calledOnce).to.be.true;
    });

    it('should return false when Supabase client is not authenticated, while still queuing the notification', async () => {
        // Tests behavior when the adapter is not logged into Supabase yet.
        // Why: The notification should still be persisted in the local queue for later fetch, while returning false for tickle delivery.
        const mock = createAdapterMock();
        getAuthenticatedSupabaseClientStub.returns(null);

        const result = await sendNotificationViaSupabase(mock.adapter, 'phone-1', 'Queued offline');

        expect(result).to.be.false;
        expect(mock.setStateAsync.calledOnce).to.be.true;
        expect(mock.log.error.calledOnce).to.be.true;
    });

    it('should return false and include edge function response details when Supabase invoke returns an error', async () => {
        // Tests error reporting when the Supabase edge function returns a non-2xx error with a JSON body in error.context.
        // Why: Ensures operators see the actual edge-function error message in the ioBroker log for troubleshooting.
        const mock = createAdapterMock();
        invokeStub.resolves({
            data: null,
            error: {
                message: 'Edge Function returned a non-2xx status code',
                context: {
                    text: sinon.stub().resolves(JSON.stringify({ error: 'Device token not registered' })),
                },
            },
        });

        const result = await sendNotificationViaSupabase(mock.adapter, 'phone-1', 'Test');

        expect(result).to.be.false;
        expect(mock.log.error.calledOnce).to.be.true;
        expect(mock.log.error.firstCall.args[0]).to.include('Device token not registered');
    });
});
