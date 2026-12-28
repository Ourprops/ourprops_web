-- every property is private until its owner chooses to share it (decided 2026-12-28). until now a property's public
-- record opened to anyone with the link as soon as it was approved, without the owner choosing that.
--
-- 'private': only the owner, and our team for its review, can see it. 'unlisted': anyone with the link sees the public
-- record once it is verified. public_property_record already returns nothing for a private property.
alter table public.properties alter column visibility set default 'private';

-- existing properties too: none of their owners was asked. links already sent stop working until the owner turns
-- sharing on. the trigger is off so this doesn't show every property as updated today.
alter table public.properties disable trigger properties_set_updated_at;
update public.properties set visibility = 'private' where visibility <> 'private';
alter table public.properties enable trigger properties_set_updated_at;

-- turns sharing on or off. the owner only, not even an admin: users hold no update grant on visibility, so this is
-- the only way to change it from the app. turning it off is always allowed, so nobody is stuck sharing.
create or replace function public.set_property_sharing(property_id uuid, shared boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := (select auth.uid());
  property public.properties;
  wanted text;
begin
  if shared is null then
    raise exception 'Choose whether to share the property.' using errcode = '23514';
  end if;

  -- a blocked account's session lasts up to an hour, and mustn't make anything public in that time
  if caller is null or exists (select 1 from auth.users where users.id = caller and users.banned_until > now()) then
    raise exception 'Sign in to share your property.' using errcode = '42501';
  end if;

  -- locked, so it can't be suspended between the check and the update. someone else's property is "not found", so
  -- this doesn't say which ids exist.
  select * into property
  from public.properties
  where properties.id = set_property_sharing.property_id and properties.submitted_by = caller
  for update;

  if not found or property.status = 'draft' then
    raise exception 'Property not found.' using errcode = 'P0002';
  end if;

  if shared and property.status <> 'active' then
    raise exception 'You can share a property once it is verified.' using errcode = '23514';
  end if;

  wanted := case when shared then 'unlisted' else 'private' end;
  if property.visibility = wanted then
    return;
  end if;

  update public.properties set visibility = wanted where properties.id = property.id;

  insert into public.audit_logs (actor_id, property_id, action, metadata)
  values (caller, property.id, case when shared then 'sharing_turned_on' else 'sharing_turned_off' end, null);
end;
$$;

revoke all on function public.set_property_sharing(uuid, boolean) from public, anon;
grant execute on function public.set_property_sharing(uuid, boolean) to authenticated;
