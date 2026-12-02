'use strict';

const { createNeteaseClientMonitor } = require('./netease-client-monitor');
const { recordingDurationChanged } = require('./external-client-lyrics');
const { createTimedClientCapture } = require('./timed-client-capture');

function createNeteaseClientCapture({ monitorFactory = createNeteaseClientMonitor, ...options } = {}) {
  return createTimedClientCapture({
    ...options, name: '网易云', monitorFactory,
    classifyDurationChange: (previous, current) => recordingDurationChanged(previous, current) && 'handoff',
    readTrackId: (sample) => /^\d{1,32}$/.test(String(sample.sourceTrackId || '')) ? String(sample.sourceTrackId) : '',
  });
}

module.exports = { createNeteaseClientCapture };
