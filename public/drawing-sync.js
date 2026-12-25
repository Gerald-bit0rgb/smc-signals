const contextKeys = ['market', 'ltf', 'htf', 'candleTime', 'sourceSignature'];
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

function sameContext(left, right) {
  return contextKeys.every((key) => left?.[key] === right?.[key]);
}

export function isDrawingRequestRetryable(status, error) {
  if (status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599)) return true;
  return status == null && error?.name === 'TypeError';
}

export function createDrawingRetryController(onRetry, {
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let sourceSignature = '';
  let retryCount = 0;
  let timer = null;

  const clearPending = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  return {
    setSignature(nextSignature) {
      if (sourceSignature === nextSignature) return false;
      clearPending();
      sourceSignature = nextSignature;
      retryCount = 0;
      return true;
    },
    schedule() {
      if (!sourceSignature || timer !== null) return false;
      const delay = Math.min(RETRY_BASE_MS * (2 ** retryCount), RETRY_MAX_MS);
      retryCount++;
      const scheduledSignature = sourceSignature;
      timer = setTimer(() => {
        timer = null;
        if (sourceSignature === scheduledSignature) onRetry(scheduledSignature);
      }, delay);
      return delay;
    },
    isPending(signature = sourceSignature) {
      return timer !== null && signature === sourceSignature;
    },
    complete() {
      clearPending();
      retryCount = 0;
    },
    cancel() {
      clearPending();
      sourceSignature = '';
      retryCount = 0;
    },
  };
}

export function isDrawingResponseCurrent(response, requested, displayed, requestId, currentRequestId) {
  return Number.isSafeInteger(requestId)
    && requestId === currentRequestId
    && sameContext(requested, displayed)
    && sameContext(response, requested);
}
