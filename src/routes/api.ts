import { Hono } from 'hono';
import { z } from 'zod';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { createHash, timingSafeEqual } from 'crypto';
import type { Context } from 'hono';
import { adminStore, PasswordResetNotAllowedError, UserNotFoundError } from '../admin/store.js';
import {
  canManageUsers,
  canManageWhatsapp,
  resolveAuthContext,
  tenantScope,
  writableTenantId,
} from '../auth/context.js';
import { requirePanelAccess, resolveConfigTenantId } from './painelAcesso.js';
import { authMiddleware } from '../auth/middleware.js';
import { generateTempPassword, hashPassword, verifyPassword } from '../auth/password.js';
import {
  findUserForLogin,
  createSession,
  deleteSession,
  setSessionImpersonation,
  resolveSession,
  authConfigured,
  SESSION_COOKIE,
} from '../auth/session.js';
import { getPostgresPool } from '../db/postgres.js';
import { getQuoteSummary, QuoteResultsPending, type QuoteCustomerInfo, type CoveragePreference } from '../quote/summary.js';
import { cacheQuoteContext, readQuoteContext } from '../quote/contextCache.js';
import { getAgentName } from '../tenant/agent.js';
import {
  getTenantQuoteConfig,
  saveTenantQuoteConfig,
  type TenantQuoteConfigShape,
} from '../tenant/quoteConfig.js';
import { autoF1QuoteRequestSchema, runAutoF1Quote } from '../journey/autoF1.js';
import { handleAutoF1AssistantMessage, parseAssistantRequest } from '../assistant/autoF1.js';
import { parseRagSearchRequest, searchKnowledge } from '../assistant/rag.js';
import {
  appendSessionInteraction,
  createInitialSessionState,
  sessionStore,
  type PipelineStage,
  type SessionAnswer,
  type SessionState,
} from '../session/store.js';
import {
  connectEvolutionInstance,
  createEvolutionInstance,
  getEvolutionConnectionState,
} from '../channels/whatsapp/evolution.js';
import { sendWhatsappText } from '../channels/whatsapp/transport.js';
import { clearWhatsappAccountCache } from '../tenant/whatsappAccount.js';
import { WhatsappNumberTakenError } from '../admin/store.js';
import { buildRecapMessage, SERVICE_TYPE_QUESTION } from '../core/conversation/language.js';
import { STEP_PROMPT, RESIDENCIAL_STEP_ORDER, applyRamoWording, ramoFromAnswers, type StepId } from '../core/conversation/steps.js';
import { exigirRotasDeTeste } from './rotasDeTeste.js';

export const api = new Hono();

// Rotas avulsas sem login (cotação real e IA): só com ROBOCOTE_ROTAS_DE_TESTE=1.
api.use('/jornadas/auto/f1/cotacao', exigirRotasDeTeste);
api.use('/assistente/auto/f1/mensagem', exigirRotasDeTeste);
api.use('/assistente/rag/search', exigirRotasDeTeste);

// Resolve sessão real (login) e injeta AuthContext antes de qualquer handler.
api.use('*', authMiddleware);

const COOKIE_SECURE = process.env.NODE_ENV === 'production';
/** Quando '1', desabilita o fallback de token de painel — só login real é aceito. */
const TOKEN_AUTH_DISABLED = process.env.ROBOCOTE_DISABLE_TOKEN_AUTH === '1';

function secureTokenEquals(candidate: string, expected: string): boolean {
  const candidateHash = createHash('sha256').update(candidate).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

function readPanelToken(c: Context): string {
  const explicit = c.req.header('x-robocote-panel-token')?.trim();
  if (explicit) return explicit;

  const authorization = c.req.header('authorization')?.trim();
  if (authorization?.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim();
  }
  return '';
}

// requirePanelAccess e resolveConfigTenantId vivem em routes/painelAcesso.ts
// desde que o webchat ganhou rotas próprias — regra de acesso duplicada diverge.

// ─── Autenticação real (login + sessão server-side) ─────────────────────────
const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

function setSessionCookie(c: Context, sessionId: string): void {
  setCookie(c, SESSION_COOKIE, sessionId, {
    httpOnly: true,
    secure: COOKIE_SECURE,
    sameSite: 'Lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60,
  });
}

/** Registra evento de auditoria (best-effort — não derruba o fluxo se falhar). */
async function recordAuditEvent(input: {
  tenantId: string | null;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  if (!authConfigured()) return;
  try {
    await getPostgresPool().query(
      `insert into audit_events (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
       values ($1, $2, $3, $4, $5, $6::jsonb)`,
      [input.tenantId, input.actorUserId, input.action, input.entityType, input.entityId ?? null, JSON.stringify(input.metadata ?? {})],
    );
  } catch {
    // auditoria é best-effort; não interrompe a ação principal
  }
}

api.post('/auth/login', async (c) => {
  if (!authConfigured()) {
    return c.json({ ok: false, error: 'login indisponível (Postgres não configurado)' }, 503);
  }
  const raw = await c.req.json().catch(() => null);
  const parsed = loginSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ ok: false, error: 'email e senha são obrigatórios' }, 400);
  }

  const user = await findUserForLogin(parsed.data.email);
  // Mensagem genérica pra não revelar se o email existe (anti-enumeração).
  const invalid = () => c.json({ ok: false, error: 'email ou senha inválidos' }, 401);
  if (!user) return invalid();
  const ok = await verifyPassword(parsed.data.password, user.passwordHash);
  if (!ok) return invalid();

  const sessionId = await createSession(user.userId, {
    ip: c.req.header('x-forwarded-for') ?? undefined,
    userAgent: c.req.header('user-agent') ?? undefined,
  });
  setSessionCookie(c, sessionId);

  return c.json({
    ok: true,
    user: {
      userId: user.userId,
      name: user.name,
      email: user.email,
      role: user.role,
      tenantId: user.tenantId,
      mustChangePassword: user.mustChangePassword,
    },
  });
});

api.post('/auth/logout', async (c) => {
  const sessionId = getCookie(c, SESSION_COOKIE);
  if (sessionId) await deleteSession(sessionId).catch(() => undefined);
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

api.get('/auth/me', async (c) => {
  const auth = resolveAuthContext(c);
  if (auth.authMode !== 'session') {
    return c.json({ ok: false, authRequired: true, error: 'não autenticado' }, 401);
  }
  return c.json({
    ok: true,
    user: {
      userId: auth.userId,
      name: auth.name,
      email: auth.email,
      role: auth.role,
      tenantId: auth.tenantId,
      isSuperadmin: auth.isSuperadmin,
      impersonatingTenantId: auth.impersonatingTenantId ?? null,
      mustChangePassword: auth.mustChangePassword ?? false,
    },
  });
});

const changePasswordSchema = z.object({
  currentPassword: z.string().optional().default(''),
  newPassword: z.string().min(6),
});

api.post('/auth/change-password', async (c) => {
  const auth = resolveAuthContext(c);
  if (auth.authMode !== 'session') {
    return c.json({ ok: false, authRequired: true, error: 'não autenticado' }, 401);
  }
  const raw = await c.req.json().catch(() => null);
  const parsed = changePasswordSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ ok: false, error: 'a nova senha precisa ter ao menos 6 caracteres' }, 400);
  }

  const result = await getPostgresPool().query<{ password_hash: string | null; must_change_password: boolean }>(
    'select password_hash, must_change_password from users where id = $1 limit 1',
    [auth.userId],
  );
  const row = result.rows[0];

  // No primeiro acesso (must_change_password) a sessão já autentica — não exige a senha atual.
  // Em troca voluntária posterior, exige e valida a senha atual.
  if (!row?.must_change_password) {
    if (!parsed.data.currentPassword) {
      return c.json({ ok: false, error: 'informe sua senha atual' }, 400);
    }
    const ok = await verifyPassword(parsed.data.currentPassword, row?.password_hash);
    if (!ok) return c.json({ ok: false, error: 'senha atual incorreta' }, 401);
  }

  const newHash = await hashPassword(parsed.data.newPassword);
  await getPostgresPool().query(
    'update users set password_hash = $1, must_change_password = false, updated_at = now() where id = $2',
    [newHash, auth.userId],
  );
  return c.json({ ok: true });
});

