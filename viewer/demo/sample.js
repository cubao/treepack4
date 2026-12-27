import { create } from "@cubao/treepack4";
import coast from "./coast.svg?raw";

// Four fictional stations. The binary example was encoded locally with
// @cubao/notshapely so that reading other examples never loads that peer.
const stations =
  "CgRuYW1lCgJpZAoFZGVwdGgYAyLiAQo3CgoIABoGm4UP+IIGag0KC0NlZGFyIFBvaW50agcKBU5DLTAxagkRmpmZmZmZGUByBgAAAQECAgo1CgoIABoG24QP1IIGagsKCVF1aWV0IEJheWoHCgVOQy0wMmoJEZqZmZmZmSlAcgYAAAEBAgIKNwoKCAAaBp2ED6aCBmoNCgtTb3V0aCBKZXR0eWoHCgVOQy0wM2oJEWZmZmZmZhRAcgYAAAEBAgIKNwoKCAAaBs+DD4aCBmoNCgtBbGRlciBDcmVla2oHCgVOQy0wNGoJEWZmZmZmZgpAcgYAAAEBAgI=";
const report = `# North Coast Survey

Field notes, depth readings and geospatial data from a four-station survey along the northern shoreline.

![Survey route past Cedar Point, Quiet Bay, South Jetty and Alder Creek](maps/coast.svg)

## Field observations

The deepest water was at **Quiet Bay**, where a narrow channel runs close to shore. At **Alder Creek**, a broad gravel shelf brought the soundings back below four metres.

Open the [station map](data/stations.geobuf) to inspect coordinates and feature properties, or explore the [raw readings](data/readings.csv).

| Station | Site | Depth (m) | Surface (°C) |
| --- | --- | ---: | ---: |
| NC-01 | Cedar Point | 6.4 | 12.3 |
| NC-02 | Quiet Bay | 12.8 | 11.7 |
| NC-03 | South Jetty | 5.1 | 12.8 |
| NC-04 | Alder Creek | 3.3 | 13.1 |

## Method

At each station we took three readings at ten-second intervals. The [calculation script](scripts/summary.py#L5) reports their mean, $\\bar{x}=\\frac{1}{n}\\sum_{i=1}^{n} x_i$.

> This is an illustrative dataset. Locations, readings and survey notes are fictional.
`;
export async function sample() {
  const writer = await create({
    meta: {
      title: "North Coast Survey",
      dataset: "Illustrative",
      stations: 4,
      coordinates: "WGS84",
    },
  });
  writer.put("README.md", report);
  writer.put("maps/coast.svg", coast);
  writer.put(
    "maps/route.geojson",
    JSON.stringify(
      {
        type: "Feature",
        properties: { name: "North Coast" },
        geometry: {
          type: "LineString",
          coordinates: [
            [-123.214, 49.34],
            [-123.182, 49.322],
            [-123.151, 49.299],
            [-123.112, 49.283],
          ],
        },
      },
      null,
      2,
    ),
  );
  writer.put(
    "data/stations.geobuf",
    Uint8Array.from(atob(stations), (c) => c.charCodeAt(0)),
  );
  writer.put(
    "data/readings.csv",
    `station,site,depth_1,depth_2,depth_3,surface_c
NC-01,Cedar Point,6.5,6.4,6.3,12.3
NC-02,Quiet Bay,12.9,12.8,12.7,11.7
NC-03,South Jetty,5.0,5.2,5.1,12.8
NC-04,Alder Creek,3.2,3.3,3.4,13.1
`,
  );
  writer.put(
    "data/metadata.json",
    JSON.stringify(
      {
        crs: "EPSG:4326",
        units: { depth: "metres", temperature: "celsius" },
        stations: ["NC-01", "NC-02", "NC-03", "NC-04"],
      },
      null,
      2,
    ),
  );
  writer.put(
    "scripts/summary.py",
    `import csv
from statistics import mean


with open("data/readings.csv") as stream:
    for station in csv.DictReader(stream):
        readings = [float(station[f"depth_{i}"]) for i in range(1, 4)]
        print(station["site"], round(mean(readings), 1))
`,
  );
  writer.put(
    "field-notes.md",
    `# Field notes

## Morning

Cedar Point was sheltered from the prevailing wind. We followed the coast to Quiet Bay, then turned southeast toward the South Jetty.

## Afternoon

We made the final stop at Alder Creek at low tide.

[Back to the survey](README.md#field-observations)
`,
  );
  return writer.finish();
}
