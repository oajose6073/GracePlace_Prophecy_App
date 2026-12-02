-- =============================================================================
-- Phase 5 - upload a meeting recording, transcribe it on GitHub Actions
--
--   * meeting.recording_status   uploaded -> transcribing -> ready, or failed
--   * meeting.recording_error    the plain-language reason a run failed
--   * meeting.recording_uploaded_at / recording_status_at
--   * meeting-recordings bucket  private, editors and admins only
--   * meeting_recording_guard    signed-in users may only move a meeting to
--                                "uploaded"; every other step belongs to the
--                                service role (the GitHub workflow and cron)
--
-- Same conventions as the earlier migrations: auto-expose is off, privileges
-- are granted explicitly, and `anon` is granted nothing. The meeting table's
-- existing grants and RLS policies cover the new columns.
--
-- meeting.status is left alone. It is the console's lifecycle (scheduled,
-- recorded, complete = ended) and the marker trigger reads it; processing the
-- recording is a separate lifecycle, so it gets a separate column.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The processing states
-- -----------------------------------------------------------------------------
do $$ begin
  create type public.recording_status as enum ('uploaded', 'transcribing', 'ready', 'failed');
exception when duplicate_object then null; end $$;

alter table public.meeting
  add column if not exists recording_status      public.recording_status,
  add column if not exists recording_error       text,
  add column if not exists recording_uploaded_at timestamptz,
  add column if not exists recording_status_at   timestamptz;

comment on column public.meeting.recording_path is
  'Object in the meeting-recordings bucket while it waits to be transcribed. '
  'Deleted, and set back to null, once the words are prepared - or 7 days '
  'after upload if processing never succeeds.';
comment on column public.meeting.recording_status is
  'Null until a recording is uploaded. uploaded -> transcribing -> ready, or '
  'failed. Only "uploaded" can be set by a signed-in user; the rest are set '
  'by the GitHub workflow and the daily cron, which use the service role.';
comment on column public.meeting.recording_error is
  'Why the last run failed, in plain words for the admin. Never a transcript, '
  'a name or an email address.';
comment on column public.meeting.recording_uploaded_at is
  'When the current recording was uploaded. The 7-day deletion counts from here.';
comment on column public.meeting.recording_status_at is
  'When recording_status last changed. Used to spot a run that stalled.';

-- The daily cron looks for recordings to delete and runs that stalled.
create index if not exists meeting_recording_pending_idx
  on public.meeting (recording_status_at)
  where recording_path is not null or recording_status in ('uploaded', 'transcribing');

-- -----------------------------------------------------------------------------
-- 2. Who may change what
--
--    RLS lets editors and admins update any meeting column. For these it is
--    not enough: an admin marking a meeting "ready" by hand would hide a
--    recording that was never transcribed, and setting "uploaded" twice would
--    run it twice. So a signed-in user may only:
--
--      * move recording_status to 'uploaded', from null or 'failed', with a
--        recording_path in that meeting's own folder, on an ended meeting;
--      * clear recording_error while doing so.
--
--    Everything else - transcribing, ready, failed, deleting the path - is the
--    service role's. It has no auth.uid(), the same test person_role_guard
--    uses.
--
--    It also stops a meeting being reopened in the console while its
--    recording is being processed or has produced words: markers tapped after
--    that point would never be transcribed.
-- -----------------------------------------------------------------------------
create or replace function app.enforce_recording_status()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if auth.uid() is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.recording_status is not null
       or new.recording_path is not null
       or new.recording_error is not null then
      raise exception 'A new meeting cannot start with a recording. Upload it after the meeting has ended.'
        using errcode = '42501';
    end if;
    return new;
  end if;

  -- UPDATE
  if new.recording_status is distinct from old.recording_status then
    if new.recording_status is distinct from 'uploaded'::public.recording_status then
      raise exception 'Only the transcription service can set a recording to %.', new.recording_status
        using errcode = '42501';
    end if;
    if old.recording_status is not null and old.recording_status <> 'failed' then
      raise exception 'This recording is already %. It can only be uploaded again after a failed run.', old.recording_status
        using errcode = '42501';
    end if;
    if new.status <> 'complete' then
      raise exception 'End the meeting in the console before uploading its recording.'
        using errcode = '42501';
    end if;
    if new.recording_path is null
       or split_part(new.recording_path, '/', 1) <> new.id::text then
      raise exception 'The recording must be stored in this meeting''s own folder.'
        using errcode = '42501';
    end if;
  else
    if new.recording_path is distinct from old.recording_path then
      raise exception 'The recording can only be replaced by uploading it again.'
        using errcode = '42501';
    end if;
  end if;

  if new.recording_error is distinct from old.recording_error
     and new.recording_error is not null then
    raise exception 'Only the transcription service can record why a run failed.'
      using errcode = '42501';
  end if;

  if new.recording_uploaded_at is distinct from old.recording_uploaded_at
     and new.recording_status is not distinct from old.recording_status then
    raise exception 'The upload time is set by uploading.'
      using errcode = '42501';
  end if;

  if old.status = 'complete'
     and new.status <> 'complete'
     and old.recording_status in ('uploaded', 'transcribing', 'ready') then
    raise exception 'This meeting''s recording has already been sent for transcription, so it cannot be reopened.'
      using errcode = '42501';
  end if;

  return new;
end;
$fn$;

drop trigger if exists meeting_recording_guard on public.meeting;
create trigger meeting_recording_guard
  before insert or update on public.meeting
  for each row execute function app.enforce_recording_status();

-- -----------------------------------------------------------------------------
-- 3. The recordings bucket
--
--    Separate from word-audio on purpose: word-audio is readable by every
--    member once a word is approved, and a full meeting recording must never
--    be. 50 MB per file, the Supabase Free plan's ceiling for a single upload.
--    The accepted types match word-audio's, and lib/audio-formats.ts.
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'meeting-recordings', 'meeting-recordings', false, 52428800,
  array[
    'audio/mpeg',   -- .mp3
    'audio/mp4',    -- .m4a, Zoom's audio-only file
    'audio/x-m4a',  -- .m4a, Apple's spelling
    'audio/wav',
    'audio/x-wav',
    'audio/webm',
    'audio/ogg',
    'video/mp4'     -- audio-only .mp4: phone voice notes
  ]
)
on conflict (id) do update
  set public             = excluded.public,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Upload: editors and admins, and only into the folder of a meeting that
-- exists. Members get no policy at all on this bucket, so they can neither
-- list, read nor sign a URL for anything in it.
drop policy if exists meeting_recordings_insert on storage.objects;
create policy meeting_recordings_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'meeting-recordings'
    and app.can_write()
    and exists (
      select 1 from public.meeting m
       where m.id::text = (storage.foldername(name))[1]
    )
  );

-- Read: editors and admins, so the upload step can confirm the file arrived.
drop policy if exists meeting_recordings_select on storage.objects;
create policy meeting_recordings_select on storage.objects
  for select to authenticated
  using (bucket_id = 'meeting-recordings' and app.can_write());

-- No update or delete policy for `authenticated`. A recording is never
-- overwritten (each upload gets a new name), and deleting it is the job of
-- the workflow on success and the daily cron after 7 days, both of which run
-- as the service role.
