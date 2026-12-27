/**
 * Between the app and the real fair point service while that has no places
 * yet: passes everything on, and where the service doesn't know the question
 * about places, answers with made-up ones. Once the service knows it, its own
 * answer is what goes through, and this file can go.
 *
 * CRS: WGS84 (EPSG:4326) decimal degrees.
 */
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8793);
const SERVICE = process.env.FAIR_POINT_URL;

const PLACES = [
  { kind: "cafe", name: "Example Café", extra: [10, 0], at: [0.0011, 0.0009] },
  {
    kind: "park",
    name: "Example Garden",
    extra: [70, 20],
    at: [-0.0016, 0.0021],
  },
  {
    kind: "restaurant",
    localName: "מסעדה לדוגמה",
    extra: [0, 130],
    at: [0.0009, -0.0024],
  },
  { kind: "bench", extra: [65, 70], at: [0.0022, 0.0004] },
  { kind: "parking", extra: [150, 200], at: [-0.0021, -0.0017] },
];

function madeUp({ people, point }) {
  return {
    v: 1,
    point,
    places: PLACES.map(
      ({ kind, name = null, localName = null, extra, at }, n) => {
        const door = { lat: point.lat + at[0], lng: point.lng + at[1] };
        return {
          id: `example:${n}`,
          kind,
          name,
          localName,
          ...door,
          stop: door,
          walkSeconds: 0,
          mapsQuery: name ?? localName ?? `${door.lat},${door.lng}`,
          people: people.map(({ id }, index) => ({
            id,
            seconds: 0,
            extraSeconds: extra[index % 2],
          })),
        };
      },
    ),
    basis: "free-flow",
    dataDate: null,
  };
}

createServer(async (request, response) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  const answer = await fetch(`${SERVICE}${request.url}`, {
    method: request.method,
    headers: {
      "content-type": "application/json",
      ...(request.headers.authorization === undefined
        ? {}
        : { authorization: request.headers.authorization }),
    },
    ...(request.method === "POST" ? { body: text } : {}),
  });
  const isUnknown = request.url === "/v1/places" && answer.status === 404;
  if (isUnknown) console.log("places are made up: the service has none yet");
  response.writeHead(isUnknown ? 200 : answer.status, {
    "content-type": "application/json",
  });
  response.end(
    isUnknown ? JSON.stringify(madeUp(JSON.parse(text))) : await answer.text(),
  );
}).listen(PORT, "127.0.0.1");
