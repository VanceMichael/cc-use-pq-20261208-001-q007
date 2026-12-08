import type { Actor, MapOf, Role } from '../model.js';

export class RuleError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 409) {
    super(message);
  }
}

export function requireRule(condition: unknown, code: string, message: string, status?: number): asserts condition {
  if (!condition) throw new RuleError(code, message, status);
}

export function record(value: unknown): Record<string, unknown> {
  requireRule(value !== null && typeof value === 'object' && !Array.isArray(value),
    'invalid_body', '应提供一个对象', 400);
  return value as Record<string, unknown>;
}

export function fields(value: Record<string, unknown>, ...keys: string[]): void {
  const unknown = Object.keys(value).find(key => !keys.includes(key));
  requireRule(!unknown, 'unexpected_field', '不支持的字段 ' + (unknown ?? ''), 400);
}

export function key(value: unknown, label: string): string {
  requireRule(typeof value === 'string' && /^[a-z][a-z0-9-]{1,49}$/.test(value)
    && !['constructor','prototype'].includes(value), 'invalid_id', label + '编号不合法', 400);
  return value;
}

export function int(value: unknown, label: string, min = 0, max = 1_000_000_000): number {
  requireRule(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    'invalid_number', label + '应为有效整数', 400);
  return value;
}

export function str(value: unknown, label: string, max = 200): string {
  requireRule(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
    && !/[\u0000-\u001f]/.test(value), 'invalid_text', label + '不合法', 400);
  return value.trim();
}

export function bool(value: unknown, label: string): boolean {
  requireRule(typeof value === 'boolean', 'invalid_boolean', label + '应为布尔值', 400);
  return value;
}

export function choice<T extends string>(value: unknown, label: string, choices: readonly T[]): T {
  requireRule(typeof value === 'string' && choices.some(x => x === value),
    'invalid_choice', label + '不在可选范围', 400);
  return value as T;
}

export function list(value: unknown, label: string, min = 1, max = 50): unknown[] {
  requireRule(Array.isArray(value) && value.length >= min && value.length <= max,
    'invalid_list', label + '长度不合法', 400);
  return value;
}

export function get<T>(map: MapOf<T>, id: string, label: string): T {
  const value = Object.hasOwn(map, id) ? map[id] : undefined;
  requireRule(value !== undefined, 'not_found', label + '不存在', 404);
  return value;
}

export function unused<T>(map: MapOf<T>, id: string): void {
  requireRule(!Object.hasOwn(map, id), 'duplicate_id', '编号已使用');
}

export function revision(value: unknown, actual: number): void {
  requireRule(int(value, '版本') === actual, 'stale_revision', '版本已经变化，请重新查看');
}

export function permit(actor: Actor, ...roles: Role[]): void {
  requireRule(roles.includes(actor.role), 'forbidden', '当前岗位不能办理此操作', 403);
}

export function sitePermit(actor: Actor, site: string): void {
  if (actor.role === 'site' || actor.role === 'meter') {
    requireRule(actor.sites.includes(site), 'site_forbidden', '当前岗位无权限访问该站点', 403);
  }
}

export const SLOT = 15;
export const DAY = 1440;
export const MAX_TIME = 10_000_000;
export function slot(value: unknown, label: string): number {
  const time = int(value, label, 0, MAX_TIME);
  requireRule(time % SLOT === 0, 'invalid_slot', label + '必须对齐 15 分钟', 400);
  return time;
}

export function interval(rawFrom: unknown, rawUntil: unknown, max = DAY) {
  const from = slot(rawFrom, '开始');
  const until = slot(rawUntil, '结束');
  requireRule(until > from && until - from <= max, 'invalid_interval', '时间范围不合法', 400);
  return { from, until };
}

export function overlaps(a: {from: number; until: number}, b: {from: number; until: number}): boolean {
  return a.from < b.until && b.from < a.until;
}

export function slots(from: number, until: number): number[] {
  return Array.from({length: Math.max(0, (until - from) / SLOT)}, (_, i) => from + i * SLOT);
}

export function dayKey(resource: string, time: number): string {
  return resource + ':' + Math.floor(time / DAY);
}

export function slotKey(resource: string, time: number): string {
  return resource + ':' + time;
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().filter(name => obj[name] !== undefined)
      .map(name => JSON.stringify(name) + ':' + canonical(obj[name])).join(',') + '}';
  }
  return JSON.stringify(value);
}
