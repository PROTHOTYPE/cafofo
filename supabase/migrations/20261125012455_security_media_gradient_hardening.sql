-- Security Hardening: Profile Media Storage Paths, Safe Banner Gradients & Hex Role Colors
-- Uses NOT VALID so existing rows never block migration pushes while enforcing strict rules
-- on every subsequent INSERT/UPDATE.

-- 1. Enforce Supabase Storage public object path on profile media URLs
--    (prevents arbitrary external tracking pixels / IP leaks on avatar, banner, or entry sound)
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'profiles_storage_media_paths_check'
          and conrelid = 'public.profiles'::regclass
    ) then
        alter table public.profiles
            add constraint profiles_storage_media_paths_check
            check (
                (
                    avatar_url is null
                    or (
                        avatar_url ~* '^https://[^/\s]+/storage/v1/object/public/avatars/[^/\s]+/[^\s]+$'
                        and position('..' in avatar_url) = 0
                    )
                )
                and (
                    banner_url is null
                    or (
                        banner_url ~* '^https://[^/\s]+/storage/v1/object/public/banners/[^/\s]+/[^\s]+$'
                        and position('..' in banner_url) = 0
                    )
                )
                and (
                    entry_sound_url is null
                    or (
                        entry_sound_url ~* '^https://[^/\s]+/storage/v1/object/public/entrance-sounds/[^/\s]+/[^\s]+$'
                        and position('..' in entry_sound_url) = 0
                    )
                )
            ) not valid;
    end if;
end $$;

-- 2. Disallow CSS injection / external url() beacons in `profiles.banner_gradient`
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'profiles_banner_gradient_safe_check'
          and conrelid = 'public.profiles'::regclass
    ) then
        alter table public.profiles
            add constraint profiles_banner_gradient_safe_check
            check (
                banner_gradient is null
                or (
                    char_length(banner_gradient) <= 300
                    and banner_gradient ~* '^(linear|radial|conic)-gradient\('
                    and banner_gradient ~ '^[a-zA-Z0-9#%,.\s()+-]+$'
                    and banner_gradient !~* 'url\s*\(|expression\s*\(|@import|;|[{}<>\\"''`]'
                )
            ) not valid;
    end if;
end $$;

-- 3. Enforce Supabase Storage public object path on `servers.icon_url`
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'servers_icon_storage_path_check'
          and conrelid = 'public.servers'::regclass
    ) then
        alter table public.servers
            add constraint servers_icon_storage_path_check
            check (
                icon_url is null
                or (
                    icon_url ~* '^https://[^/\s]+/storage/v1/object/public/server-icons/[^/\s]+/[^\s]+$'
                    and position('..' in icon_url) = 0
                )
            ) not valid;
    end if;
end $$;

-- 4. Enforce hex color format on `server_roles.color`
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'server_roles_color_hex_check'
          and conrelid = 'public.server_roles'::regclass
    ) then
        alter table public.server_roles
            add constraint server_roles_color_hex_check
            check (color ~* '^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$') not valid;
    end if;
end $$;
