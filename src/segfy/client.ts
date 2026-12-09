import 'dotenv/config';
import { getBearer } from './auth.js';
import { dumpJSON } from '../utils/logger.js';
import { redactString } from '../utils/redact.js';

const BASE_URL = process.env.SEGFY_BASE_URL ?? 'https://api.automation.segfy.com';
const CORRETORA_TOKEN = process.env.RPI_CORRETORA_TOKEN ?? '';

if (!CORRETORA_TOKEN) {
  console.warn('⚠️  RPI_CORRETORA_TOKEN não definido — chamadas protegidas devem retornar 401/VALIDACAO');
}

export type TokenTransport =
  | 'none'
  | 'query_corretora_token'
  | 'query_token'
  | 'body_corretora_token'
  | 'body_token'
  | 'body_config_token';

export interface SegfyResponse<T = unknown> {
  ok: boolean;
  status: number;
  contentType: string | null;
  timeMs: number;
  body: T;
  url: string;
  transport: TokenTransport;
}

interface SegfyRequestOptions {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | boolean>;
  body?: Record<string, unknown>;
  tokenTransport?: TokenTransport;
  logName?: string;
  signal?: AbortSignal;
}

/**
 * A Segfy autoriza por PRODUTO: o token que cota veículo respondeu 401
 * "Api não autorizada" em /api/residence/ no 1º teste real (03/09) — residencial
 * é OUTRO token, confirmado pela Segfy. Um token por ramo quando existir;
 * senão vale o da corretora. Lido na hora da chamada: chega por env sem restart.
 */
const TOKEN_POR_RAMO: Array<[string, string]> = [
  ['/api/residence/', 'SEGFY_TOKEN_RESIDENCE'],
  ['/api/life/', 'SEGFY_TOKEN_LIFE'],
  ['/api/enterprise/', 'SEGFY_TOKEN_ENTERPRISE'],
  ['/api/condominium/', 'SEGFY_TOKEN_CONDOMINIUM'],
  ['/api/travel/', 'SEGFY_TOKEN_TRAVEL'],
];

export function tokenForPath(path: string): string {
  for (const [prefixo, env] of TOKEN_POR_RAMO) {
    if (path.includes(prefixo)) return process.env[env]?.trim() || CORRETORA_TOKEN;
  }
  return CORRETORA_TOKEN;
}

function withTokenInBody(
  bodyData: Record<string, unknown>,
  tokenTransport: TokenTransport,
  token: string,
): Record<string, unknown> {
  if (!token) return bodyData;
  if (tokenTransport === 'body_corretora_token') {
    return { ...bodyData, corretora_token: token };
  }
  if (tokenTransport === 'body_token') {
    return { ...bodyData, token };
  }
  if (tokenTransport === 'body_config_token') {
    const config = typeof bodyData.config === 'object' && bodyData.config !== null ? bodyData.config : {};
    return { ...bodyData, config: { ...config, token } };
  }
  return bodyData;
}

function withTokenInQuery(url: URL, tokenTransport: TokenTransport, token: string): void {
  if (!token) return;
  if (tokenTransport === 'query_corretora_token') {
    url.searchParams.set('corretora_token', token);
  }
  if (tokenTransport === 'query_token') {
    url.searchParams.set('token', token);
  }
}

async function parseBody(res: Response): Promise<{ body: unknown; contentType: string | null }> {
  // CRÍTICO: NUNCA aplicar redactDeep aqui — body é dado de negócio, não log.
  // A redação só acontece no dumpJSON (logger.ts). Aplicar aqui transforma
  // null em "<PII_MASKED>" e corrompe lógica downstream (Jera 2026-05-18).
  const contentType = res.headers.get('content-type');
  const text = await res.text();
  if (contentType?.includes('application/json')) {
    try {
      return { body: JSON.parse(text), contentType };
    } catch {
      return { body: text, contentType };
    }
  }
  return { body: text, contentType };
}

export async function segfyRequest<T = unknown>({
  method,
  path,
  query = {},
  body = {},
  tokenTransport = method === 'GET' ? 'query_corretora_token' : 'body_corretora_token',
  logName,
  signal,
}: SegfyRequestOptions): Promise<SegfyResponse<T>> {
  const bearer = await getBearer(false, signal);
  const url = new URL(path, BASE_URL);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, String(value));
  }
  const token = tokenForPath(path);
  withTokenInQuery(url, tokenTransport, token);

  const payload = withTokenInBody(body, tokenTransport, token);
  const start = Date.now();
  const res = await fetch(url.toString(), {
    method,
    signal,
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
  });
  const timeMs = Date.now() - start;
  const { body: responseBody, contentType } = await parseBody(res);

  const result: SegfyResponse<T> = {
    ok: res.ok,
    status: res.status,
    contentType,
    timeMs,
    body: responseBody as T,
    url: redactString(url.toString(), [bearer]),
    transport: tokenTransport,
  };

  if (logName) {
    await dumpJSON(`${method.toLowerCase()}__${logName}`, {
      request: {
        method,
        url: url.toString(),
        transport: tokenTransport,
        body: method === 'POST' ? payload : undefined,
      },
      response: result,
    }).catch(() => console.warn(`[segfy] Falha ao gravar log de ${method} ${path}`));
  }
  console.log(`→ ${method} ${path} (${timeMs}ms) HTTP ${res.status} [${tokenTransport}]`);
  return result;
}

export async function segfyGET<T = unknown>(
  path: string,
  query: Record<string, string | number | boolean> = {},
  logName?: string,
  tokenTransport: TokenTransport = 'query_corretora_token',
): Promise<SegfyResponse<T>> {
  return segfyRequest<T>({ method: 'GET', path, query, logName, tokenTransport });
}

export async function segfyPOST<T = unknown>(
  path: string,
  bodyData: Record<string, unknown>,
  logName?: string,
  tokenTransport: TokenTransport = 'body_corretora_token',
  signal?: AbortSignal,
): Promise<SegfyResponse<T>> {
  return segfyRequest<T>({ method: 'POST', path, body: bodyData, logName, tokenTransport, signal });
}
