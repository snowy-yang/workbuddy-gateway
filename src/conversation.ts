// OpenAI 无状态多轮请求 → WorkBuddy 官方会话/轮次 ID 映射。
// 规则对齐官方抓包：
//  - conversationId（UUID 带横线）在同一场对话多轮之间保持不变；
//  - conversationRequestId（UUIDv7 hex）在“同一轮用户提问”内的多次模型调用（工具循环）保持不变，
//    用户发出新提问时更换；rootRequestId 指向该对话首轮请求；
//  - messageId 由每次上游调用自行生成。
// 会话识别用“非 system 消息的前缀哈希链”匹配（跳过易随环境变动的系统提示词），
// 避免单纯哈希首条消息导致两个不同新对话（如都以“你好”开头）互相串号。

import * as crypto from 'node:crypto';
import { uuidV7Hex } from './headers';

interface ConvRecord {
  conversationId: string;
  rootRequestId: string;
  lastTurnRequestId: string;
  chainHashes: string[];
  msgCount: number;
  userCount: number;
  lastUserHash: string;
  updatedAt: number;
}

export interface ResolvedConversation {
  conversationId: string;
  conversationRequestId: string;
  rootRequestId: string;
  matchedExisting: boolean;
  isNewTurn: boolean;
}

const IDLE_TTL_MS = 60 * 60 * 1000;
const MAX_CONVS_PER_ACCOUNT = 50;

const store = new Map<string, ConvRecord[]>();

const sha256Hex = (s: string): string => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function canonicalMessage(m: any): string {
  const role = String(m?.role || '');
  const content = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
  const tc = Array.isArray(m?.tool_calls)
    ? m.tool_calls.map((t: any) => `${t?.id || ''}:${t?.function?.name || ''}:${t?.function?.arguments || ''}`).join(';')
    : '';
  return JSON.stringify([role, content, m?.tool_call_id || '', tc]);
}

function analyzeMessages(messages: any[]): { chainHashes: string[]; msgCount: number; userCount: number; lastUserHash: string; lastRole: string } {
  const nonSystem = messages.filter((m) => m && m.role !== 'system' && m.role !== 'developer');
  const chainHashes: string[] = [];
  let prev = '';
  let userCount = 0;
  let lastUserHash = '';
  for (const m of nonSystem) {
    const h = sha256Hex(prev + '|' + canonicalMessage(m));
    chainHashes.push(h);
    prev = h;
    if (m.role === 'user') {
      userCount += 1;
      lastUserHash = h;
    }
  }
  const lastRole = nonSystem.length ? String(nonSystem[nonSystem.length - 1]?.role || '') : '';
  return { chainHashes, msgCount: nonSystem.length, userCount, lastUserHash, lastRole };
}

function pruneRecords(records: ConvRecord[], now: number): ConvRecord[] {
  const kept = records.filter((r) => now - r.updatedAt < IDLE_TTL_MS);
  if (kept.length > MAX_CONVS_PER_ACCOUNT) {
    kept.sort((a, b) => b.updatedAt - a.updatedAt);
    return kept.slice(0, MAX_CONVS_PER_ACCOUNT);
  }
  return kept;
}

export function resolveConversation(opts: {
  uid: string;
  messages: any[];
  explicitConversationId?: string;
}): ResolvedConversation {
  const now = Date.now();
  const records = pruneRecords(store.get(opts.uid) || [], now);
  store.set(opts.uid, records);

  const info = analyzeMessages(opts.messages);
  const explicit = opts.explicitConversationId?.trim();
  let rec: ConvRecord | undefined;
  let isNewTurn = true;

  if (explicit) {
    rec = records.find((r) => r.conversationId === explicit);
  } else if (info.msgCount > 0) {
    let best: ConvRecord | undefined;
    for (const r of records) {
      if (r.chainHashes.length === 0 || r.chainHashes.length > info.chainHashes.length) continue;
      if (info.chainHashes[r.chainHashes.length - 1] !== r.chainHashes[r.chainHashes.length - 1]) continue;
      if (!best || r.chainHashes.length > best.chainHashes.length) best = r;
    }
    rec = best;
  }

  if (rec) {
    const continuation =
      !explicit
      && info.msgCount > rec.msgCount
      && info.lastRole !== 'user'
      && info.userCount === rec.userCount
      && info.lastUserHash === rec.lastUserHash;

    if (!continuation) {
      rec.lastTurnRequestId = uuidV7Hex();
      isNewTurn = true;
    } else {
      isNewTurn = false;
    }
    if (info.chainHashes.length >= rec.chainHashes.length || continuation) {
      rec.chainHashes = info.chainHashes;
    }
    rec.msgCount = info.msgCount;
    rec.userCount = info.userCount;
    rec.lastUserHash = info.lastUserHash;
    rec.updatedAt = now;

    return {
      conversationId: rec.conversationId,
      conversationRequestId: rec.lastTurnRequestId,
      rootRequestId: rec.rootRequestId,
      matchedExisting: true,
      isNewTurn,
    };
  }

  const conversationId = explicit || crypto.randomUUID();
  const firstTurnReqId = uuidV7Hex();
  const fresh: ConvRecord = {
    conversationId,
    rootRequestId: firstTurnReqId,
    lastTurnRequestId: firstTurnReqId,
    chainHashes: info.chainHashes,
    msgCount: info.msgCount,
    userCount: info.userCount,
    lastUserHash: info.lastUserHash,
    updatedAt: now,
  };
  records.unshift(fresh);
  if (records.length > MAX_CONVS_PER_ACCOUNT) records.length = MAX_CONVS_PER_ACCOUNT;

  return {
    conversationId,
    conversationRequestId: firstTurnReqId,
    rootRequestId: firstTurnReqId,
    matchedExisting: false,
    isNewTurn: true,
  };
}

export function clearConversationCacheForTest(): void {
  store.clear();
}
