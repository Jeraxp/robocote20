import { randomUUID } from 'crypto';
import { segfyPOST, type SegfyResponse } from './client.js';

export type CalcularPayload = Record<string, unknown>;
export type SegfyRamo = 'vehicle' | 'residence';

export function segfyRamoPath(ramo: SegfyRamo, resource: string): string {
  return `/api/${ramo}/version/1.0/${resource}`;
}

interface CalcularResponse {
  guid?: string;
  status?: string;
  validations?: unknown;
}

export async function postCalcular(
  payload: CalcularPayload,
  ramo: SegfyRamo = 'vehicle',
): Promise<SegfyResponse<CalcularResponse>> {
  // A consulta por GUID dispensa callback. Retira o campo até em payloads antigos da bancada.
  const config = typeof payload.config === 'object' && payload.config !== null ? { ...payload.config } : {};
  Reflect.deleteProperty(config, 'callback');
  return segfyPOST<CalcularResponse>(
    segfyRamoPath(ramo, 'calculate'),
    { ...payload, config },
    `calcular_${ramo}_${randomUUID().slice(0, 8)}`,
    'body_config_token',
  );
}

export function extractGuid({ ok, body }: SegfyResponse<CalcularResponse>): string {
  if (ok && body && typeof body.guid === 'string' && body.guid.trim()) return body.guid.trim();
  if (body && typeof body.status === 'string') {
    const issues = body.validations ? `: ${JSON.stringify(body.validations)}` : '';
    throw new Error(`Segfy calculate retornou ${body.status}${issues}`);
  }
  throw new Error('A Segfy respondeu o calculate, mas não devolveu GUID da cotação.');
}
