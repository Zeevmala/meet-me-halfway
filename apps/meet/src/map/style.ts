/**
 * The dark map: quiet land, deep water, and roads that step up in brightness
 * with their class, so the shape of a city reads at a glance and the people
 * and the point stay the brightest things on it.
 *
 * Schema: OpenMapTiles. CRS: Web Mercator tiles (EPSG:3857), drawn as such.
 */
import type {
  ExpressionSpecification,
  LayerSpecification,
  StyleSpecification,
  SymbolLayerSpecification,
} from "maplibre-gl";
import { BASEMAP } from "./basemap";

const COLOUR = {
  land: "#0d1118",
  town: "#111620",
  green: "#0f1a1a",
  sand: "#12161e",
  water: "#0a2438",
  stream: "#0f3048",
  building: "#171d28",
  buildingEdge: "#1f2735",
  path: "#273042",
  minor: "#303c54",
  middle: "#3b4a66",
  major: "#4a5d7e",
  motorway: "#6a80a8",
  casing: "#090c12",
  rail: "#2a3344",
  border: "#5d6a82",
  label: "#a9b6cb",
  labelStrong: "#dfe6f2",
  labelQuiet: "#76849c",
  labelWater: "#5b8db3",
} as const;

// Compatibility: with no `glyphs` address the map draws its labels with the
// phone's own font, so nothing is downloaded for them. MapLibre reads the
// weight and slant out of the first name, which is no font at all. It may not
// start with a generic family such as system-ui: a browser refuses the whole
// list then, and draws the labels at 10 px.
const ownFont = (look: string): string[] => [
  `Halfway ${look}`,
  "-apple-system",
  "system-ui",
];
const REGULAR = ownFont("Regular");
const MEDIUM = ownFont("Medium");
const SEMIBOLD = ownFont("Semibold");

/**
 * English where the data has it, or a local name that is written in Latin
 * letters. Otherwise nothing: `name:latin` is then the Hebrew spelled out by a
 * machine, without its vowels, and nobody can read "hntybym hmhyrym".
 */
export const NAME: ExpressionSpecification = [
  "coalesce",
  ["get", "name:en"],
  ["case", ["==", ["get", "name:latin"], ["get", "name"]], ["get", "name"], ""],
];

/**
 * How well known a town is. Not its class: that is what a mapper called it,
 * and Netanya comes out below Sakhnin.
 */
const isWellKnown: ExpressionSpecification = [
  "<=",
  ["to-number", ["get", "rank"], 99],
  7,
];

/** Where people and the point are. They are drawn by the page, which the map's labels know nothing of. */
export const MARKS = "marks";
/** An image of a mark's size with nothing in it. */
export const BLANK = "blank";

const width = (
  base: number,
  ...stops: [number, number][]
): ExpressionSpecification =>
  [
    "interpolate",
    ["exponential", base],
    ["zoom"],
    ...stops.flat(),
  ] as unknown as ExpressionSpecification;

const classIs = (...classes: string[]): ExpressionSpecification => [
  "match",
  ["get", "class"],
  classes,
  true,
  false,
];

interface Road {
  readonly id: string;
  readonly classes: string[];
  readonly colour: string;
  readonly minzoom: number;
  readonly width: ExpressionSpecification;
  readonly casing: ExpressionSpecification;
}

// Drawn in this order: a brighter road lies over a quieter one.
const ROADS: readonly Road[] = [
  {
    id: "minor",
    classes: ["minor", "service"],
    colour: COLOUR.minor,
    minzoom: 12,
    width: width(1.6, [12, 0.5], [13.5, 1.1], [15, 2.6], [18, 13]),
    casing: width(1.6, [12, 0.5], [13.5, 1.8], [15, 3.8], [18, 15]),
  },
  {
    id: "middle",
    classes: ["tertiary", "secondary"],
    colour: COLOUR.middle,
    minzoom: 9.5,
    width: width(1.6, [9.5, 0.5], [13, 1.8], [15, 4], [18, 19]),
    casing: width(1.6, [9.5, 0.5], [13, 3], [15, 5.6], [18, 21.5]),
  },
  {
    id: "major",
    classes: ["primary", "trunk"],
    colour: COLOUR.major,
    minzoom: 6.5,
    width: width(1.6, [6.5, 0.5], [10, 1.2], [13, 2.6], [15, 5.2], [18, 23]),
    casing: width(1.6, [6.5, 0.5], [10, 2.2], [13, 4], [15, 7], [18, 26]),
  },
  {
    id: "motorway",
    classes: ["motorway"],
    colour: COLOUR.motorway,
    minzoom: 5,
    width: width(1.6, [5, 0.5], [9, 1.4], [13, 3], [15, 6], [18, 25]),
    casing: width(1.6, [5, 0.5], [9, 2.6], [13, 4.6], [15, 8], [18, 28]),
  },
];

