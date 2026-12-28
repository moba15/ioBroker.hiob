/// <reference types="mocha" />

import { expect } from 'chai';
import * as sinon from 'sinon';
import { StateSearchEngine } from './search-engine';
import type { SamartHomeHandyBis } from '../main';

describe('StateSearchEngine', () => {
    afterEach(() => {
        sinon.restore();
    });

    it('should deduplicate first-level adapter instances, skip invalid IDs, and ignore missing objects', async () => {
        // Tests loadFirstLevel() and getFirstLevel() against mixed object IDs, duplicates, and null lookups.
        // Why: The app's state browser uses getFirstLevel() as the root tree of available ioBroker adapter instances.
        const getForeignObjectsAsync = sinon.stub().withArgs('*').resolves({
            'zigbee.0.lamp1.state': {},
            'zigbee.0.lamp2.brightness': {},
            'shelly.0.switch1.relay': {},
            'orphan.0.missing': {},
            singleSegment: {},
        });

        const zigbeeObj = { _id: 'zigbee.0', type: 'meta', common: { name: 'Zigbee' }, native: {} };
        const shellyObj = { _id: 'shelly.0', type: 'meta', common: { name: 'Shelly' }, native: {} };

        const getForeignObjectAsync = sinon.stub();
        getForeignObjectAsync.withArgs('zigbee.0').resolves(zigbeeObj);
        getForeignObjectAsync.withArgs('shelly.0').resolves(shellyObj);
        getForeignObjectAsync.withArgs('orphan.0').resolves(null);

        const adapter = {
            getForeignObjectsAsync,
            getForeignObjectAsync,
        } as unknown as SamartHomeHandyBis;

        const engine = new StateSearchEngine(adapter);
        await engine.loadFirstLevel();

        const firstLevel = engine.getFirstLevel();
        expect(firstLevel.size).to.equal(2);
        expect(firstLevel.get('zigbee.0')).to.equal(zigbeeObj);
        expect(firstLevel.get('shelly.0')).to.equal(shellyObj);
        expect(firstLevel.has('orphan.0')).to.be.false;
        expect(firstLevel.has('singleSegment')).to.be.false;
        // zigbee.0 appeared twice in getForeignObjectsAsync but should only be fetched once
        expect(getForeignObjectAsync.withArgs('zigbee.0').calledOnce).to.be.true;
    });
});
