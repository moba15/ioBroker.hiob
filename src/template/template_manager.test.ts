/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import { TemplateManager } from './template_manager';
import type { SamartHomeHandyBis } from '../main';

function createTemplateAdapterMock(): {
    adapter: SamartHomeHandyBis;
    setStateAsync: sinon.SinonStub;
    getStateAsync: sinon.SinonStub;
    getAdapterObjectsAsync: sinon.SinonStub;
    setObjectNotExistsAsync: sinon.SinonStub;
} {
    const setStateAsync = sinon.stub().resolves();
    const getStateAsync = sinon.stub().resolves(null);
    const getAdapterObjectsAsync = sinon.stub().resolves({});
    const setObjectNotExistsAsync = sinon.stub().resolves();

    const adapter = {
        setStateAsync,
        getStateAsync,
        getAdapterObjectsAsync,
        setObjectNotExistsAsync,
        log: {
            info: sinon.stub(),
            warn: sinon.stub(),
            debug: sinon.stub(),
            error: sinon.stub(),
        },
    } as unknown as SamartHomeHandyBis;

    return { adapter, setStateAsync, getStateAsync, getAdapterObjectsAsync, setObjectNotExistsAsync };
}

describe('TemplateManager', () => {
    afterEach(() => {
        sinon.restore();
    });

    it('should create channel, folder, widgets, and screens objects for a new template setting', async () => {
        // Tests that createNewTemplateSetting creates the full ioBroker object hierarchy for a config profile.
        // Why: Config sync writes screen and widget JSON into these states and expects them to exist with valid metadata.
        const mock = createTemplateAdapterMock();
        const manager = new TemplateManager(mock.adapter);

        await manager.createNewTemplateSetting('livingroom');

        expect(mock.setObjectNotExistsAsync.callCount).to.equal(4);
        expect(mock.setObjectNotExistsAsync.getCall(0).args[0]).to.equal('settings');
        expect(mock.setObjectNotExistsAsync.getCall(1).args[0]).to.equal('settings.livingroom');
        expect(mock.setObjectNotExistsAsync.getCall(2).args[0]).to.equal('settings.livingroom.widgets');
        expect(mock.setObjectNotExistsAsync.getCall(3).args[0]).to.equal('settings.livingroom.screens');
        expect(mock.setObjectNotExistsAsync.getCall(2).args[1].common.role).to.equal('json');
        expect(mock.setObjectNotExistsAsync.getCall(3).args[1].common.def).to.equal('{}');
    });

    it('should upload screens and widgets with ack=true', async () => {
        // Tests that uploadTemplateSetting saves both screens and widgets JSON under the setting namespace.
        // Why: Ensures uploaded app configurations are persisted as acknowledged ioBroker states.
        const mock = createTemplateAdapterMock();
        const manager = new TemplateManager(mock.adapter);

        await manager.uploadTemplateSetting('default', '{"screens":[]}', '{"widgets":[]}');

        expect(mock.setStateAsync.calledTwice).to.be.true;
        expect(mock.setStateAsync.calledWithExactly('settings.default.screens', '{"screens":[]}', true)).to.be.true;
        expect(mock.setStateAsync.calledWithExactly('settings.default.widgets', '{"widgets":[]}', true)).to.be.true;
    });

    it('should return screens and widgets when both template states exist', async () => {
        // Tests retrieving a complete template setting from ioBroker states.
        // Why: Clients downloading a config via ConfigSyncDown require both screens and widgets payloads.
        const mock = createTemplateAdapterMock();
        mock.getStateAsync.withArgs('settings.home.screens').resolves({ val: '{"s":1}' });
        mock.getStateAsync.withArgs('settings.home.widgets').resolves({ val: '{"w":2}' });

        const manager = new TemplateManager(mock.adapter);
        const result = await manager.getTemplateSettings('home');

        expect(result).to.deep.equal({ screens: '{"s":1}', widgets: '{"w":2}' });
    });

    it('should return an empty object when either screens or widgets state is missing', async () => {
        // Tests graceful handling of incomplete or non-existent template settings.
        // Why: Prevents null-dereference errors when a requested profile has not been initialized yet.
        const mock = createTemplateAdapterMock();
        mock.getStateAsync.withArgs('settings.missing.screens').resolves(null);

        const manager = new TemplateManager(mock.adapter);
        expect(await manager.getTemplateSettings('missing')).to.deep.equal({});

        mock.getStateAsync.withArgs('settings.partial.screens').resolves({ val: '{"s":1}' });
        mock.getStateAsync.withArgs('settings.partial.widgets').resolves(null);
        expect(await manager.getTemplateSettings('partial')).to.deep.equal({});
    });

    it('should list only top-level setting profile names from adapter objects', async () => {
        // Tests that fetchTemplateSettings extracts only direct children under "<namespace>.settings.<name>".
        // Why: Avoids leaking nested state names (screens/widgets) or unrelated objects (devices/info) into the UI list.
        const mock = createTemplateAdapterMock();
        mock.getAdapterObjectsAsync.resolves({
            'hiob.0.settings': { type: 'channel' },
            'hiob.0.settings.default': { type: 'folder' },
            'hiob.0.settings.default.screens': { type: 'state' },
            'hiob.0.settings.default.widgets': { type: 'state' },
            'hiob.0.settings.tablet': { type: 'folder' },
            'hiob.0.devices.phone1': { type: 'channel' },
            'hiob.0.info.connection': { type: 'state' },
        });

        const manager = new TemplateManager(mock.adapter);
        const names = await manager.fetchTemplateSettings();

        expect(names).to.deep.equal(['default', 'tablet']);
    });
});