function roadLayers(): LayerSpecification[] {
  const common = {
    type: "line",
    source: "basemap",
    "source-layer": "transportation",
  } as const;
  const layout = { "line-cap": "round", "line-join": "round" } as const;
  return [
    ...ROADS.map((road): LayerSpecification => ({
      ...common,
      id: `road-${road.id}-casing`,
      minzoom: road.minzoom,
      filter: classIs(...road.classes),
      layout,
      paint: { "line-color": COLOUR.casing, "line-width": road.casing },
    })),
    {
      ...common,
      id: "path",
      minzoom: 14,
      filter: classIs("path", "track"),
      layout,
      paint: {
        "line-color": COLOUR.path,
        "line-width": width(1.4, [14, 0.6], [18, 2.4]),
        "line-dasharray": [2, 1.6],
      },
    },
    {
      ...common,
      id: "rail",
      minzoom: 10,
      filter: classIs("rail"),
      paint: {
        "line-color": COLOUR.rail,
        "line-width": width(1.4, [10, 0.6], [16, 2]),
      },
    },
    ...ROADS.map((road): LayerSpecification => ({
      ...common,
      id: `road-${road.id}`,
      minzoom: road.minzoom,
      filter: classIs(...road.classes),
      layout,
      paint: { "line-color": road.colour, "line-width": road.width },
    })),
  ];
}

const HALO = {
  "text-halo-color": COLOUR.land,
  "text-halo-width": 1.4,
  "text-halo-blur": 0.4,
} as const;

/** Above, right, left, and below last: the panel may be there. */
const aside = (
  clear: number,
): NonNullable<SymbolLayerSpecification["layout"]> => ({
  "text-variable-anchor-offset": [
    "bottom",
    [0, -clear],
    "left",
    [clear, 0],
    "right",
    [-clear, 0],
    "top",
    [0, clear],
  ],
  "text-justify": "auto",
});

function place(
  id: string,
  which: ExpressionSpecification,
  options: {
    minzoom: number;
    maxzoom: number;
    size: ExpressionSpecification;
    colour: string;
    font: string[];
    /** Where the name may go when a mark covers it: this far from its place, in its own size. */
    aside?: number;
    spacing?: number;
    upper?: boolean;
  },
): LayerSpecification {
  return {
    id: `place-${id}`,
    type: "symbol",
    source: "basemap",
    "source-layer": "place",
    minzoom: options.minzoom,
    maxzoom: options.maxzoom,
    filter: which,
    layout: {
      "text-field": NAME,
      "text-font": options.font,
      ...(options.aside === undefined ? {} : aside(options.aside)),
      "text-size": options.size,
      "text-max-width": 8,
      "text-letter-spacing": options.spacing ?? 0,
      "text-transform": options.upper === true ? "uppercase" : "none",
      "symbol-sort-key": ["to-number", ["get", "rank"], 99],
      "text-padding": 6,
    },
    paint: { "text-color": options.colour, ...HALO },
  };
}

const NOWHERE: ExpressionSpecification = ["literal", false];

/** The towns whose names matter enough to be moved and not hidden. */
const TOWNS = [
  {
    id: "town",
    which: ["all", classIs("city", "town"), ["!", isWellKnown]],
    options: {
      minzoom: 7.5,
      maxzoom: 15,
      size: width(1, [8, 11], [14, 17]),
      colour: COLOUR.label,
      font: MEDIUM,
    },
    clear: 2.3,
  },
  {
    id: "city",
    which: ["all", classIs("city", "town"), isWellKnown],
    options: {
      minzoom: 4,
      maxzoom: 14,
      size: width(1, [4, 11], [8, 14], [13, 22]),
      colour: COLOUR.labelStrong,
      font: SEMIBOLD,
    },
    clear: 1.9,
  },
] satisfies {
  id: string;
  which: ExpressionSpecification;
  options: Parameters<typeof place>[2];
  clear: number;
}[];

/**
 * Which layer names which town, given where the marks are. A name stands on
 * its place. Only where a mark covers it does it move beside the mark, so that
 * no name is somewhere it doesn't belong for the sake of another name.
 *
 * CRS: WGS84, [lng, lat], and metres on the ground.
 */
export function townFilters(
  marks: readonly [lng: number, lat: number][],
  metres: number,
): [layer: string, filter: ExpressionSpecification][] {
  const covered: ExpressionSpecification =
    marks.length === 0
      ? NOWHERE
      : [
          "<",
          [
            "distance",
            { type: "MultiPoint", coordinates: marks.map(([x, y]) => [x, y]) },
          ],
          metres,
        ];
  return TOWNS.flatMap(({ id, which }) => [
    [`place-${id}`, ["all", which, ["!", covered]]],
    [`place-${id}-aside`, ["all", which, covered]],
  ]);
}

