/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import proxyquire from 'proxyquire';
import { EventEmitter } from 'node:events';
import type { ServerWritableStream } from '@grpc/grpc-js';
import type { SamartHomeHandyBis } from './main';
import type { StatesValueUpdate, StateSubscribtion } from './generated/state/state';

class FakeAdapter extends EventEmitter {
    public namespace = 'hiob.0';
    public config: Record<string, any> = {
        port: 8090,
        useCert: false,
        certPath: '',
        keyPath: '',
        userUUID: 'uuid-123',
        notificationPassword: 'secret-password',
    };
    public log = {
        info: sinon.stub(),
        warn: sinon.stub(),
        debug: sinon.stub(),
        error: sinon.stub(),
        silly: sinon.stub(),
    };
    public sendTo = sinon.stub();
    public getForeignObjectsAsync = sinon.stub().resolves({});
    public getForeignObjectAsync = sinon.stub().resolves(null);
    public setForeignObjectAsync = sinon.stub().resolves();
    public getForeignStateAsync = sinon.stub().resolves(null);
    public setStateAsync = sinon.stub().resolves();
    public setStateChangedAsync = sinon.stub().resolves();
    public setObjectNotExistsAsync = sinon.stub().resolves();
    public subscribeForeignStates = sinon.stub();
    public subscribeForeignStatesAsync = sinon.stub().resolves();
    public unsubscribeForeignStatesAsync = sinon.stub().resolves();

    public constructor(_options?: unknown) {
        super();
    }
}

