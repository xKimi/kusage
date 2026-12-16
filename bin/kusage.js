#!/usr/bin/env node

// Suppress Node 22 ExperimentalWarning specifically for built-in SQLite before importing CLI
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = function (warning, ...args) {
  const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
  const type = typeof args[0] === 'string' ? args[0] : (typeof warning === 'object' ? warning?.name : '');
  if (type === 'ExperimentalWarning' && msg.includes('SQLite')) {
    return;
  }
  return origEmitWarning(warning, ...args);
};

await import('../dist/src/cli/index.js');
