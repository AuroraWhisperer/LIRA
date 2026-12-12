'use strict';

// Wait for the real call before changing state, then deliver its late reply.
function pendingRequest() {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  return {
    start() { started.resolve(); return reply.promise; },
    started: started.promise,
    resolve: reply.resolve,
    reject: reply.reject,
  };
}

module.exports = { pendingRequest };
