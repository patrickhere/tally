-- v2 schema for new d1 databases. safe to re-run. existing v1 dbs use migrate-v2.sql.
create table if not exists gets (at text not null, kind text not null, country text, agent text, path text, project text not null default '', test integer not null default 0);
create index if not exists gets_at on gets (at);