export const MAP_STYLE: StyleSpecification = {
  version: 8,
  name: "Halfway dark",
  sources: {
    basemap: BASEMAP,
    [MARKS]: {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    },
  },
  layers: [
    {
      id: "land",
      type: "background",
      paint: { "background-color": COLOUR.land },
    },
    {
      id: "town",
      type: "fill",
      source: "basemap",
      "source-layer": "landuse",
      maxzoom: 15,
      filter: classIs("residential", "suburb", "neighbourhood", "commercial"),
      paint: { "fill-color": COLOUR.town },
    },
    {
      id: "green",
      type: "fill",
      source: "basemap",
      "source-layer": "landcover",
      filter: classIs("wood", "grass", "wetland"),
      paint: { "fill-color": COLOUR.green },
    },
    {
      id: "sand",
      type: "fill",
      source: "basemap",
      "source-layer": "landcover",
      filter: classIs("sand"),
      paint: { "fill-color": COLOUR.sand },
    },
    {
      id: "park",
      type: "fill",
      source: "basemap",
      "source-layer": "park",
      paint: { "fill-color": COLOUR.green },
    },
    {
      id: "water",
      type: "fill",
      source: "basemap",
      "source-layer": "water",
      filter: ["!=", ["get", "brunnel"], "tunnel"],
      paint: { "fill-color": COLOUR.water },
    },
    {
      id: "stream",
      type: "line",
      source: "basemap",
      "source-layer": "waterway",
      minzoom: 9,
      filter: ["!=", ["get", "brunnel"], "tunnel"],
      paint: {
        "line-color": COLOUR.stream,
        "line-width": width(1.4, [9, 0.5], [16, 3]),
      },
    },
    {
      id: "runway",
      type: "line",
      source: "basemap",
      "source-layer": "aeroway",
      minzoom: 10,
      filter: classIs("runway", "taxiway"),
      paint: {
        "line-color": COLOUR.path,
        "line-width": width(1.6, [10, 0.6], [15, 8]),
      },
    },
    {
      id: "building",
      type: "fill",
      source: "basemap",
      "source-layer": "building",
      minzoom: 14,
      paint: {
        "fill-color": COLOUR.building,
        "fill-outline-color": COLOUR.buildingEdge,
        "fill-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15, 1],
      },
    },
    ...roadLayers(),
    {
      id: "border",
      type: "line",
      source: "basemap",
      "source-layer": "boundary",
      filter: [
        "all",
        ["<=", ["get", "admin_level"], 2],
        ["!=", ["get", "maritime"], 1],
      ],
      paint: {
        "line-color": COLOUR.border,
        "line-width": width(1.2, [4, 0.6], [12, 1.8]),
        "line-dasharray": [3, 2],
        "line-opacity": 0.7,
      },
    },
    {
      id: "road-name",
      type: "symbol",
      source: "basemap",
      "source-layer": "transportation_name",
      minzoom: 12,
      filter: classIs(
        "motorway",
        "trunk",
        "primary",
        "secondary",
        "tertiary",
        "minor",
      ),
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 260,
        "text-field": NAME,
        "text-font": REGULAR,
        "text-size": width(1, [12, 10], [17, 13]),
        "text-max-angle": 30,
        "text-padding": 4,
      },
      paint: { "text-color": COLOUR.labelQuiet, ...HALO },
    },
    {
      id: "water-name",
      type: "symbol",
      source: "basemap",
      "source-layer": "water_name",
      // Closer in, these are fountains and ponds.
      maxzoom: 13,
      layout: {
        "text-field": NAME,
        "text-font": ownFont("Italic"),
        "text-size": width(1, [5, 11], [12, 14]),
        "text-max-width": 7,
        "text-letter-spacing": 0.08,
      },
      paint: { "text-color": COLOUR.labelWater, ...HALO },
    },
    place("quarter", classIs("suburb", "neighbourhood", "quarter"), {
      minzoom: 12,
      maxzoom: 17,
      size: width(1, [12, 9.5], [16, 12.5]),
      colour: COLOUR.labelQuiet,
      font: MEDIUM,
      spacing: 0.08,
      upper: true,
    }),
    place("village", classIs("village", "hamlet"), {
      minzoom: 11,
      maxzoom: 16,
      size: width(1, [11, 10.5], [15, 14]),
      colour: COLOUR.label,
      font: REGULAR,
    }),
    ...TOWNS.flatMap(({ id, which, options, clear }) => [
      place(id, which, options),
      place(`${id}-aside`, NOWHERE, { ...options, aside: clear }),
    ]),
    // Last, so that it is placed first: nothing is drawn, and labels make way.
    {
      id: "marks",
      type: "symbol",
      source: MARKS,
      layout: {
        "icon-image": BLANK,
        "icon-allow-overlap": true,
        "icon-padding": 0,
      },
    },
  ],
};
