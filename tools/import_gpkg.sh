#!/usr/bin/env bash
set -euo pipefail

GPKG_PATH="${GPKG_PATH:-/Users/tom.edge/Downloads/NWR_GTCL20260608/NWR_GTCL20260608.gpkg}"
PG_DSN="${PG_DSN:-PG:host=localhost port=5432 dbname=city_tiles user=city_tiles password=city_tiles}"

ogr2ogr -f PostgreSQL \
  "${PG_DSN}" \
  "${GPKG_PATH}" \
  NWR_GTCL \
  -nln nwr_gtcl \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite

ogr2ogr -f PostgreSQL \
  "${PG_DSN}" \
  "${GPKG_PATH}" \
  NWR_GTCLNodes \
  -nln nwr_gtclnodes \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite

ogr2ogr -f PostgreSQL \
  "${PG_DSN}" \
  "${GPKG_PATH}" \
  NWR_GTCLNewLinks \
  -nln nwr_gtclnewlinks \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite

ogr2ogr -f PostgreSQL \
  "${PG_DSN}" \
  "${GPKG_PATH}" \
  NWR_GTCLNewNodes \
  -nln nwr_gtclnewnodes \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite
