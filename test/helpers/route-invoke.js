'use strict';

function createResponse() {
  return {
    status: 0,
    payload: null,
    writeHead(status) {
      this.status = status;
    },
    end(body) {
      this.payload = JSON.parse(body);
    },
  };
}

// Calls a route-table handler directly and captures its JSON response.
async function invokeRoute(handler, context, request) {
  const response = createResponse();
  await handler(context, request, response);
  return { status: response.status, body: response.payload };
}

function invokeBodyRoute(handler, context, body) {
  return invokeRoute(handler, context, { body: async () => body });
}

function invokeQueryRoute(handler, context, query) {
  return invokeRoute(handler, context, { query: new URLSearchParams(query) });
}

module.exports = { createResponse, invokeBodyRoute, invokeQueryRoute };
