// 构造与官方抓包对齐的 HTTP 请求头（按官方画像分 chat / rest / billing / checkin）。
// 顺序与官方 stack="https" 抓包的插入顺序一致；accessToken / deviceToken 由调用方传入真实值。

import * as crypto from 'node:crypto';
import { getClientProfile, getCliUserAgent, getElectronUserAgent } from './profile';

export type HeaderKind = 'chat' | 'rest' | 'billing' | 'checkin';

export interface HeaderOptions {
  kind?: HeaderKind;
  accessToken: string;
  userId: string;
  deviceToken?: string;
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
  hasBody?: boolean;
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
  const kind: HeaderKind = opts.kind || 'chat';
  const prof = getClientProfile();
  const domain = opts.domain || 'www.workbuddy.cn';
  const version = opts.productVersion || prof.productVersion;
  const cliVer = opts.cliVersion || prof.cliVersion;
  const nowMs = opts.nowMs || Date.now();
  const productName = opts.productName || 'WorkBuddy';
  const hasBody = opts.hasBody === true;

  const withEnterprise = (h: Record<string, string>): Record<string, string> => {
    if (opts.enterpriseId) {
      h['x-enterprise-id'] = opts.enterpriseId;
      h['x-tenant-id'] = opts.enterpriseId;
    }
    return h;
  };
  const deviceField = (): Record<string, string> => (opts.deviceToken ? { 'x-device-token': opts.deviceToken } : {});

  if (kind === 'rest') {
    return withEnterprise({
      accept: opts.accept || 'application/json, text/plain, */*',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${opts.accessToken}`,
      'x-user-id': opts.userId,
      'x-domain': domain,
      'x-request-id': opts.messageId || hex(16),
      ...deviceField(),
      'x-client-version': version,
      'x-client-platform': 'windows',
      'x-client-product': productName,
      'x-product': 'SaaS',
      'user-agent': opts.userAgent || getCliUserAgent({ ...prof, productVersion: version, cliVersion: cliVer }),
    });
  }

  if (kind === 'billing') {
    return withEnterprise({
      accept: opts.accept || 'application/json',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${opts.accessToken}`,
      'x-user-id': opts.userId,
      'x-domain': domain,
      'accept-language': 'zh',
      'x-request-id': opts.messageId || hex(16),
      ...deviceField(),
      'x-client-version': version,
      'x-client-platform': 'windows',
      'x-client-product': productName,
      'user-agent': opts.userAgent || 'axios/1.16.1',
      'accept-encoding': 'gzip, compress, deflate, br',
    });
  }

  if (kind === 'checkin') {
    return withEnterprise({
      accept: opts.accept || 'application/json',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${opts.accessToken}`,
      'x-user-id': opts.userId,
      'x-domain': domain,
      'user-agent': opts.userAgent || getElectronUserAgent({ ...prof, productVersion: version }),
      'x-request-id': opts.messageId || hex(16),
      ...deviceField(),
      'x-client-version': version,
      'x-client-platform': 'windows',
      'x-client-product': productName,
      'accept-encoding': 'gzip, compress, deflate, br',
    });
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

  return withEnterprise({
    accept: opts.accept || 'application/json',
    'content-type': 'application/json',
    'x-stainless-arch': 'x64',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'Windows',
    'x-stainless-package-version': '7.39.0',
    'x-stainless-retry-count': '0',
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': opts.stainlessRuntimeVersion || prof.runtimeVersion || 'v22.21.1',

    'x-conversation-id': conversationId,
    'x-agent-intent': intent,
    'x-agent-runtime': 'local-agent',
    'x-client-version': version,
    'x-client-platform': 'windows',
    'x-client-product': productName,
    'x-private-data': opts.privateData === true ? 'true' : 'false',
    'x-ide-name': productName,
    'x-ide-type': productName,
    'x-ide-version': version,
    'x-domain': domain,
    authorization: `Bearer ${opts.accessToken}`,
    'x-user-id': opts.userId,
    'x-auth-method': 'bearer',
    'x-userinfo': userInfo,
    ...deviceField(),

    'x-request-id': msgId,
    'x-conversation-message-id': msgId,
    'x-conversation-request-id': convReqId,
    'x-root-request-id': rootReqId,
    'x-agent-type': 'main',
    'x-agent-core': 'agent-cli',
    'x-feature-module': opts.featureModule || 'local-task',
    baggage,
    'x-agent-purpose': opts.agentPurpose || 'conversation',
    ...(opts.gzip !== false ? { 'content-encoding': 'gzip' } : {}),

    traceparent: `00-${traceId}-${spanId}-01`,
    b3: `${traceId}-${spanId}-1-${parentSpanId}`,
    'x-b3-traceid': traceId,
    'x-b3-parentspanid': parentSpanId,
    'x-b3-spanid': spanId,
    'x-b3-sampled': '1',
    'x-trace-id': traceId,
    'x-product': 'SaaS',
    'user-agent': opts.userAgent || getCliUserAgent({ ...prof, productVersion: version, cliVersion: cliVer }),
  });
}
