/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import { DeviceManager } from './device-manager';
import type { SamartHomeHandyBis } from './main';

function createDeviceManagerAdapterMock(): {
    adapter: SamartHomeHandyBis;
    getChannelsOfAsync: sinon.SinonStub;
    getStateAsync: sinon.SinonStub;
    setStateAsync: sinon.SinonStub;
    sendTo: sinon.SinonStub;
    emit: sinon.SinonStub;
    log: { info: sinon.SinonStub; warn: sinon.SinonStub; debug: sinon.SinonStub; error: sinon.SinonStub };
} {
    const getChannelsOfAsync = sinon.stub().resolves([]);
    const getStateAsync = sinon.stub().resolves(null);
    const setStateAsync = sinon.stub().resolves();
    const sendTo = sinon.stub();
    const emit = sinon.stub();
    const log = {
        info: sinon.stub(),
        warn: sinon.stub(),
        debug: sinon.stub(),
        error: sinon.stub(),
    };

    const adapter = {
        namespace: 'hiob.0',
        getChannelsOfAsync,
        getStateAsync,
        setStateAsync,
        sendTo,
        emit,
        log,
    } as unknown as SamartHomeHandyBis;

    return { adapter, getChannelsOfAsync, getStateAsync, setStateAsync, sendTo, emit, log };
}

