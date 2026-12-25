const contextKeys = ['market', 'ltf', 'htf', 'candleTime', 'sourceSignature'];

function sameContext(left, right) {
  return contextKeys.every((key) => left?.[key] === right?.[key]);
}

export function isDrawingResponseCurrent(response, requested, displayed, requestId, currentRequestId) {
  return Number.isSafeInteger(requestId)
    && requestId === currentRequestId
    && sameContext(requested, displayed)
    && sameContext(response, requested);
}
