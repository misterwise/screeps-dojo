'use strict';

// Deterministic event generator for the event-parity example: five
// pre-positioned creeps each exercise one slice of the engine's event log
// and actionLog, scripted off a Memory tick counter so every run (and every
// engine) produces the exact same timeline. Nothing moves and nothing
// spawns — position-dependent behavior would blur the diff.
module.exports.loop = function () {
	Memory.t = (Memory.t || 0) + 1;
	const t = Memory.t;
	const creeps = Game.creeps;
	const room = Game.rooms.W0N0;

	// S chops the low-hits wall next to it: EVENT_ATTACK each tick, then
	// EVENT_OBJECT_DESTROYED when the wall runs out (100 hits / 30 per hit).
	const soldier = creeps.S;
	if (soldier) {
		const wall = soldier.pos.findInRange(FIND_STRUCTURES, 1).find(function (s) {
			return s.structureType === STRUCTURE_WALL;
		});
		if (wall) soldier.attack(wall);
	}

	// M heals S every tick (S never takes damage; a full-hp heal still
	// fires EVENT_HEAL and the heal/healed actionLog in vanilla).
	if (creeps.M && soldier) creeps.M.heal(soldier);

	// H harvests two ticks, banks the energy, then says hi: EVENT_HARVEST,
	// EVENT_TRANSFER (creep -> container), and the say actionLog.
	const harvester = creeps.H;
	if (harvester) {
		if (t <= 2) {
			harvester.harvest(harvester.pos.findClosestByRange(FIND_SOURCES));
		} else if (t === 3) {
			const bank = harvester.pos.findInRange(FIND_STRUCTURES, 1).find(function (s) {
				return s.structureType === STRUCTURE_CONTAINER;
			});
			if (bank) harvester.transfer(bank, RESOURCE_ENERGY);
		} else if (t === 4) {
			harvester.say('hi', true);
		}
	}

	// U and B draw from the stocked container on tick 1 — withdraw emits
	// EVENT_TRANSFER with objectId/targetId REVERSED (container -> creep),
	// the asymmetry the recording consumers rely on — then upgrade
	// (EVENT_UPGRADE_CONTROLLER) and build (EVENT_BUILD) every tick after.
	const upgrader = creeps.U;
	if (upgrader) {
		if (t === 1) {
			const store = upgrader.pos.findInRange(FIND_STRUCTURES, 1).find(function (s) {
				return s.structureType === STRUCTURE_CONTAINER;
			});
			if (store) upgrader.withdraw(store, RESOURCE_ENERGY);
		} else {
			upgrader.upgradeController(room.controller);
		}
	}
	const builder = creeps.B;
	if (builder) {
		if (t === 1) {
			room.createConstructionSite(12, 22, STRUCTURE_ROAD);
			const store = builder.pos.findInRange(FIND_STRUCTURES, 1).find(function (s) {
				return s.structureType === STRUCTURE_CONTAINER;
			});
			if (store) builder.withdraw(store, RESOURCE_ENERGY);
		} else {
			const site = builder.pos.findInRange(FIND_CONSTRUCTION_SITES, 1)[0];
			if (site) builder.build(site);
		}
	}
};
