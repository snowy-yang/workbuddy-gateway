import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-unit-'));
process.env.WB_GATEWAY_DATA_DIR = tmpData;
process.env.WB_GATEWAY_DISABLE_MIGRATION = '1';
process.env.WB_AUTO_UPDATE_RUNTIME = '0';

const { buildHeaders } = require('../dist/headers.js');
const { resolveConversation, clearConversationCacheForTest } = require('../dist/conversation.js');
const { aggregateSseToChatCompletion, startGateway } = require('../dist/gateway.js');
const { DATA_DIR, STATE_DIR } = require('../dist/paths.js');

test('data directory stays outside package and honors WB_GATEWAY_DATA_DIR', () => {
  assert.equal(DATA_DIR, tmpData);
  assert.equal(STATE_DIR, path.join(tmpData, 'state'));
});

test('chat headers match official 44-header profile and internal consistency', () => {
  const h = buildHeaders({ kind: 'chat', accessToken: 'AT', userId: 'uid-1', deviceToken: 'v3:xyz' });
  const keys = Object.keys(h);
  assert.equal(keys.length, 44);
  assert.equal(h['x-request-id'], h['x-conversation-message-id']);
  assert.equal(h['x-conversation-request-id'], h['x-root-request-id']);
  assert.equal(h['x-device-token'], 'v3:xyz');
  assert.equal(h['content-encoding'], 'gzip');
  assert.equal(h['traceparent'].slice(3, 35), h['x-b3-traceid']);
  assert.ok(h.baggage.includes(`workbuddy.prompt_request_id=${h['x-b3-traceid']}`));
  assert.ok(h.baggage.includes(`codebuddy.session_id=${h['x-conversation-id']}`));
  assert.equal(h.b3.split('-')[1], h['x-b3-spanid']);
  assert.deepEqual(JSON.parse(Buffer.from(h['x-userinfo'], 'base64').toString('utf8')), { uin: 'uid-1', token_source: 'bearer' });
  for (const forbidden of ['x-codebuddy-request', 'x-session-id', 'x-device-id', 'x-api-key', 'sec-fetch-mode']) {
    assert.equal(forbidden in h, false, `should not contain ${forbidden}`);
  }
});

test('rest / billing / checkin header profiles match official captures', () => {
  const base = { accessToken: 'AT', userId: 'u', deviceToken: 'v3:t' };
  const rest = buildHeaders({ ...base, kind: 'rest', hasBody: true });
  assert.equal(rest['x-product'], 'SaaS');
  assert.equal(rest['content-type'], 'application/json');
  assert.ok(rest['user-agent'].startsWith('WorkBuddy/'));
  assert.equal(rest['accept-encoding'], undefined);
  assert.equal(rest['x-request-id'].length, 32);

  const billing = buildHeaders({ ...base, kind: 'billing', hasBody: true });
  assert.equal(billing['user-agent'], 'axios/1.16.1');
  assert.equal(billing['accept'], 'application/json');
  assert.equal(billing['accept-language'], 'zh');
  assert.equal('x-product' in billing, false);

  const checkin = buildHeaders({ ...base, kind: 'checkin', hasBody: true });
  assert.equal(checkin['accept'], 'application/json');
  assert.ok(checkin['user-agent'].includes('WorkBuddy/') && checkin['user-agent'].includes('Electron/'));
  assert.equal('x-product' in checkin, false);
  assert.equal('accept-language' in checkin, false);
});

test('headers omit x-device-token key when not supplied (never empty string)', () => {
  const h = buildHeaders({ kind: 'rest', accessToken: 'AT', userId: 'u' });
  assert.equal('x-device-token' in h, false);
});

test('conversation continuity: tool loop vs user turn vs new chat', () => {
  clearConversationCacheForTest();
  const r1 = resolveConversation({ uid: 'acc1', messages: [{ role: 'system', content: 'sys A' }, { role: 'user', content: 'hello task' }] });
  const withTools = [
    { role: 'system', content: 'sys B changed' },
    { role: 'user', content: 'hello task' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'Bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'result' },
  ];
  const r2 = resolveConversation({ uid: 'acc1', messages: withTools });
  assert.equal(r2.conversationId, r1.conversationId);
  assert.equal(r2.conversationRequestId, r1.conversationRequestId);
  assert.equal(r2.isNewTurn, false);

  const userNext = [...withTools, { role: 'assistant', content: 'done' }, { role: 'user', content: 'next question' }];
  const r3 = resolveConversation({ uid: 'acc1', messages: userNext });
  assert.equal(r3.conversationId, r1.conversationId);
  assert.notEqual(r3.conversationRequestId, r1.conversationRequestId);
  assert.equal(r3.rootRequestId, r1.rootRequestId);
  assert.equal(r3.isNewTurn, true);

  const other = resolveConversation({ uid: 'acc1', messages: [{ role: 'user', content: 'different topic' }] });
  assert.notEqual(other.conversationId, r1.conversationId);
  const explicit = resolveConversation({ uid: 'acc1', messages: [{ role: 'user', content: 'x' }], explicitConversationId: '11111111-2222-3333-4444-555555555555' });
  assert.equal(explicit.conversationId, '11111111-2222-3333-4444-555555555555');
});

test('aggregateSseToChatCompletion merges content, reasoning and tool_calls', () => {
  const sse = [
    'data: {"id":"c1","created":123,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"}}]}',
    'data: {"id":"c1","created":123,"model":"m","choices":[{"index":0,"delta":{"reasoning_content":"think","content":" there"}}]}',
    'data: {"id":"c1","created":123,"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call1","type":"function","function":{"name":"Read","arguments":"{\\"pa"}}]}}]}',
    'data: {"id":"c1","created":123,"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}}]}}]}',
    'data: {"id":"c1","created":123,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"total_tokens":10}}',
    'data: [DONE]',
  ].join('\n\n');

  const out = aggregateSseToChatCompletion(sse, 'fallback');
  assert.equal(out.id, 'c1');
  assert.equal(out.choices[0].message.content, 'Hi there');
  assert.equal(out.choices[0].message.reasoning_content, 'think');
  assert.equal(out.choices[0].finish_reason, 'tool_calls');
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments, '{"pa' + 'th":"a.txt"}');
});

test('gateway persists port and token across restarts', async () => {
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const rt1 = await startGateway({ port });
  try {
    assert.equal(rt1.info.port, port);
    const badAuth = await fetch(`${rt1.info.endpoint}/accounts`);
    assert.equal(badAuth.status, 401);
    const goodAuth = await fetch(`${rt1.info.endpoint}/accounts`, {
      headers: { authorization: `Bearer ${rt1.info.token}` },
    });
    assert.equal(goodAuth.status, 200);
  } finally {
    await rt1.close();
  }

  const rt2 = await startGateway();
  try {
    assert.equal(rt2.info.port, port, 'port should persist from gateway-client.json');
    assert.equal(rt2.info.token, rt1.info.token, 'token should persist across restarts');
  } finally {
    await rt2.close();
  }
});
