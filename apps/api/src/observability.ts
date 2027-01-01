type MetricCounts = {
  requests: number;
  errors: number;
  chatRequests: number;
  mcpRequests: number;
  ollamaRequests: number;
  ollamaFailures: number;
  totalResponseTimeMs: number;
};

const counts: MetricCounts = {
  requests: 0,
  errors: 0,
  chatRequests: 0,
  mcpRequests: 0,
  ollamaRequests: 0,
  ollamaFailures: 0,
  totalResponseTimeMs: 0,
};

export function recordRequest(statusCode: number, responseTimeMs: number) {
  counts.requests += 1;
  counts.totalResponseTimeMs += responseTimeMs;
  if (statusCode >= 500) counts.errors += 1;
}

export function recordChatRequest() {
  counts.chatRequests += 1;
}

export function recordMcpRequest() {
  counts.mcpRequests += 1;
}

export function recordOllamaRequest(success: boolean) {
  counts.ollamaRequests += 1;
  if (!success) counts.ollamaFailures += 1;
}

export function getMetrics() {
  return {
    ...counts,
    avg_response_time_ms: counts.requests
      ? Math.round(counts.totalResponseTimeMs / counts.requests)
      : 0,
  };
}
