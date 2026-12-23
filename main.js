'use strict';
// Entry point: registers every operation and hands the host what it calls,
// sourcePlugin.<operation>(params, context) and sourcePlugin.onResponse(...).

const { start, resume, operations } = require('./core/flow');

require('./ops/search');
require('./ops/catalog');
require('./ops/browse');
require('./ops/detail');
require('./ops/library');
require('./ops/edit');
require('./ops/account');
require('./ops/login');
require('./ops/playback');
require('./ops/lyrics');

const plugin = {
  onResponse: (operation, response, state, context) => resume(operation, response, state, context),
};
for (const name of Object.keys(operations)) plugin[name] = (params, context) => start(name, params, context);

globalThis.sourcePlugin = plugin;
