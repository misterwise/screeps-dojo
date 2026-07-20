'use strict';

// The engine-parity contract for this example: extractTimeline() reduces a
// recording to the tick-by-tick event log + actionLog that the replay
// renderers actually consume, with engine-generated object ids replaced by
// stable labels (creep name, or type@x,y from where the object first
// appeared). Both engine test suites pin the result to the same
// EXPECTED_TIMELINE, so any drift in either engine's event emission is a
// test failure, not a silent replay glitch.

// The actionLog keys the renderers read (frameRenderer.js drawEffects /
// creepFacing / say bubble / link beams). Keys outside this set — e.g. the
// engine-internal `attacked`/`healed` mirrors — are deliberately not part of
// the contract.
const ACTION_KEYS = [
	'attack', 'rangedAttack', 'rangedMassAttack', 'rangedHeal', 'harvest',
	'heal', 'repair', 'build', 'upgradeController', 'say', 'transferEnergy'
];

// Event data fields with identical semantics on both engines. The replay
// consumers only ever read `targetId` (the EVENT_TRANSFER nod), so the rest
// of the contract keeps just the fields the engines agree on: EVENT_BUILD is
// the known asymmetry — vanilla tags it with the site's x/y, xxscreeps with
// energySpent + structureType — and those engine-specific extras are dropped.
const EVENT_DATA_KEYS = [
	'targetId', 'amount', 'damage', 'attackType', 'healType',
	'resourceType', 'type'
];

function sortByJson(array) {
	return array.sort(function (a, b) {
		const left = JSON.stringify(a);
		const right = JSON.stringify(b);
		return left < right ? -1 : left > right ? 1 : 0;
	});
}

function extractTimeline(recording) {
	// ids -> labels, accumulated across frames so a destroyed object (the
	// wall) still resolves in the tick that reports its destruction
	const labels = {};
	const learn = function (frame) {
		for (const object of frame.objects) {
			if (labels[object._id] !== undefined) continue;
			labels[object._id] = object.type === 'creep' && object.name
				? object.name
				: object.type + '@' + object.x + ',' + object.y;
		}
	};
	const label = function (id) { return labels[id] || ('unknown:' + id); };

	learn(recording.frames[0]);
	const timeline = [];
	for (let i = 1; i < recording.frames.length; i++) {
		const frame = recording.frames[i];
		learn(frame);

		const events = [];
		for (const roomName of Object.keys(frame.eventLog || {})) {
			for (const entry of frame.eventLog[roomName] || []) {
				const event = { event: entry.event, object: label(entry.objectId) };
				const data = entry.data || {};
				for (const key of EVENT_DATA_KEYS) {
					if (data[key] === undefined) continue;
					if (key === 'targetId') event.target = label(data[key]);
					else event[key] = data[key];
				}
				events.push(event);
			}
		}

		const actions = [];
		for (const object of frame.objects) {
			const actionLog = object.actionLog;
			if (!actionLog) continue;
			for (const key of ACTION_KEYS) {
				const value = actionLog[key];
				if (!value) continue; // idle keys are null on the mockup engine
				const action = { object: label(object._id), action: key };
				if (key === 'say') {
					action.message = value.message;
					action.isPublic = value.isPublic;
				} else if (value.x !== undefined) {
					action.x = value.x;
					action.y = value.y;
				}
				actions.push(action);
			}
		}

		timeline.push({ tick: i, events: sortByJson(events), actions: sortByJson(actions) });
	}
	return timeline;
}

// Pinned from a mockup-engine run — the mockup carries the vanilla engine,
// so its timeline is the reference both engines are held to. To re-pin after
// a DELIBERATE contract change: run this example on the mockup with
// recording, extractTimeline() the recording, and overwrite the JSON.
const EXPECTED_TIMELINE = require('./expected-timeline.json');

module.exports = {
	extractTimeline: extractTimeline,
	EXPECTED_TIMELINE: EXPECTED_TIMELINE
};
