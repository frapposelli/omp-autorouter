// The port to omp's judge models: what the classifier needs from a transport.
// src/infra/gateway.ts implements it over `omp auth-gateway stdio`; tests substitute their own.

export interface GatewayResponse {
  status: number;
  body: unknown;
}

export interface GatewayTransport {
  request(path: string, body: unknown, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<GatewayResponse>;
  close(): void;
}

/** The transport cannot reach a judge at all (no gateway, it died, it never became ready). */
export class GatewayUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayUnavailableError";
  }
}
