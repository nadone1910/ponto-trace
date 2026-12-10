import { tx } from './db';
// Cria as tabelas novas sozinho na primeira chamada (não precisa mexer no Neon).
const SQL = `
alter table movements add column if not exists demo boolean not null default false;
create or replace function forbid_change_mov() returns trigger as $$ begin if tg_op='DELETE' and old.demo then return old; end if; raise exception 'Registro imutável'; end $$ language plpgsql;
drop trigger if exists ro_mov on movements;
create trigger ro_mov before update or delete on movements for each row execute function forbid_change_mov();
create table if not exists maintenance(id uuid primary key default gen_random_uuid(), tool_id uuid not null references tools(id), reason text, notes text,
 opened_at timestamptz not null default now(), closed_at timestamptz, opened_by uuid references users(id), closed_by uuid references users(id));
create table if not exists category_limits(category text primary key, max_uses int not null, max_hours int not null);
`;
let p;
export const migrate = () => (p ||= tx(async c => { await c.query('select pg_advisory_xact_lock(42)'); await c.query(SQL); }).catch(e => { p = null; throw e; }));