// ─── Impersonation: superadmin "vira" uma corretora pra dar suporte ──────────
const impersonateSchema = z.object({ tenantId: z.string().min(1) });

api.post('/auth/impersonate', async (c) => {
  const auth = resolveAuthContext(c);
  if (auth.authMode !== 'session' || !auth.isSuperadmin) {
    return c.json({ ok: false, error: 'apenas superadmin pode acessar painéis de corretoras' }, 403);
  }
  const raw = await c.req.json().catch(() => null);
  const parsed = impersonateSchema.safeParse(raw);
  if (!parsed.success) return c.json({ ok: false, error: 'tenantId obrigatório' }, 400);

  // valida que o tenant existe
  const exists = await getPostgresPool().query('select 1 from tenants where id = $1 limit 1', [parsed.data.tenantId]);
  if (exists.rowCount === 0) return c.json({ ok: false, error: 'corretora não encontrada' }, 404);

  await setSessionImpersonation(auth.sessionId ?? '', parsed.data.tenantId);
  await recordAuditEvent({
    tenantId: parsed.data.tenantId,
    actorUserId: auth.userId,
    action: 'impersonate_start',
    entityType: 'tenant',
    entityId: parsed.data.tenantId,
  });

  return c.json({ ok: true, impersonatingTenantId: parsed.data.tenantId });
});

api.post('/auth/stop-impersonate', async (c) => {
  const auth = resolveAuthContext(c);
  if (auth.authMode !== 'session') {
    return c.json({ ok: false, authRequired: true, error: 'não autenticado' }, 401);
  }
  if (auth.sessionId) await setSessionImpersonation(auth.sessionId, null);
  if (auth.impersonatingTenantId) {
    await recordAuditEvent({
      tenantId: auth.impersonatingTenantId,
      actorUserId: auth.userId,
      action: 'impersonate_stop',
      entityType: 'tenant',
      entityId: auth.impersonatingTenantId,
    });
  }
  return c.json({ ok: true });
});

// Cache movido pra src/quote/contextCache.ts (compartilhado com orchestrator WhatsApp).

function normalizeCoveragePreference(value: string | undefined): CoveragePreference {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.includes('economia')) return 'Economia';
  if (normalized.includes('equilib') || normalized.includes('equilíb')) return 'Equilíbrio';
  if (normalized.includes('prote') || normalized.includes('protec')) return 'Proteção';
  return null;
}

const PANEL_STEP_ORDER = [
  'name',
  'vehicle_brand',
  'vehicle_year',
  'vehicle_model',
  'usage',
  'renewal_status',
  'zip_code',
  'residence_type',
  'residence_garage',
  'marital_status',
  'coverage',
  'contact',
  'driver_birth_date',
  'driver_sex',
  'document',
  'quote_link',
] as const;

const PANEL_LABELS: Record<string, string> = {
  service_type: 'Triagem',
  branch_select: 'Ramo',
  insurance_branch: 'Ramo',
  name: 'Nome',
  vehicle_brand: 'Marca',
  vehicle_year: 'Ano',
  vehicle_model: 'Modelo',
  usage: 'Uso',
  renewal_status: 'Renovação',
  zip_code: 'CEP',
  residence_type: 'Residência',
  residence_garage: 'Garagem',
  marital_status: 'Estado civil',
  coverage: 'Perfil',
  contact: 'Contato',
  source: 'Origem',
  vehicle_hint: 'Veículo informado',
  notes: 'Observações',
  driver_birth_date: 'Nascimento',
  driver_sex: 'Sexo',
  document: 'CPF',
  quote_link: 'Cotação',
  // Residencial
  res_zip: 'CEP do imóvel',
  res_street: 'Rua',
  res_neighborhood: 'Bairro',
  res_city: 'Cidade',
  res_state: 'UF',
  res_street_type: 'Tipo de logradouro',
  res_number: 'Número',
  res_complement: 'Complemento',
  res_segment: 'Tipo de imóvel',
  res_construction: 'Construção',
  res_residence_type: 'Uso do imóvel',
  res_building_value: 'Valor da construção',
  res_content_value: 'Valor do conteúdo',
  res_condominium: 'Condomínio fechado',
  res_alarm: 'Alarme',
  res_grills: 'Grades nas janelas',
  res_countryside: 'Zona rural',
  res_owner: 'Proprietário',
  res_new: 'Reposição a novo',
};

const PIPELINE_STAGES: Array<{ key: PipelineStage; label: string }> = [
  { key: 'novos_leads', label: 'Novos Leads' },
  { key: 'contatados', label: 'Contatados' },
  { key: 'em_negociacao', label: 'Em Negociação' },
  { key: 'sem_retorno', label: 'Sem Retorno' },
  { key: 'vendas', label: 'Vendas' },
  { key: 'perdido', label: 'Perdido' },
  // Acervo do legado — fora do funil ativo, por último de propósito.
  { key: 'historico', label: 'Histórico' },
];

function stableLeadId(session: SessionState): string {
  return createHash('sha256')
    .update(`${session.tenantId}:${session.channel}:${session.channelUserId}`)
    .digest('hex')
    .slice(0, 18);
}

function maskSensitive(value: string): string {
  return value
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '<CPF protegido>')
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, '<CNPJ protegido>')
    .replace(/\b\d{5}-?\d{3}\b/g, '<CEP protegido>')
    .replace(/\b(?:\+?55\s*)?\(?\d{2}\)?\s?9?\d{4}-?\d{4}\b/g, '<telefone protegido>');
}

function maskChannelUser(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 4) return '<canal protegido>';
  const tail = digits.slice(-4);
  if (digits.startsWith('55') && digits.length >= 12) return `+55 ** *****-${tail}`;
  return `(**) *****-${tail}`;
}

function firstNameFrom(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.split(/\s+/)[0] ?? null;
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function normalizeManualPhone(value: unknown): string {
  if (typeof value !== 'string') return '';
  const digits = value.replace(/\D/g, '');
  // Decisão pelo COMPRIMENTO, não pelo prefixo: 10-11 dígitos = número local (sempre
  // ganha o país) — senão DDD 55 (Santa Maria/RS) seria confundido com +55 e truncado.
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) return digits;
  return '';
}

function normalizeDocumentType(value: unknown): 'cpf' | 'cnpj' | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'cpf' || normalized === 'cnpj') return normalized;
  return null;
}

function normalizeDocument(value: unknown, type: 'cpf' | 'cnpj'): string {
  if (typeof value !== 'string') return '';
  const digits = value.replace(/\D/g, '');
  const expected = type === 'cpf' ? 11 : 14;
  return digits.length === expected ? digits : '';
}

function normalizeTenantUserRole(value: unknown): 'admin' | 'operador' {
  return value === 'admin' ? 'admin' : 'operador';
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return '';
  return email.slice(0, 180);
}

