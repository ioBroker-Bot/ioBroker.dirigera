import { expect } from 'chai';

import {
    groupDevices,
    groupInfo,
    groupName,
    groupReachable,
    groupValues,
    groupSerial,
    layout,
    newObjectId,
    placeGroups,
    productId,
    type DeviceGroup,
    type KnownDevice,
} from './group';
import { parseDevice, type HubDevice } from './mapping';

function device(id: string, deviceType: string, attributes: Record<string, unknown>, more = {}): HubDevice {
    const parsed = parseDevice({ id, deviceType, isReachable: true, attributes, ...more });
    if (!parsed) {
        throw new Error('bad test device');
    }
    return parsed;
}

function one(...devices: HubDevice[]): DeviceGroup {
    const groups = groupDevices(devices);
    expect(groups).to.have.length(1);
    return groups[0];
}

const paths = (group: DeviceGroup): string[] => layout(group).slots.map(slot => slot.path);
const rel = { relationId: 'rel' };
const plug = (): DeviceGroup =>
    one(
        device(
            'rel_2',
            'electricalSensor',
            { model: 'GRILLPLATS', currentActivePower: 5, totalEnergyConsumed: 1 },
            rel,
        ),
        device('rel_1', 'outlet', { model: 'GRILLPLATS', customName: 'Washer', isOn: true }, rel),
    );
const remote = (): DeviceGroup =>
    one(
        device(
            'rel_1',
            'shortcutController',
            { customName: 'Remote', switchLabel: 'Shortcut 1', batteryPercentage: 80 },
            rel,
        ),
        device('rel_2', 'shortcutController', { batteryPercentage: 70 }, rel),
    );

describe('groupDevices', () => {
    it('joins devices by relation ID and orders the parts by number', () => {
        const group = one(
            device('rel_10', 'light', {}, rel),
            device('rel_9', 'light', {}, rel),
            device('rel_3', 'light', {}, rel),
        );
        expect(group.id).to.equal('rel');
        expect(group.members.map(m => m.id)).to.deep.equal(['rel_3', 'rel_9', 'rel_10']);
    });

    it('uses the relation ID for a single part too, and the own ID without its number when there is no usable one', () => {
        expect(one(device('rel_1', 'light', {}, rel)).id).to.equal('rel');
        for (const relationId of [undefined, null, '', 7, {}]) {
            expect(one(device('a_1', 'light', {}, { relationId })).id, JSON.stringify(relationId)).to.equal('a');
        }
    });

    it('joins parts whose IDs differ only in the number, with or without a relation ID', () => {
        const group = one(device('rel_1', 'outlet', { isOn: true }), device('rel_2', 'outlet', { isOn: false }, rel));
        expect(group.id).to.equal('rel');
        expect(paths(group)).to.deep.equal(['part1.isOn', 'part2.isOn']);
        expect(groupDevices([device('a_1', 'light', {}), device('b_1', 'light', {})])).to.have.length(2);
        expect(groupDevices([])).to.deep.equal([]);
    });

    it('cuts only a number at the end of the ID, and never the whole ID', () => {
        const cases = {
            a_1: 'a',
            a_10: 'a',
            a_1_2: 'a_1',
            a: 'a',
            'a-1': 'a-1',
            a1: 'a1',
            a_: 'a_',
            a_1b: 'a_1b',
            _1: '_1',
        };
        for (const [raw, id] of Object.entries(cases)) {
            expect(productId(raw), raw).to.equal(id);
        }
    });
});

describe('layout', () => {
    it('puts the states of an outlet and its energy meter directly below the device', () => {
        const { slots, parts } = layout(plug());
        expect(slots.map(s => [s.path, s.member.id])).to.deep.equal([
            ['isOn', 'rel_1'],
            ['currentActivePower', 'rel_2'],
            ['totalEnergyConsumed', 'rel_2'],
        ]);
        expect(parts.size).to.equal(0);
    });

    it('joins two parts of the same device type with different values', () => {
        const group = one(
            device('rel_1', 'environmentSensor', { currentTemperature: 21 }, rel),
            device('rel_2', 'environmentSensor', { currentRH: 40 }, rel),
        );
        expect(paths(group)).to.deep.equal(['currentTemperature', 'currentRH']);
    });

    it('separates a state that several parts have, but keeps one battery', () => {
        const { slots, parts, split } = layout(remote());
        expect(slots.map(s => s.path)).to.deep.equal(['batteryPercentage', 'part1.lastPress', 'part2.lastPress']);
        expect([...parts]).to.deep.equal([
            ['part1', 'Shortcut 1'],
            ['part2', 'Part 2'],
        ]);
        expect([...split]).to.deep.equal(['lastPress']);
    });

    it('makes a valid ID segment from any part ID', () => {
        const group = one(
            device('rel_3', 'genericSwitch', {}, rel),
            device('rel_A.b', 'genericSwitch', {}, rel),
            device('other', 'genericSwitch', {}, rel),
        );
        const got = paths(group);
        expect(new Set(got).size).to.equal(3);
        expect(got).to.include.members(['part3.lastPress', 'partother.lastPress']);
        for (const path of got) {
            expect(path).to.match(/^part[a-z0-9_-]+\.lastPress$/);
        }
    });
});

