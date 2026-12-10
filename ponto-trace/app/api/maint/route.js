import { NextResponse } from 'next/server';
import { q, tx } from '../../../lib/db';
import { guard, bad } from '../../../lib/auth';
import { migrate } from '../../../lib/migrate';
const DEF = { u: 40, h: 120 }, D = 864e5;
// Estimativa por regra simples: retiradas e horas emprestada desde a última manutenção, comparadas com o limite da categoria.
// A previsão projeta o ritmo de uso dos últimos 90 dias até o limite de retiradas.
export async function GET() {
  const [, e] = await guard(['admin', 'operator', 'viewer']); if (e) return e;
  await migrate();
  const [lim, tools, mv, orders] = await Promise.all([
    q('select * from category_limits'),
    q('select id,unique_id,name,category,condition,status from tools where active order by category,unique_id'),
    q(`select tool_id,type,(extract(epoch from "timestamp")*1000)::float8 ts from movements where type in ('withdraw','return') order by "timestamp"`),
    q(`select m.id,m.tool_id,t.unique_id,t.name,m.reason,m.notes,(extract(epoch from m.opened_at)*1000)::float8 opened,(extract(epoch from m.closed_at)*1000)::float8 closed from maintenance m join tools t on t.id=m.tool_id order by m.opened_at desc limit 200`),
  ]);
  const L = c => { const l = lim.find(x => x.category === c); return { u: l ? l.max_uses : DEF.u, h: l ? l.max_hours : DEF.h }; };
  const now = Date.now();
  const rows = tools.map(t => {
    const closed = Math.max(0, ...orders.filter(o => o.tool_id === t.id && o.closed).map(o => o.closed));
    let uses = 0, hours = 0, recent = 0, last = null;
    for (const m of mv) {
      if (m.tool_id !== t.id) continue;
      if (m.type === 'withdraw') { last = m.ts; if (m.ts > closed) { uses++; if (m.ts > now - 90 * D) recent++; } }
      else if (last != null) { if (m.ts > closed) hours += (m.ts - last) / 36e5; last = null; }
    }
    const l = L(t.category), pct = Math.round(Math.max(uses / l.u, hours / l.h) * 100), rate = recent / 90;
    const days = rate > 0 && uses < l.u ? Math.ceil((l.u - uses) / rate) : null;
    const st = pct >= 100 || t.condition !== 'good' ? 'revisar' : pct >= 80 || (days != null && days <= 30) ? 'atencao' : 'ok';
    return { ...t, uses, hours: Math.round(hours), max_uses: l.u, max_hours: l.h, pct, days, st };
  });
  const limits = [...new Set(tools.map(t => t.category))].sort().map(c => ({ category: c, max_uses: L(c).u, max_hours: L(c).h }));
  return NextResponse.json({ rows, orders, limits });
}
export async function POST(req) {
  const [u, e] = await guard(['admin']); if (e) return e;
  await migrate();
  const d = await req.json().catch(() => ({}));
  try {
    const r = await tx(async c => {
      const log = (a, t, x) => c.query('insert into audit_logs(user_id,action,target_entity,details) values($1,$2,$3,$4)', [u.id, a, t, x || '']);
      if (d.action === 'open') {
        const { rows: [t] } = await c.query('select * from tools where id=$1 for update', [d.tool_id]);
        if (!t) throw new Error('Ferramenta não encontrada');
        if (t.status === 'loaned') throw new Error('Devolva a ferramenta antes de abrir a manutenção');
        if ((await c.query('select 1 from maintenance where tool_id=$1 and closed_at is null', [t.id])).rowCount) throw new Error('Já existe uma manutenção aberta para esta ferramenta');
        const why = String(d.reason || '').trim() || 'Revisão';
        await c.query("update tools set status='maintenance' where id=$1", [t.id]);
        await c.query('insert into maintenance(tool_id,reason,opened_by) values($1,$2,$3)', [t.id, why, u.id]);
        await log('ABRIR MANUTENÇÃO', t.unique_id, why); return { ok: 'Manutenção aberta.' };
      }
      if (d.action === 'close') {
        const { rows: [m] } = await c.query('select m.*, t.unique_id from maintenance m join tools t on t.id=m.tool_id where m.id=$1 and m.closed_at is null for update of m', [d.id]);
        if (!m) throw new Error('Manutenção não encontrada ou já concluída');
        const notes = String(d.notes || '').trim();
        await c.query('update maintenance set closed_at=now(), closed_by=$2, notes=$3 where id=$1', [m.id, u.id, notes]);
        await c.query("update tools set condition='good', status='available' where id=$1", [m.tool_id]);
        await log('CONCLUIR MANUTENÇÃO', m.unique_id, notes); return { ok: 'Manutenção concluída. A ferramenta voltou ao estoque.' };
      }
      if (d.action === 'limit') {
        const a = parseInt(d.max_uses), b = parseInt(d.max_hours);
        if (!d.category || !(a > 0) || !(b > 0)) throw new Error('Informe valores maiores que zero');
        await c.query('insert into category_limits(category,max_uses,max_hours) values($1,$2,$3) on conflict(category) do update set max_uses=$2, max_hours=$3', [d.category, a, b]);
        await log('AJUSTAR LIMITES', d.category, `${a} retiradas / ${b} h`); return { ok: 'Limites salvos.' };
      }
      if (d.action === 'seed') {
        const { rows: tools } = await c.query('select id,category from tools where active order by category,unique_id');
        const { rows: emps } = await c.query('select id from employees where active order by registration_code');
        if (!tools.length || !emps.length) throw new Error('Cadastre ferramentas e funcionários antes de gerar a demonstração');
        await c.query('delete from movements where demo');
        const cats = [...new Set(tools.map(t => t.category))].sort(), now = Date.now(), PROF = [[3, 5, 8, 12, 16, 22], [2, 3, 4, 6, 8, 10]];
        const tid = [], eid = [], ty = [], ts = []; let k = 0;
        tools.forEach((t, i) => {
          const pr = PROF[cats.indexOf(t.category)];
          for (let m = 5; m >= 0; m--) {
            const n = pr ? pr[5 - m] : 1 + ((i + m) % 2);
            for (let j = 0; j < n; j++, k++) {
              const s = now - (m + 1) * 30 * D + ((j + 0.5) / n) * 28 * D, en = s + (1 + (k % 3)) * 36e5, em = emps[(k + j) % emps.length].id;
              tid.push(t.id, t.id); eid.push(em, em); ty.push('withdraw', 'return'); ts.push(s, en);
            }
          }
        });
        await c.query(`insert into movements(tool_id,employee_id,user_id,type,"timestamp",notes,condition_return,demo)
          select a,b,$5::uuid,c,to_timestamp(d/1000.0),case when c='withdraw' then 'Simulação' end,case when c='return' then 'good' end,true
          from unnest($1::uuid[],$2::uuid[],$3::text[],$4::float8[]) as x(a,b,c,d)`, [tid, eid, ty, ts, u.id]);
        await log('GERAR DEMONSTRAÇÃO', 'sistema', `${ts.length} movimentações simuladas`); return { ok: `Histórico simulado gerado (${ts.length / 2} retiradas).` };
      }
      if (d.action === 'clear') {
        const r = await c.query('delete from movements where demo');
        await log('LIMPAR DEMONSTRAÇÃO', 'sistema', `${r.rowCount} registros`); return { ok: `Dados simulados apagados (${r.rowCount}).` };
      }
      throw new Error('Ação inválida');
    });
    return NextResponse.json(r);
  } catch (x) { return bad(x.message, 409); }
}
