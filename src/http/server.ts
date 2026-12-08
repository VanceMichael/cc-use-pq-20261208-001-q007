import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Desk } from '../state/journal.js';
import { requireRule, RuleError } from '../rules/input.js';
import { queryPlan } from '../booking/planning.js';
import { Roster } from './identity.js';
import { resolveQuery } from './queries.js';

const BODY_MAX = 256 * 1024;

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const media = request.headers['content-type']?.split(';')[0]?.trim();
  requireRule(media === 'application/json','mime_type','请提交 JSON',415);
  const announced = request.headers['content-length'];
  if (announced) requireRule(Number(announced) <= BODY_MAX,'too_large','请求体过大',413);
  const parts: Buffer[] = [];
  let total = 0;
  for await (const raw of request) {
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as string);
    total += bytes.length;
    requireRule(total <= BODY_MAX,'too_large','请求体过大',413);
    parts.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } catch {
    throw new RuleError('invalid_json','请求体不是有效 JSON',400);
  }
}

function send(response: ServerResponse, status: number, value: unknown): void {
  const encoded = JSON.stringify(value);
  response.writeHead(status, {
    'content-type':'application/json; charset=utf-8',
    'cache-control':'no-store',
    'content-length':Buffer.byteLength(encoded),
  });
  response.end(encoded);
}

export function makeServer(desk: Desk, roster: Roster, onError: (error: unknown) => void = console.error) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/health') {
        send(response,200,{ok:true,status:'ready'});
        return;
      }
      const actor = roster.identify(request);
      if (request.method === 'POST' && url.pathname === '/v1/actions') {
        const receipt = desk.submit(actor, await jsonBody(request));
        send(response,receipt.replayed ? 200 : 201,receipt);
      } else if (request.method === 'POST' && url.pathname === '/v1/plan-preview') {
        const payload = await jsonBody(request);
        send(response,200,queryPlan(desk.read().state,actor,payload));
      } else if (request.method === 'GET' && url.pathname.startsWith('/v1/')) {
        send(response,200,resolveQuery(desk,actor,url));
      } else {
        send(response,404,{code:'not_found',message:'没有该办理入口'});
      }
    } catch(error) {
      if (error instanceof RuleError) {
        send(response,error.status,{code:error.code,message:error.message});
      } else {
        onError(error);
        send(response,500,{code:'request_failed',message:'无法完成办理'});
      }
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 6_000;
  server.maxHeadersCount = 60;
  return server;
}
