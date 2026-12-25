-- v2 -> v3. safe to re-run. backfills the install counter from existing real curl, wget, and powershell rows.
create index if not exists gets_project_test_at on gets (project, test, at);
create table if not exists counters (project text primary key, installs integer not null);
insert into counters (project, installs)
select project, count(*) from gets
where test = 0 and kind in ('curl', 'wget', 'powershell')
group by project
on conflict(project) do nothing;
