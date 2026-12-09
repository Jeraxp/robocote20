import { extractGuid, postCalcular, type CalcularPayload } from '../segfy/calcular.js';
import { getQuoteSummary, SEGFY_RAMO_BY_QUOTE_RAMO, type QuoteRamo, type QuoteSummary } from './summary.js';

export interface AutoF1QuoteRun {
  ok: true;
  source: 'segfy-calculate-show-results';
  guid: string;
  quoteRoomPath: string;
  quoteSummary: QuoteSummary | null;
  calculateStatus: string;
  mode: string;
  vehicleProfile: 'catalog_fipe' | 'none';
  ramo: QuoteRamo;
  elapsedMs: number;
}

export async function runSegfyQuote(
  payload: CalcularPayload,
  ramo: QuoteRamo,
  mode: string,
  vehicleProfile: AutoF1QuoteRun['vehicleProfile'],
  startedAt: number,
  timeoutMs: number,
): Promise<AutoF1QuoteRun> {
  const calculate = await postCalcular(payload, SEGFY_RAMO_BY_QUOTE_RAMO[ramo]);
  const guid = extractGuid(calculate);
  // Uma falha de leitura não invalida o envio aceito. A sala consulta o mesmo GUID.
  const readTimeout = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(3000, timeoutMs)) : 3000;
  let quoteSummary: QuoteSummary | null = null;
  try {
    quoteSummary = await getQuoteSummary(guid, undefined, undefined, ramo, AbortSignal.timeout(readTimeout));
  } catch {
    // O link já está disponível enquanto o resultado é processado ou a consulta está indisponível.
  }
  const query = ramo === 'auto' ? '' : `?ramo=${ramo}`;
  return {
    ok: true, source: 'segfy-calculate-show-results', guid,
    quoteRoomPath: `/quote-room/${encodeURIComponent(guid)}${query}`,
    quoteSummary, calculateStatus: calculate.body.status ?? 'unknown',
    mode, vehicleProfile, ramo, elapsedMs: Date.now() - startedAt,
  };
}
