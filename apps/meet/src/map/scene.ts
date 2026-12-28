/**
 * The map and what is on it: the people, the point, and a camera that keeps
 * them all in view above the sheet until the person takes it over.
 *
 * CRS: WGS84 (EPSG:4326) degrees in, as { lat, lng }. MapLibre takes
 * [lng, lat]; the swap happens in `lngLat` and nowhere else.
 */
import {
  LngLatBounds,
  Map as MapLibre,
  Marker,
  setWorkerUrl,
  AttributionControl,
  type GeoJSONSource,
  type PaddingOptions,
} from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import type { Person, Target } from "../view";
import "./scene.css";
import { BLANK, MAP_STYLE, MARKS, townFilters } from "./style";

setWorkerUrl(workerUrl);

type LatLng = { readonly lat: number; readonly lng: number };

// CRS: WGS84. Shown before anyone is on the map: Israel, from Eilat to Metula.
const ISRAEL: [[number, number], [number, number]] = [
  [34.2, 29.45],
  [35.9, 33.35],
];
const GLIDE_MS = 900;
const FIT_MARGIN_PX = 36;
/** The credits and the buttons along the top edge. */
const TOP_BAR_PX = 44;
const CLOSEST_ZOOM = 15.5;
/** A mark with its rim, and a little air. */
const MARK_PX = 48;
/** A name whose place is this close to the middle of a mark is covered by it. */
const COVERED_PX = 44;
// CRS: Web Mercator. Metres to a pixel at zoom 0 on the equator, with tiles of 512.
const METRES_PER_PIXEL = 40_075_016.686 / 512;
/** The credits fold into their button after this. OpenStreetMap asks for five seconds. */
const CREDITS_MS = 6000;

const lngLat = ({ lat, lng }: LatLng): [number, number] => [lng, lat];

const calm = (): boolean =>
  matchMedia("(prefers-reduced-motion: reduce)").matches;

