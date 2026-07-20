'use strict';

// Cross-engine event parity: five stationary creeps fire a known sequence of
// attack / destroy / heal / harvest / transfer / withdraw / upgrade / build /
// say actions, and the recorded frames must carry the same normalized event
// log and actionLog on every engine. The tick-by-tick contract lives in
// timeline.js; test/integration/eventParity.test.js (mockup) and
// test/engines/xxscreeps.test.js (xxscreeps) both pin the recording to it,
// which makes this example a permanent engine-parity regression test.
const fs = require('fs');
const path = require('path');

module.exports = {
	modules: {
		main: fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8')
	},
	engines: ['mockup', 'xxscreeps'],
	// fixed length, no until(): every run captures the identical 6-tick window
	maxTicks: 6,
	setup: async function (world) {
		const map = JSON.parse(fs.readFileSync(path.join(__dirname, 'map.json'), 'utf8'));
		await world.loadScenarioMaps([map], { room: 'W0N0', x: 5, y: 2 });
		// every creep starts adjacent to its target so no tick is spent moving
		await world.addCreep({ room: 'W0N0', x: 26, y: 19, name: 'H', body: ['work', 'carry'] });
		await world.addCreep({ room: 'W0N0', x: 11, y: 20, name: 'U', body: ['work', 'carry'] });
		await world.addCreep({ room: 'W0N0', x: 12, y: 21, name: 'B', body: ['work', 'carry'] });
		await world.addCreep({ room: 'W0N0', x: 30, y: 30, name: 'S', body: ['attack'] });
		await world.addCreep({ room: 'W0N0', x: 30, y: 29, name: 'M', body: ['heal'] });
	},
	expect: function (result, assert) {
		assert.strictEqual(result.endReason, 'maxTicks', 'runs the full window, got ' + result.endReason);
		for (const name of ['H', 'U', 'B', 'S', 'M']) {
			assert.ok(result.survived[name], name + ' should survive');
		}
		const state = result.finalState;
		const wall = state.objects.find(function (o) { return o.type === 'constructedWall'; });
		assert.strictEqual(wall, undefined, 'S should have destroyed the 100-hit wall');
		const bank = state.objects.find(function (o) {
			return o.type === 'container' && o.x === 26 && o.y === 20;
		});
		assert.strictEqual(bank.store.energy, 4, 'H should have banked two ticks of harvest');
	}
};
