'use strict';

// Proof + contract tests for the xxscreeps engine backend (issue #1,
// milestone M2). This engine runs HOST-side (no Docker):
//
//   DOJO_ENGINE=xxscreeps npx mocha test/engines/xxscreeps.test.js --exit
//
// with an `xxscreeps` package installed/linked, or XXSCREEPS_DIR pointing at
// a built checkout (see README "xxscreeps engine"). Under the regular
// in-container suite DOJO_ENGINE is mockup, so this file self-skips there.
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { runScenario } = require('../../src/scenarioRunner');

const EXAMPLE = path.join(__dirname, '..', '..', 'examples', 'walk-to-flag');

function flatRoom() {
	const rows = [];
	for (let y = 0; y < 50; y++) {
		let row = '';
		for (let x = 0; x < 50; x++) {
			row += (x === 0 || x === 49 || y === 0 || y === 49) ? '#' : '.';
		}
		rows.push(row);
	}
	return rows;
}

describe('xxscreeps engine', function () {
	if (process.env.DOJO_ENGINE !== 'xxscreeps') {
		it('xxscreeps engine tests (skipped: DOJO_ENGINE is not xxscreeps)', function () {
			this.skip();
		});
		return;
	}
	// no wall-clock limit: maxTicks bounds the runs and the runner's per-tick
	// watchdog catches a stall (same policy as the scenario suite)
	this.timeout(0);

	// The cross-engine proof: the walk-to-flag example — the same scenario.js,
	// main.js and map.json the mockup runs — passes on the in-process engine.
	it('runs the walk-to-flag example in-process', async function () {
		const result = await runScenario(EXAMPLE);
		console.log('\twalk-to-flag (xxscreeps): ' + result.endReason + ' after ' + result.ticks + ' ticks');
		assert.strictEqual(result.skipped, undefined, 'example is tagged for both engines');
		const scenario = require(path.join(EXAMPLE, 'scenario.js'));
		scenario.expect(result, assert);
	});

	// Driver-level contract checks for the pieces walk-to-flag doesn't touch.
	// Also deliberately the SECOND world in this mocha process: proves a run
	// tears down cleanly (in-process player slot, `local://` storage) and the
	// next one starts fresh.
	it('captures console, seeds memory, and evaluates in the bot', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = {
			main: "module.exports.loop = function () { console.log('memory says ' + Memory.hello); };"
		};
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.seedMemory({ hello: 'world' });
			const lines = [];
			world.bot.on('console', function (logs) { for (const line of logs || []) lines.push(line); });
			await world.start();
			await world.tick();
			assert.ok(lines.some(function (line) { return line.indexOf('memory says world') !== -1; }),
				'console output should surface the seeded Memory, got: ' + JSON.stringify(lines));
			const result = await world.evalInBot('2 + 3');
			assert.strictEqual(result, '5');
			// Game.cpu must stay JSON-serializable like vanilla's — real bots
			// stringify it wholesale for stats. The in-process CPU shim once
			// leaked its hrtime BigInt start marker as an enumerable field,
			// which made this throw "Do not know how to serialize a BigInt".
			const cpuJson = await world.evalInBot('JSON.stringify(Game.cpu)');
			assert.ok(cpuJson.indexOf('bucket') !== -1,
				'Game.cpu should stringify like vanilla, got: ' + cpuJson);
			assert.deepStrictEqual(world.takeBotErrors(), [], 'clean bot has no errors');
			const frame = await world.captureFrame();
			assert.ok(typeof frame.cpu === 'number' && frame.cpu > 0,
				'frames carry the measured player CPU, got: ' + frame.cpu);
		} finally {
			world.stop();
		}
	});

	// Mid-run mutations (a scenario's afterStart hook) go through _pokeRoom
	// while the processor holds a cached room instance from the previous tick —
	// the poked blob must not be clobbered by that stale cache on finalize.
	// The bot keeps a creep moving so the room is processed EVERY tick; an idle
	// room would drop out of the queue and never exercise the cache.
	it('keeps objects added mid-run across subsequent ticks', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = {
			main: "module.exports.loop = function () { if (Game.creeps.T) Game.creeps.T.move(Game.time % 2 ? RIGHT : LEFT); };"
		};
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.addCreep({ room: 'W0N0', x: 20, y: 20, name: 'T', body: ['move'] });
			await world.start();
			await world.tick(); // populate the processor's room-instance cache
			await world.addCreep({ room: 'W0N0', x: 10, y: 10, name: 'late', body: ['move'] });
			await world.tick();
			await world.tick();
			const state = await world.readState();
			assert.ok(state.creeps.late, 'mid-run creep survives processor ticks');
		} finally {
			world.stop();
		}
	});

	// Scenario rooms never get NPC-invaded: createRoomsFromMaps pushes the
	// invader generator's harvest target out of reach (see the comment there).
	// This is a field assertion rather than a behavioral one — an actual raid
	// only fires after ~100k energy is harvested in the room, and a run long
	// enough to prove its absence isn't worth the suite time.
	it('quiets NPC invasions in freshly created rooms', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			const target = await world._peekRoom('W0N0', function (room) {
				return room['#invaderEnergyTarget'];
			});
			assert.strictEqual(target, 0x7fffffff,
				'rooms are created with the invader energy target maxed out, got: ' + target);
		} finally {
			world.stop();
		}
	});

	it('surfaces bot runtime errors via takeBotErrors, collapsing repeats', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = {
			main: "module.exports.loop = function () { throw new Error('boom'); };"
		};
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.start();
			await world.tick();
			await world.tick();
			const errors = world.takeBotErrors();
			assert.strictEqual(errors.length, 1, 'the same error repeating every tick collapses to one entry');
			assert.ok(errors[0].indexOf('boom') !== -1, 'error carries the message, got: ' + errors[0]);
			assert.deepStrictEqual(world.takeBotErrors(), [], 'takeBotErrors drains');
		} finally {
			world.stop();
		}
	});

	// --- world building: the long-tail structure types -------------------

	// Everything the importer can emit (KNOWN_STRUCTURES in roomToMap.js) must
	// load on this engine too — these are provisioning contracts, no sandbox,
	// so they run without --experimental-vm-modules.

	it('places every importable structure type', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const { KNOWN_STRUCTURES } = require('../../src/import/roomToMap');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = { main: 'module.exports.loop = function () {};' };
		// one of each, spread across the room; owned types default to owner 'me'
		const structures = [
			{ type: 'spawn', x: 10, y: 10, name: 'Aux' },
			{ type: 'extension', x: 12, y: 10 },
			{ type: 'tower', x: 14, y: 10 },
			{ type: 'storage', x: 16, y: 10 },
			{ type: 'terminal', x: 18, y: 10 },
			{ type: 'link', x: 20, y: 10 },
			{ type: 'lab', x: 22, y: 10 },
			{ type: 'factory', x: 24, y: 10 },
			{ type: 'observer', x: 26, y: 10 },
			{ type: 'powerSpawn', x: 28, y: 10 },
			{ type: 'nuker', x: 30, y: 10 },
			{ type: 'rampart', x: 32, y: 10 },
			{ type: 'constructedWall', x: 34, y: 10 },
			{ type: 'road', x: 36, y: 10 },
			{ type: 'container', x: 38, y: 10 },
			{ type: 'extractor', x: 40, y: 10 },
			{ type: 'keeperLair', x: 42, y: 10 },
			{ type: 'invaderCore', x: 44, y: 10, level: 2 }
		];
		// the fixture must keep covering the full importable set as it grows
		assert.deepStrictEqual(
			structures.map(function (s) { return s.type; }).sort(),
			[...KNOWN_STRUCTURES].sort(),
			'fixture covers exactly the importable structure types');
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			// the extractor sits on a mineral, as in any legal room
			await world.placeMapObjects([{ room: 'W0N0', structures: structures,
				minerals: [{ x: 40, y: 10, mineralType: 'H' }] }]);
			const state = await world.readState();
			for (const structure of structures) {
				const doc = state.objects.find(function (o) {
					return o.type === structure.type && o.x === structure.x && o.y === structure.y;
				});
				assert.ok(doc, structure.type + ' should be placed at (' + structure.x + ',' + structure.y + ')');
			}
			// NPC structures carry the engine NPC user ids, never the bot's
			const lair = state.objects.find(function (o) { return o.type === 'keeperLair'; });
			assert.strictEqual(lair.user, '3', 'keeper lair belongs to Source Keeper');
			const core = state.objects.find(function (o) { return o.type === 'invaderCore'; });
			assert.strictEqual(core.user, '2', 'invader core belongs to Invader');
			assert.strictEqual(core.level, 2, 'invader core level comes from the map');
			const tower = state.objects.find(function (o) { return o.type === 'tower'; });
			assert.strictEqual(tower.user, world.botUserId, 'owned structures default to the main bot');
		} finally {
			world.stop();
		}
	});

	it('applies map-provided hits and store over the defaults', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = { main: 'module.exports.loop = function () {};' };
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.placeMapObjects([{ room: 'W0N0', structures: [
				{ type: 'tower', x: 14, y: 10, store: { energy: 700 }, hits: 1500 },
				{ type: 'storage', x: 16, y: 10, store: { energy: 5000, U: 200 } },
				{ type: 'container', x: 38, y: 10, store: { energy: 100 }, hits: 150000 },
				{ type: 'constructedWall', x: 34, y: 10, hits: 12345 },
				{ type: 'terminal', x: 18, y: 10 }
			] }]);
			const state = await world.readState();
			const byType = function (type) {
				return state.objects.find(function (o) { return o.type === type; });
			};
			assert.strictEqual(byType('tower').store.energy, 700);
			assert.strictEqual(byType('tower').hits, 1500);
			assert.strictEqual(byType('storage').store.energy, 5000);
			assert.strictEqual(byType('storage').store.U, 200);
			assert.strictEqual(byType('container').store.energy, 100);
			assert.strictEqual(byType('container').hits, 150000);
			assert.strictEqual(byType('constructedWall').hits, 12345);
			// and the defaults hold when the map is silent
			assert.strictEqual(byType('terminal').hits, 3000);
		} finally {
			world.stop();
		}
	});

	// End-to-end through the engine: the placed structure is a live game object
	// the bot's code can interact with, not just a doc in readState.
	it('lets the bot withdraw from a placed container', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = {
			main: "module.exports.loop = function () {"
				+ " var c = Game.creeps.W; if (!c) return;"
				+ " var s = c.room.find(FIND_STRUCTURES).find(function (o) { return o.structureType === 'container'; });"
				+ " if (s && c.withdraw(s, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) c.moveTo(s);"
				+ " };"
		};
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.placeMapObjects([{ room: 'W0N0', structures: [
				{ type: 'container', x: 20, y: 20, store: { energy: 500 } }
			] }]);
			await world.addCreep({ room: 'W0N0', x: 21, y: 20, name: 'W', body: ['carry', 'move'] });
			await world.start();
			await world.tick();
			await world.tick();
			const state = await world.readState();
			assert.strictEqual(state.creeps.W.store.energy, 50, 'creep withdrew a full carry part');
			const container = state.objects.find(function (o) { return o.type === 'container'; });
			assert.strictEqual(container.store.energy, 450, 'the energy came out of the container');
		} finally {
			world.stop();
		}
	});

	// Parity with the mockup driver's KEEPER_FIRST_SPAWN_DELAY: a loaded lair
	// produces its first keeper within a few ticks, not after a full
	// ENERGY_REGEN_TIME cycle. The keeper is the engine's own NPC.
	it('keeper lair spawns its keeper within a few ticks', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = { main: 'module.exports.loop = function () {};' };
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.placeMapObjects([{ room: 'W0N0', structures: [
				{ type: 'keeperLair', x: 42, y: 40 }
			] }]);
			await world.start();
			let keeper = null;
			for (let i = 0; i < 10 && !keeper; i++) {
				await world.tick();
				const state = await world.readState();
				keeper = Object.values(state.hostileCreeps).find(function (c) { return c.user === '3'; }) || null;
			}
			assert.ok(keeper, 'a Source Keeper creep appeared within 10 ticks');
		} finally {
			world.stop();
		}
	});

	// --- enemy bots ------------------------------------------------------

	// Provisioning contracts first: addEnemyBot creates the user, its code and
	// its Spawn1 (plus the claim, in an unowned room) without ever touching the
	// sandbox — these run even without --experimental-vm-modules.

	// Parity port of test/integration/dojoWorld.test.js "enemy creep appears in
	// hostileCreeps and not creeps" — the mockup behavioral spec for addEnemyBot.
	it('enemy creep appears in hostileCreeps and not creeps', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = { main: 'module.exports.loop = function () {};' };
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			const enemyBot = await world.addEnemyBot({
				username: 'enemyReviewTest',
				room: 'W0N0',
				x: 40,
				y: 2,
				modules: { main: 'module.exports.loop = function () {};' }
			});
			await world.addCreep({ room: 'W0N0', x: 40, y: 25, name: 'ET', body: ['move'], user: enemyBot.id });
			const state = await world.readState();
			assert.ok(state.hostileCreeps.ET, 'ET should appear in hostileCreeps');
			assert.strictEqual(state.hostileCreeps.ET.user, enemyBot.id);
			assert.strictEqual(state.creeps.ET, undefined, 'ET must not appear in creeps');
		} finally {
			world.stop();
		}
	});

	// An enemy placed in a room nobody owns gets the room claimed for it (the
	// mirror of addMainBot's home-room bootstrap); in the bot's own room only
	// the spawn goes in (covered by the tests above and below).
	it('claims an unowned room for the enemy', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = { main: 'module.exports.loop = function () {};' };
		try {
			await world.createRoomsFromMaps([
				{ room: 'W0N0', terrain: flatRoom(), structures: [] },
				{ room: 'W1N0', terrain: flatRoom(), structures: [] }
			]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			const enemyBot = await world.addEnemyBot({
				room: 'W1N0',
				x: 25,
				y: 25,
				modules: { main: 'module.exports.loop = function () {};' }
			});
			const state = await world.readState();
			const controller = state.objects.find(function (o) { return o.type === 'controller' && o.room === 'W1N0'; });
			assert.ok(controller, 'W1N0 has a controller');
			assert.strictEqual(controller.user, enemyBot.id, 'the unowned room is claimed for the enemy');
			const spawn = state.objects.find(function (o) { return o.type === 'spawn' && o.room === 'W1N0'; });
			assert.ok(spawn, 'the enemy got its Spawn1');
			assert.strictEqual(spawn.user, enemyBot.id);
		} finally {
			world.stop();
		}
	});

	// Enemy instances are wired up in start(); a mid-run addEnemyBot would
	// yield a spawn with a permanently inert bot — fail loudly instead.
	it('rejects addEnemyBot after start() instead of leaving an inert enemy', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = { main: 'module.exports.loop = function () {};' };
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.start();
			await assert.rejects(
				function () {
					return world.addEnemyBot({ room: 'W0N0', x: 40, y: 2,
						modules: { main: 'module.exports.loop = function () {};' } });
				},
				/after start/
			);
		} finally {
			world.stop();
		}
	});

	// Execution contracts: these boot each enemy's sandboxed PlayerInstance,
	// which compiles ES modules via vm.SourceTextModule — a node API that only
	// exists under --experimental-vm-modules. Self-skip without it so the
	// documented plain invocation stays green.
	describe('enemy code execution', function () {
		if (typeof vm.SourceTextModule === 'undefined') {
			it('enemy execution tests (skipped: vm.SourceTextModule is unavailable — rerun with NODE_OPTIONS=--experimental-vm-modules)', function () {
				this.skip();
			});
			return;
		}

		// Sandbox execution end to end: the enemy's main runs every tick, its
		// move intents reach scratch, and the room processor applies them.
		it('runs enemy code in a sandbox and its intents take effect', async function () {
			const XXScreepsWorld = require('../../src/xxscreepsWorld');
			const world = new XXScreepsWorld();
			await world.reset();
			world.modules = { main: 'module.exports.loop = function () {};' };
			try {
				await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
				await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
				const enemyBot = await world.addEnemyBot({
					room: 'W0N0',
					x: 40,
					y: 2,
					modules: { main: 'module.exports.loop = function () { for (const name in Game.creeps) Game.creeps[name].move(LEFT); };' }
				});
				await world.addCreep({ room: 'W0N0', x: 30, y: 25, name: 'E', body: ['move'], user: enemyBot.id });
				await world.start();
				await world.tick();
				await world.tick();
				await world.tick();
				const state = await world.readState();
				assert.ok(state.hostileCreeps.E, 'enemy creep still exists');
				assert.ok(state.hostileCreeps.E.x < 30,
					'enemy creep moved left from x=30, got x=' + state.hostileCreeps.E.x);
			} finally {
				world.stop();
			}
		});

		// Main bot and enemy act in the same run, and error capture stays
		// main-bot-only (mockup parity): the enemy's throw never reaches
		// takeBotErrors while the main bot's does. Both loops move-then-throw —
		// intents saved before a loop error still publish, so movement doubles
		// as proof the throwing loops really ran.
		it('main bot and enemy coexist; enemy errors stay out of takeBotErrors', async function () {
			const XXScreepsWorld = require('../../src/xxscreepsWorld');
			const world = new XXScreepsWorld();
			await world.reset();
			world.modules = {
				main: "module.exports.loop = function () { if (Game.creeps.M) Game.creeps.M.move(RIGHT); throw new Error('main boom'); };"
			};
			try {
				await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
				await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
				await world.addCreep({ room: 'W0N0', x: 20, y: 10, name: 'M', body: ['move'] });
				const enemyBot = await world.addEnemyBot({
					room: 'W0N0',
					x: 40,
					y: 2,
					modules: { main: "module.exports.loop = function () { for (const name in Game.creeps) Game.creeps[name].move(LEFT); throw new Error('enemy boom'); };" }
				});
				await world.addCreep({ room: 'W0N0', x: 30, y: 40, name: 'E', body: ['move'], user: enemyBot.id });
				await world.start();
				await world.tick();
				await world.tick();
				const state = await world.readState();
				assert.ok(state.creeps.M.x > 20, 'main creep moved right from x=20, got x=' + state.creeps.M.x);
				assert.ok(state.hostileCreeps.E.x < 30, 'enemy creep moved left from x=30, got x=' + state.hostileCreeps.E.x);
				const errors = world.takeBotErrors();
				assert.ok(errors.some(function (e) { return e.indexOf('main boom') !== -1; }),
					'main bot errors surface in takeBotErrors, got: ' + JSON.stringify(errors));
				assert.ok(!errors.some(function (e) { return e.indexOf('enemy boom') !== -1; }),
					'enemy errors stay out of takeBotErrors, got: ' + JSON.stringify(errors));
			} finally {
				world.stop();
			}
		});
	});

	// --- recording / replay parity (M4) ----------------------------------

	// The xxscreeps half of the cross-engine event-diff regression: the same
	// example, recording, and pinned timeline as
	// test/integration/eventParity.test.js — the two suites together are the
	// engine parity diff.
	it('records the event-parity example with the pinned cross-engine timeline', async function () {
		const { loadRecording } = require('../../src/recording');
		const { extractTimeline, EXPECTED_TIMELINE } = require('../../examples/event-parity/timeline');
		const result = await runScenario(
			path.join(__dirname, '..', '..', 'examples', 'event-parity'),
			{ record: true, runExpect: true });
		console.log('\tevent-parity (xxscreeps): ' + result.endReason + ' after ' + result.ticks + ' ticks');
		assert.strictEqual(result.endReason, 'maxTicks', 'runs the full window, got ' + result.endReason);
		assert.ok(result.test.passed, 'scenario expect() should pass: ' + result.test.message);
		const recording = loadRecording(result.recordingPath);
		assert.strictEqual(recording.frames.length, 7, 'initial frame + one per tick');
		assert.deepStrictEqual(extractTimeline(recording), EXPECTED_TIMELINE,
			'xxscreeps timeline must match the mockup-pinned contract');
	});

	// Driver-level contract for the frame fields the replay renderers read:
	// actionLog in the mockup's {action: {x,y}} shape (say as
	// {message,isPublic}), creep body/storeCapacity, and the per-room event
	// log — with tick-accurate staleness: the engine keeps `#actionLog`
	// entries for ~10 ticks and `#eventLog` until the room next processes, so
	// the frame after an idle tick must not replay old actions or events.
	it('captureFrame carries normalized actionLog, saying, and the room event log', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = {
			main: "module.exports.loop = function () {"
				+ " Memory.t = (Memory.t || 0) + 1;"
				+ " var c = Game.creeps.H; if (!c || Memory.t > 1) return;"
				+ " c.harvest(c.pos.findClosestByRange(FIND_SOURCES));"
				+ " c.say('yo', true);"
				+ " };"
		};
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.placeMapObjects([{ room: 'W0N0', structures: [], sources: [{ x: 25, y: 20 }] }]);
			await world.addCreep({ room: 'W0N0', x: 24, y: 20, name: 'H', body: ['work', 'carry'] });
			await world.start();
			await world.tick();
			let frame = await world.captureFrame();
			let doc = frame.objects.find(function (o) { return o.type === 'creep' && o.name === 'H'; });
			assert.deepStrictEqual(doc.actionLog.harvest, { x: 25, y: 20 }, 'harvest actionLog points at the source');
			assert.deepStrictEqual(doc.actionLog.say, { message: 'yo', isPublic: true }, 'say surfaces message and visibility');
			assert.strictEqual(doc.body.length, 2, 'creep doc carries its body');
			assert.strictEqual(doc.body[0].type, 'work');
			assert.strictEqual(doc.body[0].hits, 100);
			assert.strictEqual(doc.storeCapacity, 50, 'creep doc carries storeCapacity');
			const source = frame.objects.find(function (o) { return o.type === 'source'; });
			const harvested = (frame.eventLog.W0N0 || []).find(function (e) { return e.event === 5; });
			assert.ok(harvested, 'EVENT_HARVEST lands in the room event log, got: ' + JSON.stringify(frame.eventLog));
			assert.strictEqual(harvested.objectId, doc._id);
			assert.strictEqual(harvested.data.targetId, source._id);
			assert.strictEqual(harvested.data.amount, 2, 'one WORK part harvests 2');
			// two idle ticks: actions and events from tick 1 must age out
			await world.tick();
			await world.tick();
			frame = await world.captureFrame();
			doc = frame.objects.find(function (o) { return o.type === 'creep' && o.name === 'H'; });
			assert.ok(!doc.actionLog || (!doc.actionLog.harvest && !doc.actionLog.say),
				'stale actions do not replay, got: ' + JSON.stringify(doc.actionLog));
			assert.deepStrictEqual(frame.eventLog.W0N0, [], 'stale events do not replay');
		} finally {
			world.stop();
		}
	});

	// A room the processor SKIPS keeps its last-processed `#eventLog` in the
	// shard blob. A withdraw leaves no actionLog and schedules no wake, so the
	// room drops out of the process queue right after — the recorded frames
	// must report an empty log for it, not the tick-1 transfer forever.
	it('does not replay a stale event log for rooms the processor skipped', async function () {
		const XXScreepsWorld = require('../../src/xxscreepsWorld');
		const world = new XXScreepsWorld();
		await world.reset();
		world.modules = {
			main: "module.exports.loop = function () {"
				+ " Memory.t = (Memory.t || 0) + 1;"
				+ " var c = Game.creeps.W; if (!c || Memory.t > 1) return;"
				+ " var s = c.room.find(FIND_STRUCTURES).find(function (o) { return o.structureType === 'container'; });"
				+ " if (s) c.withdraw(s, RESOURCE_ENERGY);"
				+ " };"
		};
		try {
			await world.createRoomsFromMaps([{ room: 'W0N0', terrain: flatRoom(), structures: [] }]);
			await world.addMainBot({ room: 'W0N0', x: 5, y: 2 });
			await world.placeMapObjects([{ room: 'W0N0', structures: [
				{ type: 'container', x: 20, y: 20, store: { energy: 100 } }
			] }]);
			await world.addCreep({ room: 'W0N0', x: 21, y: 20, name: 'W', body: ['carry'] });
			await world.start();
			await world.tick();
			let frame = await world.captureFrame();
			assert.ok((frame.eventLog.W0N0 || []).some(function (e) { return e.event === 12; }),
				'EVENT_TRANSFER lands in the room event log, got: ' + JSON.stringify(frame.eventLog));
			await world.tick();
			await world.tick();
			frame = await world.captureFrame();
			assert.deepStrictEqual(frame.eventLog.W0N0, [],
				'a skipped room reports an empty event log, not its last-processed one');
		} finally {
			world.stop();
		}
	});
});