describe('DeviceManager', () => {
    afterEach(() => {
        sinon.restore();
    });

    it('should list only direct child devices with resolved names and approval states', async () => {
        // Tests getDevices message handling for string names, translated name objects, fallback IDs,
        // approval lookup, and filtering out nested non-direct channels.
        // Why: The Admin UI relies on getDevices to display an accurate, clean list of mobile devices.
        const mock = createDeviceManagerAdapterMock();
        mock.getChannelsOfAsync.withArgs('devices').resolves([
            {
                _id: 'hiob.0.devices.phone1',
                common: { name: 'Living Room Tablet' },
            },
            {
                _id: 'hiob.0.devices.phone2',
                common: { name: { en: 'Kitchen Phone', de: 'Kuechenhandy' } },
            },
            {
                _id: 'hiob.0.devices.phone3',
                common: {},
            },
            {
                _id: 'hiob.0.devices.phone1.subchannel',
                common: { name: 'Ignored Subchannel' },
            },
        ]);

        mock.getStateAsync.withArgs('devices.phone1.approved').resolves({ val: true });
        mock.getStateAsync.withArgs('devices.phone2.approved').resolves({ val: false });
        mock.getStateAsync.withArgs('devices.phone3.approved').resolves(null);

        const manager = new DeviceManager(mock.adapter);
        const callback = { id: 1 } as unknown as ioBroker.MessageCallbackInfo;

        await manager.handleMessage({
            command: 'getDevices',
            from: 'system.adapter.admin.0',
            message: {},
            callback,
            _id: 1,
        });

        expect(mock.sendTo.calledOnce).to.be.true;
        expect(
            mock.sendTo.calledWith(
                'system.adapter.admin.0',
                'getDevices',
                {
                    devices: [
                        { id: 'phone1', name: 'Living Room Tablet', approved: true },
                        { id: 'phone2', name: 'Kitchen Phone', approved: false },
                        { id: 'phone3', name: 'phone3', approved: false },
                    ],
                },
                callback,
            ),
        ).to.be.true;
    });

    it('should return an error payload when fetching devices fails', async () => {
        // Tests that errors thrown by getChannelsOfAsync are caught, logged, and returned via sendTo.
        // Why: Prevents unhandled promise rejections and ensures the Admin UI receives actionable error feedback.
        const mock = createDeviceManagerAdapterMock();
        mock.getChannelsOfAsync.rejects(new Error('DB unavailable'));

        const manager = new DeviceManager(mock.adapter);
        const callback = { id: 2 } as unknown as ioBroker.MessageCallbackInfo;

        await manager.handleMessage({
            command: 'getDevices',
            from: 'system.adapter.admin.0',
            message: {},
            callback,
            _id: 2,
        });

        expect(mock.log.error.calledOnce).to.be.true;
        expect(mock.sendTo.calledWith('system.adapter.admin.0', 'getDevices', { error: 'DB unavailable' }, callback))
            .to.be.true;
    });

    it('should update approval state and emit stateChange immediately on setDeviceApproval', async () => {
        // Tests that setDeviceApproval persists the acknowledged approval state, emits a local stateChange event,
        // and replies with { success: true }.
        // Why: Pending device approval requests listen for stateChange events to complete onboarding immediately.
        const mock = createDeviceManagerAdapterMock();
        const manager = new DeviceManager(mock.adapter);
        const callback = { id: 3 } as unknown as ioBroker.MessageCallbackInfo;

        await manager.handleMessage({
            command: 'setDeviceApproval',
            from: 'system.adapter.admin.0',
            message: { deviceId: 'phone1', approved: true },
            callback,
            _id: 3,
        });

        expect(mock.setStateAsync.calledOnceWithExactly('devices.phone1.approved', true, true)).to.be.true;
        expect(
            mock.emit.calledOnceWith(
                'stateChange',
                'hiob.0.devices.phone1.approved',
                sinon.match({
                    val: true,
                    ack: true,
                    from: 'system.adapter.hiob.0',
                }),
            ),
        ).to.be.true;
        expect(mock.sendTo.calledWith('system.adapter.admin.0', 'setDeviceApproval', { success: true }, callback)).to
            .be.true;
    });

    it('should report an error when setDeviceApproval fails to write state', async () => {
        // Tests error handling when setStateAsync rejects during device approval updates.
        // Why: Ensures storage failures are logged and surfaced to the Admin UI rather than silently failing.
        const mock = createDeviceManagerAdapterMock();
        mock.setStateAsync.rejects(new Error('Write failed'));

        const manager = new DeviceManager(mock.adapter);
        const callback = { id: 4 } as unknown as ioBroker.MessageCallbackInfo;

        await manager.handleMessage({
            command: 'setDeviceApproval',
            from: 'system.adapter.admin.0',
            message: { deviceId: 'phone1', approved: false },
            callback,
            _id: 4,
        });

        expect(mock.log.error.calledOnce).to.be.true;
        expect(
            mock.sendTo.calledWith('system.adapter.admin.0', 'setDeviceApproval', { error: 'Write failed' }, callback),
        ).to.be.true;
    });

    it('should reject invalid setDeviceApproval parameters and unknown commands', async () => {
        // Tests parameter validation for malformed setDeviceApproval payloads and unsupported commands.
        // Why: Prevents creating corrupt device states like "devices.undefined.approved" from invalid messages.
        const mock = createDeviceManagerAdapterMock();
        const manager = new DeviceManager(mock.adapter);
        const callback = { id: 5 } as unknown as ioBroker.MessageCallbackInfo;

        await manager.handleMessage({
            command: 'setDeviceApproval',
            from: 'system.adapter.admin.0',
            message: { deviceId: 'phone1' },
            callback,
            _id: 5,
        });

        expect(mock.setStateAsync.called).to.be.false;
        expect(
            mock.sendTo.calledWith(
                'system.adapter.admin.0',
                'setDeviceApproval',
                { error: 'Invalid parameters' },
                callback,
            ),
        ).to.be.true;

        mock.sendTo.resetHistory();

        await manager.handleMessage({
            command: 'unknownCommand',
            from: 'system.adapter.admin.0',
            message: {},
            callback,
            _id: 6,
        });

        expect(
            mock.sendTo.calledWith(
                'system.adapter.admin.0',
                'unknownCommand',
                { error: 'Invalid parameters' },
                callback,
            ),
        ).to.be.true;
    });
});
