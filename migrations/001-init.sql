-- Argus's first schema. Times are timestamptz; a job's description is in `spec`.

create table jobs (
  id            text primary key,
  seq           bigint not null,
  kind          text not null default 'run',     -- run | hold
  project       text,
  label         text,
  dir           text,
  argv          jsonb,
  needs         jsonb not null default '[]',
  spec          jsonb not null default '{}',     -- cores, slot, remoteOk, onlyHost, limit, ...
  client        jsonb not null default '{}',     -- where the job was started from
  state         text not null,                   -- waiting | granted | running | done | cancelled | lost
  host          text,
  slot_index    int,
  moved_to      text,
  reason        text,
  rc            int,
  note          text,
  created_at    timestamptz not null,
  granted_at    timestamptz,
  started_at    timestamptz,
  ended_at      timestamptz
);
create index jobs_live on jobs (state) where state in ('waiting', 'granted', 'running');
create index jobs_ended on jobs (ended_at desc);
create index jobs_project on jobs (project, ended_at desc);

create table events (
  id      bigserial primary key,
  at      timestamptz not null default now(),
  job_id  text,
  host    text,
  kind    text not null,
  text    text not null
);
create index events_at on events (at desc);

create table hosts (
  name        text primary key,
  state       text not null default 'active',   -- active | drain | pause
  updated_at  timestamptz not null default now(),
  updated_by  text
);

create table samples (
  host       text not null,
  at         timestamptz not null,
  cpus       int,
  busy       real,          -- processors busy
  argus      real,          -- processors held by Argus jobs
  load1      real,
  mem_total  bigint,
  mem_avail  bigint,
  primary key (host, at)
);

create table tokens (
  id          bigserial primary key,
  name        text not null,
  hash        text not null unique,
  created_at  timestamptz not null default now(),
  last_used   timestamptz
);

create table sessions (
  hash        text primary key,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);

create table login_links (
  hash        text primary key,
  expires_at  timestamptz not null,
  used_at     timestamptz
);
