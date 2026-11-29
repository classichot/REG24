/**
 * REG24 — Strictly Metadata-Only Per-Stage Query Tracer (Instrumentation-Only)
 *
 * SAFETY INVARIANT:
 * - NEVER logs or stores prompts, legal facts, passage text, answers, or secrets/credentials.
 * - Records ONLY timestamps, elapsed durations, byte/char/token counts, model/thinking config,
 *   attempt/retry counts, HTTP status codes, safe provider request IDs, and sanitized error codes.
 * - Zero behavior changes: passes all requests, timeouts, retries, and signals through untouched.
 */

export interface StageSpanMetadata {
  start_iso: string;
  end_iso: string | null;
  elapsed_ms: number | null;
  meta?: Record<string, string | number | boolean | null>;
}

export interface ModelHttpWireAttemptTrace {
  wire_attempt_index: number;
  global_wire_attempt_index: number;
  method: string;
  url_pathname: string;
  request_body_bytes: number | null;
  sent_at_iso: string;
  elapsed_since_trace_start_ms: number;
  sdk_retry_backoff_ms: number;
  response_headers_at_iso: string | null;
  ttfb_headers_ms: number | null;
  first_output_at_iso: string | null;
  first_output_ms: number | null;
  last_output_at_iso: string | null;
  disconnect_or_error_at_iso: string | null;
  http_status: number | null;
  provider_request_id: string | null;
  response_bytes: number;
  completion_status:
    | "in_flight"
    | "completed"
    | "http_error"
    | "aborted"
    | "network_error"
    | "stream_error";
  aborted_by_client_signal: boolean;
  error_name: string | null;
  error_code: string | null;
  total_wire_elapsed_ms: number | null;
}

export interface ModelOuterAttemptTrace {
  outer_attempt_index: number;
  per_attempt_timeout_ms: number;
  remaining_budget_ms_at_start: number;
  retry_backoff_ms: number;
  sent_at_iso: string;
  ended_at_iso: string | null;
  elapsed_ms: number | null;
  status: "in_flight" | "succeeded" | "error";
  http_status: number | null;
  failure_classification: string | null;
  provider_interaction_id: string | null;
  provider_response_status: string | null;
  http_wire_attempts: ModelHttpWireAttemptTrace[];
}

export interface ModelCallTrace {
  call_index: number;
  stage_name: "fact_delta_extraction" | "grounded_draft";
  provider: string;
  requested_model: string;
  resolved_model: string | null;
  thinking_level: string;
  temperature: number;
  max_output_tokens: number;
  timeout_budget_ms: number;
  stream_enabled: boolean;
  system_instruction_chars: number;
  system_instruction_bytes: number;
  user_prompt_chars: number;
  user_prompt_bytes: number;
  response_schema_bytes: number;
  started_at_iso: string;
  ended_at_iso: string | null;
  elapsed_ms: number | null;
  total_outer_attempts: number;
  total_http_wire_attempts: number;
  provider_interaction_id: string | null;
  provider_request_id: string | null;
  provider_response_status: string | null;
  completion_status: "in_flight" | "succeeded" | "failed";
  failure_classification: string | null;
  input_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  total_tokens: number;
  outer_attempts: ModelOuterAttemptTrace[];
}

export interface QueryStageTraceSnapshot {
  schema_version: "reg24.stage_trace.v1";
  instrumentation_only: true;
  trace_id: string;
  surface: "http_route" | "direct_query_knowledge";
  request_received_at_iso: string;
  final_response_at_iso: string | null;
  total_elapsed_ms: number | null;
  final_status: string | null;
  stages: {
    postgres_hydration: StageSpanMetadata | null;
    issue_and_fact_analysis: StageSpanMetadata | null;
    retrieval_and_evidence_assembly: StageSpanMetadata | null;
    verification: StageSpanMetadata | null;
    persistence: StageSpanMetadata | null;
  };
  model_calls: ModelCallTrace[];
  stage_elapsed_ms_summary: Record<string, number | null>;
}

