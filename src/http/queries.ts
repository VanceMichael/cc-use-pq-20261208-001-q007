import type { Actor } from '../model.js';
import { bookingBook, nextAvailableDay } from '../booking/book.js';
import { capacityPreview } from '../booking/capacity.js';
import { quote, reconcile } from '../finance/settlement.js';
import { siteDesk } from '../operation/dispatch.js';
import { evidenceDesk } from '../operation/evidence.js';
import { DAY, get, int, interval, key, permit, requireRule, sitePermit, slot } from '../rules/input.js';
import type { Desk } from '../state/journal.js';
import { closedDay, prepareClose } from '../finance/period.js';
import { missingDesk } from '../operation/missing.js';
import { evidenceQueue } from '../readiness/meter-work.js';
import { checkpointDesk, checkpointPreview } from '../readiness/checkpoints.js';
import { restrictionDesk } from '../readiness/restriction-desk.js';
import { statementProof } from '../finance/verify.js';
import { exportBook } from '../finance/export.js';
import { controlReport } from '../readiness/control.js';
import { handoverReport, siteCertificate, portfolioStatus } from '../readiness/reports.js';

export function numeric(params: URLSearchParams, name: string, fallback?: number): number {
  const raw = params.get(name);
  if (raw === null && fallback !== undefined) return fallback;
  requireRule(raw !== null && /^\d+$/.test(raw), 'invalid_query', name + ' 须为自然数', 400);
  return Number(raw);
}

export function resolveQuery(desk: Desk, actor: Actor, url: URL) {
  const {state, seq} = desk.read();
  const args = url.searchParams;
  switch (url.pathname) {
    case '/v1/clock':
      return {clock:state.clock, sequence:seq};
    case '/v1/capacity': {
      permit(actor,'planner');
      const range = interval(numeric(args,'from'),numeric(args,'until'),180);
      requireRule(range.from >= state.clock && Math.floor(range.from/DAY) === Math.floor((range.until-1)/DAY),
        'invalid_query_window', '须查询本日内的未来窗口', 400);
      return capacityPreview(state,key(args.get('program'),'方案'),range);
    }
    case '/v1/booking-book':
      return bookingBook(state,actor,key(args.get('site'),'站点'),numeric(args,'day'));
    case '/v1/planning-days':
      return nextAvailableDay(state,actor,key(args.get('site'),'站点'),numeric(args,'from'),numeric(args,'days',3));
    case '/v1/portfolio':
      permit(actor,'planner','finance');
      return portfolioStatus(state);
    case '/v1/handover':
      permit(actor,'planner','finance');
      return handoverReport(state,numeric(args,'day'));
    case '/v1/bid':
      permit(actor,'planner','finance');
      return get(state.bids,key(args.get('id'),'承诺'),'承诺');
    case '/v1/dispatch':
      permit(actor,'planner','finance');
      return get(state.dispatches,key(args.get('id'),'响应单'),'响应单');
    case '/v1/site': {
      const site = key(args.get('id'),'站点');
      sitePermit(actor,site);
      return siteDesk(state,site);
    }
    case '/v1/site-certificate': {
      const site = key(args.get('site'),'站点');
      sitePermit(actor,site);
      return siteCertificate(state,key(args.get('statement'),'账单'),site);
    }
    case '/v1/evidence':
      return evidenceDesk(state,actor,key(args.get('resource'),'资源'),slot(numeric(args,'slot'),'计量时段'));
    case '/v1/quote':
      permit(actor,'finance');
      return quote(state,get(state.dispatches,key(args.get('dispatch'),'响应单'),'响应单'));
    case '/v1/reconcile':
      permit(actor,'finance','planner');
      return reconcile(state,key(args.get('dispatch'),'响应单'));
    case '/v1/statement':
      permit(actor,'finance','planner');
      return get(state.statements,key(args.get('id'),'账单'),'账单');
    case '/v1/meter-work':
      return evidenceQueue(state,actor,numeric(args,'day'));
    case '/v1/meter-cases':
      return missingDesk(state,actor);
    case '/v1/day-preview':
      permit(actor,'finance');
      return prepareClose(state,int(numeric(args,'day'),'账期日',0,6944));
    case '/v1/day-seal':
      permit(actor,'finance');
      return closedDay(state,int(numeric(args,'day'),'账期日',0,6944));
    case '/v1/checkpoint-preview':
      return checkpointPreview(state,actor,key(args.get('bid'),'承诺'),key(args.get('site'),'站点'));
    case '/v1/checkpoints':
      return checkpointDesk(state,actor,key(args.get('site'),'站点'));
    case '/v1/restriction-desk':
      return restrictionDesk(state,actor,key(args.get('site'),'站点'),numeric(args,'day'));
    case '/v1/statement-proof':
      permit(actor,'finance','planner');
      return statementProof(state,key(args.get('id'),'账单'));
    case '/v1/control':
      permit(actor,'planner','finance');
      return controlReport(state,numeric(args,'day'));
    case '/v1/export':
      permit(actor,'finance');
      return exportBook(state,numeric(args,'day'));
    case '/v1/audit': {
      permit(actor,'planner','finance');
      const aggregate = args.has('aggregate') ? key(args.get('aggregate'),'业务对象') : undefined;
      return desk.audit(aggregate,int(numeric(args,'after',0),'起始序号'),int(numeric(args,'limit',50),'页大小',1,200));
    }
    default:
      requireRule(false,'not_found','没有该查询入口',404);
  }
}
