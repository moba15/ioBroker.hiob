/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import type * as grpc from '@grpc/grpc-js';
import * as proto from '../../generated/login/login';
import { addLoginServices } from './login-service';
import type { SamartHomeHandyBis } from '../../main';

describe('login-service (addLoginServices)', () => {
    let handlers: Record<string, (...args: any[]) => any>;
    let onLoginRequestProto: sinon.SinonStub;
    let requestApproval: sinon.SinonStub;
    let checkCompatibility: sinon.SinonStub;

    beforeEach(() => {
        onLoginRequestProto = sinon.stub().resolves(
            proto.LoginResponse.fromObject({
                status: proto.LoginResponse.Status.succesfull,
            }),
        );
        requestApproval = sinon.stub().resolves(
            proto.ApprovalResponse.fromObject({
                key: 'generated-key-123',
            }),
        );
        checkCompatibility = sinon.stub().returns(true);

        const adapter = {
            loginManager: {
                onLoginRequestProto,
                requestApproval,
            },
            checkCompatibility,
        } as unknown as SamartHomeHandyBis;

        handlers = {};
        const mockServer = {
            addService: (_def: unknown, impl: Record<string, (...args: any[]) => any>) => {
                handlers = impl;
            },
        } as unknown as grpc.Server;

        addLoginServices(mockServer, adapter);
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should delegate Login and RequestApproval RPCs to LoginManager', async () => {
        // Tests that gRPC Login and RequestApproval calls forward protobuf requests to loginManager and return its responses.
        // Why: Login and device onboarding are the entry points for every mobile client connection.
        const loginReq = proto.LoginRequest.fromObject({ deviceId: 'phone-1', deviceName: 'My Phone', key: 'secret' });
        const loginCb = sinon.spy();
        await handlers.Login({ request: loginReq }, loginCb);

        expect(onLoginRequestProto.calledOnceWithExactly(loginReq)).to.be.true;
        expect(loginCb.firstCall.args[0]).to.be.null;
        expect(loginCb.firstCall.args[1].status).to.equal(proto.LoginResponse.Status.succesfull);

        const approvalReq = proto.ApprovalRequest.fromObject({ deviceId: 'phone-1', deviceName: 'My Phone' });
        const approvalCb = sinon.spy();
        await handlers.RequestApproval({ request: approvalReq }, approvalCb);

        expect(requestApproval.calledOnceWithExactly(approvalReq)).to.be.true;
        expect(approvalCb.firstCall.args[0]).to.be.null;
        expect(approvalCb.firstCall.args[1].key).to.equal('generated-key-123');
    });

    it('should return compatibility check results on CompatibilityRequest', () => {
        // Tests that CompatibilityRequest delegates version checking to adapter.checkCompatibility.
        // Why: Allows the app to verify at connection time whether its version is supported by the adapter.
        checkCompatibility.withArgs('0.0.700').returns(false);
        checkCompatibility.withArgs('0.1.0').returns(true);

        const oldCb = sinon.spy();
        handlers.CompatibilityRequest({ request: new proto.CompatibilityRequest({ versionumber: '0.0.700' }) }, oldCb);
        expect(oldCb.firstCall.args[0]).to.be.null;
        expect(oldCb.firstCall.args[1].compatible).to.be.false;

        const newCb = sinon.spy();
        handlers.CompatibilityRequest({ request: new proto.CompatibilityRequest({ versionumber: '0.1.0' }) }, newCb);
        expect(newCb.firstCall.args[0]).to.be.null;
        expect(newCb.firstCall.args[1].compatible).to.be.true;
    });
});