describe('SamartHomeHandyBis (main adapter)', () => {
    let createSupabaseUserStub: sinon.SinonStub;
    let loginSupabaseUserStub: sinon.SinonStub;
    let logoutSupabaseUserStub: sinon.SinonStub;
    let sendNotificationViaSupabaseStub: sinon.SinonStub;
    let createAdapter: (options?: Record<string, unknown>) => SamartHomeHandyBis;

    beforeEach(() => {
        createSupabaseUserStub = sinon.stub().resolves('new-uuid-999');
        loginSupabaseUserStub = sinon.stub().resolves('Logged in');
        logoutSupabaseUserStub = sinon.stub().resolves();
        sendNotificationViaSupabaseStub = sinon.stub().resolves(true);

        createAdapter = proxyquire('./main', {
            '@iobroker/adapter-core': {
                Adapter: FakeAdapter,
                '@noCallThru': true,
            },
            './server/services/supabase-service': {
                createSupabaseUser: createSupabaseUserStub,
                loginSupabaseUser: loginSupabaseUserStub,
                logoutSupabaseUser: logoutSupabaseUserStub,
            },
            './server/services/notifications-service': {
                sendNotificationViaSupabase: sendNotificationViaSupabaseStub,
            },
        });
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should accept app versions >= 0.0.710 and reject older versions in checkCompatibility', () => {
        // Tests version compatibility comparison against the adapter's minimum required app version (0.0.710).
        // Why: Prevents incompatible old app versions from connecting and causing protocol errors.
        const adapter = createAdapter();

        expect(adapter.checkCompatibility('0.0.710')).to.be.true;
        expect(adapter.checkCompatibility('0.0.711')).to.be.true;
        expect(adapter.checkCompatibility('0.1.0')).to.be.true;
        expect(adapter.checkCompatibility('1.0.0')).to.be.true;
        expect(adapter.checkCompatibility('0.0.709')).to.be.false;
        expect(adapter.checkCompatibility('0.0.600')).to.be.false;
    });

    it('should resolve translated enum members and skip enums without members in getEnumListJSON', async () => {
        // Tests that getEnumListJSON resolves enum member names using adapter.lang, falls back when a language
        // entry is missing, and skips enums with no members.
        // Why: The app uses getEnumListJSON to render rooms and functions with localized datapoint names.
        const adapter = createAdapter();
        adapter.lang = 'de';

        const fake = adapter as unknown as FakeAdapter;
        fake.getForeignObjectsAsync.withArgs('enum.rooms.*', 'enum').resolves({
            'enum.rooms.living': {
                _id: 'enum.rooms.living',
                common: {
                    name: 'Living Room',
                    icon: 'living.svg',
                    members: ['zigbee.0.lamp1', 'zigbee.0.sensor1', 'zigbee.0.missing'],
                },
            },
            'enum.rooms.empty': {
                _id: 'enum.rooms.empty',
                common: { name: 'Empty Room' },
            },
        });
        fake.getForeignObjectAsync.withArgs('zigbee.0.lamp1').resolves({
            common: {
                name: { de: 'Wohnzimmerlampe', en: 'Living Lamp' },
                role: 'switch.light',
                custom: { hist: true },
            },
        });
        fake.getForeignObjectAsync.withArgs('zigbee.0.sensor1').resolves({
            common: { name: { en: 'Only English' }, role: 'value.temperature' },
        });
        fake.getForeignObjectAsync.withArgs('zigbee.0.missing').resolves(null);

        const result = await adapter.getEnumListJSON('enum.rooms.*');

        expect(result).to.have.lengthOf(1);
        expect(result[0].id).to.equal('enum.rooms.living');
        expect(result[0].dataPointMembers).to.deep.equal([
            {
                name: 'Wohnzimmerlampe',
                id: 'zigbee.0.lamp1',
                role: 'switch.light',
                otherDetails: { hist: true },
            },
            {
                name: { en: 'Only English' },
                id: 'zigbee.0.sensor1',
                role: 'value.temperature',
                otherDetails: undefined,
            },
        ]);
    });

    it('should fetch, cache, stream, and queue subscriptions in subscribeToDataPointsProto', async () => {
        // Tests that subscribeToDataPointsProto reads uncached foreign states, caches them in valueDatapoints,
        // serves subsequent calls from memory, writes protobuf updates to the stream, and ignores deleted/failing states.
        // Why: Guarantees fast initial screen hydration for mobile clients and resilience against deleted ioBroker states.
        const adapter = createAdapter();
        const fake = adapter as unknown as FakeAdapter;

        fake.getForeignStateAsync.withArgs('zigbee.0.lamp.state').resolves({ val: true, ack: true, ts: 123456 });
        fake.getForeignStateAsync.withArgs('zigbee.0.deleted.state').resolves(null);
        fake.getForeignStateAsync.withArgs('zigbee.0.broken.state').rejects(new Error('DB error'));

        const addPendingSpy = sinon.spy(adapter.listener, 'addPendingSubscribeState');
        const subscribePendingSpy = sinon.spy(adapter.listener, 'subscribeToPendingStates');

        const written: StatesValueUpdate[] = [];
        const call = {
            write: (msg: StatesValueUpdate) => written.push(msg),
        } as unknown as ServerWritableStream<StateSubscribtion, StatesValueUpdate>;

        const firstResult = await adapter.subscribeToDataPointsProto(
            ['zigbee.0.lamp.state', 'zigbee.0.deleted.state', 'zigbee.0.broken.state'],
            call,
        );

        expect(firstResult).to.deep.equal([{ objectID: 'zigbee.0.lamp.state', val: true, ack: true }]);
        expect(written).to.have.lengthOf(1);
        expect(written[0].stateUpdates[0].stateId).to.equal('zigbee.0.lamp.state');
        expect(written[0].stateUpdates[0].stringValue).to.equal('true');
        expect(addPendingSpy.calledOnceWithExactly('zigbee.0.lamp.state')).to.be.true;
        expect(subscribePendingSpy.calledOnce).to.be.true;

        // Second call should read from valueDatapoints cache without invoking getForeignStateAsync again
        await adapter.subscribeToDataPointsProto(['zigbee.0.lamp.state'], call);
        expect(fake.getForeignStateAsync.withArgs('zigbee.0.lamp.state').calledOnce).to.be.true;
        expect(written).to.have.lengthOf(2);
    });

    it('should return userUUID and notificationPassword on getUserUuidQr message', () => {
        // Tests that onMessage responds to getUserUuidQr with the configured notification credentials.
        // Why: The Admin UI displays these credentials as a QR code so the mobile app can pair for push notifications.
        const adapter = createAdapter();
        const fake = adapter as unknown as FakeAdapter;
        const callback = { id: 10 } as unknown as ioBroker.MessageCallbackInfo;

        adapter.onMessage({
            command: 'getUserUuidQr',
            from: 'system.adapter.admin.0',
            message: {},
            callback,
            _id: 10,
        });

        expect(
            fake.sendTo.calledOnceWithExactly(
                'system.adapter.admin.0',
                'getUserUuidQr',
                { userUUID: 'uuid-123', notificationPassword: 'secret-password' },
                callback,
            ),
        ).to.be.true;
    });

    it('should reject generateUuidAndSend when password is empty in both message and config', () => {
        // Tests that generateUuidAndSend validates that a non-empty password is available before calling Supabase.
        // Why: Prevents sending invalid registration requests to Supabase and returns a clear error to the Admin UI.
        const adapter = createAdapter();
        const fake = adapter as unknown as FakeAdapter;
        fake.config.notificationPassword = '';
        const callback = { id: 11 } as unknown as ioBroker.MessageCallbackInfo;

        adapter.onMessage({
            command: 'generateUuidAndSend',
            from: 'system.adapter.admin.0',
            message: {},
            callback,
            _id: 11,
        });

        expect(createSupabaseUserStub.called).to.be.false;
        expect(
            fake.sendTo.calledOnceWith(
                'system.adapter.admin.0',
                'generateUuidAndSend',
                sinon.match({ error: 'Password is empty' }),
                callback,
            ),
        ).to.be.true;
    });

    it('should delegate device commands to DeviceManager and validate sendNotification payloads in onMessage', async () => {
        // Tests onMessage routing for getDevices and sendNotification (both valid and invalid payloads).
        // Why: Verifies that adapter message-box commands from Admin UI and Blockly scripts are routed and validated properly.
        const adapter = createAdapter();
        const fake = adapter as unknown as FakeAdapter;
        const handleDeviceMessageStub = sinon.stub(adapter.deviceManager, 'handleMessage').resolves();

        const devMsg: ioBroker.Message = {
            command: 'getDevices',
            from: 'system.adapter.admin.0',
            message: {},
            callback: { id: 12 } as unknown as ioBroker.MessageCallbackInfo,
            _id: 12,
        };
        adapter.onMessage(devMsg);
        expect(handleDeviceMessageStub.calledOnceWithExactly(devMsg)).to.be.true;

        // Invalid sendNotification payload should return an error without calling Supabase
        const invalidCb = { id: 13 } as unknown as ioBroker.MessageCallbackInfo;
        adapter.onMessage({
            command: 'sendNotification',
            from: 'system.adapter.javascript.0',
            message: { deviceId: 123, notification: null },
            callback: invalidCb,
            _id: 13,
        });
        expect(sendNotificationViaSupabaseStub.called).to.be.false;
        expect(
            fake.sendTo.calledWith(
                'system.adapter.javascript.0',
                'sendNotification',
                sinon.match({ error: sinon.match.string }),
                invalidCb,
            ),
        ).to.be.true;

        // Valid sendNotification payload should call sendNotificationViaSupabase and reply with { success: true }
        const validCb = { id: 14 } as unknown as ioBroker.MessageCallbackInfo;
        adapter.onMessage({
            command: 'sendNotification',
            from: 'system.adapter.javascript.0',
            message: { deviceId: 'phone-1', notification: 'Washer finished' },
            callback: validCb,
            _id: 14,
        });
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(sendNotificationViaSupabaseStub.calledOnceWithExactly(adapter, 'phone-1', 'Washer finished')).to.be.true;
        expect(fake.sendTo.calledWith('system.adapter.javascript.0', 'sendNotification', { success: true }, validCb)).to
            .be.true;
    });
});
