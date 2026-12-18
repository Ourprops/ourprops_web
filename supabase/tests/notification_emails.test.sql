-- run with: npx supabase test db
-- admins being told, and notifications being emailed (20261218120000_notification_emails.sql). everything happens in
-- one transaction that is rolled back, so the local database is left as it was, and nothing pg_net was asked to send
-- is ever sent: it only sends what has been committed.
begin;
create extension if not exists pgtap with schema extensions;

select plan(35);

-- every admin is told, so admins already in the local database would be told too: for this test (rolled back), they
-- aren't admins
update public.profiles set role = 'owner' where role = 'admin';

-- Ama and Yaw are owners. Kofi and Esi are admins.
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'ama@example.test'),
  ('22222222-2222-2222-2222-222222222222', 'kofi@example.test'),
  ('33333333-3333-3333-3333-333333333333', 'yaw@example.test'),
  ('44444444-4444-4444-4444-444444444444', 'esi@example.test');
insert into public.profiles (id, full_name, role) values
  ('11111111-1111-1111-1111-111111111111', 'Ama Mensah', 'owner'),
  ('22222222-2222-2222-2222-222222222222', 'Kofi Boateng', 'admin'),
  ('33333333-3333-3333-3333-333333333333', 'Yaw Asante', 'owner'),
  ('44444444-4444-4444-4444-444444444444', 'Esi Owusu', 'admin');

-- Ama has two drafts and a property waiting on her changes. Yaw has a live property and a draft.
insert into public.properties (id, prop_id, submitted_by, status, name, slug, property_type, region, city_town,
                               acquisition_method, created_at) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'PROP-oyar01', '11111111-1111-1111-1111-111111111111', 'draft',
   'Plot at Oyarifa', 'plot-at-oyarifa', 'land', 'Greater Accra', 'Oyarifa', 'direct_purchase', now() - interval '3 days'),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'PROP-aden02', '33333333-3333-3333-3333-333333333333', 'active',
   'Plot at Adenta', 'plot-at-adenta', 'land', 'Greater Accra', 'Adenta', 'inheritance', now() - interval '30 days'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'PROP-tema03', '11111111-1111-1111-1111-111111111111', 'draft',
   'Plot at Tema', 'plot-at-tema', 'land', 'Greater Accra', 'Tema', 'direct_purchase', now() - interval '2 days'),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'PROP-dodo04', '33333333-3333-3333-3333-333333333333', 'draft',
   'Plot at Dodowa', 'plot-at-dodowa', 'land', 'Greater Accra', 'Dodowa', 'direct_purchase', now() - interval '1 day');
insert into public.properties (id, prop_id, submitted_by, status, name, slug, property_type, region, city_town,
                               acquisition_method, changes_requested_message, answers_at_request, created_at) values
  ('aaaaaaaa-0000-0000-0000-000000000005', 'PROP-kasa05', '11111111-1111-1111-1111-111111111111', 'action_required',
   'Plot at Kasoa', 'plot-at-kasoa', 'land', 'Central', 'Kasoa', 'direct_purchase', 'Send a clearer site plan', '{}',
   now() - interval '5 days');

-- Oyarifa overlaps Yaw's live plot. Tema overlaps only Yaw's draft, which admins can't see. Kasoa's overlap is one
-- an admin is already looking into.
insert into public.property_overlap_flags (property_id, conflicting_property_id, overlap_area_sqm, overlap_percentage_subject, status) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000002', 120, 10, 'detected'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'aaaaaaaa-0000-0000-0000-000000000004', 80, 6, 'detected'),
  ('aaaaaaaa-0000-0000-0000-000000000005', 'aaaaaaaa-0000-0000-0000-000000000002', 40, 3, 'investigating');

-- a property submitted

update public.properties set status = 'submitted', slug = 'plot-at-oyarifa' where id = 'aaaaaaaa-0000-0000-0000-000000000001';

select set_eq(
  $$ select recipient_id from public.notifications where type = 'admin.property_submitted'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000001' $$,
  $$ values ('22222222-2222-2222-2222-222222222222'::uuid), ('44444444-4444-4444-4444-444444444444'::uuid) $$,
  'every admin is told a property was submitted');
select results_eq(
  $$ select distinct title, body, action_url from public.notifications where type = 'admin.property_submitted'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000001' $$,
  $$ values ('New property to review'::text,
             'Plot at Oyarifa (PROP-oyar01) was submitted and is waiting in the review queue.'::text,
             '/admin/properties/aaaaaaaa-0000-0000-0000-000000000001'::text) $$,
  'with its name and reference, linking to its review page');
select results_eq(
  $$ select distinct title, body from public.notifications where type = 'admin.overlap_detected'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000001' $$,
  $$ values ('Boundary overlap to check'::text,
             'Plot at Oyarifa (PROP-oyar01)''s boundary overlaps another property. Check it before approving.'::text) $$,
  'and, separately, that its boundary overlaps a property they can see');