describe('group values', () => {
    it('takes the name from the part that has one, then the model, then the ID', () => {
        expect(groupName(plug())).to.equal('Washer');
        expect(groupName(one(device('rel_1', 'light', { model: 'Bulb' }, rel)))).to.equal('Bulb');
        expect(groupName(one(device('rel_1', 'light', {}, rel)))).to.equal('rel_1');
    });

    it('is unreachable only when the hub reaches no part', () => {
        const off = { ...rel, isReachable: false };
        expect(groupReachable(one(device('rel_1', 'light', {}, off), device('rel_2', 'light', {}, rel)))).to.equal(
            true,
        );
        expect(groupReachable(one(device('rel_1', 'light', {}, off), device('rel_2', 'light', {}, off)))).to.equal(
            false,
        );
    });

    it('fills missing information from the other parts and takes the latest time', () => {
        const group = one(
            device('rel_1', 'light', { model: 'A' }, { ...rel, lastSeen: '2026-12-01T00:00:00.000Z' }),
            device(
                'rel_2',
                'light',
                { model: 'B' },
                { ...rel, lastSeen: '2026-12-02T00:00:00.000Z', room: { name: 'Hall' } },
            ),
        );
        expect(groupInfo(group)).to.deep.equal({
            model: 'A',
            firmwareVersion: null,
            room: 'Hall',
            lastSeen: '2026-12-02T00:00:00.000Z',
            otaStatus: null,
            serialNumber: null,
        });
    });

    it('returns all values, or only those of an event', () => {
        expect(Object.fromEntries(groupValues(plug()))).to.deep.equal({
            isOn: true,
            currentActivePower: 5,
            totalEnergyConsumed: 1,
        });
        const event = { id: 'rel_2', attributes: { currentActivePower: 9, totalEnergyConsumed: 'x', isOn: false } };
        expect(Object.fromEntries(groupValues(plug(), event))).to.deep.equal({ currentActivePower: 9 });
        expect(groupValues(plug(), { id: 'nope', attributes: { isOn: false } }).size).to.equal(0);
    });

    it('ignores the battery value of the other parts', () => {
        expect(groupValues(remote()).get('batteryPercentage')).to.equal(80);
        expect(groupValues(remote(), { id: 'rel_2', attributes: { batteryPercentage: 5 } }).size).to.equal(0);
    });
});

describe('groupSerial', () => {
    it('takes the number the parts agree on', () => {
        const group = one(
            device('rel_1', 'outlet', { serialNumber: ' S1 ' }, rel),
            device('rel_2', 'electricalSensor', { serialNumber: 'S1' }, rel),
            device('rel_3', 'electricalSensor', {}, rel),
        );
        expect(groupSerial(group)).to.equal('S1');
    });

    it('is empty when the parts disagree or the number is unusable', () => {
        const mixed = one(
            device('rel_1', 'outlet', { serialNumber: 'S1' }, rel),
            device('rel_2', 'outlet', { serialNumber: 'S2' }, rel),
        );
        expect(groupSerial(mixed)).to.equal('');
        for (const serialNumber of [undefined, null, '', '   ', '\n', 0, 7, true, {}, ['S1']]) {
            expect(groupSerial(one(device('a_1', 'light', { serialNumber }))), JSON.stringify(serialNumber)).to.equal(
                '',
            );
        }
    });
});

describe('newObjectId', () => {
    it('puts the device type in front of the hub ID', () => {
        expect(newObjectId(one(device('a-1_1', 'waterSensor', {})))).to.equal('waterSensor_a-1');
        expect(newObjectId(plug())).to.equal('outlet_rel');
    });

    it('keeps only letters and digits of the type, and leaves out an empty one', () => {
        expect(newObjectId(one(device('a_1', 'x.y z_ä*1', {})))).to.equal('xyz1_a');
        for (const type of ['', ' ', '._*']) {
            expect(newObjectId(one(device('a_1', type, {}))), JSON.stringify(type)).to.equal('a');
        }
        expect(newObjectId(one(device('A.b', 'light', {})))).to.match(/^light_a_b_[0-9a-f]{8}$/);
    });
});

