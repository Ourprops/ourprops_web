-- run with: npx supabase test db
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

insert into auth.users (id, email) values ('11111111-1111-1111-1111-111111111111', 'ama@example.test');
insert into public.profiles (id, full_name, role) values ('11111111-1111-1111-1111-111111111111', 'Ama Mensah', 'owner');

set local role service_role;
select lives_ok(
  $$ insert into public.legal_agreements (profile_id, document, version, revision) values
     ('11111111-1111-1111-1111-111111111111', 'terms', '2026-12-28', 'rev-1'),
     ('11111111-1111-1111-1111-111111111111', 'privacy', null, null) $$,
  'sign-up records each document, even one that isn''t published');
select throws_ok($$ update public.legal_agreements set version = '2020-01-01' $$, '42501', null, 'an agreement can''t be changed afterwards');

set local role authenticated;
set local request.jwt.claims to '{"sub": "11111111-1111-1111-1111-111111111111", "role": "authenticated"}';
select throws_ok($$ select * from public.legal_agreements $$, '42501', null, 'a signed-in user can''t read the table');
select throws_ok(
  $$ insert into public.legal_agreements (profile_id, document) values ('11111111-1111-1111-1111-111111111111', 'terms') $$,
  '42501', null, 'or write to it');
set local role anon;
select throws_ok($$ select * from public.legal_agreements $$, '42501', null, 'nor can a visitor');

reset role;
delete from auth.users where id = '11111111-1111-1111-1111-111111111111';
select is(
  (select count(*)::int from public.legal_agreements where profile_id = '11111111-1111-1111-1111-111111111111'),
  0, 'deleting the account deletes its agreements');

select * from finish();
rollback;
