/**
 * Real tiles from a file on this machine, answered in place of the public tile
 * server: its terms rule out automated use, and a kept file gives the same
 * picture every time.
 *
 * CRS: Web Mercator tiles. MBTiles counts rows from the south (TMS), the map
 * from the north (XYZ).
 */
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import type { BrowserContext, Page } from "@playwright/test";

const QUIET_MS = 1500;

function open() {
  const file = process.env.REAL_TILES;
  if (file === undefined) throw new Error("REAL_TILES names no file");
  const database = new DatabaseSync(file, { readOnly: true });
  const query = database.prepare(
    "SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?",
  );
  return (z: number, x: number, y: number): Buffer | null => {
    const row = query.get(z, x, 2 ** z - 1 - y);
    if (row === undefined) return null;
    const data = Buffer.from(row.tile_data as Uint8Array);
    return data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data) : data;
  };
}

let tile: ReturnType<typeof open> | null = null;
const lastAsked = new WeakMap<BrowserContext, number>();

/** One tile of the file. Empty when it isn't there. */
export function whole(z: number, x: number, y: number): Buffer {
  tile ??= open();
  return tile(z, x, y) ?? Buffer.alloc(0);
}

export async function useRealMap(context: BrowserContext): Promise<void> {
  tile ??= open();
  const read = tile;
  const headers = { "access-control-allow-origin": "*" };
  await context.route("https://tiles.openfreemap.org/**", async (route) => {
    lastAsked.set(context, Date.now());
    const { pathname } = new URL(route.request().url());
    const match = /^\/real\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(pathname);
    if (pathname === "/planet") {
      await route.fulfill({
        headers,
        json: {
          tilejson: "3.0.0",
          tiles: ["https://tiles.openfreemap.org/real/{z}/{x}/{y}.pbf"],
          minzoom: 0,
          maxzoom: 14,
        },
      });
      return;
    }
    const [z = 0, x = 0, y = 0] = (match?.slice(1) ?? []).map(Number);
    const body = match === null ? null : read(z, x, y);
    // An empty tile is a tile: open sea, and everywhere outside Israel.
    await route.fulfill({
      headers,
      contentType: "application/x-protobuf",
      body: body ?? Buffer.alloc(0),
    });
  });
}

/** Wait until the map has stopped moving and asking for tiles. */
export async function settled(page: Page): Promise<void> {
  const context = page.context();
  await page.locator("canvas").waitFor();
  lastAsked.set(context, Date.now());
  while (Date.now() - (lastAsked.get(context) ?? 0) < QUIET_MS) {
    await page.waitForTimeout(200);
  }
}