function whatsappInstanceNameForTenant(tenantId: string): string {
  return `robocote-${tenantId}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function evolutionStateToWhatsappStatus(state: string | undefined): 'connected' | 'connecting' | 'disconnected' | 'logged_out' | 'created' {
  const normalized = state?.trim().toLowerCase() ?? '';
  if (normalized.includes('connecting') || normalized.includes('pairing')) return 'connecting';
  if (normalized.includes('open') || normalized.includes('connect')) return 'connected';
  if (normalized.includes('logout') || normalized.includes('logged')) return 'logged_out';
  if (normalized.includes('close') || normalized.includes('disconnect')) return 'disconnected';
  return 'created';
}

function manualAnswer(id: string, label: string, value: string): SessionAnswer {
  return { id, label, value, rawValue: value };
}

function sanitizeAnswer(answer: SessionAnswer): { id: string; label: string; value: string } {
  const base = PANEL_LABELS[answer.id] ?? answer.label ?? answer.id;
  // Procedência visível: o corretor precisa saber o que o lead AFIRMOU e o que a
  // base respondeu pelo CEP — são coisas diferentes na hora de confirmar o risco.
  const source = (answer.metadata as { source?: string } | undefined)?.source;
  const label = source === 'lookup' ? `${base} (pelo CEP)` : source === 'channel' ? `${base} (do WhatsApp)` : base;
  // Painel/Kanban é a interface do CORRETOR — ele precisa do dado REAL (CPF, telefone, CEP)
  // pra trabalhar o lead. Mascaramento PII fica só na conversa com o cliente. (Jera 2026-06-07)
  // CPF é gravado com value mascarado (657.***.***-90) e rawValue com o CPF real → devolve o real.
  if (answer.id === 'document' || answer.id === 'main_driver_document') {
    return { id: answer.id, label, value: answer.rawValue || answer.value || '' };
  }
  const value = answer.value || answer.rawValue || '';
  return { id: answer.id, label, value };
}

function leadProgress(session: SessionState): number {
  if (session.completed || session.stepId === 'complete') return 100;
  // Cada ramo tem a própria régua — medir residencial pelos steps de veículo dava 0% a jornada inteira.
  const order: readonly string[] = ramoFromAnswers(session.answers) === 'residencial' ? RESIDENCIAL_STEP_ORDER : PANEL_STEP_ORDER;
  const index = order.indexOf(session.stepId);
  if (index < 0) return 0;
  const answeredSteps = order.filter((step) => Boolean(session.answers[step])).length;
  return Math.round((answeredSteps / order.length) * 100);
}

function leadStatus(session: SessionState): { key: string; label: string } {
  if (session.completed || session.stepId === 'complete') return { key: 'quoted', label: 'Cotação entregue' };
  if (session.lastGuid) return { key: 'quoted', label: 'Cotação entregue' };
  if (session.stepId === 'quote_link') return { key: 'ready', label: 'Pronto para calcular' };
  if (session.pendingProposal) return { key: 'waiting', label: 'Aguardando confirmação' };
  return { key: 'active', label: 'Em atendimento' };
}

function stageLabel(stage: PipelineStage): string {
  return PIPELINE_STAGES.find((item) => item.key === stage)?.label ?? 'Novos Leads';
}

function inferredStage(session: SessionState): PipelineStage {
  if (session.completed || session.stepId === 'complete' || session.lastGuid) {
    return 'em_negociacao';
  }
  if (session.interactions?.some((item) => item.direction === 'outbound')) {
    return 'contatados';
  }
  return 'novos_leads';
}

function commercialStage(session: SessionState): { key: PipelineStage; label: string } {
  const key = session.pipelineStage ?? inferredStage(session);
  return { key, label: stageLabel(key) };
}

function sessionVehicle(session: SessionState): string {
  const brand = session.answers.vehicle_brand?.value;
  const model = session.answers.vehicle_model?.value;
  const year = session.answers.vehicle_year?.value;
  const structured = [brand, model, year].filter(Boolean).join(' · ');
  return structured || session.answers.vehicle_hint?.value || 'Veículo em coleta';
}

function sessionDisplayName(session: SessionState): string {
  return session.answers.name?.value || session.customerFirstName || 'Lead WhatsApp';
}

function serializeLead(session: SessionState) {
  const status = leadStatus(session);
  const stage = commercialStage(session);
  const interactions = (session.interactions ?? []).map((interaction) => ({
    id: interaction.id,
    at: new Date(interaction.at).toISOString(),
    direction: interaction.direction,
    text: maskSensitive(interaction.text),
    action: interaction.action ?? null,
    stepId: interaction.stepId ?? null,
    quoteGuid: interaction.quoteGuid ?? null,
  }));
  const latestInteraction = interactions.at(-1);
  const answers = Object.values(session.answers).map(sanitizeAnswer);

  return {
    id: stableLeadId(session),
    tenantId: session.tenantId,
    channel: session.channel,
    // Telefone e nome reais — corretor precisa ligar/identificar o lead. (Jera 2026-06-07)
    channelUser: session.channelUserId,
    name: sessionDisplayName(session),
    firstName: session.customerFirstName,
    status,
    stage,
    stepId: session.stepId,
    stepLabel: PANEL_LABELS[session.stepId] ?? session.stepId,
    progress: leadProgress(session),
    vehicle: sessionVehicle(session),
    coveragePreference: session.coveragePreference,
    quoteGuid: session.lastGuid,
    quoteRoomPath: session.lastGuid
      ? `/quote-room/${session.lastGuid}${ramoFromAnswers(session.answers) === 'residencial' ? '?ramo=residencial' : ''}`
      : null,
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: new Date(session.updatedAt).toISOString(),
    // Detector: o lead chegou por uma conta de canal não cadastrada — o sistema
    // não soube de quem era e atendeu no tenant padrão. Precisa ficar visível.
    tenantUnresolved: session.tenantUnresolved === true,
    answers,
    interactions,
    latestMessage: latestInteraction?.text ?? null,
    humanOverride: session.humanOverride?.active
      ? {
          active: true,
          source: session.humanOverride.source,
          startedAt: new Date(session.humanOverride.startedAt).toISOString(),
          lastActivityAt: new Date(session.humanOverride.lastActivityAt).toISOString(),
        }
      : null,
  };
}

// panelMetrics saiu daqui: contava a JANELA (500 leads) e não a base — "Leads:
// 500" era o teto se passando por total. Agora vem agregado do banco
// (sessionStore.metrics), sobre o escopo inteiro da corretora.

async function canAccessWhatsappInstance(auth: ReturnType<typeof resolveAuthContext>, instanceName: string): Promise<boolean> {
  const instances = await adminStore.listWhatsappInstances(auth, auth.isSuperadmin && !auth.tenantId ? undefined : auth.tenantId ?? undefined);
  return instances.some((item) => item.evolutionInstanceName === instanceName);
}

api.get('/jornadas/auto/f1', (c) =>
  c.json({
    ok: true,
    id: 'robocote-auto-f1',
    version: '2026-05-14-v3',
    mode: 'deterministic',
    quoteRoomPath: '/quote-room',
    policy: {
      cpf: 'coletar somente no fim do fluxo, antes de proposta/cálculo real',
      secrets: 'nunca expor token, bearer, CPF, placa, chassi ou payload bruto da Segfy no frontend',
      ai: 'IA futura deve operar os estados desta jornada, não substituir o contrato determinístico',
    },
    steps: [
      { id: 'name', label: 'Nome', type: 'text', required: true, prompt: 'Qual é seu nome completo?' },
      {
        id: 'vehicle_brand',
        label: 'Marca',
        type: 'choice',
        required: true,
        prompt: 'Qual a marca do veículo?',
        options: ['Honda', 'Toyota', 'Volkswagen', 'Fiat', 'Chevrolet', 'Hyundai', 'Outra'],
      },
      {
        id: 'vehicle_year',
        label: 'Ano',
        type: 'text',
        required: true,
        prompt: 'Qual o ano do veículo?',
      },
      {
        id: 'vehicle_model',
        label: 'Modelo',
        type: 'text',
        required: true,
        prompt: 'Qual o modelo do veículo?',
      },
      {
        id: 'usage',
        label: 'Uso',
        type: 'choice',
        required: true,
        prompt: 'Qual uso principal do veículo?',
        options: ['Uso pessoal', 'Trabalho/visitas', 'Empresa/frota'],
      },
      {
        id: 'renewal_status',
        label: 'Renovação',
        type: 'choice',
        required: true,
        prompt: 'É seguro novo ou renovação?',
        options: ['new', 'renewal'],
      },
      {
        id: 'zip_code',
        label: 'CEP',
        type: 'text',
        required: true,
        prompt: 'Qual o CEP de residência?',
      },
      {
        id: 'residence_type',
        label: 'Residência',
        type: 'choice',
        required: true,
        prompt: 'Casa ou apartamento?',
        options: ['house', 'apartment'],
      },
      {
        id: 'residence_garage',
        label: 'Garagem',
        type: 'choice',
        required: true,
        prompt: 'Tem garagem na residência?',
        options: ['yes_with_electronic_gate', 'yes_without_electronic_gate', 'no_garage'],
      },
      {
        id: 'marital_status',
        label: 'Estado civil',
        type: 'choice',
        required: true,
        prompt: 'Qual o estado civil?',
        options: ['single', 'married', 'divorced', 'widower'],
      },
      {
        id: 'coverage',
        label: 'Perfil',
        type: 'choice',
        required: true,
        prompt: 'Economia, equilíbrio ou proteção? (afeta só o tom consultivo)',
        options: ['Economia', 'Equilíbrio', 'Proteção'],
      },
      {
        id: 'contact',
        label: 'Contato',
        type: 'text',
        required: false,
        prompt: 'Qual WhatsApp para o corretor continuar? (opcional)',
      },
      { id: 'driver_birth_date', label: 'Nascimento', type: 'text', required: true, prompt: 'Data de nascimento do condutor?' },
      { id: 'driver_sex', label: 'Sexo', type: 'choice', required: true, prompt: 'Sexo do condutor?', options: ['male', 'female'] },
      { id: 'document', label: 'CPF', type: 'text', required: true, prompt: 'CPF (penúltima pergunta — entra só agora pra reduzir atrito)' },
      { id: 'quote_link', label: 'Link', type: 'action', required: true, prompt: 'Calcular com socket oficial e gerar link da cotação consultiva.' },
    ],
  }),
);

api.get('/admin/me', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  // Superadmin impersonando vê todos os tenants (pra poder trocar); senão escopo normal.
  const listAuth = auth.isSuperadmin ? { ...auth, tenantId: null } : auth;
  const tenants = await adminStore.listTenants(listAuth);
  return c.json({
    ok: true,
    auth,
    capabilities: {
      manageUsers: canManageUsers(auth),
      manageWhatsapp: canManageWhatsapp(auth),
      viewAllTenants: auth.isSuperadmin,
    },
    tenants,
    navigation: [
      { key: 'leads', label: 'Leads / CRM', enabled: true },
      // Conversas: acompanhar o diálogo IA↔lead ao vivo (Etapa A, só leitura).
      // Todo papel vê — o operador é justamente quem mais precisa desta tela.
      { key: 'conversas', label: 'Conversas', enabled: true },
      // Webchat: identidade e instalação são configuração da corretora, como Configurações.
      { key: 'webchat', label: 'Webchat', enabled: auth.role !== 'operador' },
      { key: 'tenants', label: 'Corretoras', enabled: auth.isSuperadmin },
      { key: 'users', label: 'Usuários', enabled: canManageUsers(auth) },
      { key: 'whatsapp', label: 'WhatsApp', enabled: canManageWhatsapp(auth) },
      { key: 'settings', label: 'Configurações', enabled: auth.role !== 'operador' },
      { key: 'support', label: 'Suporte Robocote', enabled: auth.isSuperadmin },
    ],
  });
});

api.get('/admin/tenants', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!auth.isSuperadmin) {
    return c.json({ ok: false, error: 'apenas superadmin pode listar corretoras' }, 403);
  }
  return c.json({ ok: true, tenants: await adminStore.listTenants(auth) });
});

api.post('/admin/tenants', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!auth.isSuperadmin) {
    return c.json({ ok: false, error: 'apenas superadmin pode criar corretoras' }, 403);
  }

  const body = await c.req.json().catch(() => null) as {
    documentType?: string;
    document?: string;
    brokerName?: string;
    brokerPhone?: string;
    managerName?: string;
    managerEmail?: string;
    managerWhatsapp?: string;
    createWhatsapp?: boolean;
  } | null;

  const documentType = normalizeDocumentType(body?.documentType);
  if (!documentType) {
    return c.json({ ok: false, error: 'tipo de documento deve ser cpf ou cnpj' }, 400);
  }

  const document = normalizeDocument(body?.document, documentType);
  const brokerName = cleanText(body?.brokerName, 140);
  const brokerPhone = normalizeManualPhone(body?.brokerPhone);
  const managerName = cleanText(body?.managerName, 120);
  const managerEmail = normalizeEmail(body?.managerEmail);
  const managerWhatsapp = normalizeManualPhone(body?.managerWhatsapp);

  if (!document) return c.json({ ok: false, error: `${documentType.toUpperCase()} inválido` }, 400);
  if (!brokerName) return c.json({ ok: false, error: 'nome da corretora é obrigatório' }, 400);
  if (!brokerPhone) return c.json({ ok: false, error: 'telefone principal válido é obrigatório' }, 400);
  if (!managerName) return c.json({ ok: false, error: 'nome do gestor é obrigatório' }, 400);
  if (!managerEmail) return c.json({ ok: false, error: 'email do gestor válido é obrigatório' }, 400);
  if (!managerWhatsapp) return c.json({ ok: false, error: 'WhatsApp do gestor válido é obrigatório' }, 400);

  try {
    const result = await adminStore.createTenantWithManager({
      documentType,
      document,
      brokerName,
      brokerPhone,
      managerName,
      managerEmail,
      managerWhatsapp,
    });

    let whatsapp: {
      instance: Awaited<ReturnType<typeof adminStore.createWhatsappInstance>>;
      evolution: Awaited<ReturnType<typeof createEvolutionInstance>> | null;
    } | null = null;
    if (body?.createWhatsapp !== false) {
      const instanceName = whatsappInstanceNameForTenant(result.tenant.id);
      const evolution = await createEvolutionInstance({
        instanceName,
        ownerPhone: brokerPhone,
      });
      const instance = await adminStore.createWhatsappInstance({
        tenantId: result.tenant.id,
        evolutionInstanceName: instanceName,
        ownerPhone: brokerPhone,
        status: evolution.ok ? 'created' : 'error',
      });
      whatsapp = { instance, evolution };
    }

    return c.json({ ok: true, ...result, whatsapp }, 201);
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 409);
  }
});

api.get('/admin/users', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageUsers(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar usuários' }, 403);
  }
  // Só superadmin escolhe corretora pela query — admin de A não lista os usuários de B
  // (mesma regra da listagem de WhatsApp). Superadmin impersonando, sem query, fica na impersonada.
  const tenantId = auth.isSuperadmin
    ? (c.req.query('tenantId') || auth.tenantId || undefined)
    : (auth.tenantId ?? undefined);
  return c.json({ ok: true, users: await adminStore.listUsers(auth, tenantId) });
});

api.post('/admin/users', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageUsers(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar usuários' }, 403);
  }

  const body = await c.req.json().catch(() => null) as {
    tenantId?: string;
    name?: string;
    email?: string;
    phone?: string;
    role?: string;
    password?: string;
  } | null;

  const tenantId = auth.isSuperadmin
    ? cleanText(body?.tenantId, 80)
    : writableTenantId(auth, body?.tenantId);
  const role = normalizeTenantUserRole(body?.role);
  const name = cleanText(body?.name, 120);
  const email = normalizeEmail(body?.email);
  const phone = typeof body?.phone === 'string' && body.phone.trim()
    ? normalizeManualPhone(body.phone)
    : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!tenantId) return c.json({ ok: false, error: 'tenant da corretora é obrigatório' }, 400);
  if (!name) return c.json({ ok: false, error: 'nome do usuário é obrigatório' }, 400);
  if (!email) return c.json({ ok: false, error: 'email válido é obrigatório' }, 400);
  if (body?.phone && !phone) return c.json({ ok: false, error: 'telefone válido é obrigatório' }, 400);
  if (!auth.isSuperadmin && role !== 'operador') {
    return c.json({ ok: false, error: 'gestor só pode cadastrar operadores' }, 403);
  }
  if (password && password.length < 6) {
    return c.json({ ok: false, error: 'senha inicial deve ter ao menos 6 caracteres' }, 400);
  }

  try {
    const passwordHash = password ? await hashPassword(password) : undefined;
    // passwordSet vem do store: false quando o usuário já tinha senha e a enviada foi ignorada.
    const { passwordSet, ...user } = await adminStore.createUser(auth, {
      tenantId,
      name,
      email,
      phone: phone || undefined,
      role,
      passwordHash,
    });
    return c.json({ ok: true, user, passwordSet }, 201);
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 409);
  }
});

api.post('/admin/users/:userId/reset-password', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageUsers(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar usuários' }, 403);
  }

  // A senha temporária existe só nesta resposta: nunca em log nem em audit_events.
  c.header('Cache-Control', 'no-store');
  const temporaryPassword = generateTempPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  try {
    await adminStore.resetUserPassword(auth, c.req.param('userId'), passwordHash);
  } catch (e) {
    if (e instanceof UserNotFoundError) return c.json({ ok: false, error: e.message }, 404);
    if (e instanceof PasswordResetNotAllowedError) return c.json({ ok: false, error: e.message }, e.status);
    throw e;
  }
  return c.json({ ok: true, temporaryPassword });
});

api.get('/admin/whatsapp-instances', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageWhatsapp(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar WhatsApp' }, 403);
  }
  // Só superadmin escolhe corretora pela query — admin de A não lista os números de B.
  const tenantId = auth.isSuperadmin ? (c.req.query('tenantId') || undefined) : (auth.tenantId ?? undefined);
  return c.json({ ok: true, instances: await adminStore.listWhatsappInstances(auth, tenantId) });
});

api.post('/admin/whatsapp-instances', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageWhatsapp(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar WhatsApp' }, 403);
  }

  const body = await c.req.json().catch(() => null) as {
    tenantId?: string;
    instanceName?: string;
    ownerPhone?: string;
    createInEvolution?: boolean;
    cloudPhoneNumberId?: string;
    displayPhone?: string;
  } | null;

  const tenantId = writableTenantId(auth, body?.tenantId);

  // ─── Canal OFICIAL (decisão Jera 01/09): número cadastrado pela tela, não por SQL ──
  // A chave é o phone_number_id (estável); o telefone é só exibição. O mesmo id
  // nunca pode atender duas corretoras — índice único no banco, 409 aqui.
  if (body?.cloudPhoneNumberId !== undefined) {
    const cloudId = String(body.cloudPhoneNumberId).replace(/\D/g, '');
    if (!cloudId) {
      return c.json({ ok: false, error: 'ID do número é obrigatório (só dígitos)' }, 400);
    }
    const displayPhone = normalizeManualPhone(body.displayPhone);
    try {
      const record = await adminStore.createWhatsappInstance({
        tenantId,
        evolutionInstanceName: `cloudapi-${tenantId}-${cloudId}`,
        ownerPhone: displayPhone || undefined,
        cloudPhoneNumberId: cloudId,
        status: 'connected',
      });
      // O resolvedor de corretora guarda 60s de cache — o número novo vale na hora.
      clearWhatsappAccountCache();
      return c.json({ ok: true, instance: record }, 201);
    } catch (e) {
      if (e instanceof WhatsappNumberTakenError) {
        return c.json({ ok: false, error: e.message }, 409);
      }
      throw e;
    }
  }

  const instanceName = cleanText(body?.instanceName, 80) || `robocote-${tenantId}-${Date.now()}`;
  const ownerPhone = normalizeManualPhone(body?.ownerPhone);

  if (body?.createInEvolution) {
    const created = await createEvolutionInstance({
      instanceName,
      ownerPhone: ownerPhone || undefined,
    });
    if (!created.ok) {
      return c.json({ ok: false, error: created.error, evolution: created }, 502);
    }
  }

  const record = await adminStore.createWhatsappInstance({
    tenantId,
    evolutionInstanceName: instanceName,
    ownerPhone: ownerPhone || undefined,
  });
  return c.json({ ok: true, instance: record }, 201);
});

api.post('/admin/whatsapp-instances/:instanceName/connect', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageWhatsapp(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar WhatsApp' }, 403);
  }

  const instanceName = c.req.param('instanceName');
  if (!(await canAccessWhatsappInstance(auth, instanceName))) {
    return c.json({ ok: false, error: 'instância WhatsApp fora do escopo do usuário' }, 404);
  }
  const result = await connectEvolutionInstance(instanceName);
  if (!result.ok) {
    await adminStore.updateWhatsappInstance(instanceName, { status: 'error' });
    return c.json({ ok: false, error: result.error, evolution: result }, 502);
  }
  const instance = await adminStore.updateWhatsappInstance(instanceName, {
    status: 'qrcode',
    lastQrAt: new Date().toISOString(),
  });
  return c.json({ ok: true, qr: result, instance });
});

api.get('/admin/whatsapp-instances/:instanceName/state', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  if (!canManageWhatsapp(auth)) {
    return c.json({ ok: false, error: 'usuário sem permissão para gerenciar WhatsApp' }, 403);
  }

  const instanceName = c.req.param('instanceName');
  if (!(await canAccessWhatsappInstance(auth, instanceName))) {
    return c.json({ ok: false, error: 'instância WhatsApp fora do escopo do usuário' }, 404);
  }
  const result = await getEvolutionConnectionState(instanceName);
  if (!result.ok) {
    await adminStore.updateWhatsappInstance(instanceName, { status: 'error' });
    return c.json({ ok: false, error: result.error, evolution: result }, 502);
  }
  const status = evolutionStateToWhatsappStatus(result.state);
  const instance = await adminStore.updateWhatsappInstance(instanceName, {
    status,
    lastConnectionState: result.state ?? null,
    connectedAt: status === 'connected' ? new Date().toISOString() : undefined,
    disconnectedAt: status === 'disconnected' || status === 'logged_out' ? new Date().toISOString() : undefined,
  });
  return c.json({ ok: true, state: result, instance });
});

api.get('/cotacoes/:guid/resumo', async (c) => {
  const guid = c.req.param('guid').trim();
  if (!guid) {
    return c.json({ ok: false, error: 'guid da cotacao é obrigatório' }, 400);
  }

  try {
    const ctx = readQuoteContext(guid);
    const agentName = await getAgentName(ctx?.tenantId ?? '');
    // Cache em memória morre no deploy; o ramo também viaja na URL da sala (turn.ts).
    const ramoUrl = c.req.query('ramo');
    const ramo = ctx?.ramo
      ?? (ramoUrl === 'residencial' || ramoUrl === 'moto' || ramoUrl === 'caminhao' ? ramoUrl : undefined);
    const summary = await getQuoteSummary(guid, ctx?.info, agentName, ramo, AbortSignal.timeout(9000));
    return c.json(summary);
  } catch (e) {
    if (e instanceof QuoteResultsPending) {
      return c.json({ ok: true, estado: 'em_processamento', guid }, 202);
    }
    return c.json(
      {
        ok: false,
        error: 'A consulta à Segfy está temporariamente indisponível.',
        source: 'segfy-show-results',
        guid,
      },
      502,
    );
  }
});

api.post('/jornadas/auto/f1/cotacao', async (c) => {
  const timeoutMs = Number(c.req.query('timeoutMs') ?? '45000');
  const body = await c.req.json().catch(() => null);
  const parsed = autoF1QuoteRequestSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: 'dados insuficientes para calcular a cotacao Auto F1',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      400,
    );
  }

  try {
    // Webchat F1 não tem tenantId no schema atual; cai pra env ROBOCOTE_TENANT_ID (default 'rpi').
    const result = await runAutoF1Quote(parsed.data, timeoutMs);
    const fullName = parsed.data.answers.name?.trim() ?? '';
    const firstName = fullName ? fullName.split(/\s+/)[0] : null;
    // Webchat F1 não tem tenantId no schema atual; cai pra env fallback (ROBOCOTE_AGENT_NAME).
    cacheQuoteContext(result.guid, {
      firstName,
      coveragePreference: normalizeCoveragePreference(parsed.data.answers.coverage),
    });
    return c.json(result);
  } catch (e) {
    return c.json(
      {
        ok: false,
        error: (e as Error).message,
        source: 'segfy-calculate-show-results',
      },
      502,
    );
  }
});

api.post('/assistente/auto/f1/mensagem', async (c) => {
  const body = await c.req.json().catch(() => null);

  try {
    const request = parseAssistantRequest(body);
    return c.json(await handleAutoF1AssistantMessage(request));
  } catch (e) {
    return c.json(
      {
        ok: false,
        error: (e as Error).message,
        source: 'robocote-assistant',
      },
      400,
    );
  }
});

api.post('/assistente/rag/search', async (c) => {
  const body = await c.req.json().catch(() => null);

  try {
    const request = parseRagSearchRequest(body);
    return c.json(await searchKnowledge(request));
  } catch (e) {
    return c.json(
      {
        ok: false,
        error: (e as Error).message,
        source: 'robocote-rag',
      },
      400,
    );
  }
});

/**
 * Janela do painel. Com o legado espelhado, uma corretora pode ter dezenas de
 * milhares de leads; o painel mostra os mais recentes e informa o total real.
 * Override por `?limit=` até PANEL_LEADS_MAX (o teto protege a memória do processo).
 */
const PANEL_LEADS_DEFAULT = Math.max(1, Number(process.env.ROBOCOTE_PANEL_LEADS_LIMIT) || 500);
const PANEL_LEADS_MAX = Math.max(PANEL_LEADS_DEFAULT, Number(process.env.ROBOCOTE_PANEL_LEADS_MAX) || 5000);

function resolvePanelLimit(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return PANEL_LEADS_DEFAULT;
  return Math.min(Math.floor(parsed), PANEL_LEADS_MAX);
}

api.get('/painel/leads', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  const scope = tenantScope(auth);
  const limit = resolvePanelLimit(c.req.query('limit'));
  const [sessions, stored, metrics] = await Promise.all([
    sessionStore.list({ ...scope, limit }),
    sessionStore.count(scope),
    sessionStore.metrics(scope),
  ]);
  const leads = sessions.map(serializeLead);
  return c.json({
    ok: true,
    auth,
    metrics,
    window: { limit, returned: leads.length, stored, truncated: stored > leads.length },
    leads,
    ts: new Date().toISOString(),
  });
});

api.post('/painel/leads/manual', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const body = await c.req.json().catch(() => null) as {
    name?: string;
    phone?: string;
    source?: string;
    vehicleHint?: string;
    notes?: string;
    stage?: string;
  } | null;

  const auth = resolveAuthContext(c);
  const name = cleanText(body?.name, 120);
  const phone = normalizeManualPhone(body?.phone);
  const source = cleanText(body?.source, 80);
  const vehicleHint = cleanText(body?.vehicleHint, 160);
  const notes = cleanText(body?.notes, 600);
  const stage = (body?.stage ?? 'novos_leads') as PipelineStage;
  const tenantId = writableTenantId(auth, (body as { tenantId?: string } | null)?.tenantId);

  if (!name) {
    return c.json({ ok: false, error: 'nome do lead é obrigatório' }, 400);
  }
  if (!phone) {
    return c.json({ ok: false, error: 'WhatsApp válido é obrigatório' }, 400);
  }
  if (!PIPELINE_STAGES.some((item) => item.key === stage)) {
    return c.json({ ok: false, error: 'stage inválido' }, 400);
  }

  const key = { tenantId, channel: 'whatsapp' as const, channelUserId: phone };
  const existing = await sessionStore.get(key);
  const base = existing ?? createInitialSessionState(key);
  const answers: Record<string, SessionAnswer> = {
    ...base.answers,
    name: manualAnswer('name', 'Nome', name),
    contact: manualAnswer('contact', 'Contato', phone),
  };

  if (source) answers.source = manualAnswer('source', 'Origem', source);
  if (vehicleHint) answers.vehicle_hint = manualAnswer('vehicle_hint', 'Veículo informado', vehicleHint);
  if (notes) answers.notes = manualAnswer('notes', 'Observações', notes);

  const noteLines = [
    existing ? 'Lead atualizado manualmente no painel.' : 'Lead cadastrado manualmente no painel.',
    source ? `Origem: ${source}` : null,
    vehicleHint ? `Veículo informado: ${vehicleHint}` : null,
    notes ? `Observação: ${notes}` : null,
  ].filter(Boolean).join('\n');

  const nextState = appendSessionInteraction({
    ...base,
    answers,
    customerFirstName: firstNameFrom(name),
    pipelineStage: stage,
    stepId: base.completed ? base.stepId : 'vehicle_brand',
    completed: base.completed,
  }, {
    direction: 'system',
    text: noteLines,
    action: existing ? 'manual_update' : 'manual_create',
    stepId: base.completed ? base.stepId : 'vehicle_brand',
    quoteGuid: base.lastGuid,
  });

  const updated = await sessionStore.upsert(nextState);
  return c.json({ ok: true, lead: serializeLead(updated) }, existing ? 200 : 201);
});

api.patch('/painel/leads/:id/stage', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null) as { stage?: string } | null;
  const auth = resolveAuthContext(c);
  const stage = body?.stage as PipelineStage | undefined;
  if (!stage || !PIPELINE_STAGES.some((item) => item.key === stage)) {
    return c.json({ ok: false, error: 'stage inválido' }, 400);
  }

  const session = await sessionStore.findBy(tenantScope(auth), (item) => stableLeadId(item) === id);
  if (!session) {
    return c.json({ ok: false, error: 'lead não encontrado' }, 404);
  }

  const updated = await sessionStore.upsert({ ...session, pipelineStage: stage });
  return c.json({ ok: true, lead: serializeLead(updated) });
});

/**
 * Intervenção humana — Camada 2: controle explícito via Painel.
 *
 * POST /api/painel/leads/:id/override
 * Body: { active: true|false, operatorId?: string }
 *
 * - active=true: marca humanOverride.active=true (source='panel_explicit'). Agente pausa
 *   imediatamente para esse lead até desativação manual ou timeout 24h.
 * - active=false: libera o agente. NÃO manda recap aqui — o recap dispara quando
 *   o lead enviar a próxima mensagem (mesmo caminho do timeout automático em C1).
 *
 * Camada 1 (detecção automática via WhatsApp Web) já funciona em paralelo;
 * essa rota cobre o caso do operador que prefere usar o Painel sem mandar
 * mensagem pelo WhatsApp Web antes.
 */
api.post('/painel/leads/:id/override', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null) as { active?: boolean; operatorId?: string } | null;
  if (typeof body?.active !== 'boolean') {
    return c.json({ ok: false, error: 'active (boolean) é obrigatório' }, 400);
  }

  const auth = resolveAuthContext(c);
  const session = await sessionStore.findBy(tenantScope(auth), (item) => stableLeadId(item) === id);
  if (!session) {
    return c.json({ ok: false, error: 'lead não encontrado' }, 404);
  }

  const now = Date.now();
  const next: SessionState = body.active
    ? {
        ...session,
        humanOverride: {
          active: true,
          startedAt: session.humanOverride?.active ? session.humanOverride.startedAt : now,
          lastActivityAt: now,
          source: 'panel_explicit',
          operatorId: body.operatorId ?? auth.userId ?? undefined,
        },
      }
    : {
        ...session,
        humanOverride: null,
        // Proposta de antes do humano morre com a devolução — o lead nunca a revalidou.
        pendingProposal: null,
      };

  // Devolução explícita (decisões Jera 2026-09-01): o robô reassume FALANDO.
  // ORDEM IMPORTA (revisão adversarial de 0436a10): o estado muda NO BANCO antes
  // de qualquer viagem de rede, e a sessão é RELIDA antes do append final —
  // upsert de snapshot velho engoliria um turno do lead que chegasse durante
  // os segundos do envio.
  if (!body.active && session.humanOverride?.active && session.channel === 'whatsapp') {
    const resumedAtIntake = session.stepId === 'service_type' || session.stepId === 'branch_select';
    const devolvida: SessionState = {
      ...session,
      humanOverride: null,
      pendingProposal: null,
      // Preso no intake? Volta pro service_type: o recap pergunta "1 cotação /
      // 2 atendente" — deixar stepId em branch_select faria o "2" do lead virar
      // escolha de ramo em vez de pedido de humano.
      stepId: resumedAtIntake ? 'service_type' : session.stepId,
    };
    await sessionStore.upsert(devolvida);

    const agentName = await getAgentName(session.tenantId);
    let recap: string;
    if (resumedAtIntake) {
      recap = `${agentName} por aqui de novo. ${SERVICE_TYPE_QUESTION}`;
    } else {
      const currentStep = session.stepId === 'complete' ? 'quote_link' : session.stepId;
      const stepPrompt = applyRamoWording(
        STEP_PROMPT[currentStep as StepId] ?? 'Pode continuar de onde paramos?',
        ramoFromAnswers(session.answers),
      );
      recap = buildRecapMessage(session, agentName, stepPrompt);
    }

    const sent = await sendWhatsappText(session.channelUserId, recap);
    const chave = { tenantId: session.tenantId, channel: session.channel, channelUserId: session.channelUserId };
    const fresca = (await sessionStore.get(chave)) ?? devolvida;
    if (sent.ok) {
      const updated = await sessionStore.upsert(appendSessionInteraction(fresca, {
        direction: 'outbound',
        text: recap,
        action: 'human_handoff_back',
      }));
      return c.json({ ok: true, lead: serializeLead(updated), humanOverride: updated.humanOverride });
    }
    // Detalhe técnico só no log interno — na UI, sem nome de fornecedor (white-label).
    console.warn(`[painel] recap de devolução não entregue: ${sent.error ?? `http_${sent.status}`}`);
    return c.json({
      ok: true,
      lead: serializeLead(fresca),
      humanOverride: fresca.humanOverride,
      aviso: 'agente reassumiu, mas o recado de retorno não chegou ao lead — se ele estiver esperando, avise-o manualmente',
    });
  }

  const updated = await sessionStore.upsert(next);
  return c.json({ ok: true, lead: serializeLead(updated), humanOverride: updated.humanOverride });
});

/**
 * Etapa B do Atendimento (decisões Jera 2026-09-01): o operador responde o
 * lead PELO PAINEL, saindo pelo mesmo número oficial da conversa.
 *
 * Regras:
 *  - Escrever É assumir: a pausa do agente é persistida ANTES de qualquer
 *    viagem de rede (revisão de 0436a10: sem isso, um turno do lead durante o
 *    envio seria respondido pelo robô e depois engolido pelo nosso upsert).
 *  - O lead é avisado da troca (decisão explícita: transparência), com nome de
 *    gente SÓ quando veio de login de verdade — modo token cairia em rótulo
 *    interno de fornecedor, e header de nome é injetável (white-label).
 *  - Só WhatsApp por enquanto: o webchat não tem push.
 *  - Envio verificado; detalhe técnico de falha vai pro log, nunca pra UI.
 */
api.post('/painel/leads/:id/mensagem', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null) as { text?: string } | null;
  const text = body?.text?.trim();
  if (!text) {
    return c.json({ ok: false, error: 'text é obrigatório' }, 400);
  }
  if (text.length > 4000) {
    return c.json({ ok: false, error: 'mensagem longa demais (máx. 4000 caracteres)' }, 400);
  }

  const auth = resolveAuthContext(c);
  const session = await sessionStore.findBy(tenantScope(auth), (item) => stableLeadId(item) === id);
  if (!session) {
    return c.json({ ok: false, error: 'lead não encontrado' }, 404);
  }
  if (session.channel !== 'whatsapp') {
    return c.json({ ok: false, error: 'envio pelo painel disponível apenas para conversas de WhatsApp' }, 400);
  }

  const chave = { tenantId: session.tenantId, channel: session.channel, channelUserId: session.channelUserId };
  const now = Date.now();
  const assumindo = !session.humanOverride?.active;

  // Pausa o agente NO BANCO antes de falar com a rede.
  await sessionStore.upsert({
    ...session,
    humanOverride: {
      active: true,
      startedAt: session.humanOverride?.active ? session.humanOverride.startedAt : now,
      lastActivityAt: now,
      source: 'panel_explicit',
      // Quem falou por último assina — operadores podem se revezar na linha.
      operatorId: auth.userId ?? session.humanOverride?.operatorId ?? undefined,
    },
  });

  let aviso: string | null = null;
  if (assumindo) {
    const nomeLogin = auth.authMode === 'session'
      ? (auth.name ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60)
      : '';
    const operador = nomeLogin || 'um atendente da equipe';
    const firstName = session.customerFirstName?.split(/\s+/)[0]?.trim();
    aviso = `${firstName ? `Oi ${firstName}! ` : ''}Aqui é ${operador} — vou continuar seu atendimento a partir daqui. 👋`;
    const avisoSent = await sendWhatsappText(session.channelUserId, aviso);
    if (!avisoSent.ok) {
      // Nada foi dito ao lead: desfaz a pausa sobre a sessão FRESCA e conta a verdade.
      console.warn(`[painel] aviso de atendimento não entregue: ${avisoSent.error ?? `http_${avisoSent.status}`}`);
      const fresca = await sessionStore.get(chave);
      if (fresca) {
        await sessionStore.upsert({ ...fresca, humanOverride: null });
      }
      return c.json({ ok: false, error: 'não consegui falar com o lead agora — tente de novo em instantes' }, 502);
    }
  }

  const sent = await sendWhatsappText(session.channelUserId, text);

  // Relê SEMPRE: preserva qualquer fala do lead que chegou durante o envio.
  const fresca = (await sessionStore.get(chave)) ?? session;
  const override = {
    active: true as const,
    startedAt: fresca.humanOverride?.active ? fresca.humanOverride.startedAt : now,
    lastActivityAt: now,
    source: 'panel_explicit' as const,
    operatorId: auth.userId ?? fresca.humanOverride?.operatorId ?? undefined,
  };
  let proxima = fresca;
  if (aviso) {
    proxima = appendSessionInteraction(proxima, { direction: 'outbound', text: aviso, action: 'human_intervention' });
  }

  if (!sent.ok) {
    console.warn(`[painel] mensagem do operador não entregue: ${sent.error ?? `http_${sent.status}`}`);
    await sessionStore.upsert({ ...proxima, humanOverride: override });
    return c.json({
      ok: false,
      error: aviso
        ? 'o lead foi avisado da troca, mas sua mensagem não saiu — você está na linha, reenvie'
        : 'mensagem não entregue — tente novamente',
    }, 502);
  }

  proxima = appendSessionInteraction(proxima, { direction: 'outbound', text, action: 'human_intervention' });
  const updated = await sessionStore.upsert({ ...proxima, humanOverride: override });
  return c.json({ ok: true, lead: serializeLead(updated), humanOverride: updated.humanOverride });
});

// ─── Configuração de cobertura Auto por tenant (seção Configurações do Painel) ──────
// Enums validados contra valores oficiais aceitos pela Segfy NJ (swagger-public.json).
const coverageAutoSchema = z.object({
  tipo_cobertura: z.enum(['exclusive', 'comprehensive', 'third_party_only']),
  tabela_fipe: z.number().int().min(0).max(200),
  franquia: z.enum(['normal', 'reduced_25', 'reduced_50', 'reduced_75', 'facultativa_50', 'facultativa_100']),
  isencao_franquia: z.boolean(),
  vidros: z.enum([
    'no_glass', 'glass_vip_referenced', 'glass_vip_unattached',
    'glass_basic_referenced', 'glass_basic_unattached',
    'glass_total_referenced', 'glass_total_unattached',
  ]),
  assistencia_24h: z.enum([
    'no_assistance', 'assistance_200_km_referenced', 'assistance_200_km_unattached',
    'assistance_500_km_referenced', 'assistance_500_km_unattached',
    'assistance_1000_km_referenced', 'assistance_1000_km_unattached',
    'assistance_no_limit_referenced', 'assistance_no_limit_unattached',
  ]),
  carro_reserva: z.enum([
    'no_car', 'rental_car_07_days_referenced', 'rental_car_07_days_unattached',
    'rental_car_15_days_referenced', 'rental_car_15_days_unattached',
    'rental_car_30_days_referenced', 'rental_car_30_days_unattached',
  ]),
  tipo_carro_reserva: z.enum(['basic', 'no_car', 'essential', 'executive']),
  reposicao_zero_km: z.enum(['no_replacement', 'zero_km_06_month', 'zero_km_12_month']),
  rcf_dm: z.number().int().min(0),
  rcf_dc: z.number().int().min(0),
  danos_morais: z.number().int().min(0),
  app_morte: z.number().int().min(0),
  desp_extras: z.number().int().min(0),
});

// Schema de PUT de cobertura vehicle (auto/moto/caminhão compartilham o mesmo shape).
const coverageVehiclePutSchema = z.object({
  coverage: coverageAutoSchema,
  seguradoras: z.array(z.string().min(1)).min(1).optional(),
  comissao: z.number().min(0).max(100).optional(),
  offered: z.boolean().optional(),
  tenantId: z.string().optional(),
});

// ─── Configuração de cobertura Residencial (motor Segfy `residence`, shape próprio) ──
// Enums validados contra /api/residence/version/1.0/calculate (swagger-public.json).
const coverageResidencialSchema = z.object({
  verba: z.enum(['content', 'building', 'building_content']),
  assistencia: z.enum(['basic', 'intermediary', 'total']),
  danos_eletricos: z.number().int().min(0),
  tubulacoes: z.number().int().min(0),
  pagamento_aluguel: z.number().int().min(0),
  quebra_vidros: z.number().int().min(0),
  recomposicao_documentos: z.number().int().min(0),
  rc_familiar: z.number().int().min(0),
  roubo_furto: z.number().int().min(0),
  vendaval: z.number().int().min(0),
  impacto_veiculo: z.number().int().min(0),
  danos_morais: z.number().int().min(0),
  desmoronamento: z.number().int().min(0),
  terremoto: z.number().int().min(0),
});

const coverageResidencialPutSchema = z.object({
  coverage: coverageResidencialSchema,
  seguradoras: z.array(z.string().min(1)).min(1).optional(),
  comissao: z.number().min(0).max(100).optional(),
  offered: z.boolean().optional(),
  tenantId: z.string().optional(),
});

// Ramos vehicle aceitos nos endpoints de cobertura (auto/moto/caminhão — mesmo motor Segfy).
const VEHICLE_RAMO_SET = new Set(['auto', 'moto', 'caminhao']);

// resolveConfigTenantId: ver routes/painelAcesso.ts

/**
 * GET /api/painel/config/coverage/:ramo — lê cobertura de um ramo vehicle (auto/moto/caminhao).
 * Inclui os ramos ativos da corretora pra UI do accordion saber o que está ligado.
 */
api.get('/painel/config/coverage/:ramo', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const ramo = c.req.param('ramo');
  if (!VEHICLE_RAMO_SET.has(ramo)) {
    return c.json({ ok: false, error: `ramo "${ramo}" não suportado neste endpoint (use auto/moto/caminhao)` }, 400);
  }

  const auth = resolveAuthContext(c);
  const tenantId = resolveConfigTenantId(c, auth);
  if (!tenantId) {
    return c.json({ ok: false, error: 'tenantId obrigatório (superadmin: passe ?tenantId=)' }, 400);
  }

  try {
    const config = await getTenantQuoteConfig(tenantId);
    const ramoKey = ramo as 'auto' | 'moto' | 'caminhao';
    return c.json({
      ok: true,
      tenantId,
      ramo,
      offered: (config.ramos ?? []).includes(ramoKey),
      activeRamos: config.ramos ?? [],
      coverage: config.coberturas?.[ramoKey] ?? null,
      seguradoras: config.seguradoras ?? [],
      comissao: config.comissoes?.[ramoKey] ?? null,
    });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message, tenantId }, 404);
  }
});

/**
 * PUT /api/painel/config/coverage/:ramo — grava cobertura de um ramo vehicle + toggle "ofereço".
 * Merge insert-only: preserva os demais ramos/campos. `offered` controla se o ramo entra
 * em `ramos` (atendimento só oferta ramos ativos).
 */
api.put('/painel/config/coverage/:ramo', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const ramo = c.req.param('ramo');
  if (!VEHICLE_RAMO_SET.has(ramo)) {
    return c.json({ ok: false, error: `ramo "${ramo}" não suportado (use auto/moto/caminhao)` }, 400);
  }
  const ramoKey = ramo as 'auto' | 'moto' | 'caminhao';

  const raw = await c.req.json().catch(() => null);
  const auth = resolveAuthContext(c);
  const tenantId = resolveConfigTenantId(c, auth, (raw as { tenantId?: string } | null)?.tenantId);
  if (!tenantId) {
    return c.json({ ok: false, error: 'tenantId obrigatório' }, 400);
  }

  const parsed = coverageVehiclePutSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({
      ok: false,
      error: 'payload inválido',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    }, 400);
  }

  let current: TenantQuoteConfigShape;
  try {
    current = await getTenantQuoteConfig(tenantId);
  } catch {
    current = { version: '2.0', plano: 'seguros', ramos: [] };
  }

  // offered=true adiciona o ramo a ramos[]; offered=false remove (corretora desligou).
  const offered = parsed.data.offered ?? true;
  const baseRamos = (current.ramos ?? []).filter((r) => r !== ramoKey);
  const nextRamos = offered ? [...baseRamos, ramoKey] : baseRamos;

  const next: TenantQuoteConfigShape = {
    ...current,
    version: current.version ?? '2.0',
    ramos: nextRamos,
    seguradoras: parsed.data.seguradoras ?? current.seguradoras,
    comissoes: {
      ...current.comissoes,
      ...(parsed.data.comissao !== undefined ? { [ramoKey]: parsed.data.comissao } : {}),
    },
    coberturas: { ...current.coberturas, [ramoKey]: parsed.data.coverage },
  };

  try {
    const result = await saveTenantQuoteConfig(tenantId, next, {
      source: 'panel_edit',
      changedBy: auth.userId,
      changeNote: `Edição de cobertura ${ramo} via painel`,
    });
    return c.json({ ok: true, tenantId, ramo, offered, ...result });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});

/**
 * GET /api/painel/config/coverage-residencial — lê cobertura residencial do tenant.
 * Motor Segfy `residence` (shape próprio), por isso endpoint dedicado (não /coverage/:ramo).
 */
api.get('/painel/config/coverage-residencial', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const auth = resolveAuthContext(c);
  const tenantId = resolveConfigTenantId(c, auth);
  if (!tenantId) {
    return c.json({ ok: false, error: 'tenantId obrigatório (superadmin: passe ?tenantId=)' }, 400);
  }

  try {
    const config = await getTenantQuoteConfig(tenantId);
    return c.json({
      ok: true,
      tenantId,
      ramo: 'residencial',
      offered: (config.ramos ?? []).includes('residencial'),
      activeRamos: config.ramos ?? [],
      coverage: config.coberturas?.residencial ?? null,
      seguradoras: config.seguradoras ?? [],
      comissao: config.comissoes?.residencial ?? null,
    });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message, tenantId }, 404);
  }
});

/**
 * PUT /api/painel/config/coverage-residencial — grava cobertura residencial + toggle "ofereço".
 * Mesma semântica de merge insert-only do endpoint vehicle; `offered` controla `ramos[]`.
 */
api.put('/painel/config/coverage-residencial', async (c) => {
  const denied = requirePanelAccess(c);
  if (denied) return denied;

  const raw = await c.req.json().catch(() => null);
  const auth = resolveAuthContext(c);
  const tenantId = resolveConfigTenantId(c, auth, (raw as { tenantId?: string } | null)?.tenantId);
  if (!tenantId) {
    return c.json({ ok: false, error: 'tenantId obrigatório' }, 400);
  }

  const parsed = coverageResidencialPutSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({
      ok: false,
      error: 'payload inválido',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    }, 400);
  }

  let current: TenantQuoteConfigShape;
  try {
    current = await getTenantQuoteConfig(tenantId);
  } catch {
    current = { version: '2.0', plano: 'seguros', ramos: [] };
  }

  const offered = parsed.data.offered ?? true;
  const baseRamos = (current.ramos ?? []).filter((r) => r !== 'residencial');
  const nextRamos = offered ? [...baseRamos, 'residencial' as const] : baseRamos;

  const next: TenantQuoteConfigShape = {
    ...current,
    version: current.version ?? '2.0',
    ramos: nextRamos,
    seguradoras: parsed.data.seguradoras ?? current.seguradoras,
    comissoes: {
      ...current.comissoes,
      ...(parsed.data.comissao !== undefined ? { residencial: parsed.data.comissao } : {}),
    },
    coberturas: { ...current.coberturas, residencial: parsed.data.coverage },
  };

  try {
    const result = await saveTenantQuoteConfig(tenantId, next, {
      source: 'panel_edit',
      changedBy: auth.userId,
      changeNote: 'Edição de cobertura residencial via painel',
    });
    return c.json({ ok: true, tenantId, ramo: 'residencial', offered, ...result });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});
