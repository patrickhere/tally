-- v1 -> v2 for existing d1 dbs. sqlite has no add column if not exists, so run this once by hand.
alter table gets add column project text not null default '';
alter table gets add column test integer not null default 0;
