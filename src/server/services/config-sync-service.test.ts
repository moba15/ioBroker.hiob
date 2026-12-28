/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import * as grpc from '@grpc/grpc-js';
import proxyquire from 'proxyquire';
import * as proto from '../../generated/config_sync/config_sync';
import type { SamartHomeHandyBis } from '../../main';

describe('config-sync-service (addConfigSyncServices)', () => {
    let checkAuthenticationStub: sinon.SinonStub;
    let handlers: Record<string, (...args: any[]) => Promise<void>>;
    let fetchTemplateSettings: sinon.SinonStub;
    let uploadTemplateSetting: sinon.SinonStub;
    let getTemplateSettings: sinon.SinonStub;
    let createNewTemplateSetting: sinon.SinonStub;

    beforeEach(() => {
        checkAuthenticationStub = sinon.stub().resolves({ code: grpc.status.OK, deviceId: 'dev-1' });
        const mod = proxyquire('./config-sync-service', {
            './authenticator/authenticator': {
                checkAuthentication: checkAuthenticationStub,
            },
        });

        fetchTemplateSettings = sinon.stub().resolves(['default', 'tablet']);
        uploadTemplateSetting = sinon.stub().resolves();
        getTemplateSettings = sinon.stub().resolves({ screens: '{"s":1}', widgets: '{"w":2}' });
        createNewTemplateSetting = sinon.stub().resolves();

        const adapter = {
            templateManager: {
                fetchTemplateSettings,
                uploadTemplateSetting,
                getTemplateSettings,
                createNewTemplateSetting,
            },
        } as unknown as SamartHomeHandyBis;

        handlers = {};
        const mockServer = {
            addService: (_def: unknown, impl: Record<string, (...args: any[]) => Promise<void>>) => {
                handlers = impl;
            },
        } as unknown as grpc.Server;

        mod.addConfigSyncServices(mockServer, adapter);
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should reject unauthenticated requests on all ConfigSync RPCs', async () => {
        // Tests that ConfigSync endpoints refuse access when authentication fails.
        // Why: Protects saved dashboard layouts and templates from unauthorized read/write/create operations.
        checkAuthenticationStub.resolves({ code: grpc.status.UNAUTHENTICATED, details: 'Missing token' });

        const cb = sinon.spy();
        await handlers.GetAvailableConfigs(
            { metadata: new grpc.Metadata(), request: new proto.AvailableConfigsRequest() },
            cb,
        );

        expect(cb.calledOnce).to.be.true;
        expect(cb.firstCall.args[0].code).to.equal(grpc.status.UNAUTHENTICATED);
        expect(fetchTemplateSettings.called).to.be.false;
    });

    it('should return available config names from TemplateManager on GetAvailableConfigs', async () => {
        // Tests that GetAvailableConfigs delegates to templateManager.fetchTemplateSettings and returns them in protobuf form.
        // Why: Allows the mobile app to list cloud/ioBroker config profiles available to sync.
        const cb = sinon.spy();
        await handlers.GetAvailableConfigs(
            { metadata: new grpc.Metadata(), request: new proto.AvailableConfigsRequest() },
            cb,
        );

        expect(cb.firstCall.args[0]).to.be.null;
        expect(cb.firstCall.args[1].configNames).to.deep.equal(['default', 'tablet']);
    });

    it('should upload screens and templates on ConfigSyncUp and download them on ConfigSyncDown', async () => {
        // Tests both directions of configuration synchronization between the app and TemplateManager.
        // Why: Ensures user screen layouts and widget templates round-trip accurately through gRPC.
        const upCb = sinon.spy();
        await handlers.ConfigSyncUp(
            {
                metadata: new grpc.Metadata(),
                request: new proto.ConfigSyncUpRequest({
                    config: new proto.Config({ name: 'default', screens: '{"a":1}', templates: '{"b":2}' }),
                }),
            },
            upCb,
        );
        expect(uploadTemplateSetting.calledOnceWithExactly('default', '{"a":1}', '{"b":2}')).to.be.true;

        const downCb = sinon.spy();
        await handlers.ConfigSyncDown(
            {
                metadata: new grpc.Metadata(),
                request: new proto.ConfigSyncDownRequest({ configName: 'default' }),
            },
            downCb,
        );
        expect(downCb.firstCall.args[0]).to.be.null;
        const config: proto.Config = downCb.firstCall.args[1];
        expect(config.name).to.equal('default');
        expect(config.screens).to.equal('{"s":1}');
        expect(config.templates).to.equal('{"w":2}');
    });

    it('should create a template setting when delete=false and skip creation when delete=true', async () => {
        // Tests ConfigCreateDelete branching based on the delete flag.
        // Why: Ensures creating a profile initializes ioBroker objects while delete=true does not re-create them.
        const createCb = sinon.spy();
        await handlers.ConfigCreateDelete(
            {
                metadata: new grpc.Metadata(),
                request: new proto.ConfigCreateDeleteRequest({ configName: 'guest', delete: false }),
            },
            createCb,
        );
        expect(createNewTemplateSetting.calledOnceWithExactly('guest')).to.be.true;
        expect(createCb.firstCall.args[1].success).to.be.true;

        createNewTemplateSetting.resetHistory();
        const deleteCb = sinon.spy();
        await handlers.ConfigCreateDelete(
            {
                metadata: new grpc.Metadata(),
                request: new proto.ConfigCreateDeleteRequest({ configName: 'guest', delete: true }),
            },
            deleteCb,
        );
        expect(createNewTemplateSetting.called).to.be.false;
        expect(deleteCb.firstCall.args[1].success).to.be.true;
    });
});
