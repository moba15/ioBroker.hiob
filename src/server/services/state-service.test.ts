/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import * as grpc from '@grpc/grpc-js';
import proxyquire from 'proxyquire';
import * as proto from '../../generated/state/state';
import type { SamartHomeHandyBis } from '../../main';

describe('state-service (addStateServices)', () => {
    let checkAuthenticationStub: sinon.SinonStub;
    let handlers: Record<string, (...args: any[]) => any>;
    let setForeignState: sinon.SinonStub;
    let getForeignObjectsAsync: sinon.SinonStub;
    let subscribeToDataPointsProto: sinon.SinonStub;
    let addWriter: sinon.SinonStub;
    let getFirstLevel: sinon.SinonStub;
    let adapter: SamartHomeHandyBis;

    beforeEach(() => {
        checkAuthenticationStub = sinon.stub().resolves({ code: grpc.status.OK, deviceId: 'dev-1' });
        const mod = proxyquire('./state-service', {
            './authenticator/authenticator': {
                checkAuthentication: checkAuthenticationStub,
            },
        });

        setForeignState = sinon.stub();
        getForeignObjectsAsync = sinon.stub().resolves({});
        subscribeToDataPointsProto = sinon.stub().resolves([]);
        addWriter = sinon.stub();
        getFirstLevel = sinon.stub().returns(new Map());

        adapter = {
            setForeignState,
            getForeignObjectsAsync,
            subscribeToDataPointsProto,
            listener: { addWriter },
            stateSearchEngine: { getFirstLevel },
            log: {
                info: sinon.stub(),
                warn: sinon.stub(),
                debug: sinon.stub(),
                error: sinon.stub(),
            },
        } as unknown as SamartHomeHandyBis;

        handlers = {};
        const mockServer = {
            addService: (_def: unknown, impl: Record<string, (...args: any[]) => any>) => {
                handlers = impl;
            },
        } as unknown as grpc.Server;

        mod.addStateServices(mockServer, adapter);
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should reject unauthenticated UpdateValue calls by emitting an error without modifying states', async () => {
        // Tests that UpdateValue checks authentication before calling adapter.setForeignState.
        // Why: Prevents unauthorized clients from controlling smart-home devices via gRPC.
        checkAuthenticationStub.resolves({
            code: grpc.status.PERMISSION_DENIED,
            details: 'Device is not approved',
        });

        const emit = sinon.spy();
        const callback = sinon.spy();

        await handlers.UpdateValue(
            {
                metadata: new grpc.Metadata(),
                request: new proto.StateValueUpdateRequest({ stateId: 'zigbee.0.lamp.state', boolValue: true }),
                emit,
            },
            callback,
        );

        expect(emit.calledOnceWith('error', sinon.match({ code: grpc.status.PERMISSION_DENIED }))).to.be.true;
        expect(setForeignState.called).to.be.false;
        expect(callback.called).to.be.false;
    });

    it('should extract and apply string, boolean, double, and other value variants in UpdateValue', async () => {
        // Tests that UpdateValue correctly unwraps each protobuf oneof variant and calls setForeignState(..., false).
        // Why: Smart-home widgets write strings, booleans, numbers, and fallback values; ack must be false so target adapters act on them.
        const cases: { req: proto.StateValueUpdateRequest; expected: unknown }[] = [
            {
                req: new proto.StateValueUpdateRequest({ stateId: 'dev.0.text', stringValue: 'hello' }),
                expected: 'hello',
            },
            {
                req: new proto.StateValueUpdateRequest({ stateId: 'dev.0.switch', boolValue: true }),
                expected: true,
            },
            {
                req: new proto.StateValueUpdateRequest({ stateId: 'dev.0.dimmer', doubleValue: 75.5 }),
                expected: 75.5,
            },
            {
                req: new proto.StateValueUpdateRequest({ stateId: 'dev.0.raw', other: '{"a":1}' }),
                expected: '{"a":1}',
            },
        ];

        for (const testCase of cases) {
            const cb = sinon.spy();
            await handlers.UpdateValue({ metadata: new grpc.Metadata(), request: testCase.req, emit: sinon.spy() }, cb);
            expect(setForeignState.calledWithExactly(testCase.req.stateId, testCase.expected, false)).to.be.true;
            expect(cb.calledOnce).to.be.true;
            expect(cb.firstCall.args[0]).to.be.null;
            expect(cb.firstCall.args[1].suc).to.be.true;
        }
    });

    it('should authenticate, subscribe to requested datapoints, and register writer on Subscibe', async () => {
        // Tests that the Subscibe gRPC stream verifies auth, subscribes via adapter.subscribeToDataPointsProto,
        // and registers the device's stream writer with adapter.listener.
        // Why: Ensures connected apps receive initial state values and live subsequent updates.
        const metadata = new grpc.Metadata();
        metadata.set('deviceId', 'tablet-42');
        const call = {
            metadata,
            request: new proto.StateSubscribtion({ stateIds: ['zigbee.0.a', 'zigbee.0.b'] }),
            emit: sinon.spy(),
            write: sinon.spy(),
        };

        await handlers.Subscibe(call);

        expect(subscribeToDataPointsProto.calledOnceWithExactly(['zigbee.0.a', 'zigbee.0.b'], call)).to.be.true;
        expect(addWriter.calledOnceWithExactly('tablet-42', call)).to.be.true;
    });

    it('should stream first-level adapter IDs on searchStateStream', () => {
        // Tests that searchStateStream writes all first-level adapter keys returned by stateSearchEngine.
        // Why: Populates the root level of the datapoint picker in the mobile app.
        getFirstLevel.returns(
            new Map([
                ['zigbee.0', { _id: 'zigbee.0' }],
                ['shelly.0', { _id: 'shelly.0' }],
            ]),
        );
        const call = { write: sinon.spy() };

        handlers.searchStateStream(call);

        expect(call.write.calledOnce).to.be.true;
        const response: proto.SearchStateResponse = call.write.firstCall.args[0];
        expect(response.states.map(s => s.stateId)).to.deep.equal(['zigbee.0', 'shelly.0']);
    });

    it('should stream filtered objects in batches of 100 and sanitize common metadata in GetAllObjects', async () => {
        // Tests GetAllObjects with filterPatterns, verifying alive-state inclusion, safe number/bool conversion,
        // 100-item batching, and clean stream termination via call.end().
        // Why: Syncing large ioBroker object trees to mobile clients relies on safe type coercion and chunked streaming.
        const manyObjects: Record<string, unknown> = {};
        for (let i = 0; i < 105; i++) {
            manyObjects[`zigbee.0.state${i}`] = {
                common: {
                    name: `State ${i}`,
                    unit: '%',
                    desc: 'Dimmer level',
                    min: '0',
                    max: 99.6,
                    step: 'not-a-number',
                    type: 'number',
                    read: 'true',
                    write: 0,
                    role: 'level.dimmer',
                },
            };
        }

        getForeignObjectsAsync.withArgs('system.adapter.*.alive').resolves({
            'system.adapter.zigbee.0.alive': {
                common: { name: 'alive', type: 'boolean', read: true, write: false, role: 'indicator.connected' },
            },
        });
        getForeignObjectsAsync.withArgs('zigbee.0.*').resolves(manyObjects);

        const writtenBatches: proto.AllObjectsResults[] = [];
        const call = {
            request: new proto.AllObjectRequest({ filterPatterns: ['zigbee.0'] }),
            write: (batch: proto.AllObjectsResults) => writtenBatches.push(batch),
            end: sinon.spy(),
        };

        await handlers.GetAllObjects(call);

        expect(call.end.calledOnce).to.be.true;
        // 1 alive object + 105 zigbee objects = 106 -> 2 batches (100 + 6)
        expect(writtenBatches).to.have.lengthOf(2);
        expect(writtenBatches[0].states).to.have.lengthOf(100);
        expect(writtenBatches[1].states).to.have.lengthOf(6);

        const sample = writtenBatches[0].states[1];
        expect(sample.stateId).to.equal('zigbee.0.state0');
        expect(sample.common.min).to.equal(0);
        expect(sample.common.max).to.equal(100);
        expect(sample.common.read).to.be.true;
        expect(sample.common.write).to.be.false;
    });
});
