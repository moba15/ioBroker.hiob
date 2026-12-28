/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import type { ServerWritableStream } from '@grpc/grpc-js';
import { Events, Listener, type StateChangeEvent } from './listener';
import type { SamartHomeHandyBis } from '../main';
import type * as proto from '../generated/state/state';

function createListenerAdapterMock(): {
    adapter: SamartHomeHandyBis;
    subscribeForeignStates: sinon.SinonStub;
    subscribeForeignStatesAsync: sinon.SinonStub;
    unsubscribeForeignStatesAsync: sinon.SinonStub;
} {
    const subscribeForeignStates = sinon.stub();
    const subscribeForeignStatesAsync = sinon.stub().resolves();
    const unsubscribeForeignStatesAsync = sinon.stub().resolves();

    const adapter = {
        namespace: 'hiob.0',
        valueDatapoints: {},
        subscribeForeignStates,
        subscribeForeignStatesAsync,
        unsubscribeForeignStatesAsync,
        log: {
            info: sinon.stub(),
            warn: sinon.stub(),
            debug: sinon.stub(),
            error: sinon.stub(),
            silly: sinon.stub(),
        },
    } as unknown as SamartHomeHandyBis;

    return { adapter, subscribeForeignStates, subscribeForeignStatesAsync, unsubscribeForeignStatesAsync };
}

async function flushMutex(listener: Listener): Promise<void> {
    await listener.mutex.runExclusive(() => undefined);
    await listener.subscribedWritersMutex.runExclusive(() => undefined);
}

