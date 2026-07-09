create extension if not exists postgis;

create table if not exists track_drape_runs (
  id bigserial primary key,
  name text not null,
  source text not null,
  center_lat double precision not null,
  center_lon double precision not null,
  radius_m double precision not null,
  densify_spacing_m double precision not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists track_drape_points (
  id bigserial primary key,
  run_id bigint not null references track_drape_runs(id) on delete cascade,
  lon double precision not null,
  lat double precision not null,
  draped_height_m double precision,
  hit boolean not null,
  geom geometry(PointZ, 4326),
  created_at timestamptz not null default now()
);

create index if not exists track_drape_points_run_id_idx on track_drape_points (run_id);
create index if not exists track_drape_points_geom_gix on track_drape_points using gist (geom);
