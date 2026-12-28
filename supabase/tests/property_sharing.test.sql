-- run with: npx supabase test db
-- everything happens in one transaction that is rolled back, so the local database is left as it was.
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'ama@example.test'),
  ('22222222-2222-2222-2222-222222222222', 'kofi@example.test');
insert into public.profiles (id, full_name, role) values
  ('11111111-1111-1111-1111-111111111111', 'Ama Mensah', 'owner'),
  ('22222222-2222-2222-2222-222222222222', 'Kofi Boateng', 'owner');

-- no visibility given, so these have the default
insert into public.properties (id, prop_id, submitted_by, status, name, slug, property_type, region, city_town, acquisition_method) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'PROP-live01', '11111111-1111-1111-1111-111111111111', 'active',
   'Plot at Oyarifa', 'share-oyarifa', 'land', 'Greater Accra', 'Oyarifa', 'direct_purchase'),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'PROP-revw02', '11111111-1111-1111-1111-111111111111', 'under_review',
   'Plot at Kasoa', 'share-kasoa', 'land', 'Central', 'Kasoa', 'direct_purchase');

select is((select visibility from public.properties where prop_id = 'PROP-live01'), 'private', 'a new property is private');

set local role anon;
select is((select count(*)::int from public.public_property_record('PROP-live01')), 0, 'a visitor sees nothing, though it is verified');
select throws_ok(
  $$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000001', true) $$, '42501', null, 'a visitor can''t share it');

-- another owner
set local role authenticated;
set local request.jwt.claims to '{"sub": "22222222-2222-2222-2222-222222222222", "role": "authenticated"}';
select is((select count(*)::int from public.public_property_record('PROP-live01')), 0, 'another owner sees no record');
select is((select count(*)::int from public.properties where prop_id = 'PROP-live01'), 0, 'nor the property itself');
select throws_ok(
  $$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000001', true) $$,
  'P0002', 'Property not found.', 'and can''t share it');

-- its owner
set local request.jwt.claims to '{"sub": "11111111-1111-1111-1111-111111111111", "role": "authenticated"}';
select is((select visibility from public.properties where prop_id = 'PROP-live01'), 'private', 'the owner sees it, and that it is private');
select throws_ok(
  $$ update public.properties set visibility = 'unlisted' where prop_id = 'PROP-live01' $$, '42501', null,
  'the owner can''t change visibility directly, only through the function');
select throws_ok(
  $$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000002', true) $$,
  '23514', 'You can share a property once it is verified.', 'a property still in review can''t be shared');
select lives_ok($$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000001', true) $$, 'the owner shares a verified one');
select lives_ok($$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000001', true) $$, 'sharing it twice is harmless');

set local role anon;
select is((select count(*)::int from public.public_property_record('PROP-live01')), 1, 'now anyone with the link sees the record');

-- paused while shared: the owner can still stop sharing
reset role;
update public.properties set status = 'suspended', suspension_reason = 'Verification expired' where prop_id = 'PROP-live01';
set local role authenticated;
select lives_ok($$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000001', false) $$, 'sharing can be turned off while paused');
set local role anon;
select is((select count(*)::int from public.public_property_record('PROP-live01')), 0, 'and the link stops working');

reset role;
select results_eq(
  $$ select action from public.audit_logs where property_id = 'aaaaaaaa-0000-0000-0000-000000000001' and action like 'sharing_%' order by action $$,
  $$ values ('sharing_turned_off'::text), ('sharing_turned_on'::text) $$,
  'each change is in the history once');

-- a blocked account with a session still open
update public.properties set status = 'active', suspension_reason = null where prop_id = 'PROP-live01';
update auth.users set banned_until = now() + interval '1 day' where id = '11111111-1111-1111-1111-111111111111';
set local role authenticated;
select throws_ok(
  $$ select public.set_property_sharing('aaaaaaaa-0000-0000-0000-000000000001', true) $$, '42501', null, 'a blocked account can''t share');
reset role;
select is((select visibility from public.properties where prop_id = 'PROP-live01'), 'private', 'so it stays private');

select * from finish();
rollback;
