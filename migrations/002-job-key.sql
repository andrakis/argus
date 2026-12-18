-- What a job is, for its history: its command less what only says how it is run
-- (server/jobkey.mjs). Older rows are filled in by the store when it starts.

alter table jobs add column if not exists job_key text;
create index if not exists jobs_key on jobs (project, job_key, ended_at desc);