select is(
  (select count(*)::int from public.notifications where type = 'admin.overlap_detected'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000001'),
  2, 'once for each admin');
select is(
  (select count(*)::int from public.notifications where type like 'admin.%'
     and recipient_id in ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333')),
  0, 'owners are never sent admins'' notifications');
select results_eq(
  $$ select type from public.notifications where recipient_id = '11111111-1111-1111-1111-111111111111' $$,
  $$ values ('property.submitted'::text) $$,
  'Ama is still told we have her property, as before');

update public.properties set status = 'submitted', slug = 'plot-at-tema' where id = 'aaaaaaaa-0000-0000-0000-000000000003';
select is(
  (select count(*)::int from public.notifications where type = 'admin.property_submitted'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000003'),
  2, 'a second submission tells admins too');
select is(
  (select count(*)::int from public.notifications where type = 'admin.overlap_detected'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000003'),
  0, 'an overlap with someone''s draft isn''t mentioned: admins can''t see drafts');

update public.properties set status = 'under_review' where id = 'aaaaaaaa-0000-0000-0000-000000000001';
select is(
  (select count(*)::int from public.notifications where type like 'admin.%'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000001'),
  4, 'starting the review tells admins nothing: they did it');

-- a property sent back after changes

update public.properties set status = 'under_review', changes_requested_message = null, answers_at_request = null
  where id = 'aaaaaaaa-0000-0000-0000-000000000005';
select results_eq(
  $$ select recipient_id, title, body from public.notifications where type = 'admin.property_resubmitted'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000005' order by recipient_id $$,
  $$ values
       ('22222222-2222-2222-2222-222222222222'::uuid, 'A property is back with changes'::text,
        'Plot at Kasoa (PROP-kasa05) was sent back with the changes you asked for. It''s ready to check again.'::text),
       ('44444444-4444-4444-4444-444444444444'::uuid, 'A property is back with changes'::text,
        'Plot at Kasoa (PROP-kasa05) was sent back with the changes you asked for. It''s ready to check again.'::text) $$,
  'every admin is told a property is back with changes');
select is(
  (select count(*)::int from public.notifications where type = 'admin.overlap_detected'
     and entity_id = 'aaaaaaaa-0000-0000-0000-000000000005'),
  0, 'an overlap an admin is already looking into isn''t told again');
select is(
  (select count(*)::int from public.notifications where entity_id = 'aaaaaaaa-0000-0000-0000-000000000005'
     and recipient_id = '11111111-1111-1111-1111-111111111111'),
  0, 'the owner who sent it back isn''t told, as before');

-- an identity document added

insert into public.identity_documents (profile_id, document_type, issuing_country, document_number, expires_on, file_path) values
  ('11111111-1111-1111-1111-111111111111', 'ghana_card', 'GH', 'GHA-123456789-0', current_date + 365,
   '11111111-1111-1111-1111-111111111111/card.jpg');
select results_eq(
  $$ select distinct entity_id, title, body, action_url from public.notifications where type = 'admin.identity_submitted' $$,
  $$ values ('aaaaaaaa-0000-0000-0000-000000000001'::uuid, 'Identity document to check'::text,
             'The owner of Plot at Oyarifa (PROP-oyar01) added an identity document. It''s waiting for you to check.'::text,
             '/admin/properties/aaaaaaaa-0000-0000-0000-000000000001'::text) $$,
  'admins are told, linking to the owner''s newest property in review, where identity is checked');
select is((select count(*)::int from public.notifications where type = 'admin.identity_submitted'), 2, 'once for each admin');

update public.identity_documents set verification_status = 'rejected', review_note = 'Blurred'
  where profile_id = '11111111-1111-1111-1111-111111111111';
select is((select count(*)::int from public.notifications where type = 'admin.identity_submitted'), 2,
  'an admin rejecting it tells admins nothing');

update public.identity_documents set verification_status = 'unreviewed', review_note = null,
  file_path = '11111111-1111-1111-1111-111111111111/card2.jpg'
  where profile_id = '11111111-1111-1111-1111-111111111111';
select is((select count(*)::int from public.notifications where type = 'admin.identity_submitted'), 4,
  'sending a new one tells them again');
select is(
  (select count(*)::int from public.notifications where type like 'admin.%' and body like '%123456789%'),
  0, 'without the document''s number');

insert into public.identity_documents (profile_id, document_type, issuing_country, document_number, expires_on, file_path) values
  ('33333333-3333-3333-3333-333333333333', 'ghana_card', 'GH', 'GHA-555444333-2', current_date + 365,
   '33333333-3333-3333-3333-333333333333/card.jpg');
select is((select count(*)::int from public.notifications where type = 'admin.identity_submitted'), 4,
  'not when the owner has no property in review: there is nothing to check it against yet');

-- who can read them

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "11111111-1111-1111-1111-111111111111", "role": "authenticated", "aal": "aal1"}', true);
select is((select count(*)::int from public.notifications where type like 'admin.%'), 0, 'an owner can''t read admins'' notifications');
select throws_ok($$ select * from public.claim_notification_email(gen_random_uuid()) $$, '42501', null,
  'nor claim one to see its email address');
reset role;

-- asking the app to send

select is((select count(*)::int from net.http_request_queue where url like '%/api/notifications/%'), 0,
  'with no address and secret in the vault (a local or test database), nothing is asked to send');

select vault.create_secret('http://localhost:3000/', 'notifications_site_url');
select vault.create_secret('test-secret', 'notifications_webhook_secret');
insert into public.notifications (id, recipient_id, type, entity_type, entity_id, title, body, action_url) values
  ('eeeeeeee-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'property.approved', 'property',
   'aaaaaaaa-0000-0000-0000-000000000001', 'Your property is verified', 'Plot at Oyarifa is now verified.',
   '/account/dashboard/properties/aaaaaaaa-0000-0000-0000-000000000001');
select results_eq(
  $$ select url, convert_from(body, 'utf8')::jsonb ->> 'notification_id', headers ->> 'Authorization'
     from net.http_request_queue where url like '%/api/notifications/%' $$,
  $$ values ('http://localhost:3000/api/notifications/email'::text, 'eeeeeeee-0000-0000-0000-000000000001'::text,
             'Bearer test-secret'::text) $$,
  'once they are set, a new notification asks the app to email it, with the secret');
select is((select count(*)::int from cron.job where jobname = 'notification-emails-retry'), 1,
  'the retry is scheduled');

-- sending each one once

select results_eq(
  $$ select email, title, action_url from public.claim_notification_email('eeeeeeee-0000-0000-0000-000000000001') $$,
  $$ values ('ama@example.test'::text, 'Your property is verified'::text,
             '/account/dashboard/properties/aaaaaaaa-0000-0000-0000-000000000001'::text) $$,
  'the app claims it, getting the address to send it to');
select is_empty($$ select * from public.claim_notification_email('eeeeeeee-0000-0000-0000-000000000001') $$,
  'claiming it again gets nothing, so it is emailed once');
select ok(
  'eeeeeeee-0000-0000-0000-000000000001'::uuid not in (select public.notifications_due_for_email(100)),
  'a claimed notification isn''t due again');

select public.notification_email_failed('eeeeeeee-0000-0000-0000-000000000001');
select results_eq(
  $$ select emailed_at, email_failed, email_attempts from public.notifications where id = 'eeeeeeee-0000-0000-0000-000000000001' $$,
  $$ values (null::timestamptz, true, 1::smallint) $$,
  'a failed send gives it back, marked failed');
select ok(
  'eeeeeeee-0000-0000-0000-000000000001'::uuid in (select public.notifications_due_for_email(100)),
  'and the retry picks it up');

select public.claim_notification_email('eeeeeeee-0000-0000-0000-000000000001');
select public.notification_email_failed('eeeeeeee-0000-0000-0000-000000000001');
select public.claim_notification_email('eeeeeeee-0000-0000-0000-000000000001');
select public.notification_email_failed('eeeeeeee-0000-0000-0000-000000000001');
select is_empty($$ select * from public.claim_notification_email('eeeeeeee-0000-0000-0000-000000000001') $$,
  'after three tries it stays in the app only');
select ok(
  'eeeeeeee-0000-0000-0000-000000000001'::uuid not in (select public.notifications_due_for_email(100)),
  'and isn''t due any more');

select ok(
  not exists (
    select 1 from public.notifications_due_for_email(100) as due
    join public.notifications on notifications.id = due
    where notifications.type = 'admin.property_submitted'),
  'a notification written moments ago isn''t retried: its own request is on the way');

update public.notifications set created_at = now() - interval '2 days', email_failed = true, email_attempts = 0
  where type = 'admin.property_resubmitted';
select ok(
  not exists (
    select 1 from public.notifications_due_for_email(100) as due
    join public.notifications on notifications.id = due
    where notifications.type = 'admin.property_resubmitted'),
  'nor one more than a day old: a late email about something stale only confuses');
select is_empty(
  $$ select * from public.claim_notification_email(
       (select id from public.notifications where type = 'admin.property_resubmitted' limit 1)) $$,
  'and it can''t be claimed');

-- only the service role calls these

select ok(not has_function_privilege('authenticated', 'public.claim_notification_email(uuid)', 'execute')
      and not has_function_privilege('anon', 'public.claim_notification_email(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'public.notification_email_failed(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'public.notifications_due_for_email(int)', 'execute')
      and not has_function_privilege('authenticated', 'public.notify_admins(text, text, uuid, text, text, text)', 'execute'),
  'signed-in users and visitors can''t claim, list, give back or write notifications');
select ok(has_function_privilege('service_role', 'public.claim_notification_email(uuid)', 'execute')
      and has_function_privilege('service_role', 'public.notification_email_failed(uuid)', 'execute')
      and has_function_privilege('service_role', 'public.notifications_due_for_email(int)', 'execute'),
  'the app''s service role can');

select * from finish();
rollback;
