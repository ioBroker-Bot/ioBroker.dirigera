import {
    UNREACHABLE,
    cleanName,
    displayName,
    infoValues,
    objectId,
    stateDefs,
    stateValues,
    type Attributes,
    type HubDevice,
    type Scalar,
} from './mapping';

/** One physical product: all hub devices that share a relation ID or the hub ID before the number. */
export interface DeviceGroup {
    /** Relation ID, or the hub ID without its number for a device without one. */
    id: string;
    /** At least one hub device, ordered by the number at the end of the ID. */
    members: HubDevice[];
}

/** A state of a group and the hub device it belongs to. */
export interface Slot {
    /** ID below the device object: `isOn`, or `part2.isOn` when several parts have the state. */
    path: string;
    /** Hub attribute key, or a fixed key such as `lastPress`. */
    key: string;
    /** Hub device that reports the value and takes the command. */
    member: HubDevice;
    /** Object common part. */
    common: ioBroker.StateCommon;
}

/** The states of a group. */
export interface Layout {
    /** All states except `unreachable` and `info`. */
    slots: Slot[];
    /** Channels for the parts, only those that hold a state: ID segment to name. */
    parts: Map<string, string>;
    /** Keys that several parts have; there is no state with this ID directly below the device. */
    split: Set<string>;
}

/** Several parts report it, but the product has only one. */
const SHARED: ReadonlySet<string> = new Set(['batteryPercentage']);

/**
 * Hub ID without the number of the part at its end. The hub gives every device such a number, but
 * not every device a relation ID.
 *
 * @param id Raw hub ID.
 */
export function productId(id: string): string {
    return id.replace(/(?<=.)_\d+$/, '');
}

/**
 * Groups the hub devices by physical product. Always without the number of the part, also for a
 * single part: the object ID must not depend on how many parts the hub lists at the moment.
 *
 * @param devices Validated devices.
 */
export function groupDevices(devices: readonly HubDevice[]): DeviceGroup[] {
    const groups = new Map<string, DeviceGroup>();
    for (const device of devices) {
        const id = device.relationId || productId(device.id);
        const group = groups.get(id);
        if (group) {
            group.members.push(device);
        } else {
            groups.set(id, { id, members: [device] });
        }
    }
    for (const group of groups.values()) {
        group.members.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    }
    return [...groups.values()];
}

/**
 * Object ID of a device that has no objects yet: the device type in front, so that equal devices are
 * next to each other in the object list. The type has no `_`, so two devices never get the same ID.
 *
 * @param group Device group.
 */
export function newObjectId(group: DeviceGroup): string {
    const type = group.members[0].deviceType.replace(/[^A-Za-z0-9]/g, '');
    return type ? `${type}_${objectId(group.id)}` : objectId(group.id);
}

/** A device object as an earlier run or snapshot left it. */
export interface KnownDevice {
    /** Object ID below `devices`; never changes. Up to 0.5.0 without the device type. */
    oid: string;
    /** Group ID on the hub, from `native.id`. */
    id: string;
    /** From `native.serialNumber`, '' when unknown. */
    serial: string;
    /** From `native.model`, '' when unknown. */
    model: string;
}

/** The object a group belongs to. */
export interface Placement {
    /** Device group. */
    group: DeviceGroup;
    /** Object ID below `devices`. */
    oid: string;
    /**
     * `known`: has this object already. `new`: needs a new one. `takeover`: was paired again and
     * continues the object of its earlier hub ID. `wait`: may have been paired again, but the hub still
     * lists the earlier device or its answer does not prove that it is gone.
     */
    kind: 'known' | 'new' | 'takeover' | 'wait';
}

/**
 * Serial number of the product, '' when the hub sends none or the parts disagree.
 *
 * @param group Device group.
 */
export function groupSerial(group: DeviceGroup): string {
    const serials = new Set(group.members.map(member => infoValues(member).serialNumber).filter(Boolean));
    return serials.size === 1 ? ([...serials][0] ?? '') : '';
}

/**
 * Whether one of the parts reports this model; false for an unknown model.
 *
 * @param group Device group.
 * @param model Model name.
 */
export function hasModel(group: DeviceGroup, model: string): boolean {
    return model !== '' && group.members.some(member => infoValues(member).model === model);
}

/**
 * Finds the object of every group. A device gets a new hub ID when it is paired again; its serial
 * number and model then lead to the earlier object. Serial numbers need not be unique (the relays of
 * some products share one), so nothing is taken over unless exactly one device and one object match.
 *
 * @param groups Groups of one snapshot.
 * @param known Existing device objects.
 * @param listed Raw IDs in the snapshot; undefined when it cannot prove that a device is gone.
 */