const SAFE_PROVIDER_REQUEST_ID_HEADERS = [
  "x-goog-request-id",
  "x-request-id",
  "x-gemini-request-id",
  "x-cloud-trace-context",
  "x-guploader-uploadid",
  "openai-request-id",
  "cf-ray",
];

function extractSafeProviderRequestId(headers: Headers): string | null {
  for (const name of SAFE_PROVIDER_REQUEST_ID_HEADERS) {
    const val = headers.get(name);
    if (val && val.trim()) {
      return `${name}:${val.trim().replace(/[\r\n\s]+/g, "_").slice(0, 120)}`;
    }
  }
  return null;
}

function extractSafePathname(input: RequestInfo | URL): string {
  try {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const u = new URL(raw);
    return u.pathname.slice(0, 160);
  } catch {
    return "/unknown";
  }
}

function extractSafeErrorMeta(err: unknown): {
  error_name: string | null;
  error_code: string | null;
} {
  if (!err || typeof err !== "object") {
    return { error_name: typeof err === "string" ? "StringError" : null, error_code: null };
  }
  const e = err as Record<string, unknown>;
  const name = typeof e.name === "string" && e.name.trim() ? e.name.trim().slice(0, 64) : null;
  const cause = e.cause && typeof e.cause === "object" ? (e.cause as Record<string, unknown>) : null;
  const rawCode =
    (typeof e.code === "string" || typeof e.code === "number" ? String(e.code) : null) ||
    (cause && (typeof cause.code === "string" || typeof cause.code === "number")
      ? String(cause.code)
      : null) ||
    (typeof e.status === "number" ? `HTTP_${e.status}` : null);
  return {
    error_name: name,
    error_code: rawCode ? rawCode.replace(/[\r\n\s]+/g, "_").slice(0, 64) : null,
  };
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

async function measureRequestBodyBytes(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<number | null> {
  try {
    const body = init?.body;
    if (typeof body === "string") return Buffer.byteLength(body, "utf8");
    if (body instanceof Uint8Array) return body.byteLength;
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (typeof Request !== "undefined" && input instanceof Request) {
      const cl = input.headers.get("content-length");
      if (cl && /^\d+$/.test(cl.trim())) return Number(cl.trim());
      if (input.body) {
        try {
          const buf = await input.clone().arrayBuffer();
          return buf.byteLength;
        } catch {
          return null;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export class QueryStageTracer {
  private traceId: string;
  private readonly surface: "http_route" | "direct_query_knowledge";
  private readonly originPerfMs: number;
  private readonly requestReceivedAtIso: string;
  private finalResponseAtIso: string | null = null;
  private totalElapsedMs: number | null = null;
  private finalStatus: string | null = null;
  private readonly emitConsole: boolean;

  private readonly stages: QueryStageTraceSnapshot["stages"] = {
    postgres_hydration: null,
    issue_and_fact_analysis: null,
    retrieval_and_evidence_assembly: null,
    verification: null,
    persistence: null,
  };
  private readonly stageStartPerf: Partial<
    Record<keyof QueryStageTraceSnapshot["stages"], number>
  > = {};
  private readonly modelCalls: ModelCallTrace[] = [];
  private globalWireAttemptSeq = 0;

  constructor(params: {
    traceId: string;
    surface?: "http_route" | "direct_query_knowledge";
    requestReceivedAtIso?: string;
    requestReceivedPerfMs?: number;
  }) {
    this.traceId = params.traceId;
    this.surface = params.surface || "direct_query_knowledge";
    this.originPerfMs = params.requestReceivedPerfMs ?? performance.now();
    this.requestReceivedAtIso = params.requestReceivedAtIso || new Date().toISOString();
    this.emitConsole =
      process.env.REG24_STAGE_TRACE_LOG === "1" ||
      (process.env.VITEST !== "true" && !process.env.VITEST);
  }

  public getTraceId(): string {
    return this.traceId;
  }

  public setTraceId(traceId: string): void {
    this.traceId = traceId;
  }

  public elapsedSinceStartMs(): number {
    return roundMs(Math.max(0, performance.now() - this.originPerfMs));
  }

  private emit(
    event: string,
    meta: Record<string, string | number | boolean | null | undefined>
  ): void {
    if (!this.emitConsole) return;
    try {
      console.log(
        JSON.stringify({
          tag: "REG24_STAGE_TRACE",
          trace_id: this.traceId,
          event,
          ts_iso: new Date().toISOString(),
          elapsed_since_request_ms: this.elapsedSinceStartMs(),
          ...meta,
        })
      );
    } catch {
      // Never allow diagnostic logging to affect query execution.
    }
  }

  public recordRequestReceived(meta?: Record<string, string | number | boolean | null>): void {
    this.emit("request_received", {
      surface: this.surface,
      request_received_at_iso: this.requestReceivedAtIso,
      ...(meta || {}),
    });
  }

  public startStage(
    stage: keyof QueryStageTraceSnapshot["stages"],
    meta?: Record<string, string | number | boolean | null>
  ): void {
    const startIso = new Date().toISOString();
    this.stageStartPerf[stage] = performance.now();
    this.stages[stage] = {
      start_iso: startIso,
      end_iso: null,
      elapsed_ms: null,
      ...(meta ? { meta: { ...meta } } : {}),
    };
    this.emit(`${stage}_start`, meta || {});
  }

  public endStage(
    stage: keyof QueryStageTraceSnapshot["stages"],
    meta?: Record<string, string | number | boolean | null>
  ): void {
    const endIso = new Date().toISOString();
    const startPerf = this.stageStartPerf[stage];
    const elapsedMs =
      typeof startPerf === "number" ? roundMs(Math.max(0, performance.now() - startPerf)) : null;
    const prev = this.stages[stage];
    this.stages[stage] = {
      start_iso: prev?.start_iso || endIso,
      end_iso: endIso,
      elapsed_ms: elapsedMs,
      meta: { ...(prev?.meta || {}), ...(meta || {}) },
    };
    this.emit(`${stage}_end`, {
      stage_elapsed_ms: elapsedMs,
      ...(meta || {}),
    });
  }

  public beginModelCall(params: {
    stageName: "fact_delta_extraction" | "grounded_draft";
    provider: string;
    requestedModel: string;
    thinkingLevel: string;
    temperature: number;
    maxOutputTokens: number;
    timeoutBudgetMs: number;
    streamEnabled: boolean;
    systemInstructionChars: number;
    systemInstructionBytes: number;
    userPromptChars: number;
    userPromptBytes: number;
    responseSchemaBytes: number;
  }): ModelCallTrace {
    const call: ModelCallTrace = {
      call_index: this.modelCalls.length + 1,
      stage_name: params.stageName,
      provider: params.provider,
      requested_model: params.requestedModel,
      resolved_model: null,
      thinking_level: params.thinkingLevel,
      temperature: params.temperature,
      max_output_tokens: params.maxOutputTokens,
      timeout_budget_ms: params.timeoutBudgetMs,
      stream_enabled: params.streamEnabled,
      system_instruction_chars: params.systemInstructionChars,
      system_instruction_bytes: params.systemInstructionBytes,
      user_prompt_chars: params.userPromptChars,
      user_prompt_bytes: params.userPromptBytes,
      response_schema_bytes: params.responseSchemaBytes,
      started_at_iso: new Date().toISOString(),
      ended_at_iso: null,
      elapsed_ms: null,
      total_outer_attempts: 0,
      total_http_wire_attempts: 0,
      provider_interaction_id: null,
      provider_request_id: null,
      provider_response_status: null,
      completion_status: "in_flight",
      failure_classification: null,
      input_tokens: 0,
      output_tokens: 0,
      thought_tokens: 0,
      total_tokens: 0,
      outer_attempts: [],
    };
    this.modelCalls.push(call);
    this.emit("model_call_begin", {
      call_index: call.call_index,
      stage_name: call.stage_name,
      provider: call.provider,
      requested_model: call.requested_model,
      thinking_level: call.thinking_level,
      max_output_tokens: call.max_output_tokens,
      timeout_budget_ms: call.timeout_budget_ms,
      stream_enabled: call.stream_enabled,
      system_instruction_chars: call.system_instruction_chars,
      system_instruction_bytes: call.system_instruction_bytes,
      user_prompt_chars: call.user_prompt_chars,
      user_prompt_bytes: call.user_prompt_bytes,
      response_schema_bytes: call.response_schema_bytes,
    });
    return call;
  }

  public beginModelOuterAttempt(
    call: ModelCallTrace,
    params: {
      outerAttemptIndex: number;
      perAttemptTimeoutMs: number;
      remainingBudgetMsAtStart: number;
      retryBackoffMs: number;
    }
  ): ModelOuterAttemptTrace {
    const attempt: ModelOuterAttemptTrace = {
      outer_attempt_index: params.outerAttemptIndex,
      per_attempt_timeout_ms: params.perAttemptTimeoutMs,
      remaining_budget_ms_at_start: params.remainingBudgetMsAtStart,
      retry_backoff_ms: params.retryBackoffMs,
      sent_at_iso: new Date().toISOString(),
      ended_at_iso: null,
      elapsed_ms: null,
      status: "in_flight",
      http_status: null,
      failure_classification: null,
      provider_interaction_id: null,
      provider_response_status: null,
      http_wire_attempts: [],
    };
    call.outer_attempts.push(attempt);
    call.total_outer_attempts = call.outer_attempts.length;
    this.emit("model_outer_attempt_sent", {
      call_index: call.call_index,
      stage_name: call.stage_name,
      outer_attempt_index: attempt.outer_attempt_index,
      per_attempt_timeout_ms: attempt.per_attempt_timeout_ms,
      remaining_budget_ms_at_start: attempt.remaining_budget_ms_at_start,
      retry_backoff_ms: attempt.retry_backoff_ms,
    });
    return attempt;
  }

  public endModelOuterAttempt(
    call: ModelCallTrace,
    attempt: ModelOuterAttemptTrace,
    params: {
      elapsedMs: number;
      status: "succeeded" | "error";
      httpStatus: number | null;
      failureClassification: string | null;
      providerInteractionId: string | null;
      providerResponseStatus: string | null;
    }
  ): void {
    attempt.ended_at_iso = new Date().toISOString();
    attempt.elapsed_ms = roundMs(params.elapsedMs);
    attempt.status = params.status;
    attempt.http_status = params.httpStatus;
    attempt.failure_classification = params.failureClassification;
    attempt.provider_interaction_id = params.providerInteractionId;
    attempt.provider_response_status = params.providerResponseStatus;
    if (params.providerInteractionId) {
      call.provider_interaction_id = params.providerInteractionId;
    }
    this.emit("model_outer_attempt_end", {
      call_index: call.call_index,
      stage_name: call.stage_name,
      outer_attempt_index: attempt.outer_attempt_index,
      attempt_elapsed_ms: attempt.elapsed_ms,
      status: attempt.status,
      http_status: attempt.http_status,
      failure_classification: attempt.failure_classification,
      provider_interaction_id: attempt.provider_interaction_id,
      provider_response_status: attempt.provider_response_status,
      http_wire_attempts_count: attempt.http_wire_attempts.length,
    });
  }

  public finishModelCall(
    call: ModelCallTrace,
    params: {
      elapsedMs: number;
      completionStatus: "succeeded" | "failed";
      resolvedModel: string | null;
      failureClassification: string | null;
      providerInteractionId: string | null;
      providerResponseStatus: string | null;
      inputTokens: number;
      outputTokens: number;
      thoughtTokens: number;
      totalTokens: number;
    }
  ): void {
    call.ended_at_iso = new Date().toISOString();
    call.elapsed_ms = roundMs(params.elapsedMs);
    call.completion_status = params.completionStatus;
    call.resolved_model = params.resolvedModel;
    call.failure_classification = params.failureClassification;
    call.provider_interaction_id = params.providerInteractionId || call.provider_interaction_id;
    call.provider_response_status = params.providerResponseStatus;
    call.input_tokens = params.inputTokens;
    call.output_tokens = params.outputTokens;
    call.thought_tokens = params.thoughtTokens;
    call.total_tokens = params.totalTokens;
    this.emit("model_call_end", {
      call_index: call.call_index,
      stage_name: call.stage_name,
      requested_model: call.requested_model,
      resolved_model: call.resolved_model,
      completion_status: call.completion_status,
      failure_classification: call.failure_classification,
      call_elapsed_ms: call.elapsed_ms,
      total_outer_attempts: call.total_outer_attempts,
      total_http_wire_attempts: call.total_http_wire_attempts,
      provider_interaction_id: call.provider_interaction_id,
      provider_request_id: call.provider_request_id,
      provider_response_status: call.provider_response_status,
      input_tokens: call.input_tokens,
      output_tokens: call.output_tokens,
      thought_tokens: call.thought_tokens,
      total_tokens: call.total_tokens,
    });
  }

  /**
   * Creates a passive pass-through `fetch` wrapper that observes every underlying HTTP wire call
   * (including SDK-internal retries and automatic continuation hops) without modifying any
   * request URL, headers, payload, timeout, signal, or response body bytes.
   */
  public createObservedMetadataFetch(
    call: ModelCallTrace,
    getActiveOuterAttempt: () => ModelOuterAttemptTrace | null,
    baseFetch: typeof fetch = globalThis.fetch
  ): typeof fetch {
    let lastWireEndedPerfMs: number | null = null;
    let lastWireOuterIdx: number | null = null;

    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const outer = getActiveOuterAttempt();
      const outerIdx = outer?.outer_attempt_index ?? 0;
      const nowPerf = performance.now();
      const sdkRetryBackoffMs =
        lastWireEndedPerfMs !== null && lastWireOuterIdx === outerIdx
          ? roundMs(Math.max(0, nowPerf - lastWireEndedPerfMs))
          : 0;

      const wireIdx = outer ? outer.http_wire_attempts.length + 1 : call.total_http_wire_attempts + 1;
      const globalWireIdx = ++this.globalWireAttemptSeq;
      const method = (
        init?.method ||
        (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const urlPathname = extractSafePathname(input);
      const requestBodyBytes = await measureRequestBodyBytes(input, init);
      const activeSignal =
        init?.signal ||
        (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined);

      const wireRec: ModelHttpWireAttemptTrace = {
        wire_attempt_index: wireIdx,
        global_wire_attempt_index: globalWireIdx,
        method,
        url_pathname: urlPathname,
        request_body_bytes: requestBodyBytes,
        sent_at_iso: new Date().toISOString(),
        elapsed_since_trace_start_ms: this.elapsedSinceStartMs(),
        sdk_retry_backoff_ms: sdkRetryBackoffMs,
        response_headers_at_iso: null,
        ttfb_headers_ms: null,
        first_output_at_iso: null,
        first_output_ms: null,
        last_output_at_iso: null,
        disconnect_or_error_at_iso: null,
        http_status: null,
        provider_request_id: null,
        response_bytes: 0,
        completion_status: "in_flight",
        aborted_by_client_signal: false,
        error_name: null,
        error_code: null,
        total_wire_elapsed_ms: null,
      };
      if (outer) {
        outer.http_wire_attempts.push(wireRec);
      }
      call.total_http_wire_attempts += 1;

      this.emit("model_http_wire_sent", {
        call_index: call.call_index,
        stage_name: call.stage_name,
        outer_attempt_index: outerIdx,
        wire_attempt_index: wireIdx,
        global_wire_attempt_index: globalWireIdx,
        method,
        url_pathname: urlPathname,
        request_body_bytes: requestBodyBytes,
        sdk_retry_backoff_ms: sdkRetryBackoffMs,
      });

      const wireStartPerf = performance.now();
      try {
        const res = await baseFetch(input, init);
        const headersPerf = performance.now();
        wireRec.response_headers_at_iso = new Date().toISOString();
        wireRec.ttfb_headers_ms = roundMs(Math.max(0, headersPerf - wireStartPerf));
        wireRec.http_status = res.status;
        wireRec.provider_request_id = extractSafeProviderRequestId(res.headers);
        if (wireRec.provider_request_id) {
          call.provider_request_id = wireRec.provider_request_id;
        }

        this.emit("model_http_response_headers", {
          call_index: call.call_index,
          stage_name: call.stage_name,
          outer_attempt_index: outerIdx,
          wire_attempt_index: wireIdx,
          http_status: wireRec.http_status,
          ttfb_headers_ms: wireRec.ttfb_headers_ms,
          provider_request_id: wireRec.provider_request_id,
        });

        if (!res.body || typeof TransformStream === "undefined") {
          const endPerf = performance.now();
          wireRec.last_output_at_iso = new Date().toISOString();
          wireRec.total_wire_elapsed_ms = roundMs(Math.max(0, endPerf - wireStartPerf));
          wireRec.completion_status = res.ok ? "completed" : "http_error";
          lastWireEndedPerfMs = endPerf;
          lastWireOuterIdx = outerIdx;
          this.emit("model_http_wire_end", {
            call_index: call.call_index,
            outer_attempt_index: outerIdx,
            wire_attempt_index: wireIdx,
            http_status: wireRec.http_status,
            completion_status: wireRec.completion_status,
            response_bytes: wireRec.response_bytes,
            total_wire_elapsed_ms: wireRec.total_wire_elapsed_ms,
          });
          return res;
        }

        const tracerRef = this;
        const passThrough = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const chunkNowIso = new Date().toISOString();
            const chunkNowPerf = performance.now();
            if (!wireRec.first_output_at_iso) {
              wireRec.first_output_at_iso = chunkNowIso;
              wireRec.first_output_ms = roundMs(Math.max(0, chunkNowPerf - wireStartPerf));
              tracerRef.emit("model_http_first_output", {
                call_index: call.call_index,
                outer_attempt_index: outerIdx,
                wire_attempt_index: wireIdx,
                first_output_ms: wireRec.first_output_ms,
              });
            }
            wireRec.last_output_at_iso = chunkNowIso;
            wireRec.response_bytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
          flush() {
            const endPerf = performance.now();
            wireRec.last_output_at_iso = wireRec.last_output_at_iso || new Date().toISOString();
            wireRec.total_wire_elapsed_ms = roundMs(Math.max(0, endPerf - wireStartPerf));
            wireRec.completion_status = res.ok ? "completed" : "http_error";
            lastWireEndedPerfMs = endPerf;
            lastWireOuterIdx = outerIdx;
            tracerRef.emit("model_http_wire_end", {
              call_index: call.call_index,
              outer_attempt_index: outerIdx,
              wire_attempt_index: wireIdx,
              http_status: wireRec.http_status,
              completion_status: wireRec.completion_status,
              response_bytes: wireRec.response_bytes,
              ttfb_headers_ms: wireRec.ttfb_headers_ms,
              first_output_ms: wireRec.first_output_ms,
              total_wire_elapsed_ms: wireRec.total_wire_elapsed_ms,
            });
          },
        });

        const observedStream = res.body.pipeThrough(passThrough);
        return new Response(observedStream, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      } catch (err) {
        const endPerf = performance.now();
        const errMeta = extractSafeErrorMeta(err);
        const isAborted =
          Boolean(activeSignal?.aborted) ||
          errMeta.error_name === "AbortError" ||
          errMeta.error_name === "TimeoutError";
        wireRec.disconnect_or_error_at_iso = new Date().toISOString();
        wireRec.aborted_by_client_signal = Boolean(activeSignal?.aborted);
        wireRec.error_name = errMeta.error_name;
        wireRec.error_code = errMeta.error_code;
        wireRec.completion_status = isAborted ? "aborted" : "network_error";
        wireRec.total_wire_elapsed_ms = roundMs(Math.max(0, endPerf - wireStartPerf));
        lastWireEndedPerfMs = endPerf;
        lastWireOuterIdx = outerIdx;

        this.emit("model_http_wire_disconnect", {
          call_index: call.call_index,
          stage_name: call.stage_name,
          outer_attempt_index: outerIdx,
          wire_attempt_index: wireIdx,
          completion_status: wireRec.completion_status,
          aborted_by_client_signal: wireRec.aborted_by_client_signal,
          error_name: wireRec.error_name,
          error_code: wireRec.error_code,
          total_wire_elapsed_ms: wireRec.total_wire_elapsed_ms,
        });
        throw err;
      }
    };
  }

  public recordFinalResponse(status: string, extraMeta?: Record<string, string | number | boolean | null>): void {
    this.finalResponseAtIso = new Date().toISOString();
    this.totalElapsedMs = this.elapsedSinceStartMs();
    this.finalStatus = status;
    const summary = this.buildStageElapsedSummary();
    this.emit("final_response", {
      final_status: status,
      total_elapsed_ms: this.totalElapsedMs,
      model_calls_count: this.modelCalls.length,
      ...summary,
      ...(extraMeta || {}),
    });
  }

  private buildStageElapsedSummary(): Record<string, number | null> {
    const modelCallsTotalMs =
      this.modelCalls.length > 0
        ? roundMs(this.modelCalls.reduce((sum, c) => sum + (c.elapsed_ms ?? 0), 0))
        : 0;
    return {
      postgres_hydration_ms: this.stages.postgres_hydration?.elapsed_ms ?? null,
      issue_and_fact_analysis_ms: this.stages.issue_and_fact_analysis?.elapsed_ms ?? null,
      retrieval_and_evidence_assembly_ms:
        this.stages.retrieval_and_evidence_assembly?.elapsed_ms ?? null,
      model_calls_total_ms: modelCallsTotalMs,
      verification_ms: this.stages.verification?.elapsed_ms ?? null,
      persistence_ms: this.stages.persistence?.elapsed_ms ?? null,
      total_elapsed_ms: this.totalElapsedMs,
    };
  }

  public toSnapshot(): QueryStageTraceSnapshot {
    return {
      schema_version: "reg24.stage_trace.v1",
      instrumentation_only: true,
      trace_id: this.traceId,
      surface: this.surface,
      request_received_at_iso: this.requestReceivedAtIso,
      final_response_at_iso: this.finalResponseAtIso,
      total_elapsed_ms: this.totalElapsedMs ?? this.elapsedSinceStartMs(),
      final_status: this.finalStatus,
      stages: {
        postgres_hydration: this.stages.postgres_hydration,
        issue_and_fact_analysis: this.stages.issue_and_fact_analysis,
        retrieval_and_evidence_assembly: this.stages.retrieval_and_evidence_assembly,
        verification: this.stages.verification,
        persistence: this.stages.persistence,
      },
      model_calls: this.modelCalls,
      stage_elapsed_ms_summary: this.buildStageElapsedSummary(),
    };
  }
}
