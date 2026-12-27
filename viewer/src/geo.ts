import { el, svg } from "./dom.js";
import { panZoom } from "./media.js";

type Point = [number, number];
type Feature = {
  type: string;
  features?: Feature[];
  geometries?: Feature[];
  geometry?: Feature;
  properties?: Record<string, unknown>;
  coordinates?: unknown;
};
interface Shape {
  line: Point[];
  name: string;
  area: boolean;
}
export function shapes(data: unknown) {
  const result: Shape[] = [];
  let count = 0;
  function add(coords: unknown, area: boolean, name: string) {
    if (!Array.isArray(coords) || !coords.length) return;
    if ((count += coords.length) > 100_000)
      throw new Error("Map preview limited to 100,000 coordinates");
    for (const p of coords)
      if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))
        throw new Error("Invalid position");
    result.push({ line: coords as Point[], area, name });
  }
  function visit(node: Feature | undefined, name = "", depth = 0) {
    if (!node || depth > 64) return;
    const coords = node.coordinates;
    switch (node.type) {
      case "FeatureCollection":
      case "GeometryCollection":
        for (const part of node.features ?? node.geometries ?? []) visit(part, name, depth + 1);
        break;
      case "Feature":
        visit(node.geometry, String(node.properties?.name ?? node.properties?.id ?? ""), depth + 1);
        break;
      case "Point":
        add([coords], false, name);
        break;
      case "MultiPoint":
        if (Array.isArray(coords)) for (const p of coords) add([p], false, name);
        break;
      case "LineString":
        add(coords, false, name);
        break;
      case "Polygon":
      case "MultiLineString":
        if (Array.isArray(coords))
          for (const part of coords) add(part, node.type === "Polygon", name);
        break;
      case "MultiPolygon":
        if (Array.isArray(coords))
          for (const poly of coords) visit({ type: "Polygon", coordinates: poly }, name, depth + 1);
    }
  }
  visit(data as Feature);
  return result;
}
export function mapPreview(value: unknown) {
  const features = shapes(value);
  if (!features.length) return;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const { line } of features)
    for (const [x, y] of line) {
      minX = Math.min(x, minX);
      minY = Math.min(y, minY);
      maxX = Math.max(x, maxX);
      maxY = Math.max(y, maxY);
    }
  const middle = (maxY + minY) / 2;
  const cos = Math.abs(middle) <= 90 ? Math.max(0.05, Math.cos((middle * Math.PI) / 180)) : 1;
  const scale = Math.min(540 / ((maxX - minX || 1e-9) * cos), 230 / (maxY - minY || 1e-9));
  const project = ([x, y]: Point): Point => [
    360 + (x - (minX + maxX) / 2) * scale * cos,
    160 + (middle - y) * scale,
  ];
  const plot = svg("svg", { viewBox: "0 0 720 320", role: "img", "aria-label": "GeoJSON preview" });
  const points = svg("g");
  const labels = svg("g");
  for (const { line, name, area } of features) {
    const [x, y] = project(line[0]);
    const element =
      line.length === 1
        ? svg("circle", {
            cx: x,
            cy: y,
            r: 5,
            fill: "var(--accent)",
            stroke: "var(--surface)",
            "stroke-width": 2,
          })
        : svg("path", {
            d: "M" + line.map((p) => project(p).join(",")).join("L") + (area ? "Z" : ""),
            stroke: "var(--accent)",
            "stroke-width": 1.8,
            "fill-opacity": 0.2,
            fill: area ? "var(--accent)" : "none",
          });
    if (name) {
      const title = svg("title");
      title.textContent = name;
      element.append(title);
      if (features.length <= 20) {
        const text = svg("text", {
          x: x + (x > 550 ? -10 : 10),
          y: y - 10,
          "text-anchor": x > 550 ? "end" : "start",
          fill: "var(--ink)",
          "font-size": 13,
        });
        text.textContent = name;
        labels.append(text);
      }
    }
    points.append(element);
  }
  plot.append(points, labels);
  const viewport = el("div", "pan", plot);
  const { navigation } = panZoom(viewport, plot);
  return el(
    "div",
    "geo-map",
    viewport,
    navigation,
    el(
      "span",
      "coords",
      minX.toFixed(4) + ", " + minY.toFixed(4) + " → " + maxX.toFixed(4) + ", " + maxY.toFixed(4),
    ),
  );
}
