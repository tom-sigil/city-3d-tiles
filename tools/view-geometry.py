import geopandas as gpd

geopackage_path = "/Users/tom.edge/Downloads/NWR_GTCL20260608/NWR_GTCL20260608.gpkg"
layer_name = "NWR_GTCL"
colour_column = "ELR"

# List all layers inside the GeoPackage
layers = gpd.list_layers(geopackage_path)
print(layers)

# 1. Load the specific layer into a GeoDataFrame
gdf = gpd.read_file(geopackage_path, layer=layer_name)

# 2. View the alphanumeric attribute table (columns and rows)
print(gdf.head())

if colour_column not in gdf.columns:
    raise KeyError(f"{colour_column!r} is not in the {layer_name!r} layer. Available columns: {list(gdf.columns)}")

m = gdf.explore(column=colour_column, cmap="tab10")
m.save("nwr_gtcl_map.html")
