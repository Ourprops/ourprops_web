-- notifications are emailed as well as shown in the app (docs/notification-emails.md). the email is sent by the app,
-- through Resend: the database only says which notification to send, so the API key never lives here.
--
--   1. a notification is written (by the review functions and triggers, as before)
--   2. notifications_request_email asks the app to send it: /api/notifications/email, via pg_net, after commit
--   3. the app claims it with claim_notification_email, so it is sent once, and emails the recipient
--   4. every 10 minutes, pg_cron asks the app to send anything that failed or was never asked for
--
-- admins are now told too, by email only for now (they have no in-app list): a property submitted, a property sent
-- back after changes, a boundary overlap to check at either point, and an identity document added for a property
-- they are checking. their notifications have their own admin.* types, so an admin who also owns a property doesn't
-- see them on the owner dashboard.

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;

-- how many times the app has tried to email it. three tries, then it stays in the app only.
alter table public.notifications add column email_attempts smallint not null default 0;

-- notifications from before emails existed are not sent: an email about something weeks old is confusing.
update public.notifications set email_attempts = 3 where emailed_at is null;

alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in (
    'property.submitted',
    'property.under_review',
    'property.changes_requested',
    'property.approved',
    'property.rejected',
    'property.suspended',
    'checkpoint.verified',
    'checkpoint.flagged',
    'document.accepted',
    'document.rejected',
    'overlap.detected',
    'dataroom.access_requested',
    'dataroom.access_granted',
    'dataroom.access_denied',
    'identity.verified',
    'identity.rejected',
    'identity.released',
    'admin.property_submitted',
    'admin.property_resubmitted',
    'admin.overlap_detected',
    'admin.identity_submitted'
  ));

-- telling admins

