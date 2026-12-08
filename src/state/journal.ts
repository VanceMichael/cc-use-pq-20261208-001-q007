import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Actor, State } from '../model.js';
import { emptyState } from '../model.js';
import { canonical, fields, key, record, requireRule, str } from '../rules/input.js';
import { perform } from './office.js';

interface StoredCommand {
  seq: number;
  actor: string;
  request_key: string;
  kind: string;
  digest: string;
  response: string;
  written_at: number;
  aggregate: string;
}
interface Mail {
  request: string;
  action: string;
  data: Record<string, unknown>;
}
export interface Receipt {
  value: unknown;
  sequence: number;
  replayed: boolean;
}

function mail(raw: unknown): Mail {
  const row = record(raw);
  fields(row, 'request', 'action', 'data');
  return {request:key(row.request,'重试请求'), action:str(row.action,'办理类别',60), data:record(row.data)};
}

export class Desk {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 4000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS office_state (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        state TEXT NOT NULL,
        seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS command_journal (
        seq INTEGER PRIMARY KEY,
        actor TEXT NOT NULL,
        request_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        digest TEXT NOT NULL,
        response TEXT NOT NULL,
        written_at INTEGER NOT NULL,
        aggregate TEXT NOT NULL,
        UNIQUE(actor, request_key)
      );
      CREATE INDEX IF NOT EXISTS journal_aggregate ON command_journal(aggregate, seq);
    `);
    this.db.prepare('INSERT OR IGNORE INTO office_state (id,state,seq) VALUES (1,?,0)')
      .run(JSON.stringify(emptyState()));
  }

  read(): {state: State; seq: number} {
    const value = this.db.prepare('SELECT state,seq FROM office_state WHERE id=1').get();
    if (!value || typeof value.state !== 'string' || typeof value.seq !== 'number') {
      throw new Error('缺少工作台持久状态');
    }
    return {state:JSON.parse(value.state) as State, seq:value.seq};
  }

  submit(actor: Actor, raw: unknown): Receipt {
    const input = mail(raw);
    const digest = createHash('sha256').update(canonical({action:input.action,data:input.data})).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.db.prepare('SELECT * FROM command_journal WHERE actor=? AND request_key=?')
        .get(actor.id,input.request) as StoredCommand | undefined;
      if (prior) {
        requireRule(prior.digest === digest, 'idempotency_collision', '同一请求编号已经用于其他内容');
        this.db.exec('COMMIT');
        return {value:JSON.parse(prior.response), sequence:prior.seq, replayed:true};
      }
      const live = this.read();
      const value = perform(live.state, actor, input.action, input.data);
      const sequence = live.seq + 1;
      const aggregate = input.data.dispatch ?? input.data.bid ?? input.data.resource ?? input.data.id ?? '';
      this.db.prepare('UPDATE office_state SET state=?,seq=? WHERE id=1')
        .run(JSON.stringify(live.state),sequence);
      this.db.prepare('INSERT INTO command_journal VALUES (?,?,?,?,?,?,?,?)')
        .run(sequence,actor.id,input.request,input.action,digest,JSON.stringify(value),live.state.clock,String(aggregate));
      this.db.exec('COMMIT');
      return {value, sequence, replayed:false};
    } catch(error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  audit(aggregate: string | undefined, after: number, limit: number) {
    const range = ['SELECT seq, actor, kind, written_at, aggregate, response',
      'FROM command_journal WHERE seq > ?'];
    const args: Array<number|string> = [after];
    if (aggregate) {
      range.push('AND aggregate=?');
      args.push(aggregate);
    }
    range.push('ORDER BY seq LIMIT ?');
    args.push(limit);
    return this.db.prepare(range.join(' ')).all(...args).map(raw => ({
      sequence:raw.seq, actor:raw.actor, action:raw.kind, at:raw.written_at,
      aggregate:raw.aggregate, value:JSON.parse(String(raw.response)),
    }));
  }

  close(): void {
    this.db.close();
  }
}
