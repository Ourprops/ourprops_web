-- which version of the terms and the privacy policy each person agreed to, and when. the sign-up form says that
-- creating an account means agreeing to both; this is the record of it. the sign-up route writes it with the service
-- role, and nobody can read or change it from the browser.
create table public.legal_agreements (
  id          uuid        primary key default gen_random_uuid(),
  profile_id  uuid        not null references public.profiles(id) on delete cascade,
  document    text        not null,
  -- the "last updated" date the page showed, and Sanity's id for that exact text, which changes with every edit even
  -- if someone forgets to change the date. both null when the page wasn't published or Sanity couldn't be reached.
  version     date,
  revision    text,
  agreed_at   timestamptz not null default now(),
  constraint legal_agreements_document_check check (document in ('terms', 'privacy'))
);

create index idx_legal_agreements_profile_id on public.legal_agreements (profile_id);

alter table public.legal_agreements enable row level security;

-- a record of what happened: added to, never edited. rows go only when their account is deleted.
revoke all on table public.legal_agreements from anon, authenticated, service_role;
grant select, insert on table public.legal_agreements to service_role;
