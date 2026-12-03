create table if not exists gets (at text not null, kind text not null, country text, agent text, path text);
create index if not exists gets_at on gets (at);
