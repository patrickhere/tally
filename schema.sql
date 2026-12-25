-- v3 schema for new d1 databases. safe to re-run. existing dbs use the migrate files they have not applied yet.
create table if not exists gets (at text not null, kind text not null, country text, agent text, path text, project text not null default '', test integer not null default 0);
create index if not exists gets_at on gets (at);
create index if not exists gets_project_test_at on gets (project, test, at);
create table if not exists counters (project text primary key, installs integer not null);
