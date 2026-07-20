'use strict';

// Mocha hosts this suite's mock servers sequentially in one dedicated
// process — the isolation the fast mock-engine's in-process mode asserts
// (src/serverBoot.js); declare it, like smoke.js and runScenarioChild.js do.
process.env.DOJO_MOCK_ENGINE_PROCESS_ISOLATED = '1';

const assert = require('assert');
const path = require('path');
const { runScenario } = require('../../src/scenarioRunner');
const { loadRecording } = require('../../src/recording');
const { extractTimeline, EXPECTED_TIMELINE } = require('../../examples/event-parity/timeline');

// The mockup half of the cross-engine event-diff regression: the recorded
// event log + actionLog of the event-parity example must match the pinned
// timeline exactly. The xxscreeps half lives in test/engines/xxscreeps.test.js
// and pins the SAME timeline, so the two suites together are the engine
// parity diff — if either engine drifts, its half goes red.
describe('event-parity example (mockup reference)', function () {
	this.timeout(600000);

	it('records the pinned event/actionLog timeline', async function () {
		const result = await runScenario(
			path.join(__dirname, '..', '..', 'examples', 'event-parity'),
			{ record: true, runExpect: true });
		assert.strictEqual(result.endReason, 'maxTicks', 'runs the full window, got ' + result.endReason);
		assert.ok(result.test.passed, 'scenario expect() should pass: ' + result.test.message);
		const recording = loadRecording(result.recordingPath);
		assert.strictEqual(recording.frames.length, 7, 'initial frame + one per tick');
		assert.deepStrictEqual(extractTimeline(recording), EXPECTED_TIMELINE,
			'mockup timeline must match the pinned cross-engine contract');
	});
});