-- one notification for each admin. the same rule as owners' notifications: say what changed and link to it, never an
-- ID number, a document's contents or another person's details.
create or replace function public.notify_admins(kind text, about_type text, about_id uuid, heading text, message text, link text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.notifications (recipient_id, type, entity_type, entity_id, title, body, action_url)
  select profiles.id, kind, about_type, about_id, heading, message, link
  from public.profiles
  where profiles.role = 'admin'
$$;

revoke all on function public.notify_admins(text, text, uuid, text, text, text) from public, anon, authenticated;

-- a property reaching the review queue: submitted for the first time, or sent back after changes. either way, an
-- overlap with another submitted property that nobody has looked at yet is worth its own email. overlaps aren't
-- told as they are found: boundaries are saved over and over while a draft is drawn, and admins can't see drafts.
create or replace function public.properties_notify_admins()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  label text := coalesce(new.name, 'A property') || ' (' || new.prop_id || ')';
  link text := '/admin/properties/' || new.id;
  overlap_count int;
begin
  if old.status = 'draft' and new.status = 'submitted' then
    perform public.notify_admins(
      'admin.property_submitted', 'property', new.id,
      'New property to review',
      label || ' was submitted and is waiting in the review queue.',
      link);
  elsif old.status = 'action_required' and new.status = 'under_review' then
    perform public.notify_admins(
      'admin.property_resubmitted', 'property', new.id,
      'A property is back with changes',
      label || ' was sent back with the changes you asked for. It''s ready to check again.',
      link);
  else
    return null;
  end if;

  select count(*) into overlap_count
  from public.property_overlap_flags as flags
  join public.properties as other
    on other.id = case when flags.property_id = new.id then flags.conflicting_property_id else flags.property_id end
  where (flags.property_id = new.id or flags.conflicting_property_id = new.id)
    and flags.status = 'detected'
    and other.status <> 'draft';

  if overlap_count > 0 then
    perform public.notify_admins(
      'admin.overlap_detected', 'property', new.id,
      'Boundary overlap to check',
      label || '''s boundary overlaps '
        || case when overlap_count = 1 then 'another property' else overlap_count || ' other properties' end
        || '. Check it before approving.',
      link);
  end if;

  return null;
end;
$$;

revoke all on function public.properties_notify_admins() from public, anon, authenticated;

create trigger properties_notify_admins
  after update of status on public.properties
  for each row
  when (old.status is distinct from new.status)
  execute function public.properties_notify_admins();

-- an identity document added or replaced while one of the owner's properties is with us. identity is checked on the
-- property's review page, so that is where it links. not while the property waits on the owner (action_required):
-- they send it back next, which tells admins anyway. not with no property in review: there's nothing to check yet,
-- and the document is seen when a property is submitted.
create or replace function public.identity_documents_notify_admins()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  property public.properties;
begin
  if new.verification_status <> 'unreviewed' or new.file_path is null then
    return null;
  end if;
  if tg_op = 'UPDATE' and old.file_path is not distinct from new.file_path then
    return null;
  end if;

  select * into property
  from public.properties
  where properties.submitted_by = new.profile_id
    and properties.status in ('submitted', 'under_review')
  order by properties.status = 'under_review' desc, properties.created_at desc
  limit 1;

  if not found then
    return null;
  end if;

  perform public.notify_admins(
    'admin.identity_submitted', 'property', property.id,
    'Identity document to check',
    'The owner of ' || coalesce(property.name, 'a property') || ' (' || property.prop_id
      || ') added an identity document. It''s waiting for you to check.',
    '/admin/properties/' || property.id);

  return null;
end;
$$;

revoke all on function public.identity_documents_notify_admins() from public, anon, authenticated;

create trigger identity_documents_notify_admins
  after insert or update of file_path on public.identity_documents
  for each row
  execute function public.identity_documents_notify_admins();

-- asking the app to send

-- the app's address and the shared secret are in Supabase Vault, not here (docs/notification-emails.md). with either
-- missing, nothing is asked: that is a local or test database, or emails aren't set up yet.
create or replace function public.notification_email_endpoint(path text, out url text, out secret text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  select rtrim(decrypted_secret, '/') || path into url
  from vault.decrypted_secrets where name = 'notifications_site_url';
  select decrypted_secret into secret
  from vault.decrypted_secrets where name = 'notifications_webhook_secret';
end;
$$;

revoke all on function public.notification_email_endpoint(text) from public, anon, authenticated;

-- pg_net sends the request after the transaction commits, so the app finds the row. an email must never undo what
-- caused it, so any error here is a warning: the retry below picks the notification up.
create or replace function public.notifications_request_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  endpoint record;
begin
  select * into endpoint from public.notification_email_endpoint('/api/notifications/email');
  if endpoint.url is null or endpoint.secret is null then
    return null;
  end if;

  perform net.http_post(
    url := endpoint.url,
    body := jsonb_build_object('notification_id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || endpoint.secret),
    timeout_milliseconds := 5000
  );
  return null;
exception
  when others then
    raise warning 'notifications_request_email: % (notification %)', sqlerrm, new.id;
    return null;
end;
$$;

revoke all on function public.notifications_request_email() from public, anon, authenticated;

create trigger notifications_request_email
  after insert on public.notifications
  for each row
  execute function public.notifications_request_email();

-- what the app calls. the service role only: these read email addresses and skip row level security.

-- what is due again: failed, or never asked for (the request above didn't arrive within 5 minutes). only for a day,
-- so an outage doesn't end in a flood of stale emails.
create or replace function public.notifications_due_for_email(max_count int default 20)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select notifications.id
  from public.notifications
  where notifications.emailed_at is null
    and notifications.email_attempts < 3
    and notifications.created_at > now() - interval '24 hours'
    and (notifications.email_failed or notifications.created_at < now() - interval '5 minutes')
  order by notifications.created_at
  limit least(greatest(max_count, 1), 100)
$$;

-- takes a notification for sending, so it goes out once however many times it is asked for: the update waits for
-- any other claim on the row, then finds emailed_at set. returns nothing if it isn't due or has no email address.
create or replace function public.claim_notification_email(notification_id uuid)
returns table (id uuid, email text, type text, title text, body text, action_url text)
language sql
security definer
set search_path = ''
as $$
  update public.notifications
  set emailed_at = now(),
      email_failed = false,
      email_attempts = notifications.email_attempts + 1
  from auth.users
  where notifications.id = claim_notification_email.notification_id
    and users.id = notifications.recipient_id
    and users.email is not null
    and notifications.emailed_at is null
    and notifications.email_attempts < 3
    and notifications.created_at > now() - interval '24 hours'
  returning notifications.id, users.email::text, notifications.type, notifications.title, notifications.body,
            notifications.action_url
$$;

-- gives a claimed notification back, to be tried again later
create or replace function public.notification_email_failed(notification_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.notifications
  set emailed_at = null,
      email_failed = true
  where notifications.id = notification_email_failed.notification_id
$$;

revoke all on function public.notifications_due_for_email(int) from public, anon, authenticated;
revoke all on function public.claim_notification_email(uuid) from public, anon, authenticated;
revoke all on function public.notification_email_failed(uuid) from public, anon, authenticated;
grant execute on function public.notifications_due_for_email(int) to service_role;
grant execute on function public.claim_notification_email(uuid) to service_role;
grant execute on function public.notification_email_failed(uuid) to service_role;

-- the retry, every 10 minutes. the app is only called when something is due, so a quiet day costs nothing.
create or replace function public.request_notification_email_retry()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  endpoint record;
begin
  if not exists (select 1 from public.notifications_due_for_email(1)) then
    return;
  end if;

  select * into endpoint from public.notification_email_endpoint('/api/notifications/retry');
  if endpoint.url is null or endpoint.secret is null then
    return;
  end if;

  perform net.http_post(
    url := endpoint.url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || endpoint.secret),
    timeout_milliseconds := 5000
  );
end;
$$;

revoke all on function public.request_notification_email_retry() from public, anon, authenticated;

select cron.schedule('notification-emails-retry', '*/10 * * * *', 'select public.request_notification_email_retry()');
