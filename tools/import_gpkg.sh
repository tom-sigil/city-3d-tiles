ogr2ogr -f PostgreSQL \
  "PG:host=localhost port=5432 dbname=city_tiles user=city_tiles password=city_tiles" \
  "/Users/tom.edge/Downloads/NWR_GTCL20260608/NWR_GTCL20260608.gpkg" \
  NWR_GTCL \
  -nln nwr_gtcl \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite

ogr2ogr -f PostgreSQL \
  "PG:host=localhost port=5432 dbname=city_tiles user=city_tiles password=city_tiles" \
  "/Users/tom.edge/Downloads/NWR_GTCL20260608/NWR_GTCL20260608.gpkg" \
  NWR_GTCLNodes \
  -nln nwr_gtclnodes \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite

ogr2ogr -f PostgreSQL \
  "PG:host=localhost port=5432 dbname=city_tiles user=city_tiles password=city_tiles" \
  "/Users/tom.edge/Downloads/NWR_GTCL20260608/NWR_GTCL20260608.gpkg" \
  NWR_GTCLNewLinks \
  -nln nwr_gtclnewlinks \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite

ogr2ogr -f PostgreSQL \
  "PG:host=localhost port=5432 dbname=city_tiles user=city_tiles password=city_tiles" \
  "/Users/tom.edge/Downloads/NWR_GTCL20260608/NWR_GTCL20260608.gpkg" \
  NWR_GTCLNewNodes \
  -nln nwr_gtclnewnodes \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite