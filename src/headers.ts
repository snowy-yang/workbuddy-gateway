// 构造与官方桌面抓包对齐的完整 HTTP 请求头（纯函数，无副作用）。
// accessToken / deviceToken 由调用方传入真实值，其余追踪/会话/画像字段按官方关联规则生成。

import * as crypto from 'node:crypto';

export interface HeaderOptions {
  kind?: 'chat' | 'rest';
  accessToken: string;
  userId: string;
  deviceToken: string;
  domain?: string;
  productVersion?: string;
  productName?: string;
  cliVersion?: string;
  conversationId?: string;
  conversationRequestId?: string;
  rootRequestId?: string;
  messageId?: string;
  agentIntent?: string;
  agentPurpose?: string;
  featureModule?: string;
  privateData?: boolean;
  gzip?: boolean;
  accept?: string;
  userAgent?: string;
  enterpriseId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  stainlessRuntimeVersion?: string;
  nowMs?: number;
}

export function uuidV7Hex(): string {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString('hex');
}

const hex = (n: number): string => crypto.randomBytes(n).toString('hex');

export function buildHeaders(opts: HeaderOptions): Record<string, string> {
  const kind = opts.kind || 'chat';
  const domain = opts.domain || 'www.workbuddy.cn';
  const version = opts.productVersion || '5.13.2';
  const cliVer = opts.cliVersion || '2.185.0';
  const nowMs = opts.nowMs || Date.now();

  const base: Record<string, string> = {
    accept: opts.accept || (kind === 'chat' ? 'application/json' : 'application/json, text/plain, */*'),
    authorization: `Bearer ${opts.accessToken}`,
    'x-user-id': opts.userId,
    'x-domain': domain,
    'x-device-token': opts.deviceToken,
    'x-client-version': version,
    'x-client-platform': 'windows',
    'x-client-product': opts.productName || 'WorkBuddy',
    'x-product': 'SaaS',
    'user-agent': opts.userAgent || `WorkBuddy/${version} WorkBuddy/${version} CLI/${cliVer}`,
  };

  if (opts.enterpriseId) {
    base['x-enterprise-id'] = opts.enterpriseId;
    base['x-tenant-id'] = opts.enterpriseId;
  }

  if (kind === 'rest') {
    base['x-request-id'] = opts.messageId || hex(16);
    return base;
  }

  const conversationId = opts.conversationId || crypto.randomUUID();
  const convReqId = opts.conversationRequestId || uuidV7Hex();
  const rootReqId = opts.rootRequestId || convReqId;
  const msgId = opts.messageId || uuidV7Hex();
  const intent = opts.agentIntent || 'craft';

  const traceId = opts.traceId || hex(16);
  const spanId = opts.spanId || hex(8);
  const parentSpanId = opts.parentSpanId || hex(8);

  const userInfo = Buffer.from(JSON.stringify({ uin: opts.userId, token_source: 'bearer' }), 'utf8').toString('base64');
  const baggage = [
    'buddyId=',
    'buddyName=',
    `workbuddy.prompt_request_id=${traceId}`,
    `workbuddy.client_send_time=${nowMs}`,
    `codebuddy.session_id=${conversationId}`,
    'workbuddy.client_platform=pc',
    `codebuddy.conversation_request_id=${convReqId}`,
    `x-agent-intent=${intent}`,
  ].join(',');

  const headers: Record<string, string> = {
    ...base,
    'content-type': 'application/json',
    ...(opts.gzip !== false ? { 'content-encoding': 'gzip' } : {}),

    'x-stainless-arch': 'x64',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'Windows',
    'x-stainless-package-version': '7.39.0',
    'x-stainless-retry-count': '0',
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': opts.stainlessRuntimeVersion || 'v22.21.1',

    'x-conversation-id': conversationId,
    'x-conversation-request-id': convReqId,
    'x-root-request-id': rootReqId,
    'x-conversation-message-id': msgId,
    'x-request-id': msgId,

    'x-agent-intent': intent,
    'x-agent-runtime': 'local-agent',
    'x-agent-type': 'main',
    'x-agent-core': 'agent-cli',
    'x-agent-purpose': opts.agentPurpose || 'conversation',
    'x-feature-module': opts.featureModule || 'local-task',

    'x-private-data': opts.privateData === true ? 'true' : 'false',
    'x-ide-name': opts.productName || 'WorkBuddy',
    'x-ide-type': opts.productName || 'WorkBuddy',
    'x-ide-version': version,

    'x-auth-method': 'bearer',
    'x-userinfo': userInfo,

    baggage,
    traceparent: `00-${traceId}-${spanId}-01`,
    b3: `${traceId}-${spanId}-1-${parentSpanId}`,
    'x-b3-traceid': traceId,
    'x-b3-parentspanid': parentSpanId,
    'x-b3-spanid': spanId,
    'x-b3-sampled': '1',
    'x-trace-id': traceId,
  };

  return headers;
}