describe('placeGroups', () => {
    const sensor = (id: string, serialNumber: unknown = 'S1', model = 'M1'): HubDevice =>
        device(id, 'openCloseSensor', { serialNumber, model });
    const known = (oid: string, more: Partial<KnownDevice> = {}): KnownDevice => ({
        oid,
        id: oid,
        serial: 'S1',
        model: 'M1',
        ...more,
    });
    const place = (
        devices: HubDevice[],
        objects: KnownDevice[],
        listed: ReadonlySet<string> | undefined = new Set(devices.map(d => d.id)),
    ): string[] => placeGroups(groupDevices(devices), objects, listed).map(p => `${p.group.id} ${p.kind} ${p.oid}`);

    it('creates an unknown device under its type and own ID', () => {
        expect(place([sensor('new_1')], [])).to.deep.equal(['new new openCloseSensor_new']);
    });

    it('finds a device by its hub ID, also below the object of an earlier hub ID', () => {
        expect(place([sensor('new_1')], [known('old', { id: 'new' })])).to.deep.equal(['new known old']);
        expect(place([sensor('new_1')], [known('old', { id: 'new' }), known('new')])).to.deep.equal(['new known new']);
    });

    it('keeps an object whose ID has no type or another one', () => {
        for (const oid of ['new', 'openCloseSensor_new', 'light_new']) {
            expect(place([sensor('new_1')], [known(oid, { id: 'new' })])).to.deep.equal([`new known ${oid}`]);
        }
    });

    it('takes over the object of a device paired again', () => {
        expect(
            place([sensor('new_1'), sensor('b_1', 'S2')], [known('old'), known('b', { serial: 'S2' })]),
        ).to.deep.equal(['new takeover old', 'b known b']);
    });

    it('needs a serial number and the same model', () => {
        for (const serial of [undefined, null, '', ' ', 7]) {
            expect(
                place(
                    [device('new_1', 'light', { serialNumber: serial, model: 'M1' })],
                    [known('old', { serial: '' })],
                ),
            ).to.deep.equal(['new new light_new']);
        }
        expect(place([sensor('new_1', 'S1', 'M2')], [known('old')])).to.deep.equal(['new new openCloseSensor_new']);
        expect(place([sensor('new_1', 'S1', '')], [known('old', { model: '' })])).to.deep.equal([
            'new new openCloseSensor_new',
        ]);
        expect(place([sensor('new_1', 's1')], [known('old')])).to.deep.equal(['new new openCloseSensor_new']);
    });

    it('takes nothing over when the serial number is ambiguous', () => {
        expect(place([sensor('new_1')], [known('a'), known('b')])).to.deep.equal(['new new openCloseSensor_new']);
        expect(place([sensor('x_1'), sensor('y_1')], [known('old')])).to.deep.equal([
            'x new openCloseSensor_x',
            'y new openCloseSensor_y',
        ]);
        // One of two relays with the same number is gone, the other is still listed.
        expect(place([sensor('b_1'), sensor('new_1')], [known('a'), known('b')])).to.deep.equal([
            'b known b',
            'new new openCloseSensor_new',
        ]);
    });

    it('waits while the hub still lists the earlier device or proves nothing', () => {
        expect(place([sensor('old_1'), sensor('new_1')], [known('old')])).to.deep.equal([
            'old known old',
            'new wait openCloseSensor_new',
        ]);
        // Listed, but malformed and therefore not among the devices.
        expect(place([sensor('new_1')], [known('old')], new Set(['old_1', 'new_1']))).to.deep.equal([
            'new wait openCloseSensor_new',
        ]);
        expect(placeGroups(groupDevices([sensor('new_1')]), [known('old')], undefined).map(p => p.kind)).to.deep.equal([
            'wait',
        ]);
    });

    it('accepts the model of any part', () => {
        const parts = [
            device('rel_1', 'electricalSensor', { serialNumber: 'S1', model: 'generic' }, rel),
            device('rel_2', 'outlet', { serialNumber: 'S1', model: 'M1' }, rel),
        ];
        expect(place(parts, [known('old')])).to.deep.equal(['rel takeover old']);
    });
});
