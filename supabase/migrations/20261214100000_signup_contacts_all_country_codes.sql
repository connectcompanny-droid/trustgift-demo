-- The sign-up trigger still accepted only +1, +33, +34, +55 and +509, although
-- 20261126193000 had opened the table constraints to every calling code. A sign-up
-- with another code and a number (for example Guadeloupe, +590) was rejected.
create or replace function public.handle_signup_profile_contacts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  profile_phone text := nullif(trim(new.raw_user_meta_data ->> 'phone'), '');
  profile_whatsapp text := nullif(trim(new.raw_user_meta_data ->> 'whatsapp'), '');
  phone_code text := nullif(trim(new.raw_user_meta_data ->> 'phone_country_code'), '');
  whatsapp_code text := nullif(trim(new.raw_user_meta_data ->> 'whatsapp_country_code'), '');
begin
  if profile_phone is null and profile_whatsapp is null then
    return new;
  end if;
  if (profile_phone is not null and (phone_code is null or phone_code !~ '^\+[1-9][0-9]{0,2}$'))
     or (profile_whatsapp is not null and (whatsapp_code is null or whatsapp_code !~ '^\+[1-9][0-9]{0,2}$')) then
    raise exception 'Choose a valid country calling code for each contact number';
  end if;

  insert into public.profile_contacts (
    user_id, phone_country_code, phone_number, whatsapp_country_code, whatsapp_number
  )
  values (
    new.id,
    case when profile_phone is null then null else phone_code end,
    profile_phone,
    case when profile_whatsapp is null then null else whatsapp_code end,
    profile_whatsapp
  );
  return new;
end;
$$;

revoke all on function public.handle_signup_profile_contacts() from public, anon, authenticated;
