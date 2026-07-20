'use strict';

// XXScreepsWorld: second engine backend (issue #1, milestone M2) — runs
// scenarios on xxscreeps (https://github.com/laverdet/xxscreeps) fully
// in-process: no Docker, no child processes, dramatically faster per tick.
// It implements the engine driver contract documented atop src/dojoWorld.js
// and is selected via DOJO_ENGINE=xxscreeps (src/drivers.js).
//
// Engines are complementary, not interchangeable: mockup = vanilla fidelity,
// xxscreeps = fast iteration. Scenarios opt in with `engines: ['mockup',
// 'xxscreeps']`; without the tag they stay mockup-only.
//
// How it works, in one breath: map JSON becomes an in-memory shard (terrain
// blob + room blobs over xxscreeps' `local://` storage), the main bot's
// modules are compiled once with vm.runInThisContext and driven through the
// same driver runtime xxscreeps' own sandboxes embed, and each world tick is
// "run the player, then run the room/shard processors" — the player MUST run
// first, before the processors, because its intents land in scratch where the
// room processor drains them (same invariant as xxscreeps' PlayerInstance).
//
// Two engine-imposed limits worth knowing about:
// - xxscreeps is ESM; dojo is CommonJS. Everything is loaded with dynamic
//   import() from the async lifecycle methods (reset), never the constructor.
// - The driver runtime keeps per-player state at module scope, so one process
//   hosts exactly ONE in-process player: the main bot. Enemy bots each get a
//   PlayerInstance-managed sandbox instead — a separate vm context with its
//   own fresh driver runtime — which needs node's --experimental-vm-modules
//   flag (guarded in start(), so enemy-free runs never require it).
//
// Scope (M3: setup parity): every structure type the importer can emit
// (KNOWN_STRUCTURES in roomToMap.js) plus sources, minerals, creeps and
// flags; single/multi room maps with sealed exits; memory/segment seeding;
// console + error capture; evalInBot; and enemy bots whose code runs in
// per-user sandboxes. Recording capture is minimal (frames carry objects but
// no event log/visuals) — replay parity is a later PR. Unknown structure
// types still fail loudly rather than load half-broken.
const fs = require('fs');
const path = require('path');
const util = require('util');
const vm = require('vm');
const EventEmitter = require('events');
const { parseTerrain, serializeFlags, validateEdges, autoMirror } = require('./mapFormat');

// Same user-id conventions as the vanilla engine: '2' Invader, '3' Source
// Keeper. The main bot gets '100' (xxscreeps' own test shard does the same).
const BOT_USER_ID = '100';
const NPC_USERS = { 1: 'Screeps', 2: 'Invader', 3: 'Source Keeper' };
const NPC_USER_IDS = { invader: '2', sourceKeeper: '3' };
const KCPU = 100; // per-tick CPU credit, engine/runner/instance.ts `kCPU`
// Ticks after load until a keeper lair (loaded without an explicit
// nextSpawnTime) produces its FIRST source keeper — same constant and
// rationale as the mockup driver: the engine's own default is a full
// ENERGY_REGEN_TIME (300), far too long for a combat sandbox. Respawn
// after a keeper dies still follows the engine's normal 300-tick cycle.
const KEEPER_FIRST_SPAWN_DELAY = 5;

// --- engine loading ---------------------------------------------------

// The xxscreeps package is an OPTIONAL peer: mockup-only users never need it
// and nothing here loads unless DOJO_ENGINE=xxscreeps is selected. Resolution:
// a resolvable `xxscreeps` package wins (npm-installed or linked); otherwise
// XXSCREEPS_DIR must point at a built checkout, which gets symlinked into
// node_modules so the package can resolve its own bare `xxscreeps/...`
// imports. The loaded module table is memoized — the engine registers global
// hooks and a node loader, none of which can be registered twice.
let enginePromise = null;

function engineDirFromEnv() {
	const dir = process.env.XXSCREEPS_DIR;
	if (!dir) {
		throw new Error("cannot load the xxscreeps engine: no 'xxscreeps' package is installed and "
			+ 'XXSCREEPS_DIR is not set. Point XXSCREEPS_DIR at a built xxscreeps checkout '
			+ '(git clone https://github.com/laverdet/xxscreeps && npm install && npm run build), '
			+ 'or npm-install/link the package. Note the xxscreeps engine runs host-side, not in Docker.');
	}
	// Accept either the checkout root (monorepo: packages/xxscreeps) or the
	// package directory itself.
	const monorepoPackage = path.join(dir, 'packages', 'xxscreeps');
	const packageDir = fs.existsSync(path.join(monorepoPackage, 'package.json')) ? monorepoPackage : dir;
	if (!fs.existsSync(path.join(packageDir, 'package.json'))) {
		throw new Error('XXSCREEPS_DIR does not look like an xxscreeps checkout (no package.json): ' + dir);
	}
	if (!fs.existsSync(path.join(packageDir, 'dist', 'config', 'mods.js'))) {
		throw new Error('xxscreeps checkout is not built (missing dist/): run `npm install && npm run build` in ' + dir);
	}
	return packageDir;
}

async function importLoader() {
	// `xxscreeps/config/mods.js` registers the node loader that serves the
	// virtual `xxscreeps:mods/*` specifiers — it must load before anything
	// that touches mods, and everything touches mods.
	try {
		return await import('xxscreeps/config/mods.js');
	} catch (error) {
		if (error.code !== 'ERR_MODULE_NOT_FOUND' || String(error.message).indexOf("'xxscreeps'") === -1) throw error;
		const packageDir = engineDirFromEnv();
		// Symlink the checkout into node_modules so bare `xxscreeps/...`
		// specifiers resolve from here on (including the engine's own
		// self-references). package.json is never touched, and a bare host
		// checkout (no node_modules at all) works too.
		const nodeModules = path.join(__dirname, '..', 'node_modules');
		fs.mkdirSync(nodeModules, { recursive: true });
		const link = path.join(nodeModules, 'xxscreeps');
		try {
			fs.symlinkSync(packageDir, link, 'dir');
		} catch (linkError) {
			if (linkError.code !== 'EEXIST') throw linkError;
			// a leftover link from an earlier XXSCREEPS_DIR must not silently
			// win over the current env — repoint it when the target moved
			let target = null;
			try { target = fs.readlinkSync(link); } catch (e) { /* not a symlink — a real install wins */ }
			if (target !== null && path.resolve(path.dirname(link), target) !== path.resolve(packageDir)) {
				fs.unlinkSync(link);
				fs.symlinkSync(packageDir, link, 'dir');
			}
		}
		return import('xxscreeps/config/mods.js');
	}
}

