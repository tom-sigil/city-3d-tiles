alter table track_drape_points
  add column if not exists edited_height_m double precision,
  add column if not exists edit_status text not null default 'auto',
  add column if not exists note text,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists track_drape_points_run_lon_lat_idx
  on track_drape_points (run_id, lon, lat);
