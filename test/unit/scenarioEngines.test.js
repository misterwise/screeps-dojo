'use strict';

// The `engines:` scenario tag (issue #1): scenarios declare which engine
// backends they support; without the tag they are mockup-only. A scenario
// that doesn't support the run's engine is SKIPPED (result.skipped), not
// failed — and the check happens before any world is constructed, so these
// tests run without either engine installed (host-side too).
const assert = require('assert');
const path = require('path');
const { runScenario } = require('../../src/scenarioRunner');

const TAGGED = path.join(__dirname, '..', 'fixtures', 'engine-tagged'); // engines: ['xxscreeps']
const UNTAGGED = path.join(__dirname, '..', 'fixtures', 'tiny-scenario'); // no engines: -> mockup-only

describe('scenario engines: tag', function () {
	it('skips a scenario that does not list the selected engine', async function () {
		// default engine is mockup; the fixture supports only xxscreeps. Its
		// setup() throws, so reaching setup would fail this test loudly.
		const result = await runScenario(TAGGED, { engine: 'mockup' });
		assert.strictEqual(result.skipped, true);
		assert.strictEqual(result.endReason, 'skipped');
		assert.strictEqual(result.ticks, 0);
	});

	it('treats a scenario without the tag as mockup-only', async function () {
		// selecting xxscreeps must skip BEFORE the driver loads (this test
		// runs where the xxscreeps engine is not installed at all)
		const result = await runScenario(UNTAGGED, { engine: 'xxscreeps' });
		assert.strictEqual(result.skipped, true);
		assert.strictEqual(result.endReason, 'skipped');
	});

	it('emits a terminal end event for a skipped run', async function () {
		let end = null;
		await runScenario(TAGGED, {
			engine: 'mockup',
			onEvent: function (e) { if (e.type === 'end') end = e; }
		});
		assert.ok(end, 'skip still emits an end event for live consumers');
		assert.strictEqual(end.endReason, 'skipped');
	});

	it('still rejects an unknown engine instead of skipping', async function () {
		await assert.rejects(function () {
			return runScenario(TAGGED, { engine: 'bogus' });
		}, /unknown engine 'bogus'/);
	});
});