export function placeGroups(
    groups: readonly DeviceGroup[],
    known: readonly KnownDevice[],
    listed: ReadonlySet<string> | undefined,
): Placement[] {
    const present = new Set(groups.map(group => group.id));
    for (const id of listed ?? []) {
        present.add(id).add(productId(id));
    }
    const placed = groups.map((group): Placement => {
        const matches = known.filter(object => object.id === group.id);
        const match = matches.find(object => object.oid === objectId(group.id)) ?? matches[0];
        return { group, oid: match?.oid ?? newObjectId(group), kind: match ? 'known' : 'new' };
    });
    const unknown = placed.filter(({ kind }) => kind === 'new');
    return placed.map(placement => {
        const serial = groupSerial(placement.group);
        if (placement.kind !== 'new' || !serial) {
            return placement;
        }
        const objects = known.filter(object => object.serial === serial && hasModel(placement.group, object.model));
        if (objects.length !== 1) {
            return placement;
        }
        const [{ oid, id, model }] = objects;
        if (unknown.some(o => o !== placement && groupSerial(o.group) === serial && hasModel(o.group, model))) {
            return placement;
        }
        return !listed || present.has(id) ? { ...placement, kind: 'wait' } : { ...placement, oid, kind: 'takeover' };
    });
}

// The hub numbers the parts `<relation ID>_<n>`, not always from 1 and not without gaps.
function suffix(group: DeviceGroup, member: HubDevice): string {
    const prefix = `${group.id}_`;
    return objectId(member.id.startsWith(prefix) ? member.id.slice(prefix.length) : member.id);
}

/**
 * Places the states of all parts: directly below the device, or in a channel per part when several
 * parts have the same state (the buttons of a remote, the outlets of a double relay).
 * Known limit: when the hub stops listing all but one of those parts, the state of the last one is
 * created directly below the device and the channels stay behind.
 *
 * @param group Device group.
 */
export function layout(group: DeviceGroup): Layout {
    const slots: Slot[] = [];
    const count = new Map<string, number>();
    for (const member of group.members) {
        for (const { key, common } of stateDefs(member)) {
            const seen = count.get(key) ?? 0;
            if (key === UNREACHABLE.key || (seen > 0 && SHARED.has(key))) {
                continue;
            }
            count.set(key, seen + 1);
            slots.push({ path: key, key, member, common });
        }
    }
    const split = new Set([...count].filter(([, n]) => n > 1).map(([key]) => key));
    const parts = new Map<string, string>();
    for (const slot of slots) {
        if (split.has(slot.key)) {
            const n = suffix(group, slot.member);
            const { switchLabel } = slot.member.attributes;
            parts.set(`part${n}`, cleanName(switchLabel) || slot.member.customName || `Part ${n}`);
            slot.path = `part${n}.${slot.key}`;
        }
    }
    return { slots, parts, split };
}

/**
 * Name of the product: usually only one part carries the name given in the IKEA app.
 *
 * @param group Device group.
 */
export function groupName(group: DeviceGroup): string {
    return displayName(group.members.find(member => member.customName) ?? group.members[0]);
}

/**
 * False only when the hub reaches none of the parts.
 *
 * @param group Device group.
 */
export function groupReachable(group: DeviceGroup): boolean {
    return group.members.some(member => member.isReachable);
}

/**
 * Information states of the product: the first part that has a value, and the latest `lastSeen`.
 *
 * @param group Device group.
 */
export function groupInfo(group: DeviceGroup): Record<string, string | null> {
    const infos = group.members.map(infoValues);
    const merged = { ...infos[0] };
    for (const info of infos.slice(1)) {
        for (const [key, value] of Object.entries(info)) {
            const old = merged[key];
            // ISO times in UTC compare as text.
            if (value !== null && (old === null || (key === 'lastSeen' && value > old))) {
                merged[key] = value;
            }
        }
    }
    return merged;
}

/**
 * State values by path.
 *
 * @param group Device group.
 * @param change Only these attributes of one hub device; all values when absent.
 * @param change.id Raw hub ID.
 * @param change.attributes Hub attributes, may be partial.
 */
export function groupValues(group: DeviceGroup, change?: { id: string; attributes: Attributes }): Map<string, Scalar> {
    const values = new Map<string, Scalar>();
    for (const { path, key, member } of layout(group).slots) {
        if (change && change.id !== member.id) {
            continue;
        }
        const value = stateValues(member.deviceType, change?.attributes ?? member.attributes).get(key);
        if (value !== undefined) {
            values.set(path, value);
        }
    }
    return values;
}
