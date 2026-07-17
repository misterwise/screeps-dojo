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
});
