-- Each host's memory as it last reported it, so that a restarted coordinator
-- knows how big a host is before it reports again (sched.mjs cannotEver).

create table if not exists host_mem (
  name   text primary key,
  total  bigint not null,
  at     timestamptz not null
);
