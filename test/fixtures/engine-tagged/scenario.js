'use strict';

// Fixture for the `engines:` tag tests: declares support for the xxscreeps
// engine ONLY. setup() throws on purpose — a skip must happen before the
// world is constructed or setup runs, so if this ever executes under the
// default (mockup) engine, the tag check is broken.
module.exports = {
	engines: ['xxscreeps'],
	maxTicks: 5,
	setup: async function () {
		throw new Error('setup ran for an unsupported engine — the engines: tag was ignored');
	},
	expect: function (result, assert) {
		assert.fail('expect ran for an unsupported engine — the engines: tag was ignored');
	}
};