function element(className: string, text = ""): HTMLElement {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

/** The first letter as the person would write it, whatever the script. */
function initial(name: string): string {
  return ([...name][0] ?? "?").toLocaleUpperCase();
}

/** A marker that glides to its next place. MapLibre owns the outer element, so looks go on the child. */
class Pin {
  readonly body: HTMLElement;
  private readonly marker: Marker;
  private at: LatLng;
  private frame = 0;

  constructor(map: MapLibre, at: LatLng, body: HTMLElement, label: string) {
    const root = element("pin");
    root.append(body);
    this.body = body;
    this.at = at;
    this.marker = new Marker({ element: root, subpixelPositioning: true })
      .setLngLat(lngLat(at))
      .addTo(map);
    // Compatibility: addTo gives the element a default name, so ours comes after.
    root.setAttribute("role", "img");
    root.setAttribute("aria-label", label);
  }

  moveTo(to: LatLng): void {
    if (to.lat === this.at.lat && to.lng === this.at.lng) return;
    cancelAnimationFrame(this.frame);
    if (calm()) {
      this.place(to);
      return;
    }
    const from = this.at;
    // Spatial edge case: the short way round when the line crosses 180 degrees.
    const turn = ((to.lng - from.lng + 540) % 360) - 180;
    const started = performance.now();
    const glide = (time: number) => {
      const t = Math.min(1, Math.max(0, (time - started) / GLIDE_MS));
      const eased = 1 - (1 - t) ** 3;
      if (t === 1) {
        this.place(to);
        return;
      }
      this.place({
        lat: from.lat + (to.lat - from.lat) * eased,
        lng: from.lng + turn * eased,
      });
      this.frame = requestAnimationFrame(glide);
    };
    this.frame = requestAnimationFrame(glide);
  }

  remove(): void {
    cancelAnimationFrame(this.frame);
    this.marker.remove();
  }

  private place(at: LatLng): void {
    this.at = at;
    this.marker.setLngLat(lngLat(at));
  }
}

export interface SceneContent {
  readonly people: readonly Person[];
  readonly target: Target | null;
  /** Places to choose from beside the target. The map shows them and the target, and not everyone. */
  readonly spots: readonly Spot[];
}

export interface Spot extends LatLng {
  readonly id: string;
  readonly picked: boolean;
}

export class Scene {
  private readonly map: MapLibre;
  private readonly people = new Map<string, Pin>();
  private target: Pin | null = null;
  private readonly spots = new Map<string, Marker>();
  private content: SceneContent = { people: [], target: null, spots: [] };
  private padding: PaddingOptions = { top: 0, right: 0, bottom: 0, left: 0 };
  private following = true;
  private framed = "";
  private loaded = false;
  private marks = "";
  private madeWay = "";
  private credits: ReturnType<typeof setTimeout> | undefined;

  /** Throws when the browser can't draw a map. */
  constructor(
    container: HTMLElement,
    private readonly onFollow: (following: boolean) => void,
  ) {
    this.map = new MapLibre({
      container,
      style: MAP_STYLE,
      bounds: ISRAEL,
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxZoom: 18,
      fadeDuration: calm() ? 0 : 200,
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.keyboard.disableRotation();
    this.map.addControl(new AttributionControl({ compact: true }), "top-left");
    for (const gesture of ["dragstart", "zoomstart"] as const) {
      this.map.on(gesture, (event) => {
        // Only a person's own gesture has an original event.
        if (event.originalEvent) this.follow(false);
      });
    }
    this.map.on("resize", () => this.frame(true));
    this.map.on("load", () => {
      this.map.addImage(BLANK, {
        width: MARK_PX,
        height: MARK_PX,
        data: new Uint8Array(MARK_PX * MARK_PX * 4),
      });
      this.loaded = true;
      this.makeWay();
      // Counted from here, so that a slow network doesn't use up the time.
      this.credits = setTimeout(() => {
        const credits = container.querySelector(".maplibregl-ctrl-attrib");
        credits?.removeAttribute("open");
        credits?.classList.remove("maplibregl-compact-show");
      }, CREDITS_MS);
    });
    this.map.on("moveend", () => this.makeWay());
  }

  /** Tell the labels where the marks are, and how much ground they cover at this zoom. */
  private makeWay(): void {
    if (!this.loaded) return;
    const { people, target } = this.content;
    const places: LatLng[] = people.flatMap(({ position }) => position ?? []);
    if (target !== null) places.push(target);
    const zoom = Math.round(this.map.getZoom() * 10) / 10;
    const metres =
      (COVERED_PX *
        METRES_PER_PIXEL *
        Math.cos((this.map.getCenter().lat * Math.PI) / 180)) /
      2 ** zoom;
    // Both steps make the map lay its labels out again, which is work for a
    // phone, so each is taken only when it changes something. 4 decimals are 10 m.
    const marks = JSON.stringify(
      places.map(({ lat, lng }) => [lat.toFixed(4), lng.toFixed(4)]),
    );
    if (marks !== this.marks) {
      this.marks = marks;
      this.map.getSource<GeoJSONSource>(MARKS)?.setData({
        type: "FeatureCollection",
        features: places.map((place) => ({
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: lngLat(place) },
        })),
      });
    }
    // A filter even makes it read every tile again: only when a mark has moved
    // by a few pixels.
    // CRS: five pixels of longitude in degrees, a little more than five of latitude.
    const step = (5 * 360) / (512 * 2 ** zoom);
    const key = JSON.stringify([
      places.map(({ lat, lng }) => [
        Math.round(lat / step),
        Math.round(lng / step),
      ]),
      zoom,
    ]);
    if (key === this.madeWay) return;
    this.madeWay = key;
    for (const [layer, filter] of townFilters(places.map(lngLat), metres)) {
      this.map.setFilter(layer, filter);
    }
  }

  show(content: SceneContent): void {
    this.content = content;
    const seen = new Set<string>();
    for (const person of content.people) {
      if (person.position === null) continue;
      seen.add(person.id);
      let pin = this.people.get(person.id);
      if (pin === undefined) {
        pin = new Pin(
          this.map,
          person.position,
          element("person", initial(person.name)),
          person.isMe ? `${person.name}, you` : person.name,
        );
        this.people.set(person.id, pin);
      }
      pin.moveTo(person.position);
      pin.body.style.setProperty("--person", `var(--p${person.colour})`);
      pin.body.classList.toggle("is-me", person.isMe);
      pin.body.classList.toggle("is-away", person.away);
    }
    for (const [id, pin] of this.people) {
      if (seen.has(id)) continue;
      pin.remove();
      this.people.delete(id);
    }

    const { target } = content;
    if (target === null) {
      this.target?.remove();
      this.target = null;
    } else {
      this.target ??= new Pin(this.map, target, element("target"), "Midpoint");
      this.target.moveTo(target);
      this.target.body.classList.toggle("is-agreed", target.agreed);
    }
    const isListNew = content.spots.length > 0 && this.spots.size === 0;
    this.showSpots(content.spots);
    this.makeWay();
    // Whoever opens the list wants to see what is on it, also after moving the map.
    if (isListNew) this.follow(true);
    else this.frame(false);
  }

  /** Small dots, named in the list beside the map. */
  private showSpots(spots: readonly Spot[]): void {
    const seen = new Set(spots.map(({ id }) => id));
    for (const [id, marker] of this.spots) {
      if (seen.has(id)) continue;
      marker.remove();
      this.spots.delete(id);
    }
    for (const spot of spots) {
      let marker = this.spots.get(spot.id);
      if (marker === undefined) {
        const root = element("pin");
        root.append(element("spot"));
        marker = new Marker({ element: root, subpixelPositioning: true })
          .setLngLat(lngLat(spot))
          .addTo(this.map);
        root.setAttribute("aria-hidden", "true");
        this.spots.set(spot.id, marker);
      }
      marker.getElement().classList.toggle("is-picked", spot.picked);
    }
  }

  /** What the sheet covers, so that nobody is framed underneath it. */
  setPadding(padding: PaddingOptions): void {
    const same = (Object.keys(padding) as (keyof PaddingOptions)[]).every(
      (side) => Math.abs((padding[side] ?? 0) - (this.padding[side] ?? 0)) < 2,
    );
    if (same) return;
    this.padding = padding;
    this.frame(true);
  }

  follow(following: boolean): void {
    if (following !== this.following) {
      this.following = following;
      this.onFollow(following);
    }
    if (following) this.frame(true);
  }

  destroy(): void {
    clearTimeout(this.credits);
    for (const pin of this.people.values()) pin.remove();
    for (const marker of this.spots.values()) marker.remove();
    this.target?.remove();
    this.map.remove();
  }

  /** Bring everyone and the point into view, when who or what is shown changed or someone moved out of it. */
  private frame(always: boolean): void {
    if (!this.following) return;
    const { people, target, spots } = this.content;
    const places: LatLng[] =
      spots.length > 0
        ? [...spots]
        : people.flatMap(({ position }) => position ?? []);
    if (target !== null) places.push(target);
    const key = JSON.stringify([
      spots.map(({ id }) => id),
      people.filter(({ position }) => position !== null).map(({ id }) => id),
      target && [target.lat, target.lng],
    ]);
    if (!always && key === this.framed && places.every((p) => this.isInView(p)))
      return;
    this.framed = key;

    const { top = 0, right = 0, bottom = 0, left = 0 } = this.padding;
    const padding = {
      top: top + TOP_BAR_PX + FIT_MARGIN_PX,
      right: right + FIT_MARGIN_PX,
      bottom: bottom + FIT_MARGIN_PX,
      left: left + FIT_MARGIN_PX,
    };
    const bounds = new LngLatBounds();
    for (const place of places) bounds.extend(lngLat(place));
    this.map.fitBounds(places.length === 0 ? ISRAEL : bounds, {
      padding: places.length === 0 ? this.padding : padding,
      maxZoom: places.length === 1 ? 14 : CLOSEST_ZOOM,
      duration: calm() ? 0 : 1100,
      essential: false,
    });
  }

  private isInView(place: LatLng): boolean {
    const { x, y } = this.map.project(lngLat(place));
    const { clientWidth, clientHeight } = this.map.getContainer();
    const { top = 0, right = 0, bottom = 0, left = 0 } = this.padding;
    const edge = 24;
    return (
      x >= left + edge &&
      x <= clientWidth - right - edge &&
      y >= top + TOP_BAR_PX + edge &&
      y <= clientHeight - bottom - edge
    );
  }
}