async function loadEngine() {
	await importLoader();
	// Simulate runs main + worker + runner logic in one process; load every
	// slot each service would (same set xxscreeps' own test harness loads,
	// plus mods/driver whose runner connectors the in-process player needs).
	await import('xxscreeps:mods/game');
	await import('xxscreeps:mods/main');
	await import('xxscreeps:mods/processor');
	await import('xxscreeps:mods/driver');

	const [
		configModule, Runtime, pathfinder, db, dbAsync, RoomSchema, User, Code,
		processorIndex, processorModel, processorRoom, processorShard, runner,
		runnerInstance, runnerModel,
		game, MapSchema, gameObject, position, roomIndex, roomModule,
		sector, terrain, constants, schemaWrite, hookUtil, utility,
		spawnMod, extensionMod, wallMod, creepMod, sourceMod, mineralMod,
		controllerMod, controllerProcessor, structureMod,
		towerMod, rampartMod, containerMod, storageMod, linkMod, terminalMod,
		labMod, factoryMod, powerSpawnMod, nukerMod, observerMod, roadMod,
		extractorMod, keeperLairMod, invaderCoreMod,
		ruinMod, constructionSiteMod, resourceMod,
		flagMod, flagGame, flagModel, memoryMod, memoryModel
	] = await Promise.all([
		import('xxscreeps/config/index.js'),
		import('xxscreeps/driver/runtime/index.js'),
		import('xxscreeps/driver/pathfinder/pathfinder.js'),
		import('xxscreeps/engine/db/index.js'),
		import('xxscreeps/engine/db/async.js'),
		import('xxscreeps/engine/db/room.js'),
		import('xxscreeps/engine/db/user/index.js'),
		import('xxscreeps/engine/db/user/code.js'),
		import('xxscreeps/engine/processor/index.js'),
		import('xxscreeps/engine/processor/model.js'),
		import('xxscreeps/engine/processor/room.js'),
		import('xxscreeps/engine/processor/shard.js'),
		import('xxscreeps/engine/runner/index.js'),
		import('xxscreeps/engine/runner/instance.js'),
		import('xxscreeps/engine/runner/model.js'),
		import('xxscreeps/game/index.js'),
		import('xxscreeps/game/map.js'),
		import('xxscreeps/game/object.js'),
		import('xxscreeps/game/position.js'),
		import('xxscreeps/game/room/index.js'),
		import('xxscreeps/game/room/room.js'),
		import('xxscreeps/game/room/sector.js'),
		import('xxscreeps/game/terrain.js'),
		import('xxscreeps/game/constants/index.js'),
		import('xxscreeps/schema/write.js'),
		import('xxscreeps/utility/hook.js'),
		import('xxscreeps/utility/utility.js'),
		import('xxscreeps/mods/spawn/spawn.js'),
		import('xxscreeps/mods/spawn/extension.js'),
		import('xxscreeps/mods/defense/wall.js'),
		import('xxscreeps/mods/creep/creep.js'),
		import('xxscreeps/mods/source/source.js'),
		import('xxscreeps/mods/mineral/mineral.js'),
		import('xxscreeps/mods/controller/controller.js'),
		import('xxscreeps/mods/controller/processor.js'),
		import('xxscreeps/mods/structure/structure.js'),
		import('xxscreeps/mods/defense/tower.js'),
		import('xxscreeps/mods/defense/rampart.js'),
		import('xxscreeps/mods/resource/container.js'),
		import('xxscreeps/mods/logistics/storage.js'),
		import('xxscreeps/mods/logistics/link.js'),
		import('xxscreeps/mods/market/terminal.js'),
		import('xxscreeps/mods/chemistry/lab.js'),
		import('xxscreeps/mods/factory/factory.js'),
		import('xxscreeps/mods/powerspawn/powerspawn.js'),
		import('xxscreeps/mods/nuker/nuker.js'),
		import('xxscreeps/mods/observer/observer.js'),
		import('xxscreeps/mods/road/road.js'),
		import('xxscreeps/mods/mineral/extractor.js'),
		import('xxscreeps/mods/source/keeper-lair.js'),
		import('xxscreeps/mods/invader/invader-core.js'),
		import('xxscreeps/mods/structure/ruin.js'),
		import('xxscreeps/mods/construction/construction-site.js'),
		import('xxscreeps/mods/resource/resource.js'),
		import('xxscreeps/mods/flag/flag.js'),
		import('xxscreeps/mods/flag/game.js'),
		import('xxscreeps/mods/flag/model.js'),
		import('xxscreeps/mods/memory/memory.js'),
		import('xxscreeps/mods/memory/model.js')
	]);

	const X = {
		config: configModule.config,
		Runtime: Runtime,
		loadTerrain: pathfinder.loadTerrain,
		Database: db.Database, Shard: db.Shard,
		consumeSet: dbAsync.consumeSet, consumeSortedSet: dbAsync.consumeSortedSet,
		RoomSchema: RoomSchema,
		User: User, Code: Code,
		initializeIntentConstraints: processorIndex.initializeIntentConstraints,
		processor: processorModel,
		RoomProcessor: processorRoom.RoomProcessor,
		runShardTickProcessors: processorShard.runShardTickProcessors,
		runnerHooks: runner.hooks,
		PlayerInstance: runnerInstance.PlayerInstance,
		getConsoleChannel: runnerModel.getConsoleChannel,
		gameHooks: game.hooks,
		initializeGameEnvironment: game.initializeGameEnvironment,
		runOneShot: game.runOneShot,
		MapSchema: MapSchema,
		createObject: gameObject.create,
		RoomPosition: position.RoomPosition,
		Room: roomIndex.Room,
		flushUsers: roomModule.flushUsers,
		computeRoomMeta: sector.computeRoomMeta,
		TerrainWriter: terrain.TerrainWriter, packExits: terrain.packExits,
		C: constants,
		makeWriter: schemaWrite.makeWriter,
		acquireHookEffects: hookUtil.acquireHookEffects,
		clamp: utility.clamp, instantiate: utility.instantiate,
		createSpawn: spawnMod.create, StructureSpawn: spawnMod.StructureSpawn,
		createExtension: extensionMod.create,
		createWall: wallMod.create,
		// The owner-taking long tail shares one factory shape: create(pos,
		// owner). Keyed by the map's structure type.
		ownedFactories: {
			tower: towerMod.create, rampart: rampartMod.create,
			storage: storageMod.create, link: linkMod.create,
			terminal: terminalMod.create, lab: labMod.create,
			factory: factoryMod.create, powerSpawn: powerSpawnMod.create,
			nuker: nukerMod.create, observer: observerMod.create
		},
		createContainer: containerMod.create,
		createRoad: roadMod.create,
		createExtractor: extractorMod.create,
		createKeeperLair: keeperLairMod.create,
		createInvaderCore: invaderCoreMod.create,
		createCreep: creepMod.create, Creep: creepMod.Creep,
		Source: sourceMod.Source,
		Mineral: mineralMod.Mineral,
		Ruin: ruinMod.Ruin,
		ConstructionSite: constructionSiteMod.ConstructionSite,
		Resource: resourceMod.Resource,
		StructureController: controllerMod.StructureController,
		controlledRoomKey: controllerProcessor.controlledRoomKey,
		checkActiveStructures: structureMod.checkActiveStructures,
		Flag: flagMod.Flag,
		flagWrite: flagGame.write,
		loadUserFlags: flagModel.loadUserFlags,
		saveUserFlagBlobForNextTick: flagModel.saveUserFlagBlobForNextTick,
		Memory: memoryMod,
		saveMemoryBlob: memoryModel.saveMemoryBlob,
		saveMemorySegmentBlob: memoryModel.saveMemorySegmentBlob
	};

	X.initializeGameEnvironment();
	X.initializeIntentConstraints();

	// Game.cpu for in-process runs (mirrors NodejsCPU in xxscreeps'
	// driver/sandbox/nodejs/runtime.ts). Registered on the host hook registry,
	// so it must guard on `data`: the processor constructs Game without a
	// payload.
	class InProcessCPU {
		// A true private field, like NodejsCPU's: an enumerable start marker
		// would leak a BigInt into Game.cpu and break the JSON.stringify(Game.cpu)
		// every stats-exporting bot does (vanilla's Game.cpu is plain numbers).
		#startTime = process.hrtime.bigint();
		constructor(data) {
			this.bucket = data.cpu.bucket;
			this.limit = data.cpu.limit;
			this.tickLimit = data.cpu.tickLimit;
		}
		getHeapStatistics() { return {}; }
		getUsed() { return Number(process.hrtime.bigint() - this.#startTime) / 1e6; }
		halt() { throw new Error('`halt` is not supported in-process'); }
	}
	X.gameHooks.register('gameInitializer', function (game, data) {
		if (data && data.cpu) game.cpu = new InProcessCPU(data);
	});

	return X;
}

// The driver runtime keeps per-player state at module scope (`me`, the global
// `require`/`Memory`, ...), so this process hosts exactly one in-process
// player at a time. Sequential scenario runs are fine — stop() releases it.
let activeUserId = null;

// xxscreeps stores Memory (and segments) as UTF-16 blobs.
function utf16Blob(string) {
	const codes = new Uint16Array(string.length);
	for (let i = 0; i < string.length; i++) codes[i] = string.charCodeAt(i);
	return new Uint8Array(codes.buffer);
}

// `Runtime.initialize` repoints the host console at the player's console
// buffer. Keep both method sets and swap the player's in only while player
// code runs, so harness output stays on the terminal.
function makeConsoleSwapper() {
	const keys = ['log', 'logUnsafe', 'warn', 'error', 'dir', 'trace', 'assert'];
	const host = new Map(keys.map(function (key) { return [key, console[key]]; }));
	let bot = null;
	function apply(methods) {
		for (const [key, value] of methods) {
			if (value === undefined) delete console[key];
			else console[key] = value;
		}
	}
	return {
		captureBot: function () { bot = new Map(keys.map(function (key) { return [key, console[key]]; })); apply(host); },
		toBot: function () { apply(bot); },
		toHost: function () { apply(host); }
	};
}

// Enemy console frames arrive over the shard's console pubsub channel (the
// same one xxscreeps' backend tails). Runtime errors (fd 2) are worth the
// terminal noise — a silently wedged enemy makes combat scenarios lie —
// ordinary logs (fd 1) are the enemy's own business. 'Script was disposed'
// is the runner's teardown notice, not a bot error, and a repeating error
// prints once, not once per tick (both same as _dispatchConsole).
function makeEnemyErrorLogger(username) {
	let lastError = null;
	return function (payload) {
		let frames = null;
		try { frames = JSON.parse(payload); } catch (e) { /* not JSON — surface raw below */ }
		if (!Array.isArray(frames)) frames = [{ fd: 2, data: String(payload) }];
		for (const frame of frames) {
			if (frame.fd === 2 && frame.data !== undefined && frame.data !== 'Script was disposed') {
				const s = String(frame.data);
				if (s === lastError) continue;
				lastError = s;
				console.error('[' + username + '] ' + s);
			}
		}
	};
}

class XXScreepsWorld {
	constructor() {
		this.bot = null;        // main bot facade (EventEmitter with a 'console' event)
		this.botUserId = null;
		this.modules = null;    // set by the runner before setup() runs
		this._x = null;         // engine module table (loaded in reset)
		this._db = null;
		this._shard = null;
		this._world = null;
		this._maps = null;      // sealed scenario maps (terrain rows kept for captureTerrain)
		this._player = null;    // in-process runtime driver (built in start)
		this._playerStack = null;
		this._botErrors = [];
		this._lastBotError = null;
		this._pendingEval = [];
		this._evalCounter = 0;
		this._flags = {};       // userId -> { name -> Flag } (our seeded flags)
		this._lastCpu = null;
		this._roomInstances = new Map(); // processor's cross-tick room cache
		this._lastRoomEvents = new Map(); // roomName -> last tick's event log (captured in _processTick)
		this._spawnIndex = 2;   // map-defined spawns get Spawn2, Spawn3... (Spawn1 = the bot's)
		this._enemies = [];     // { userId, username, instance, unlisten } per addEnemyBot
	}

	// --- lifecycle -------------------------------------------------------

	async reset() {
		if (enginePromise === null) enginePromise = loadEngine();
		this._x = await enginePromise;
		this._x.Memory.initialize(null);
	}

	// Builds the in-process player. Runs AFTER setup() (the runner guarantees
	// it), so the bot user, its code, seeded memory and flags all exist.
	async start() {
		const X = this._x;
		if (!this.bot) throw new Error('start: add the main bot first');
		if (activeUserId !== null) {
			throw new Error("in-process runner already hosts user '" + activeUserId
				+ "'; a previous world was not stopped");
		}
		activeUserId = this.botUserId;

		// Runner-side connectors (memory, flags, segments, ...) — the same set
		// xxscreeps' PlayerInstance acquires; they only use `shard` and `userId`.
		const stack = new DisposableStack();
		this._playerStack = stack;
		const playerRef = { shard: this._shard, world: this._world, userId: this.botUserId };
		const connectors = await X.acquireHookEffects(stack, X.runnerHooks.map('runnerConnector', function (hook) { return hook(playerRef); }));
		const initialize = connectors.map(function (c) { return c.initialize; }).filter(Boolean);
		this._refresh = connectors.map(function (c) { return c.refresh; }).filter(Boolean);
		this._save = connectors.map(function (c) { return c.save; }).filter(Boolean).reverse();

		const initPayload = {
			userId: this.botUserId,
			shardName: this._shard.name,
			terrainBlob: this._world.terrainBlob,
			codeBlob: await X.Code.loadBlobs(this._db, this.botUserId, 'main')
		};
		await Promise.all(initialize.map(function (fn) { return fn(initPayload); }));

		// Boot the driver runtime in-process: player modules are compiled with
		// vm.runInThisContext (V8 optimizes them like host code). ES-module
		// player bundles would need an async compiler — dojo bots are flat
		// CommonJS modules, which is exactly what this supports.
		this._swapper = makeConsoleSwapper();
		const evaluate = function (source, filename) { return new vm.Script(source, { filename: filename }).runInThisContext(); };
		const compiler = {
			compile: function () { throw new Error('ES module player code is not supported in-process'); },
			evaluate: function () { throw new Error(); }
		};
		try {
			X.Runtime.initialize(compiler, evaluate, initPayload);
			// Runtime.initialize runs the runtimeConnector initialize hooks only
			// on its FIRST call per process, then nulls them. Re-run them
			// explicitly so scenario runs past the first get fresh
			// Memory/flags/globals. (The very first run therefore executes them
			// twice — they are idempotent blob loads, so that's harmless.)
			for (const fn of X.gameHooks.map('runtimeConnector', function (hook) { return hook.initialize; })) {
				if (fn) fn(initPayload);
			}
		} finally {
			this._swapper.captureBot();
		}

		this._bucket = X.config.runner.cpu.bucket;
		this._seenUsers = new Set();

		// The processor only touches rooms in its per-tick queue. Mirror the
		// main service's boot — every room gets one initial processing pass —
		// so NPC-only and empty rooms exist to the engine from tick one.
		await this._shard.scratch.zAdd(X.processor.activeRoomsKey,
			this._maps.map(function (map) { return [0, map.room]; }));

		// Enemy bots: one PlayerInstance each — the same object xxscreeps' real
		// runner service drives. 'unsafe' picks the node-vm sandbox (isolated-vm
		// is a native build tied to the checkout's install; node's vm needs only
		// builtins), which still gives every enemy a fresh copy of the driver
		// runtime so its module-scope player state cannot collide with the
		// in-process main bot. The sandbox compiles ES modules with
		// vm.SourceTextModule, which only exists under a node flag — and only
		// builds on the instance's first run(), so guard here with a clear
		// error instead of a deep vm TypeError mid-tick.
		if (this._enemies.length > 0) {
			if (typeof vm.SourceTextModule === 'undefined') {
				throw new Error('enemy bots on the xxscreeps engine need vm.SourceTextModule: '
					+ 'rerun with NODE_OPTIONS=--experimental-vm-modules');
			}
			X.config.runner.sandbox = 'unsafe';
			for (const enemy of this._enemies) {
				enemy.instance = await X.PlayerInstance.create(this._shard, this._world, enemy.userId);
				// Cheap debuggability: forward enemy runtime errors to the host
				// console tagged with the username. takeBotErrors stays
				// main-bot-only (mockup parity).
				enemy.unlisten = await X.getConsoleChannel(this._shard, enemy.userId)
					.listen(makeEnemyErrorLogger(enemy.username));
			}
		}
	}

	stop() {
		// The runner calls this synchronously (and repeatedly on error paths);
		// release the in-process player slot now, dispose storage best-effort.
		// Enemy teardown first: disconnect() severs the channels and disposes
		// the sandbox fire-and-forget, same posture as the shard disposal
		// below. Fields are nulled so a repeated stop() is a no-op.
		for (const enemy of this._enemies) {
			if (enemy.unlisten) { try { enemy.unlisten(); } catch (e) { /* best-effort */ } enemy.unlisten = null; }
			if (enemy.instance) { try { enemy.instance.disconnect(); } catch (e) { /* best-effort */ } enemy.instance = null; }
		}
		this._enemies = [];
		if (this._playerStack) {
			try { this._playerStack.dispose(); } catch (e) { /* connector cleanup is best-effort */ }
			this._playerStack = null;
		}
		if (activeUserId === this.botUserId) activeUserId = null;
		const shard = this._shard;
		const db = this._db;
		this._shard = null;
		this._db = null;
		if (shard) Promise.resolve().then(function () { return shard[Symbol.asyncDispose](); }).catch(function () { });
		if (db) Promise.resolve().then(function () { return db[Symbol.asyncDispose](); }).catch(function () { });
	}

	async tick() {
		// Invariant carried over from xxscreeps' own architecture: every player
		// runs FIRST and publishes its intents to scratch, then the room
		// processors drain them. Reversing this silently loses every intent.
		// Order AMONG players is irrelevant — the processor drains all users
		// per room in one pass.
		await this._runPlayer();
		await this._runEnemies();
		await this._processTick();
	}

	// --- world building --------------------------------------------------

	// The four neighbouring room names for a room name like 'E29N39'. Same
	// coordinate conventions as the mockup driver (see dojoWorld.js).
	neighborRooms(roomName) {
		const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
		if (!m) return {};
		const hx = m[1] === 'E' ? Number(m[2]) : -Number(m[2]) - 1;
		const vy = m[3] === 'N' ? Number(m[4]) : -Number(m[4]) - 1;
		const col = function (h) { return h >= 0 ? 'E' + h : 'W' + (-h - 1); };
		const row = function (v) { return v >= 0 ? 'N' + v : 'S' + (-v - 1); };
		return {
			west: col(hx - 1) + row(vy),
			east: col(hx + 1) + row(vy),
			north: col(hx) + row(vy + 1),
			south: col(hx) + row(vy - 1)
		};
	}

	// Walls off (sets '#') any room border whose neighbour isn't also loaded —
	// keeps single-room and partially-loaded scenarios self-contained, same
	// failsafe as the mockup driver.
	sealExteriorExits(maps) {
		const loaded = new Set(maps.map(function (m) { return m.room; }));
		for (const map of maps) {
			if (!Array.isArray(map.terrain) || map.terrain.length !== 50) continue;
			const nb = this.neighborRooms(map.room);
			const rows = map.terrain.map(function (r) { return r.split(''); });
			if (!loaded.has(nb.west)) for (let y = 0; y < 50; y++) rows[y][0] = '#';
			if (!loaded.has(nb.east)) for (let y = 0; y < 50; y++) rows[y][49] = '#';
			if (!loaded.has(nb.north)) for (let x = 0; x < 50; x++) rows[0][x] = '#';
			if (!loaded.has(nb.south)) for (let x = 0; x < 50; x++) rows[49][x] = '#';
			map.terrain = rows.map(function (r) { return r.join(''); });
		}
	}

	async createRoomsFromMaps(maps, options) {
		const X = this._x;
		const mismatches = validateEdges(maps);
		if (mismatches.length > 0) {
			if (options && options.autoMirror) {
				autoMirror(maps);
			} else {
				throw new Error('map edge mismatches: ' + JSON.stringify(mismatches)
					+ ' (pass { autoMirror: true } to fix automatically)');
			}
		}
		if (!options || options.sealExteriorExits !== false) {
			this.sealExteriorExits(maps);
		}
		this._maps = maps;

		// Terrain + a controller per room. Controllers exist from the start —
		// unowned, level 0 — and get claimed/levelled later (addMainBot /
		// applyMapControllers), mirroring the mockup driver's ordering. A map
		// with no controller gets one at (0,0), the border wall corner.
		const rooms = [];
		for (const map of maps) {
			const writer = new X.TerrainWriter();
			for (const tile of parseTerrain(map.terrain)) {
				writer.set(tile.x, tile.y, tile.type === 'wall' ? X.C.TERRAIN_MASK_WALL : X.C.TERRAIN_MASK_SWAMP);
			}
			const room = new X.Room();
			room.name = map.room;
			room['#user'] = null;
			room['#level'] = 0;
			// Quiet NPC invasions: xxscreeps' invader generator raids a room once
			// its cumulative harvest exceeds `#invaderEnergyTarget` (falsy → the
			// vanilla 100k goal; later goals randomize), so any long harvesting
			// scenario eventually gets raided — noise, not fidelity. Scenarios
			// author their hostiles explicitly (enemy bots, invader cores);
			// pushing the target to int32 max keeps the engine's own trigger
			// permanently unsatisfied. The mockup needs no equivalent: vanilla
			// schedules invasions from a backend cronjob the mockup never runs.
			room['#invaderEnergyTarget'] = 0x7fffffff;
			const structuresController = (map.structures || []).find(function (entry) {
				return entry.type === 'controller';
			});
			const controller = map.controller || structuresController || { x: 0, y: 0 };
			room['#insertObject'](X.createObject(new X.StructureController(),
				new X.RoomPosition(controller.x, controller.y, map.room)));
			room['#flushObjects'](null);
			X.flushUsers(room);
			rooms.push({ room: room, writer: writer });
		}

		// World terrain blob + pathfinder, then a fresh in-memory shard. The
		// `local://` stores are process-wide singletons, so flush them — a
		// previous scenario in this mocha process may have left state behind.
		const terrainMap = new Map(rooms.map(function (entry) {
			return [entry.room.name, {
				info: { exits: X.packExits(entry.writer), terrain: entry.writer },
				meta: X.computeRoomMeta(entry.room.name)
			}];
		}));
		const terrainBlob = X.makeWriter(X.MapSchema.schema)(terrainMap);
		this._world = new X.MapSchema.World('shard0', terrainBlob);
		X.loadTerrain(this._world);

		this._db = await X.Database.connect({ data: 'local://data', pubsub: 'local://pubsub' });
		this._shard = await X.Shard.connectWith(this._db, {
			name: 'shard0', data: 'local://keyval', pubsub: 'local://pubsub', scratch: 'local://scratch'
		});
		await Promise.all([this._db.data.flushdb(), this._shard.data.flushdb(), this._shard.scratch.flushdb()]);

		this._shard.time = 0;
		await this._shard.data.set('terrain', terrainBlob);
		await this._shard.data.set('time', 0);
		await this._shard.data.sAdd('rooms', maps.map(function (m) { return m.room; }));
		for (const entry of rooms) {
			await this._shard.saveRoom(entry.room.name, 0, entry.room);
			// both slots of the double-buffered room blob must be valid
			await this._shard.copyRoomFromPreviousTick(entry.room.name, 1);
		}
		for (const id of Object.keys(NPC_USERS)) {
			await X.User.create(this._db, id, NPC_USERS[id]);
		}
	}

	// Load a room, run `fn` against it in a one-shot game context, save it
	// back. This is the only way objects are inserted/mutated outside a tick
	// (the same load-mutate-flush-save sequence xxscreeps' test harness uses).
	async _pokeRoom(roomName, fn) {
		const X = this._x;
		if (!this._shard) throw new Error('no rooms yet — call createRoomsFromMaps first');
		const room = await this._shard.loadRoom(roomName, this._shard.time);
		X.runOneShot(this._world, room, this._shard.time, '', function () { fn(room); });
		room['#flushObjects'](null);
		const previousUsers = X.flushUsers(room);
		await this._shard.saveRoom(room.name, this._shard.time, room);
		await X.processor.updateUserRoomRelationships(this._shard, room, previousUsers);
		// The processor caches room instances across ticks; a poked room's blob
		// is newer than any cached instance, which the finalizer would otherwise
		// save right back over this mutation (same invalidation as simulate's
		// poke()). Matters for mid-run edits from a scenario's afterStart hook.
		this._roomInstances.delete(roomName);
	}

	// Read-only sibling of _pokeRoom: game context, no save.
	async _peekRoom(roomName, fn) {
		const X = this._x;
		if (!this._shard) throw new Error('no rooms yet — call createRoomsFromMaps first');
		const room = await this._shard.loadRoom(roomName, this._shard.time);
		let result;
		X.runOneShot(this._world, room, this._shard.time, '', function () { result = fn(room); });
		return result;
	}

	// Claim ritual (mirrors xxscreeps' controller-mod claim + updateRoomStatus):
	// set the controller's user, bump the room level, notify every object —
	// sources jump to owned capacity, structure activeness recomputes.
	_claimRoom(room, level, userId) {
		const X = this._x;
		const controller = room.controller;
		if (controller) {
			controller['#user'] = userId;
			controller['#downgradeTime'] = 0;
			controller['#progress'] = 0;
		}
		room['#level'] = level;
		room['#user'] = userId;
		for (const object of room['#immediateObjects']()) {
			object['#roomStatusDidChange'](level, userId);
		}
		X.checkActiveStructures(room);
	}

	async addMainBot(botOptions) {
		const X = this._x;
		const options = Object.assign({ username: 'dojo' }, botOptions);
		if (!this._shard) throw new Error('addMainBot: call createRoomsFromMaps first');

		this.botUserId = BOT_USER_ID;
		await X.User.create(this._db, this.botUserId, options.username);
		const modules = this.modules || {};
		await X.Code.saveContent(this._db, this.botUserId, 'main', new Map(Object.entries(modules)));

		// Bootstrap the home room: claim it at level 1 and place Spawn1 —
		// unless loadScenarioMaps is adopting a spawn the map already defines
		// on this very tile (the mockup's place-then-drop dance, minus the
		// dance: we simply never place the placeholder).
		const userId = this.botUserId;
		const self = this;
		await this._pokeRoom(options.room, function (room) {
			if (!options._adoptedMapSpawn) {
				room['#insertObject'](X.createSpawn(
					new X.RoomPosition(options.x, options.y, options.room), userId, 'Spawn1'));
			}
			self._claimRoom(room, 1, userId);
		});
		// claim() also registers the room in the user's controlled-rooms
		// scratch set; the refreshRoom processor hook re-adds it every tick,
		// but the runner reads it on tick 0 for Game.gcl/room-count payloads.
		await this._shard.scratch.sAdd(X.controlledRoomKey(userId), [options.room]);

		// The bot facade the runner talks to: an EventEmitter with the same
		// 'console' event shape as the mockup's User (logs array, results
		// array) and a console(expression) method feeding evalInBot. The
		// expressions execute inside the driver runtime on the next tick.
		this._botErrors = [];
		this._lastBotError = null;
		const bot = new EventEmitter();
		bot.id = this.botUserId;
		bot.console = function (expression) {
			self._pendingEval.push({ expr: expression, ack: 'eval' + (++self._evalCounter) });
			return Promise.resolve();
		};
		this.bot = bot;
		return bot;
	}

	// Returns and clears bot runtime errors captured since the last call.
	takeBotErrors() {
		if (!this._botErrors || this._botErrors.length === 0) return [];
		const out = this._botErrors.slice();
		this._botErrors.length = 0;
		return out;
	}

	// Overwrites the main bot's Memory blob. xxscreeps stores Memory as a
	// UTF-16 blob; the runtime's memory connector picks it up on init.
	async seedMemory(memory) {
		if (!this.botUserId) throw new Error('seedMemory: add the main bot first');
		const json = typeof memory === 'string' ? memory : JSON.stringify(memory);
		await this._x.saveMemoryBlob(this._shard, this.botUserId, utf16Blob(json));
	}

	// Seeds RawMemory segment contents. `segments` is a map of
	// segmentNumber -> string. The bot still selects active segments at runtime.
	async seedSegments(segments) {
		if (!this.botUserId) throw new Error('seedSegments: add the main bot first');
		for (const key of Object.keys(segments)) {
			const value = segments[key];
			await this._x.saveMemorySegmentBlob(this._shard, this.botUserId, Number(key),
				utf16Blob(typeof value === 'string' ? value : JSON.stringify(value)));
		}
	}

	// Provisions a second player: user + code + their Spawn1, and — when nobody
	// owns the room — the claim ritual too (the mirror of addMainBot's home
	// bootstrap). An enemy dropped into an already-owned room (the common
	// combat setup: enemy inside the bot's room) gets only the spawn;
	// _pokeRoom's updateUserRoomRelationships still registers the enemy's
	// intent/visible rooms, which is what schedules it. The code actually
	// RUNS: start() gives each enemy a sandboxed PlayerInstance, because the
	// in-process runtime can host only the main bot.
	//
	// Known engine divergence: xxscreeps ranks same-type structures for
	// activeness by controller distance without an owner filter (its
	// checkActiveStructures), so an enemy Spawn1 CLOSER to the controller
	// than the bot's spawn deactivates the bot's at RCL 1 — no energy refill.
	// Vanilla ranks only same-user structures. Until that's fixed upstream,
	// place enemy spawns farther from the controller than the bot's.
	async addEnemyBot(botOptions) {
		const X = this._x;
		const options = botOptions || {};
		if (!this._shard) throw new Error('addEnemyBot: call createRoomsFromMaps first');
		// Instances are wired up in start(); booting a sandbox mid-run is its
		// own project — fail loudly rather than hand a scenario's afterStart
		// hook a spawn with a permanently inert bot.
		if (this._playerStack) {
			throw new Error('addEnemyBot after start() is not supported by the xxscreeps engine yet '
				+ '— add enemies during setup');
		}
		// ids count '101' upward: '100' is the main bot, and ids of 1-2 chars
		// are NPC/system users to xxscreeps (`isSystemUser`)
		const userId = String(101 + this._enemies.length);
		const username = options.username || ('enemy' + (this._enemies.length + 1));
		await X.User.create(this._db, userId, username);
		await X.Code.saveContent(this._db, userId, 'main', new Map(Object.entries(options.modules || {})));
		const self = this;
		let claimed = false;
		await this._pokeRoom(options.room, function (room) {
			room['#insertObject'](X.createSpawn(
				new X.RoomPosition(options.x, options.y, options.room), userId, 'Spawn1'));
			if (room['#user'] == null) {
				self._claimRoom(room, 1, userId); // ends with checkActiveStructures
				claimed = true;
			} else {
				X.checkActiveStructures(room);
			}
		});
		// same controlled-rooms registration addMainBot does for the main bot
		if (claimed) await this._shard.scratch.sAdd(X.controlledRoomKey(userId), [options.room]);
		this._enemies.push({ userId: userId, username: username, instance: null, unlisten: null });
		return { id: userId };
	}

	// Removes the spawn(s) in a room — the counterpart of the bootstrap Spawn1.
	async removeSpawns(room) {
		const X = this._x;
		await this._pokeRoom(room, function (r) {
			for (const object of [...r['#immediateObjects']()]) {
				if (object instanceof X.StructureSpawn) r['#removeObject'](object);
			}
		});
	}

	// Inserts a spawn mid-run (the sandbox equivalent of a player placing
	// their first spawn).
	async addSpawn(spawnOptions) {
		const X = this._x;
		const userId = spawnOptions.user === undefined ? this.botUserId : this.resolveOwner(spawnOptions.user);
		if (!userId) throw new Error('addSpawn: no user (add the main bot first or pass user)');
		await this._pokeRoom(spawnOptions.room, function (room) {
			room['#insertObject'](X.createSpawn(
				new X.RoomPosition(spawnOptions.x, spawnOptions.y, spawnOptions.room),
				userId, spawnOptions.name || 'Spawn1'));
			X.checkActiveStructures(room);
		});
	}

	// Evaluates a console expression inside the main bot's runtime and returns
	// the result string. The expression executes during the NEXT tick, so this
	// advances the world by one tick. Same semantics as the mockup driver.
	async evalInBot(expression) {
		if (!this.bot) throw new Error('evalInBot: add the main bot first');
		const bot = this.bot;
		const resultPromise = new Promise(function (resolve) {
			function onConsole(logs, results) {
				if (results && results.length > 0) {
					bot.removeListener('console', onConsole);
					resolve(results[0]);
				}
			}
			bot.on('console', onConsole);
		});
		await this.bot.console(expression);
		await this.tick();
		return Promise.race([
			resultPromise,
			new Promise(function (unused, reject) {
				setTimeout(function () { reject(new Error('evalInBot: no result within 10s')); }, 10000);
			})
		]);
	}

	resolveOwner(owner) {
		if (owner === undefined || owner === null) return undefined;
		if (owner === 'me') {
			if (!this.botUserId) throw new Error("owner 'me' used before the main bot was added");
			return this.botUserId;
		}
		if (NPC_USER_IDS[owner]) return NPC_USER_IDS[owner];
		return String(owner);
	}

	// Map-provided values win over the factory defaults (mockup parity): hits
	// directly, store by replacing the factory-seeded contents with exactly
	// the map's amounts. Other imported fields (hitsMax, notifyWhenAttacked,
	// ticksToDecay, ...) are derived or unmodelled on this engine and are
	// ignored.
	_applyStructureAttrs(object, structure) {
		if (structure.hits !== undefined) object.hits = structure.hits;
		if (structure.store !== undefined && object.store !== undefined) {
			for (const [type, amount] of [...object.store['#entries']()]) {
				if (amount > 0) object.store['#subtract'](type, amount);
			}
			for (const type of Object.keys(structure.store)) {
				// A store reports resources it cannot hold via a null capacity
				// (e.g. minerals in a tower). Fail loudly: '#add' does not
				// check, and a wrong-type add silently corrupts the store.
				if (object.store.getCapacity(type) === null) {
					throw new Error("map store for a " + structure.type + " at ("
						+ structure.x + "," + structure.y + ") holds '" + type
						+ "', which that structure cannot store on the xxscreeps engine");
				}
				object.store['#add'](type, structure.store[type]);
			}
		}
	}

	async placeMapObjects(maps) {
		const X = this._x;
		const self = this;
		for (const map of maps) {
			const time = this._shard.time;
			await this._pokeRoom(map.room, function (room) {
				const pos = function (x, y) { return new X.RoomPosition(x, y, map.room); };
				for (const structure of map.structures || []) {
					// controllers were placed in createRoomsFromMaps — skip to
					// avoid duplicates (same ordering as the mockup driver)
					if (structure.type === 'controller') continue;
					const owner = self.resolveOwner(structure.owner === undefined ? 'me' : structure.owner);
					const insert = function (object) {
						self._applyStructureAttrs(object, structure);
						room['#insertObject'](object);
					};
					switch (structure.type) {
						case 'spawn': {
							const name = structure.name || 'Spawn' + self._spawnIndex++;
							insert(X.createSpawn(pos(structure.x, structure.y), owner, name));
							break;
						}
						case 'extension':
							insert(X.createExtension(pos(structure.x, structure.y), 1, owner));
							break;
						case 'constructedWall':
							insert(X.createWall(pos(structure.x, structure.y)));
							break;
						case 'tower': case 'storage': case 'terminal': case 'link': case 'lab':
						case 'factory': case 'observer': case 'powerSpawn': case 'nuker':
							insert(X.ownedFactories[structure.type](pos(structure.x, structure.y), owner));
							break;
						case 'rampart': {
							const rampart = X.ownedFactories.rampart(pos(structure.x, structure.y), owner);
							if (structure.isPublic !== undefined) rampart.isPublic = structure.isPublic;
							insert(rampart);
							break;
						}
						case 'road':
							insert(X.createRoad(pos(structure.x, structure.y)));
							break;
						case 'container':
							insert(X.createContainer(pos(structure.x, structure.y)));
							break;
						case 'extractor':
							// neutral by default — the centre/SK-room kind; an
							// explicit map owner wins (a player-built one)
							insert(X.createExtractor(pos(structure.x, structure.y),
								structure.owner === undefined ? null : owner));
							break;
						case 'keeperLair': {
							const lair = X.createKeeperLair(pos(structure.x, structure.y));
							// see KEEPER_FIRST_SPAWN_DELAY — an explicit map
							// value wins over the quick first spawn
							lair['#nextSpawnTime'] = structure.nextSpawnTime != null
								? structure.nextSpawnTime : time + KEEPER_FIRST_SPAWN_DELAY;
							insert(lair);
							break;
						}
						case 'invaderCore':
							// deployTime 0 = already deployed, attackable now —
							// the mirror of the mockup driver clearing imported
							// season effects
							insert(X.createInvaderCore(pos(structure.x, structure.y),
								structure.level || 0, structure.deployTime || 0));
							break;
						default:
							// An unknown type would load a half-broken world —
							// fail loudly instead (portals, power banks, and
							// Season objects are not importable on any engine).
							throw new Error("structure type '" + structure.type
								+ "' is not supported by the xxscreeps engine — use the mockup engine");
					}
				}
				// Recompute the '#active' flags now that the room's structure
				// set is final (same as addSpawn/addEnemyBot; isActive() would
				// lazily recompute anyway, this just makes it deterministic).
				if ((map.structures || []).length > 0) X.checkActiveStructures(room);
				for (const source of map.sources || []) {
					const object = X.createObject(new X.Source(), pos(source.x, source.y));
					// mockup-parity defaults (1000/1000), not xxscreeps' neutral 1500
					object.energy = source.energy !== undefined ? source.energy : 1000;
					object.energyCapacity = source.energyCapacity !== undefined ? source.energyCapacity : 1000;
					room['#insertObject'](object);
				}
				for (const mineral of map.minerals || []) {
					const object = X.createObject(new X.Mineral(), pos(mineral.x, mineral.y));
					object.mineralType = mineral.mineralType;
					object.density = mineral.density || 3;
					object.mineralAmount = mineral.mineralAmount || 3000;
					room['#insertObject'](object);
				}
				for (const creep of map.creeps || []) {
					const userId = self.resolveOwner(creep.owner === undefined ? 'me' : creep.owner);
					const object = X.createCreep(pos(creep.x, creep.y), creep.body, creep.name, userId);
					if (creep.hits !== undefined) object.hits = creep.hits;
					room['#insertObject'](object);
				}
			});
			for (const flag of map.flags || []) {
				await this.addFlag(flag.name, map.room, flag.x, flag.y, flag);
			}
		}
	}

	// Applies each map controller's saved owner + level (after the bot exists,
	// so owner 'me' resolves) — same semantics as the mockup driver.
	async applyMapControllers(maps) {
		const self = this;
		for (const map of maps) {
			const c = (map.structures || []).find(function (s) { return s.type === 'controller'; }) || map.controller;
			if (!c) continue;
			const claimed = c.owner != null && c.owner !== 'neutral' && c.owner !== 'unclaimed';
			const userId = claimed ? this.resolveOwner(c.owner) : null;
			const level = claimed ? (c.level || 1) : 0;
			await this._pokeRoom(map.room, function (room) {
				self._claimRoom(room, level, userId);
			});
			if (claimed && userId === this.botUserId) {
				await this._shard.scratch.sAdd(this._x.controlledRoomKey(userId), [map.room]);
			} else if (!claimed && this.botUserId) {
				// unclaiming the home room addMainBot claimed: drop it from the
				// controlled-rooms scratch set too (the engine's release() does)
				await this._shard.scratch.sRem(this._x.controlledRoomKey(this.botUserId), [map.room]);
			}
		}
	}

	// Convenience: rooms + terrain, then the main bot, then owned objects and
	// flags — same flow and spawn-adoption semantics as the mockup driver.
	async loadScenarioMaps(maps, botOptions, options) {
		await this.createRoomsFromMaps(maps, options);

		const opts = Object.assign({}, botOptions);
		const home = this.findHomeSpawn(maps);
		const adoptHome = home && opts.room === undefined && opts.x === undefined && opts.y === undefined;
		if (adoptHome) { opts.room = home.room; opts.x = home.x; opts.y = home.y; opts._adoptedMapSpawn = true; }
		if (opts.room === undefined) {
			throw new Error('loadScenarioMaps: no bot spawn — pass botOptions { room, x, y }, '
				+ "or include a spawn with owner 'me' in a loaded map");
		}

		const bot = await this.addMainBot(opts);
		if (options && options.memory !== undefined) await this.seedMemory(options.memory);
		if (options && options.segments !== undefined) await this.seedSegments(options.segments);
		await this.placeMapObjects(maps);
		await this.applyMapControllers(maps);
		return bot;
	}

	// First spawn across the loaded maps that will belong to the bot (owner
	// 'me'), as { room, x, y } — used to adopt a map's own spawn as the bot home.
	findHomeSpawn(maps) {
		for (const map of maps || []) {
			for (const structure of map.structures || []) {
				if (structure.type === 'spawn' && structure.owner === 'me') {
					return { room: map.room, x: structure.x, y: structure.y };
				}
			}
		}
		return null;
	}

	// --- direct object placement ----------------------------------------

	async addCreep(creepOptions) {
		const X = this._x;
		if (!creepOptions.name) throw new Error('addCreep: name is required');
		const userId = creepOptions.user === undefined ? this.botUserId : this.resolveOwner(creepOptions.user);
		if (!userId) throw new Error('addCreep: no user (add the main bot first or pass user)');
		await this._pokeRoom(creepOptions.room, function (room) {
			room['#insertObject'](X.createCreep(
				new X.RoomPosition(creepOptions.x, creepOptions.y, creepOptions.room),
				creepOptions.body, creepOptions.name, userId));
		});
	}

	// Flags live in a per-user blob, not in rooms — write the user's whole
	// flag record each time (there are few flags, and only during setup).
	async addFlag(name, room, x, y, flagOptions) {
		const X = this._x;
		const options = flagOptions || {};
		const userId = options.user === undefined ? this.botUserId : this.resolveOwner(options.user);
		if (!userId) throw new Error('addFlag: no user (add the main bot first or pass user)');
		const flags = this._flags[userId] || (this._flags[userId] = Object.create(null));
		if (flags[name]) throw new Error('flag ' + name + ' already exists for this user');
		const pos = new X.RoomPosition(x, y, room);
		// same defaults as the mockup driver's flag wire format (color 1)
		const color = options.color != null ? options.color : 1;
		const flag = X.instantiate(X.Flag, {
			id: null, pos: pos, name: name,
			color: color,
			secondaryColor: options.secondaryColor != null ? options.secondaryColor : color
		});
		flag['#posId'] = pos['#id'];
		flags[name] = flag;
		await X.saveUserFlagBlobForNextTick(this._shard, userId, X.flagWrite(flags));
	}

	// --- the in-process player and the tick ------------------------------

	// One player tick: gather the payload, run the driver runtime, publish
	// intents to scratch. Ported from the same PlayerInstance flow xxscreeps
	// uses, minus the sandbox.
	async _runPlayer() {
		const X = this._x;
		const shard = this._shard;
		const userId = this.botUserId;
		const time = shard.time;
		const [intentRooms, visibleRooms] = await Promise.all([
			shard.scratch.sMembers(X.processor.userToIntentRoomsSetKey(userId)),
			shard.scratch.sMembers(X.processor.userToVisibleRoomsSetKey(userId))
		]);
		const flooredBucket = Math.floor(this._bucket);
		const payload = {
			time: time,
			backendIntents: [],
			eval: this._pendingEval.splice(0),
			cpu: {
				bucket: flooredBucket,
				limit: KCPU,
				tickLimit: Math.min(X.config.runner.cpu.tickLimit, flooredBucket)
			}
		};
		const [roomBlobs] = await Promise.all([
			Promise.all([...visibleRooms].map(function (roomName) { return shard.loadRoomBlob(roomName, time); })),
			Promise.all(this._refresh.map(function (fn) { return fn(payload); }))
		]);
		payload.roomBlobs = roomBlobs;

		// Resolve usernames for users newly seen this tick (owner names in the
		// bot's Game come from here).
		const newUsers = [];
		const seenUsers = this._seenUsers;
		function consider(id) {
			if (id && !seenUsers.has(id)) { seenUsers.add(id); newUsers.push(id); }
		}
		for (const blob of roomBlobs) {
			const users = X.RoomSchema.read(blob)['#users'];
			for (const id of users.presence) consider(id);
			for (const id of users.extra) consider(id);
		}
		for (const id of payload.userIds || []) consider(id);
		if (newUsers.length > 0) {
			payload.usernames = {};
			for (const id of newUsers) {
				payload.usernames[id] = await shard.db.data.hGet(X.User.infoKey(id), 'username');
			}
		}

		// Execute the tick in-process. The runtime never fills usage.cpu here
		// (only the sandbox hosts do) — measure it ourselves, wall-clock around
		// the tick, so the bucket maths and Game.cpu stay honest.
		this._swapper.toBot();
		const start = process.hrtime.bigint();
		let completion;
		try {
			completion = X.Runtime.tick(payload);
		} finally {
			this._swapper.toHost();
		}

		if (completion.result === 'success') {
			const result = completion.payload;
			result.usage = result.usage || {};
			result.usage.cpu = Number(process.hrtime.bigint() - start) / 1e6;
			this._lastCpu = result.usage.cpu;
			this._bucket = X.clamp(0, X.config.runner.cpu.bucket,
				this._bucket - this._lastCpu + KCPU);
			await Promise.all([
				X.processor.publishRunnerIntentsForRooms(shard, userId, time, intentRooms, result.intentPayloads),
				result.namedIntents && X.processor.publishRunnerNamedIntents(shard, userId, time, result.namedIntents),
				...this._save.map(function (fn) { return fn(result); })
			]);
			this._dispatchConsole(result);
		} else {
			// Severe error: the user loses the tick; publish empty intents to
			// keep processing moving (same as xxscreeps' PlayerInstance). Unlike
			// production, the runtime's error frames ARE available in-process —
			// surface them, or a wedged bot burns to maxTicks in total silence.
			this._bucket = X.clamp(0, X.config.runner.cpu.bucket,
				this._bucket - X.config.runner.cpu.tickLimit) + KCPU;
			await X.processor.publishRunnerIntentsForRooms(shard, userId, time, intentRooms, {});
			if (completion.console) this._dispatchConsole({ console: completion.console });
		}
	}

	// Enemy player ticks: the same rooms-from-scratch → instance.run() flow
	// xxscreeps' own test harness drives its sandbox players with. The
	// instance handles everything else internally — sandbox (re)build, CPU
	// bucket, intent publishing, and empty-intent publishing on a severe
	// error so room processing never stalls on a broken enemy.
	async _runEnemies() {
		const X = this._x;
		const shard = this._shard;
		for (const enemy of this._enemies) {
			if (!enemy.instance) continue;
			const [intentRooms, visibleRooms] = await Promise.all([
				shard.scratch.sMembers(X.processor.userToIntentRoomsSetKey(enemy.userId)),
				shard.scratch.sMembers(X.processor.userToVisibleRoomsSetKey(enemy.userId))
			]);
			await enemy.instance.run(shard.time, visibleRooms, intentRooms);
		}
	}

	// Console frames come out of the runtime as JSON: fd 1 is log output,
	// fd 2 runtime errors. Feed logs to the runner's 'console' listener,
	// collect errors for takeBotErrors (collapsing a repeating error, like
	// the mockup driver), and resolve evalInBot acks.
	_dispatchConsole(result) {
		const logs = [];
		if (result.console) {
			let frames = null;
			// unparseable console payloads must not vanish — they may BE the error
			try { frames = JSON.parse(result.console); } catch (e) { this._botErrors.push(String(result.console)); }
			for (const frame of frames || []) {
				if (frame.fd === 2 && frame.data !== undefined && frame.data !== 'Script was disposed') {
					const s = String(frame.data);
					if (s !== this._lastBotError) {
						this._lastBotError = s;
						this._botErrors.push(s);
					}
				} else if (frame.fd === 1 && frame.data !== undefined) {
					logs.push(String(frame.data));
				}
			}
		}
		const results = (result.evalAck || []).map(function (ack) {
			const value = ack.result && ack.result.value;
			return typeof value === 'string' ? value : util.inspect(value);
		});
		if (logs.length > 0 || results.length > 0) {
			this.bot.emit('console', logs, results);
		}
	}

	// One processor tick: the same two-phase room processing + shard phase
	// xxscreeps' worker services run, in-process and single-threaded.
	async _processTick() {
		const X = this._x;
		const shard = this._shard;
		const world = this._world;
		const time = shard.time;

		await X.processor.begetRoomProcessQueue(shard, time);
		const nextRoomInstances = new Map();
		const contexts = new Map();

		// First phase: dispatch intents
		for await (const roomName of X.consumeSortedSet(shard.scratch, X.processor.processRoomsSetKey(time), 0, Infinity)) {
			const room = this._roomInstances.get(roomName) || await shard.loadRoom(roomName);
			nextRoomInstances.set(roomName, room);
			const context = new X.RoomProcessor(shard, world, room, time);
			contexts.set(roomName, context);
			for (const entry of await X.processor.acquireIntentsForRoom(shard, roomName)) {
				context.saveIntents(entry.userId, entry.intents);
			}
			await context.process();
		}
		this._roomInstances = nextRoomInstances;

		// Second phase: finalize, plus rooms roped in by cross-room intents
		await Promise.all([...contexts.values()].map(function (context) { return context.finalize(false); }));
		for await (const roomName of X.consumeSet(shard.scratch, X.processor.finalizeExtraRoomsSetKey(time))) {
			const room = nextRoomInstances.get(roomName) || await shard.loadRoom(roomName);
			const context = new X.RoomProcessor(shard, world, room, time);
			await context.process(true);
			await context.finalize(true);
			nextRoomInstances.set(roomName, room);
		}

		// Capture each processed room's event log NOW, from the in-memory
		// room — the blob can't be trusted for this: an eventless processed
		// room copies the previous tick's blob forward (stale events and
		// all), and a skipped (sleeping) room isn't rewritten at all. The
		// JSON round-trip via getEventLog(raw) matches the mockup's env read
		// and sheds the schema's variant symbols. Rooms without an entry
		// simply had no tick, hence no events.
		this._lastRoomEvents = new Map();
		for (const [roomName, room] of nextRoomInstances) {
			this._lastRoomEvents.set(roomName, JSON.parse(room.getEventLog(true)));
		}

		// Shard phase, then advance time
		await X.runShardTickProcessors(shard, time);
		const nextTime = time + 1;
		await shard.data.set('time', nextTime);
		await shard.channel.publish({ type: 'tick', time: nextTime });
		shard.time = nextTime;
	}

	// --- observation -----------------------------------------------------

	// Doc shape mirrors the mockup's rooms.objects entries for the fields the
	// runner, scenarios, and the replay renderers read: identity
	// (type/x/y/user/name), body/hits/store with capacities, per-type extras
	// (controller progress, spawn spawning, mineral fields), and the
	// actionLog in the engine's {action: {x,y}} shape with `#saying` riding
	// along as `say` — anything not in the doc can't be rendered later.
	_describeObject(object, roomName) {
		const X = this._x;
		// Ruins and construction sites expose the UNDERLYING structureType —
		// they must be classified before the structureType shortcut or a dead
		// wall keeps rendering as a wall (and a road site as a road). Dropped
		// resources are type 'energy' whatever the resource, like vanilla's
		// docs (the resource name is in resourceType).
		const doc = {
			_id: object.id,
			type: object instanceof X.Ruin ? 'ruin'
				: object instanceof X.ConstructionSite ? 'constructionSite'
					: object instanceof X.Resource ? 'energy'
						: object.structureType !== undefined ? object.structureType
							: object instanceof X.Creep ? 'creep'
								: object instanceof X.Source ? 'source'
									: object instanceof X.Mineral ? 'mineral'
										: object.constructor.name.toLowerCase(),
			room: roomName,
			x: object.pos.x,
			y: object.pos.y
		};
		const user = object['#user'];
		if (user != null) doc.user = user;
		if (object.name !== undefined) doc.name = object.name;
		if (object.hits !== undefined) { doc.hits = object.hits; doc.hitsMax = object.hitsMax; }
		if (object.store !== undefined) {
			doc.store = Object.fromEntries(object.store['#entries']());
			// single-resource stores (spawn/extension/tower/...) report their
			// capacity per resource like the vanilla docs; open stores
			// (creep/storage/container) report the shared total
			const capacityByResource = object.store['#storeCapacityResource']();
			if (capacityByResource) doc.storeCapacityResource = capacityByResource;
			else doc.storeCapacity = object.store.getCapacity();
		}
		if (object.energy !== undefined) { doc.energy = object.energy; doc.energyCapacity = object.energyCapacity; }
		if (object.level !== undefined) doc.level = object.level;
		if (object instanceof X.Creep) {
			doc.body = object.body.map(function (part) {
				return part.boost == null ? { type: part.type, hits: part.hits }
					: { type: part.type, hits: part.hits, boost: part.boost };
			});
			doc.fatigue = object.fatigue;
			doc.ageTime = object['#ageTime'];
			doc.spawning = object.spawning;
		} else if (object instanceof X.StructureController) {
			doc.progress = object.progress;
			if (object.progressTotal !== undefined) doc.progressTotal = object.progressTotal;
		} else if (object instanceof X.StructureSpawn) {
			const spawning = object.spawning;
			doc.spawning = spawning
				? { name: spawning.name, needTime: spawning.needTime, spawnTime: spawning['#spawnTime'] }
				: null;
		} else if (object instanceof X.ConstructionSite) {
			doc.structureType = object.structureType;
			doc.progress = object.progress;
			doc.progressTotal = object.progressTotal;
		} else if (object instanceof X.Ruin) {
			doc.structureType = object.structureType;
		} else if (object instanceof X.Resource) {
			doc.resourceType = object.resourceType;
			doc[object.resourceType] = object.amount;
		} else if (object instanceof X.Mineral) {
			doc.mineralType = object.mineralType;
			doc.density = object.density;
			doc.mineralAmount = object.mineralAmount;
		}
		// actionLog: the engine retains ~10 ticks of actions per object; the
		// doc carries only the just-processed tick's, matching what vanilla
		// resets and refills every tick.
		const actionLog = object['#actionLog'];
		if (actionLog !== undefined) {
			const time = this._shard.time;
			const actions = {};
			for (const action of actionLog) {
				if (action.time === time) actions[action.type] = { x: action.x, y: action.y };
			}
			const saying = object['#saying'];
			if (saying && saying.time === time) {
				actions.say = { message: saying.message, isPublic: saying.isPublic };
			}
			if (Object.keys(actions).length > 0) doc.actionLog = actions;
		}
		return doc;
	}

	async _allObjects() {
		const objects = [];
		for (const map of this._maps || []) {
			const docs = await this._peekRoom(map.room, (room) => {
				const out = [];
				for (const object of room['#immediateObjects']()) {
					out.push(this._describeObject(object, map.room));
				}
				return out;
			});
			objects.push(...docs);
		}
		return objects;
	}

	// Flags for readState/captureFrame: the bot's own set is read back from
	// the shard (its runtime may have created/removed flags mid-run); flags
	// seeded for other users come from our local record.
	async _allFlags() {
		const X = this._x;
		const byUser = {};
		for (const userId of Object.keys(this._flags)) byUser[userId] = this._flags[userId];
		if (this.botUserId) byUser[this.botUserId] = await X.loadUserFlags(this._shard, this.botUserId);
		return byUser;
	}

	// Snapshot read between ticks: the runner and scenario until()/expect()
	// see ONLY this, never bot internals.
	async readState() {
		if (!this.botUserId) throw new Error('readState: add the main bot first (creep ownership is classified against it)');
		const objects = await this._allObjects();
		const state = { gameTime: this._shard.time, creeps: {}, hostileCreeps: {}, flags: {}, objects: objects };
		for (const object of objects) {
			if (object.type !== 'creep') continue;
			const creep = {
				name: object.name, room: object.room, x: object.x, y: object.y,
				hits: object.hits, hitsMax: object.hitsMax, store: object.store, user: object.user
			};
			if (object.user === this.botUserId) state.creeps[object.name] = creep;
			else state.hostileCreeps[object.name] = creep;
		}
		const flagsByUser = await this._allFlags();
		for (const userId of Object.keys(flagsByUser)) {
			for (const name of Object.keys(flagsByUser[userId])) {
				const flag = flagsByUser[userId][name];
				state.flags[name] = { name: name, room: flag.pos.roomName, x: flag.pos.x, y: flag.pos.y, user: userId };
			}
		}
		return state;
	}

	// --- recording capture ------------------------------------------------

	// Full-fidelity frame in the mockup's shape: object docs (with body,
	// stores, actionLog/say), flag docs, the per-room event log, and the CPU
	// from the last player tick. RoomVisual capture is NOT wired up — the
	// engine stores visuals as schema-packed blobs per user/room/tick, and
	// decoding them into the vanilla line format is its own project; frames
	// carry an empty `visuals` (every consumer treats that as "no draws").
	async captureFrame() {
		const objects = await this._allObjects();
		const eventLog = {};
		for (const map of this._maps || []) {
			eventLog[map.room] = this._lastRoomEvents.get(map.room) || [];
		}
		const flagsByUser = await this._allFlags();
		const flagDocs = [];
		for (const userId of Object.keys(flagsByUser)) {
			const byRoom = {};
			for (const name of Object.keys(flagsByUser[userId])) {
				const flag = flagsByUser[userId][name];
				(byRoom[flag.pos.roomName] = byRoom[flag.pos.roomName] || []).push({
					name: name, x: flag.pos.x, y: flag.pos.y,
					color: flag.color, secondaryColor: flag.secondaryColor
				});
			}
			for (const room of Object.keys(byRoom)) {
				flagDocs.push({ room: room, user: userId, data: serializeFlags(byRoom[room]) });
			}
		}
		return {
			gameTime: this._shard.time, cpu: this._lastCpu,
			objects: objects, flags: flagDocs, eventLog: eventLog, visuals: {}
		};
	}

	// Terrain as the map-format char rows (post exit-sealing), keyed by room.
	async captureTerrain() {
		const terrainByRoom = {};
		for (const map of this._maps || []) {
			terrainByRoom[map.room] = map.terrain.slice();
		}
		return terrainByRoom;
	}
}

module.exports = XXScreepsWorld;