describe('Listener', () => {
    afterEach(() => {
        sinon.restore();
    });

    it('should emit general and state-specific events on state changes and stateDeleted on null', () => {
        // Tests that Listener translates ioBroker onStateChange callbacks into internal EventEmitter events.
        // Why: LoginManager and NotificationManager depend on these events to react to device state changes.
        const { adapter } = createListenerAdapterMock();
        const listener = new Listener(adapter);

        const generalSpy = sinon.spy();
        const specificSpy = sinon.spy();
        const deletedSpy = sinon.spy();

        listener.on(Events.StateChange, generalSpy);
        listener.on(`${Events.StateChange}hiob.0.devices.dev1.approved`, specificSpy);
        listener.on('stateDeleted', deletedSpy);

        listener.onStateChange('hiob.0.devices.dev1.approved', {
            val: true,
            ack: true,
            ts: 12345,
            lc: 12345,
            from: 'system.adapter.admin.0',
        });

        expect(generalSpy.calledOnce).to.be.true;
        expect(specificSpy.calledOnce).to.be.true;
        const event: StateChangeEvent = specificSpy.firstCall.args[0];
        expect(event.objectID).to.equal('hiob.0.devices.dev1.approved');
        expect(event.value).to.equal(true);
        expect(event.ack).to.equal(true);

        listener.onStateChange('hiob.0.devices.dev1.approved', null);
        expect(deletedSpy.calledOnce).to.be.true;
        expect(deletedSpy.firstCall.args[0].value).to.be.null;
    });

    it('should forward subscribed foreign state changes to gRPC writers and update valueDatapoints cache', async () => {
        // Tests that updates for subscribed foreign states are cached on the adapter and streamed to writers,
        // while unsubscribed states and internal adapter states are not forwarded to gRPC state streams.
        // Why: Ensures mobile clients receive real-time updates only for states they subscribed to.
        const { adapter } = createListenerAdapterMock();
        const listener = new Listener(adapter);

        const writerMock = { write: sinon.stub() } as unknown as ServerWritableStream<
            proto.StateSubscribtion,
            proto.StatesValueUpdate
        >;
        listener.addWriter('dev1', writerMock);
        listener.addPendingSubscribeState('zigbee.0.lamp.state');
        listener.subscribeToPendingStates();
        await flushMutex(listener);

        // Subscribed foreign state -> should update cache and write protobuf update
        listener.onStateChange('zigbee.0.lamp.state', {
            val: true,
            ack: true,
            ts: 1700000000,
            lc: 1700000000,
            from: 'system.adapter.zigbee.0',
        });

        expect(adapter.valueDatapoints['zigbee.0.lamp.state']).to.deep.equal({ val: true, ack: true });
        expect((writerMock.write as sinon.SinonStub).calledOnce).to.be.true;
        const sentUpdate: proto.StatesValueUpdate = (writerMock.write as sinon.SinonStub).firstCall.args[0];
        expect(sentUpdate.stateUpdates).to.have.lengthOf(1);
        expect(sentUpdate.stateUpdates[0].stateId).to.equal('zigbee.0.lamp.state');
        expect(sentUpdate.stateUpdates[0].stringValue).to.equal('true');
        expect(sentUpdate.stateUpdates[0].acc).to.be.true;

        // Unsubscribed foreign state -> must not be forwarded
        listener.onStateChange('zigbee.0.other.state', {
            val: 42,
            ack: true,
            ts: 1700000001,
            lc: 1700000001,
            from: 'system.adapter.zigbee.0',
        });
        expect((writerMock.write as sinon.SinonStub).calledOnce).to.be.true;

        // Internal adapter state -> must not be forwarded to foreign state streams
        listener.onStateChange('hiob.0.info.connection', {
            val: true,
            ack: true,
            ts: 1700000002,
            lc: 1700000002,
            from: 'system.adapter.hiob.0',
        });
        expect((writerMock.write as sinon.SinonStub).calledOnce).to.be.true;
    });

    it('should subscribe individually up to the threshold and skip duplicate subscriptions', async () => {
        // Tests that pending states below the per-instance threshold are subscribed individually
        // and duplicate requests for already-subscribed states do not trigger redundant subscriptions.
        // Why: Minimizes ioBroker Redis/PubSub load by subscribing only to needed states.
        const mock = createListenerAdapterMock();
        const listener = new Listener(mock.adapter);

        listener.addPendingSubscribeState('hm-rpc.0.light1.STATE');
        listener.addPendingSubscribeState('hm-rpc.0.light2.STATE');
        listener.subscribeToPendingStates();
        await flushMutex(listener);

        expect(mock.subscribeForeignStates.callCount).to.equal(2);
        expect(mock.subscribeForeignStates.calledWithExactly('hm-rpc.0.light1.STATE')).to.be.true;
        expect(mock.subscribeForeignStates.calledWithExactly('hm-rpc.0.light2.STATE')).to.be.true;
        expect(mock.subscribeForeignStatesAsync.called).to.be.false;

        // Adding an already-subscribed state should be a no-op
        listener.addPendingSubscribeState('hm-rpc.0.light1.STATE');
        listener.subscribeToPendingStates();
        await flushMutex(listener);
        expect(mock.subscribeForeignStates.callCount).to.equal(2);
    });

    it('should switch to wildcard subscription when exceeding the per-instance threshold', async () => {
        // Tests that subscribing to more than 15 states of a single non-alias adapter instance switches
        // to "<adapter>.<instance>.*" and unsubscribes individual states.
        // Why: Prevents excessive individual Redis subscriptions for large adapter instances.
        const mock = createListenerAdapterMock();
        const listener = new Listener(mock.adapter);

        for (let i = 0; i < Listener.subscribtionThresholdPerInstance + 1; i++) {
            listener.addPendingSubscribeState(`shelly.0.device${i}.power`);
        }

        listener.subscribeToPendingStates();
        await flushMutex(listener);

        expect(mock.subscribeForeignStatesAsync.calledOnceWithExactly('shelly.0.*')).to.be.true;
        expect(mock.unsubscribeForeignStatesAsync.callCount).to.equal(Listener.subscribtionThresholdPerInstance + 1);
        expect(listener.subscribedStates.get('shelly.0')?.overThreshold).to.be.true;

        // Subsequent states for the same over-threshold instance should not re-subscribe individually
        listener.addPendingSubscribeState('shelly.0.device99.power');
        listener.subscribeToPendingStates();
        await flushMutex(listener);
        expect(mock.subscribeForeignStates.called).to.be.false;
        expect(listener.subscribedStates.get('shelly.0')?.subscribed.has('shelly.0.device99.power')).to.be.true;
    });

    it('should never switch alias instances to wildcard subscriptions even above the threshold', async () => {
        // Tests the explicit exclusion of "alias." namespaces from wildcard subscription promotion.
        // Why: ioBroker alias states require individual subscriptions to reliably trigger underlying target states.
        const mock = createListenerAdapterMock();
        const listener = new Listener(mock.adapter);

        const total = Listener.subscribtionThresholdPerInstance + 2;
        for (let i = 0; i < total; i++) {
            listener.addPendingSubscribeState(`alias.0.room${i}.temp`);
        }

        listener.subscribeToPendingStates();
        await flushMutex(listener);

        expect(mock.subscribeForeignStatesAsync.called).to.be.false;
        expect(mock.subscribeForeignStates.callCount).to.equal(total);
        expect(listener.subscribedStates.get('alias.0')?.overThreshold).to.be.false;
    });
});
