/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import proxyquire from 'proxyquire';
import { EventEmitter } from 'node:events';
import { Events, StateChangeEvent } from '../listener/listener';
import type { SamartHomeHandyBis } from '../main';
import type { Client } from '../server/client';
import type { NotificationManager } from './notification_manager';

describe('NotificationManager', () => {
    let sendNotificationViaSupabaseStub: sinon.SinonStub;
    let NotificationManagerClass: typeof NotificationManager;

    beforeEach(() => {
        sendNotificationViaSupabaseStub = sinon.stub().resolves(true);
        const mod = proxyquire('./notification_manager', {
            '../server/services/notifications-service': {
                sendNotificationViaSupabase: sendNotificationViaSupabaseStub,
            },
        });
        NotificationManagerClass = mod.NotificationManager;
    });

    afterEach(() => {
        sinon.restore();
    });

    function createAdapterMock(): {
        adapter: SamartHomeHandyBis;
        listener: EventEmitter;
        getStateAsync: sinon.SinonStub;
        setStateAsync: sinon.SinonStub;
    } {
        const listener = new EventEmitter();
        const getStateAsync = sinon.stub().resolves(null);
        const setStateAsync = sinon.stub().resolves();
        const adapter = {
            namespace: 'hiob.0',
            listener,
            getStateAsync,
            setStateAsync,
            log: {
                info: sinon.stub(),
                warn: sinon.stub(),
                debug: sinon.stub(),
                error: sinon.stub(),
            },
        } as unknown as SamartHomeHandyBis;

        return { adapter, listener, getStateAsync, setStateAsync };
    }

    it('should trigger Supabase notification and acknowledge state on unacknowledged device notification change', async () => {
        // Tests that writing an unacknowledged value to "<ns>.devices.<id>.notification" invokes
        // sendNotificationViaSupabase and acknowledges the state when delivery succeeds.
        // Why: Users and scripts trigger push notifications by writing to the device's notification state.
        const { adapter, listener, setStateAsync } = createAdapterMock();
        new NotificationManagerClass(adapter);

        listener.emit(
            Events.StateChange,
            new StateChangeEvent('hiob.0.devices.phone1.notification', 'Door open', false),
        );
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(sendNotificationViaSupabaseStub.calledOnceWithExactly(adapter, 'phone1', 'Door open')).to.be.true;
        expect(setStateAsync.calledOnceWithExactly('hiob.0.devices.phone1.notification', 'Door open', true)).to.be.true;
    });

    it('should ignore already-acknowledged state changes and non-notification states', async () => {
        // Tests that ack=true events and unrelated state IDs do not re-trigger notifications.
        // Why: Prevents infinite notification loops after acknowledging the state and avoids false triggers.
        const { adapter, listener, setStateAsync } = createAdapterMock();
        new NotificationManagerClass(adapter);

        listener.emit(
            Events.StateChange,
            new StateChangeEvent('hiob.0.devices.phone1.notification', 'Door open', true),
        );
        listener.emit(Events.StateChange, new StateChangeEvent('hiob.0.devices.phone1.approved', true, false));
        listener.emit(Events.StateChange, new StateChangeEvent('other.0.devices.phone1.notification', 'Hi', false));
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(sendNotificationViaSupabaseStub.called).to.be.false;
        expect(setStateAsync.called).to.be.false;
    });

    it('should send local notification immediately when client is connected, or queue to backlog when offline', async () => {
        // Tests both online delivery and offline backlog persistence (including the 250-entry cap) in sendNotificationLocal.
        // Why: Ensures notifications are delivered immediately if online and safely buffered without unbounded growth if offline.
        const { adapter, getStateAsync, setStateAsync } = createAdapterMock();
        const manager = new NotificationManagerClass(adapter);

        const connectedClient = {
            id: 'phone1',
            isConnected: true,
            sendMSG: sinon.stub(),
        } as unknown as Client;

        await manager.sendNotificationLocal(connectedClient, 'phone1', 'Hello online');
        expect((connectedClient.sendMSG as sinon.SinonStub).calledOnce).to.be.true;
        expect(setStateAsync.called).to.be.false;

        // Offline client with an already-full 250-item backlog should drop oldest entry
        const existingBacklog = Array.from({ length: 250 }, (_, idx) => `msg-${idx}`);
        getStateAsync.withArgs('devices.phone1.notificationBacklog').resolves({ val: JSON.stringify(existingBacklog) });

        await manager.sendNotificationLocal(undefined, 'phone1', 'msg-new');
        expect(setStateAsync.calledOnce).to.be.true;
        const stored: string[] = JSON.parse(setStateAsync.firstCall.args[1]);
        expect(stored).to.have.lengthOf(250);
        expect(stored[0]).to.equal('msg-1');
        expect(stored[249]).to.equal('msg-new');
    });

    it('should flush and clear stored backlog when a client reconnects', async () => {
        // Tests that sendBacklog delivers every queued message and resets the backlog state to an empty array.
        // Why: Guarantees offline notifications are delivered once on reconnect without being re-sent repeatedly.
        const { adapter, getStateAsync, setStateAsync } = createAdapterMock();
        const manager = new NotificationManagerClass(adapter);

        getStateAsync.withArgs('devices.phone1.notificationBacklog').resolves({ val: JSON.stringify(['n1', 'n2']) });

        const client = {
            id: 'phone1',
            isConnected: true,
            sendMSG: sinon.stub(),
        } as unknown as Client;

        await manager.sendBacklog(client);

        expect((client.sendMSG as sinon.SinonStub).callCount).to.equal(2);
        expect(setStateAsync.calledOnceWithExactly('devices.phone1.notificationBacklog', '[]', true)).to.be.true;
    });
});
