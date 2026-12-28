/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import * as grpc from '@grpc/grpc-js';
import proxyquire from 'proxyquire';
import * as proto from '../../generated/notification/notification';
import type { SamartHomeHandyBis } from '../../main';

describe('notification-grpc-service (addNotificationServices)', () => {
    let checkAuthenticationStub: sinon.SinonStub;
    let handlers: Record<string, (...args: any[]) => Promise<void>>;
    let getStateAsync: sinon.SinonStub;
    let setStateAsync: sinon.SinonStub;
    let adapter: SamartHomeHandyBis;

    beforeEach(() => {
        checkAuthenticationStub = sinon.stub().resolves({ code: grpc.status.OK, deviceId: 'dev-1' });
        const mod = proxyquire('./notification-grpc-service', {
            './authenticator/authenticator': {
                checkAuthentication: checkAuthenticationStub,
            },
        });

        getStateAsync = sinon.stub().resolves(null);
        setStateAsync = sinon.stub().resolves();
        adapter = {
            getStateAsync,
            setStateAsync,
            log: {
                info: sinon.stub(),
                warn: sinon.stub(),
                debug: sinon.stub(),
                error: sinon.stub(),
            },
        } as unknown as SamartHomeHandyBis;

        handlers = {};
        const mockServer = {
            addService: (_def: unknown, impl: Record<string, (...args: any[]) => Promise<void>>) => {
                handlers = impl;
            },
        } as unknown as grpc.Server;

        mod.addNotificationServices(mockServer, adapter);
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should reject unauthenticated fetchNotifications and ackNotifications requests', async () => {
        // Tests that both gRPC notification endpoints enforce device token authentication before accessing queues.
        // Why: Prevents unauthorized clients from reading or clearing another device's notifications.
        checkAuthenticationStub.resolves({
            code: grpc.status.UNAUTHENTICATED,
            details: 'Invalid token',
        });

        const fetchCallback = sinon.spy();
        await handlers.fetchNotifications(
            {
                metadata: new grpc.Metadata(),
                request: proto.FetchNotificationsRequest.fromObject({ deviceId: 'dev-1' }),
            },
            fetchCallback,
        );
        expect(fetchCallback.calledOnce).to.be.true;
        expect(fetchCallback.firstCall.args[0].code).to.equal(grpc.status.UNAUTHENTICATED);
        expect(fetchCallback.firstCall.args[1]).to.be.null;

        const ackCallback = sinon.spy();
        await handlers.ackNotifications(
            {
                metadata: new grpc.Metadata(),
                request: proto.AckNotificationsRequest.fromObject({ deviceId: 'dev-1', notificationIds: ['1'] }),
            },
            ackCallback,
        );
        expect(ackCallback.calledOnce).to.be.true;
        expect(ackCallback.firstCall.args[0].code).to.equal(grpc.status.UNAUTHENTICATED);
        expect(getStateAsync.called).to.be.false;
    });

    it('should return INVALID_ARGUMENT when deviceId is missing in fetchNotifications or ackNotifications', async () => {
        // Tests input validation for missing deviceId in both notification RPC methods.
        // Why: Avoids reading or mutating an invalid state path like "devices..notification_queue".
        const fetchCallback = sinon.spy();
        await handlers.fetchNotifications(
            { metadata: new grpc.Metadata(), request: proto.FetchNotificationsRequest.fromObject({ deviceId: '' }) },
            fetchCallback,
        );
        expect(fetchCallback.firstCall.args[0].code).to.equal(grpc.status.INVALID_ARGUMENT);

        const ackCallback = sinon.spy();
        await handlers.ackNotifications(
            {
                metadata: new grpc.Metadata(),
                request: proto.AckNotificationsRequest.fromObject({ deviceId: '', notificationIds: ['n1'] }),
            },
            ackCallback,
        );
        expect(ackCallback.firstCall.args[0].code).to.equal(grpc.status.INVALID_ARGUMENT);
    });

    it('should parse and return queued notifications on fetchNotifications and handle corrupt JSON gracefully', async () => {
        // Tests that fetchNotifications converts the stored JSON queue into protobuf NotificationContent objects
        // and falls back to an empty list if the stored JSON is corrupted.
        // Why: Mobile apps fetch pending notifications after receiving a tickle and must never crash on bad queue state.
        getStateAsync.withArgs('devices.dev-1.notification_queue').resolves({
            val: JSON.stringify([
                {
                    id: 'n1',
                    title: 'Doorbell',
                    body: 'Someone at the door',
                    ts: 1700000100,
                    group: false,
                    data: ['cam1'],
                },
                {
                    id: 'n2',
                    title: 'Alarm',
                    body: 'Motion detected',
                    ts: 1700000200,
                    group: true,
                    groupKey: 'sec',
                    locked: true,
                },
            ]),
        });

        const cb = sinon.spy();
        await handlers.fetchNotifications(
            {
                metadata: new grpc.Metadata(),
                request: proto.FetchNotificationsRequest.fromObject({ deviceId: 'dev-1' }),
            },
            cb,
        );

        expect(cb.firstCall.args[0]).to.be.null;
        const response: proto.FetchNotificationsResponse = cb.firstCall.args[1];
        expect(response.notifications).to.have.lengthOf(2);
        expect(response.notifications[0].id).to.equal('n1');
        expect(response.notifications[0].body).to.equal('Someone at the door');
        expect(response.notifications[1].groupKey).to.equal('sec');
        expect(response.notifications[1].locked).to.be.true;

        // Corrupt JSON should log a warning and return an empty array instead of failing the RPC
        getStateAsync.withArgs('devices.dev-1.notification_queue').resolves({ val: '{invalid-json' });
        const corruptCb = sinon.spy();
        await handlers.fetchNotifications(
            {
                metadata: new grpc.Metadata(),
                request: proto.FetchNotificationsRequest.fromObject({ deviceId: 'dev-1' }),
            },
            corruptCb,
        );
        expect(corruptCb.firstCall.args[0]).to.be.null;
        expect(corruptCb.firstCall.args[1].notifications).to.have.lengthOf(0);
    });

    it('should remove only acknowledged notification IDs on ackNotifications', async () => {
        // Tests that ackNotifications filters out acknowledged IDs while preserving unacknowledged entries in the queue.
        // Why: Ensures at-least-once notification delivery without losing newly queued messages during concurrent acks.
        getStateAsync.withArgs('devices.dev-1.notification_queue').resolves({
            val: JSON.stringify([
                { id: 'n1', title: 'First', body: 'B1', ts: 1 },
                { id: 'n2', title: 'Second', body: 'B2', ts: 2 },
                { id: 'n3', title: 'Third', body: 'B3', ts: 3 },
            ]),
        });

        const cb = sinon.spy();
        await handlers.ackNotifications(
            {
                metadata: new grpc.Metadata(),
                request: proto.AckNotificationsRequest.fromObject({
                    deviceId: 'dev-1',
                    notificationIds: ['n1', 'n3'],
                }),
            },
            cb,
        );

        expect(cb.firstCall.args[0]).to.be.null;
        expect(cb.firstCall.args[1].success).to.be.true;
        expect(setStateAsync.calledOnce).to.be.true;
        const remaining = JSON.parse(setStateAsync.firstCall.args[1]);
        expect(remaining).to.have.lengthOf(1);
        expect(remaining[0].id).to.equal('n2');
    });
});
