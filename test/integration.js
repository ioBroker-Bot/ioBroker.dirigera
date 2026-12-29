const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const { startMockHub } = require('./mock-hub');

const DUMP = path.join(os.tmpdir(), 'dirigera.0.json');
const DUMP_PARTS = path.join(os.tmpdir(), 'dirigera.0.parts.json');
const TOKEN = 'test-token';
const LIGHT = '0b1e8c3a-1111-4c1d-9e2f-000000000001_1';
const BLINDS = '0b1e8c3a-1111-4c1d-9e2f-000000000003_1';
const ENV = '0b1e8c3a-1111-4c1d-9e2f-000000000005_1';
const CONTROLLER = '0b1e8c3a-1111-4c1d-9e2f-00000000000c_1';
const WATER = '0b1e8c3a-1111-4c1d-9e2f-000000000008_1';

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8'));

// Hub ID without the number of the part: the object ID up to 0.5.0.
const productId = id => id.replace(/_\d+$/, '');
// Object ID of a new device from the fixture: device type and hub ID.
const oid = id => `${FIXTURE.devices.find(d => d.id === id).deviceType}_${productId(id)}`;

// The adapter process loads mock-hub-tls.js, which accepts the mock hub's self-signed certificate.
const ADAPTER_ENV = {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(path.join(__dirname, 'mock-hub-tls.js'))}`.trim(),
};

function call(fn, ...args) {
    return new Promise((resolve, reject) => fn(...args, (err, result) => (err ? reject(err) : resolve(result))));
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(read, predicate, timeoutMs) {
    const end = Date.now() + timeoutMs;
    let last;
    while (Date.now() < end) {
        last = await read();
        if (predicate(last)) {
            return last;
        }
        await sleep(300);
    }
    throw new Error(`condition not met, last value ${JSON.stringify(last)}`);
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('works against a mock hub', getHarness => {
            let hub;
            let home;
            before(async () => {
                home = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8'));
                hub = await startMockHub(home, TOKEN);
            });
            after(async () => {
                await hub.close();
            });

            it('connects, creates objects, sends commands and receives events', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('dirigera', {
                    native: { host: '127.0.0.1', token: TOKEN },
                });
                await harness.startAdapterAndWait(false, ADAPTER_ENV);

                const getState = async id => call(harness.states.getState.bind(harness.states), id);
                const getObject = async id => call(harness.objects.getObject.bind(harness.objects), id);
                const setState = (id, state) => call(harness.states.setState.bind(harness.states), id, state);

                await waitFor(() => getState('dirigera.0.info.connection'), s => s && s.val === true, 20_000);

                const level = await getObject(`dirigera.0.devices.${oid(LIGHT)}.lightLevel`);
                expect(level.common).to.deep.include({ role: 'level.dimmer', write: true, min: 1, max: 100 });
                expect((await getObject(`dirigera.0.devices.${oid(LIGHT)}`)).common.name).to.equal('Kitchen lamp');
                expect((await getState(`dirigera.0.devices.${oid(ENV)}.currentCO2`)).val).to.equal(612);
                expect(await getObject(`dirigera.0.devices.${oid(ENV)}.setupCode`)).to.equal(null);
                expect(await getObject(`dirigera.0.devices.${oid(CONTROLLER)}.lastPress`)).to.not.equal(null);
                // unreachable is the inverse of the hub's isReachable, for both values the hub sends.
                expect((await getObject(`dirigera.0.devices.${oid(LIGHT)}.unreachable`)).common).to.deep.include({ role: 'indicator.maintenance.unreach', write: false });
                expect((await getState(`dirigera.0.devices.${oid(LIGHT)}.unreachable`)).val).to.equal(false);
                expect((await getState(`dirigera.0.devices.${oid(WATER)}.unreachable`)).val).to.equal(true);
                expect((await getObject(`dirigera.0.devices.${oid(LIGHT)}`)).common.statusStates).to.deep.equal({ offlineId: `dirigera.0.devices.${oid(LIGHT)}.unreachable` });
                expect(await getObject(`dirigera.0.devices.${oid(LIGHT)}.isReachable`)).to.equal(null);
                expect(await getObject('dirigera.0.scenes.scene-0001.trigger')).to.not.equal(null);

                // Command: sent to the hub, acknowledged only by the hub's event.
                await setState(`dirigera.0.devices.${oid(LIGHT)}.lightLevel`, { val: 40, ack: false });
                await waitFor(() => getState(`dirigera.0.devices.${oid(LIGHT)}.lightLevel`), s => s && s.val === 40 && s.ack === true, 10_000);
                const patch = hub.requests.find(r => r.method === 'PATCH' && r.url.includes(LIGHT));
                expect(patch.body).to.deep.equal([{ attributes: { lightLevel: 40 } }]);

                // Blind direction is inverted on the wire.
                await setState(`dirigera.0.devices.${oid(BLINDS)}.blindsTargetLevel`, { val: 100, ack: false });
                await waitFor(() => getState(`dirigera.0.devices.${oid(BLINDS)}.blindsTargetLevel`), s => s && s.val === 100 && s.ack === true, 10_000);
                expect(hub.requests.find(r => r.method === 'PATCH' && r.url.includes(BLINDS)).body).to.deep.equal([{ attributes: { blindsTargetLevel: 0 } }]);

                // The stop button of blinds sends blindsState "stopped".
                await setState(`dirigera.0.devices.${oid(BLINDS)}.stop`, { val: true, ack: false });
                await waitFor(async () => hub.requests.some(r => r.method === 'PATCH' && r.url.includes(BLINDS) && JSON.stringify(r.body).includes('"blindsState":"stopped"')), x => x, 10_000);

                // A command equal to the current value is acknowledged without a request.
                const before = hub.requests.length;
                await setState(`dirigera.0.devices.${oid(LIGHT)}.isOn`, { val: true, ack: false });
                await waitFor(() => getState(`dirigera.0.devices.${oid(LIGHT)}.isOn`), s => s && s.ack === true, 5_000);
                expect(hub.requests.length).to.equal(before);

                // Remote press.
                hub.emit({ type: 'remotePressEvent', data: { id: CONTROLLER, clickPattern: 'doublePress' } });
                await waitFor(() => getState(`dirigera.0.devices.${oid(CONTROLLER)}.lastPress`), s => s && s.val === 'doublePress' && s.ack, 5_000);

                // Scene trigger.
                await setState('dirigera.0.scenes.scene-0001.trigger', { val: true, ack: false });
                await waitFor(async () => hub.requests.some(r => r.method === 'POST' && r.url === '/v1/scenes/scene-0001/trigger'), x => x, 5_000);

                // A new device arrives: the adapter re-reads /home and creates it.
                home.devices.push({ ...home.devices[0], id: 'new-device_1', attributes: { ...home.devices[0].attributes, customName: 'New lamp', serialNumber: 'NEW001' } });
                hub.emit({ type: 'deviceAdded', data: { id: 'new-device_1' } });
                await waitFor(() => getObject('dirigera.0.devices.light_new-device'), o => o && o.common.name === 'New lamp', 10_000);

                // A device leaves the hub: its objects stay, unreachable turns true.
                // The device object exists before its states are written: wait for the value.
                await waitFor(() => getState('dirigera.0.devices.light_new-device.unreachable'), s => s && s.val === false && s.ack === true, 10_000);
                home.devices = home.devices.filter(d => d.id !== 'new-device_1');
                hub.emit({ type: 'deviceRemoved', data: { id: 'new-device_1' } });
                await waitFor(() => getState('dirigera.0.devices.light_new-device.unreachable'), s => s && s.val === true && s.ack === true, 10_000);
                expect(await getObject('dirigera.0.devices.light_new-device')).to.not.equal(null);

                const list = await call(harness.objects.getObjectList.bind(harness.objects), { startkey: 'dirigera.0.', endkey: 'dirigera.0.香' });
                const dump = {};
                for (const row of list.rows) {
                    dump[row.id] = row.value;
                }
                fs.writeFileSync(DUMP, JSON.stringify(dump, null, 2));
            });
        });

        suite('deleting removed devices', getHarness => {
            let hub;
            let home;
            before(async () => {
                home = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8'));
                // IDs that start like the removed one: a delete by prefix would take them along.
                for (const id of ['gone_1', 'gone0_1', 'gone-b_1', 'silent_1', 'locked-a_1', 'locked-b_1']) {
                    home.devices.push({ ...home.devices[0], id });
                }
                hub = await startMockHub(home, TOKEN);
            });
            after(async () => {
                await hub.close();
            });

            it('deletes a device only when the hub reported it and no longer lists it', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('dirigera', {
                    native: { host: '127.0.0.1', token: TOKEN, removeDeletedDevices: true },
                });
                // Left the hub before this start, so the adapter knows it only from its object.
                await call(harness.objects.setObject.bind(harness.objects), 'dirigera.0.devices.light_left', {
                    type: 'device', common: { name: 'Left' }, native: { id: 'left', deviceType: 'light' },
                });
                await harness.startAdapterAndWait(false, ADAPTER_ENV);
                const read = id => call(harness.states.getState.bind(harness.states), `dirigera.0.${id}`);
                const object = id => call(harness.objects.getObject.bind(harness.objects), `dirigera.0.${id}`);
                const remove = id => {
                    home.devices = home.devices.filter(d => d.id !== id);
                };
                const unreachable = id => waitFor(() => read(`devices.${id}.unreachable`), s => s && s.val === true && s.ack === true, 10_000);
                await waitFor(() => read('info.connection'), s => s && s.val === true, 20_000);

                // An empty list proves nothing, even with an event.
                const devices = home.devices;
                home.devices = [];
                hub.emit({ type: 'deviceRemoved', data: { id: LIGHT } });
                await unreachable(oid(LIGHT));
                expect(await object(`devices.${oid(LIGHT)}`)).to.not.equal(null);
                home.devices = devices;
                hub.emit({ type: 'deviceAdded', data: { id: LIGHT } });
                await waitFor(() => read(`devices.${oid(LIGHT)}.unreachable`), s => s && s.val === false, 10_000);

                // One device leaves with an event, one without; an event names a device still listed.
                remove('gone_1');
                remove('silent_1');
                hub.emit({ type: 'deviceRemoved', data: { id: BLINDS } });
                hub.emit({ type: 'deviceRemoved', data: { id: 'gone_1' } });
                await waitFor(() => object('devices.light_gone'), o => !o, 10_000);
                await unreachable('light_silent');
                expect(await object('devices.light_gone.info')).to.equal(null);
                expect(await object('devices.light_gone.lightLevel')).to.equal(null);
                expect(await object('devices.light_gone.unreachable')).to.equal(null);
                for (const id of ['light_silent', 'light_gone0', 'light_gone-b', oid(BLINDS), oid(WATER)]) {
                    expect(await object(`devices.${id}`), id).to.not.equal(null);
                    expect(await object(`devices.${id}.unreachable`), id).to.not.equal(null);
                }

                hub.emit({ type: 'deviceRemoved', data: { id: 'left_1' } });
                await waitFor(() => object('devices.light_left'), o => !o, 10_000);

                // A protected object, the device itself or one below it, keeps the whole device.
                const locked = ['devices.light_locked-a', 'devices.light_locked-b.lightLevel'];
                for (const id of locked) {
                    const obj = await object(id);
                    obj.common.dontDelete = true;
                    await call(harness.objects.setObject.bind(harness.objects), `dirigera.0.${id}`, obj);
                }
                for (const id of ['locked-a', 'locked-b']) {
                    remove(`${id}_1`);
                    hub.emit({ type: 'deviceRemoved', data: { id: `${id}_1` } });
                }
                for (const id of ['light_locked-a', 'light_locked-b']) {
                    await unreachable(id);
                    for (const part of ['', '.info', '.isOn', '.lightLevel', '.unreachable']) {
                        expect(await object(`devices.${id}${part}`), id + part).to.not.equal(null);
                    }
                }

                // Paired again: the objects come back and take commands.
                home.devices.push({ ...home.devices[0], id: 'gone_1' });
                hub.emit({ type: 'deviceAdded', data: { id: 'gone_1' } });
                await waitFor(() => read('devices.light_gone.unreachable'), s => s && s.val === false, 10_000);
                await call(harness.states.setState.bind(harness.states), 'dirigera.0.devices.light_gone.lightLevel', { val: 33, ack: false });
                await waitFor(async () => hub.requests.some(r => r.method === 'PATCH' && r.url.includes('gone_1')), x => x, 10_000);
            });
        });

        suite('devices paired again', getHarness => {
            let hub;
            let home;
            const lamp = (id, serialNumber) => ({
                ...home.devices[0], id, attributes: { ...home.devices[0].attributes, customName: id, serialNumber },
            });
            before(async () => {
                home = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8'));
                home.devices.push(lamp('a-old_1', 'SER-A'), lamp('b-old_1', 'SER-B'), lamp('c-new_1', 'SER-C'), lamp('d-old_1', 'SER-D'));
                hub = await startMockHub(home, TOKEN);
            });
            after(async () => {
                await hub.close();
            });

            it('keep their objects and take commands and events under the new hub ID', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const object = id => call(harness.objects.getObject.bind(harness.objects), `dirigera.0.devices.${id}`);
                const setObject = (id, obj) => call(harness.objects.setObject.bind(harness.objects), `dirigera.0.devices.${id}`, obj);
                const read = id => call(harness.states.getState.bind(harness.states), `dirigera.0.${id}`);
                await harness.changeAdapterConfig('dirigera', {
                    native: { host: '127.0.0.1', token: TOKEN, removeDeletedDevices: true },
                });
                // c was paired again before this start: its object has the earlier ID, native the current one.
                await setObject('c-old', { type: 'device', common: { name: 'c' }, native: { id: 'c-new' } });
                // d has the objects of 0.4.0, without a serial number.
                await setObject('d-old', { type: 'device', common: { name: 'd' }, native: { id: 'd-old', deviceType: 'light' } });
                await harness.startAdapterAndWait(false, ADAPTER_ENV);
                await waitFor(() => read('info.connection'), s => s && s.val === true, 20_000);
                expect(await object('light_c-new')).to.equal(null);
                expect((await read('devices.c-old.unreachable')).val).to.equal(false);
                expect((await object('d-old')).native).to.deep.include({ id: 'd-old', serialNumber: 'SER-D', model: home.devices[0].attributes.model });
                expect((await read('devices.light_a-old.info.serialNumber')).val).to.equal('SER-A');

                // A setting of the user must survive.
                const level = await object('light_a-old.lightLevel');
                level.common.custom = { 'history.0': { enabled: true } };
                await setObject('light_a-old.lightLevel', level);

                // Replaced within one snapshot, removal reported.
                home.devices = home.devices.filter(d => d.id !== 'a-old_1');
                home.devices.push(lamp('a-new_1', 'SER-A'));
                hub.emit({ type: 'deviceRemoved', data: { id: 'a-old_1' } });
                hub.emit({ type: 'deviceAdded', data: { id: 'a-new_1' } });
                await waitFor(() => object('light_a-old'), o => o && o.native.id === 'a-new', 10_000);
                await waitFor(() => read('devices.light_a-old.unreachable'), s => s && s.val === false, 10_000);
                expect(await object('light_a-new')).to.equal(null);
                expect((await object('light_a-old.lightLevel')).common.custom).to.deep.equal({ 'history.0': { enabled: true } });
                await call(harness.states.setState.bind(harness.states), 'dirigera.0.devices.light_a-old.lightLevel', { val: 33, ack: false });
                await waitFor(() => read('devices.light_a-old.lightLevel'), s => s && s.val === 33 && s.ack === true, 10_000);
                expect(hub.requests.filter(r => r.method === 'PATCH').map(r => r.url.split('/').pop())).to.deep.equal(['a-new_1']);

                // Both listed for a moment: no second device is created.
                home.devices.push(lamp('b-new_1', 'SER-B'));
                hub.emit({ type: 'deviceAdded', data: { id: 'b-new_1' } });
                await sleep(3_000);
                expect(await object('light_b-new')).to.equal(null);
                home.devices = home.devices.filter(d => d.id !== 'b-old_1');
                hub.emit({ type: 'deviceRemoved', data: { id: 'b-old_1' } });
                await waitFor(() => object('light_b-old'), o => o && o.native.id === 'b-new', 10_000);
                expect(await object('light_b-new')).to.equal(null);

                // Both listed for good: two devices that share a number.
                home.devices.push(lamp('d-new_1', 'SER-D'));
                hub.emit({ type: 'deviceAdded', data: { id: 'd-new_1' } });
                await waitFor(() => object('light_d-new'), o => o && o.native.id === 'd-new', 20_000);
                expect((await object('d-old')).native.id).to.equal('d-old');

                // The user deletes the objects to get the ID with the type, while the adapter runs.
                const base = 'dirigera.0.devices.c-old';
                const below = await call(harness.objects.getObjectList.bind(harness.objects), { startkey: `${base}.`, endkey: `${base}.香` });
                for (const id of [...below.rows.map(row => row.id), base]) {
                    await call(harness.objects.delObject.bind(harness.objects), id);
                }
                hub.emit({ type: 'deviceAdded', data: { id: 'c-new_1' } });
                await waitFor(() => read('devices.light_c-new.unreachable'), s => s && s.val === false, 10_000);
                await sleep(2_000);
                expect(await object('c-old')).to.equal(null);
                expect(await object('c-old.unreachable')).to.equal(null);
            });
        });

        suite('products with several parts', getHarness => {
            let hub;
            let home;
            before(async () => {
                home = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8'));
                const base = home.devices[0];
                const part = (relationId, n, deviceType, attributes, canReceive = []) => ({
                    ...base, id: `${relationId}_${n}`, relationId, deviceType, attributes, capabilities: { canSend: [], canReceive },
                });
                home.devices.push(
                    part('plug', 2, 'electricalSensor', { model: 'GRILLPLATS', currentActivePower: 5 }),
                    part('plug', 1, 'outlet', { model: 'GRILLPLATS', customName: 'Washer', isOn: false }, ['isOn']),
                    part('relay', 1, 'outlet', { customName: 'Relay', isOn: false }, ['isOn']),
                    part('relay', 2, 'outlet', { isOn: false }, ['isOn']),
                    part('remote', 1, 'shortcutController', { customName: 'Remote', batteryPercentage: 80 }),
                    part('remote', 2, 'shortcutController', {}),
                    { ...part('single', 1, 'outlet', { customName: 'Single', isOn: false }, ['isOn']), relationId: undefined },
                    part('kept', 1, 'outlet', { customName: 'Kept', isOn: false }, ['isOn']),
                );
                hub = await startMockHub(home, TOKEN);
            });
            after(async () => {
                await hub.close();
            });

            it('joins them, replaces the old objects, routes commands and events, deletes them as a whole', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const object = id => call(harness.objects.getObject.bind(harness.objects), `dirigera.0.devices.${id}`);
                const setObject = (id, obj) => call(harness.objects.setObject.bind(harness.objects), `dirigera.0.devices.${id}`, obj);
                const read = id => call(harness.states.getState.bind(harness.states), `dirigera.0.${id}`);
                const write = (id, val) => call(harness.states.setState.bind(harness.states), `dirigera.0.devices.${id}`, { val, ack: false });
                await harness.changeAdapterConfig('dirigera', {
                    native: { host: '127.0.0.1', token: TOKEN, removeDeletedDevices: true },
                });
                // Objects as 0.2.0 left them, and 0.4.0 for single_1, which has no relation ID; plug_9 is not one of the parts, kept_1 is protected.
                for (const id of ['plug_1', 'plug_2', 'plug_9', 'kept_1', 'single_1']) {
                    await setObject(id, { type: 'device', common: { name: id, dontDelete: id === 'kept_1' }, native: { id } });
                    await setObject(`${id}.isOn`, { type: 'state', common: { name: 'On', type: 'boolean', role: 'switch', read: true, write: true }, native: {} });
                }
                // A state that has to move because two parts have it, below an object without the type in its ID.
                await setObject('relay', { type: 'device', common: { name: 'Relay' }, native: { id: 'relay' } });
                await setObject('relay.isOn', { type: 'state', common: { name: 'On', type: 'boolean', role: 'switch', read: true, write: true }, native: {} });
                await harness.startAdapterAndWait(false, ADAPTER_ENV);
                await waitFor(() => read('info.connection'), s => s && s.val === true, 20_000);

                expect((await object('outlet_plug')).common.name).to.equal('Washer');
                expect((await read('devices.outlet_plug.currentActivePower')).val).to.equal(5);
                for (const id of ['plug_1', 'plug_1.isOn', 'plug_2', 'relay.isOn', 'single_1', 'single_1.isOn']) {
                    expect(await object(id), id).to.equal(null);
                }
                for (const id of ['plug_9', 'plug_9.isOn', 'outlet_kept', 'kept_1', 'kept_1.isOn', 'relay.part2', 'outlet_single', 'outlet_single.isOn']) {
                    expect(await object(id), id).to.not.equal(null);
                }

                await write('outlet_plug.isOn', true);
                await waitFor(() => read('devices.outlet_plug.isOn'), s => s && s.val === true && s.ack === true, 10_000);
                await write('relay.part2.isOn', true);
                await waitFor(() => read('devices.relay.part2.isOn'), s => s && s.val === true && s.ack === true, 10_000);
                expect((await read('devices.relay.part1.isOn')).val).to.equal(false);
                const patched = hub.requests.filter(r => r.method === 'PATCH').map(r => r.url.split('/').pop());
                expect(patched).to.deep.equal(['plug_1', 'relay_2']);

                hub.emit({ type: 'deviceStateChanged', data: { id: 'plug_2', attributes: { currentActivePower: 9 } } });
                await waitFor(() => read('devices.outlet_plug.currentActivePower'), s => s && s.val === 9, 10_000);
                hub.emit({ type: 'remotePressEvent', data: { id: 'remote_2', clickPattern: 'longPress' } });
                await waitFor(() => read('devices.shortcutController_remote.part2.lastPress'), s => s && s.val === 'longPress', 10_000);
                expect(await read('devices.shortcutController_remote.part1.lastPress')).to.equal(null);

                // Object dump with joined products, for checkObjectStructure.
                const list = await call(harness.objects.getObjectList.bind(harness.objects), { startkey: 'dirigera.0.', endkey: 'dirigera.0.香' });
                fs.writeFileSync(DUMP_PARTS, JSON.stringify(Object.fromEntries(list.rows.map(row => [row.id, row.value])), null, 2));

                // One part is reported and gone, the other still listed: the product stays.
                home.devices = home.devices.filter(d => d.id !== 'plug_2');
                hub.emit({ type: 'deviceRemoved', data: { id: 'plug_2' } });
                await sleep(8_000);
                expect(await object('outlet_plug')).to.not.equal(null);
                // The hub reports only one of the parts, but lists none.
                home.devices = home.devices.filter(d => d.relationId !== 'relay');
                hub.emit({ type: 'deviceRemoved', data: { id: 'relay_2' } });
                await waitFor(() => object('relay'), o => !o, 10_000);
                expect(await object('relay.part1.isOn')).to.equal(null);
                expect(await object('shortcutController_remote')).to.not.equal(null);
            });
        });

        suite('command failures', getHarness => {
            let hub;
            let home;
            before(async () => {
                home = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8'));
                hub = await startMockHub(home, TOKEN);
            });
            after(async () => {
                await hub.close();
            });
            const read = id => call(getHarness().states.getState.bind(getHarness().states), id);
            const connection = () => read('dirigera.0.info.connection');

            it('connects', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('dirigera', { native: { host: '127.0.0.1', token: TOKEN } });
                await harness.startAdapterAndWait(false, ADAPTER_ENV);
                await waitFor(connection, s => s && s.val === true, 20_000);
            });

            it('keeps the connection when the hub answers a command with an HTTP error', async function () {
                this.timeout(30_000);
                hub.failPatch(LIGHT, 400);
                const harness = getHarness();
                await call(harness.states.setState.bind(harness.states), `dirigera.0.devices.${oid(LIGHT)}.lightLevel`, { val: 55, ack: false });
                await waitFor(async () => hub.requests.some(r => r.method === 'PATCH' && r.url.includes(LIGHT)), x => x, 10_000);
                await sleep(3_000);
                // Rejected command: never acknowledged, and the hub is still reachable.
                expect((await read(`dirigera.0.devices.${oid(LIGHT)}.lightLevel`)).ack).to.equal(false);
                expect((await connection()).val).to.equal(true);
            });

            // Last: the adapter halts and does nothing until the next start.
            // A refused command only triggers a re-read; the re-read's 401 halts the adapter.
            it('halts when the hub rejects the token', async function () {
                this.timeout(90_000);
                hub.revoke();
                const harness = getHarness();
                await call(harness.states.setState.bind(harness.states), `dirigera.0.devices.${oid(BLINDS)}.blindsTargetLevel`, { val: 50, ack: false });
                await waitFor(connection, s => s && s.val === false, 15_000);
                const reads = () => hub.requests.filter(r => r.method === 'GET' && r.url === '/v1/home').length;
                const before = reads();
                await sleep(33_000); // the first backoff is 30 s: a retry would show up as a new GET /v1/home
                expect(reads()).to.equal(before);
                expect((await connection()).val).to.equal(false);
            });
        });

        // The harness is single-use (no restart inside a suite), so the previous run is simulated:
        // the instance already holds objects of a device the hub no longer lists.
        suite('device missing at start', getHarness => {
            let hub;
            before(async () => {
                hub = await startMockHub(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8')), TOKEN);
            });
            after(async () => {
                await hub.close();
            });

            it('marks it unreachable, keeps its objects and converts objects of 0.1.1', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('dirigera', { native: { host: '127.0.0.1', token: TOKEN } });
                // Objects as 0.1.1 left them (isReachable, statusStates.onlineId): two devices the hub
                // no longer lists, last seen reachable and already unreachable, and one still on the hub.
                const ghost = 'dirigera.0.devices.ghost_1';
                const gone = 'dirigera.0.devices.ghost_2';
                // ID without the type, as up to 0.5.0: the device keeps it.
                const light = `dirigera.0.devices.${productId(LIGHT)}`;
                for (const [id, reachable] of [[ghost, true], [gone, false], [light, true]]) {
                    await call(harness.objects.setObject.bind(harness.objects), id, {
                        type: 'device',
                        common: { name: 'Old', statusStates: { onlineId: `${id}.isReachable` } },
                        native: id === light ? { id: productId(LIGHT) } : {},
                    });
                    await call(harness.objects.setObject.bind(harness.objects), `${id}.isReachable`, {
                        type: 'state',
                        common: { name: 'Reachable', type: 'boolean', role: 'indicator.reachable', read: true, write: false },
                        native: {},
                    });
                    await call(harness.states.setState.bind(harness.states), `${id}.isReachable`, { val: reachable, ack: true });
                }
                await harness.startAdapterAndWait(false, ADAPTER_ENV);
                const read = id => call(harness.states.getState.bind(harness.states), id);
                const object = id => call(harness.objects.getObject.bind(harness.objects), id);
                await waitFor(() => read('dirigera.0.info.connection'), s => s && s.val === true, 20_000);
                for (const [id, unreachable] of [[ghost, true], [gone, true], [light, false]]) {
                    await waitFor(() => read(`${id}.unreachable`), s => s && s.val === unreachable && s.ack === true, 10_000);
                    expect((await object(`${id}.unreachable`)).common).to.deep.include({ role: 'indicator.maintenance.unreach' });
                    expect((await object(id)).common.statusStates).to.deep.equal({ offlineId: `${id}.unreachable` });
                    expect(await object(`${id}.isReachable`)).to.equal(null);
                    expect(await read(`${id}.isReachable`)).to.equal(null);
                }
            });
        });

        suite('admin commands', getHarness => {
            let hub;
            before(async () => {
                hub = await startMockHub(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/home.json'), 'utf8')), TOKEN);
            });
            after(async () => {
                await hub.close();
            });

            it('pairs, writes a sanitized diagnostics file and refuses a bad host', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('dirigera', {
                    native: { host: '127.0.0.1', token: TOKEN },
                });
                await harness.startAdapterAndWait(false, ADAPTER_ENV);
                await waitFor(
                    () => call(harness.states.getState.bind(harness.states), 'dirigera.0.info.connection'),
                    s => s && s.val === true,
                    20_000,
                );
                const sendTo = (command, message) => new Promise(resolve => harness.sendTo('dirigera.0', command, message, resolve));

                // Two pairings at once: one runs, the other is refused.
                // The harness resolves every pending sendTo with the first reply, so collect the replies here.
                const answers = [];
                const collect = (id, state) => {
                    if (id.startsWith('messagebox.') && state && state.message) {
                        answers.push(state.message);
                    }
                };
                harness.on('stateChange', collect);
                harness.sendTo('dirigera.0', 'pair', { host: '127.0.0.1' }, () => undefined);
                harness.sendTo('dirigera.0', 'pair', { host: '127.0.0.1' }, () => undefined);
                await waitFor(async () => answers.length, n => n >= 2, 15_000);
                harness.removeListener('stateChange', collect);
                const paired = answers.find(a => a.native);
                expect(paired.native).to.deep.equal({ token: 'paired-token' });
                expect(paired.result).to.be.a('string');
                expect(answers.filter(a => a.error)).to.have.length(1);

                expect((await sendTo('pair', { host: 'http://bad' })).error).to.be.a('string');

                const diag = await sendTo('diagnostics', {});
                expect(diag.result).to.include('diagnostics.json');
                const file = await call(harness.objects.readFile.bind(harness.objects), 'dirigera.0', 'diagnostics.json');
                const text = String(file && file.file !== undefined ? file.file : file);
                expect(text).to.include('light-1');
                expect(text).to.not.include('Kitchen lamp');
                expect(text).to.not.include('34970112332');

                // Dump after all runtime writes, including the diagnostics meta object `dirigera.0`.
                const list = await call(harness.objects.getObjectList.bind(harness.objects), { startkey: 'dirigera.0.', endkey: 'dirigera.0.香' });
                const dump = {};
                for (const row of list.rows) {
                    dump[row.id] = row.value;
                }
                dump['dirigera.0'] = await call(harness.objects.getObject.bind(harness.objects), 'dirigera.0');
                fs.writeFileSync(DUMP, JSON.stringify(dump, null, 2));
            });
        });
    },
});
