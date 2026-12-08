import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Actor } from '../model.js';
import { choice, fields, key, list, record, requireRule, str } from '../rules/input.js';

interface Credential {
  actor: Actor;
  fingerprint: Buffer;
}

function fingerprint(token: string) {
  return createHash('sha256').update(token).digest();
}

export class Roster {
  private readonly accounts: Credential[];

  constructor(raw: unknown) {
    const actors = new Set<string>();
    const digests = new Set<string>();
    this.accounts = list(raw,'岗位名册',1,200).map(item => {
      const row = record(item);
      fields(row,'id','role','sites','token');
      const id = key(row.id,'岗位');
      const role = choice(row.role,'角色',['planner','site','meter','finance']);
      const sites = list(row.sites,'站点范围',0,100).map(value=>key(value,'站点'));
      requireRule(new Set(sites).size === sites.length, 'invalid_account', '岗位站点范围不能重复', 400);
      requireRule(role === 'site' || role === 'meter' ? sites.length : !sites.length,
        'invalid_account', '站点岗和计量岗必须明确授权范围', 400);
      const token = str(row.token,'会话凭据',160);
      requireRule(/^[A-Za-z0-9_.-]{24,160}$/.test(token), 'invalid_account', '演练凭据格式不合法', 400);
      const digest = fingerprint(token);
      const hex = digest.toString('hex');
      requireRule(!actors.has(id) && !digests.has(hex), 'duplicate_account', '重复岗位或凭据', 400);
      actors.add(id);
      digests.add(hex);
      return {actor:{id,role,sites}, fingerprint:digest};
    });
  }

  static fromFile(path: string): Roster {
    return new Roster(JSON.parse(readFileSync(path,'utf8')));
  }

  identify(request: IncomingMessage): Actor {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_.-]{24,160})$/.exec(header) : undefined;
    requireRule(match?.[1], 'unauthorized', '需要有效的 Bearer 凭据', 401);
    const digest = fingerprint(match[1]);
    const account = this.accounts.find(row => timingSafeEqual(row.fingerprint,digest));
    requireRule(account, 'unauthorized', '会话凭据无效', 401);
    return account.actor;
  }
}
