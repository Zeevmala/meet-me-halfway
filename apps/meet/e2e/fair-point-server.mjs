/**
 * Stands in for the fair point service in the end-to-end test. It answers one
 * fixed point, or keeps the one it is sent, by the service's contract, version
 * 1, and refuses anything the contract does not allow. The minutes are made up.
 */
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8799);
const TOKEN = "e2e";
const SECONDS = { driving: 2400, cycling: 7200, walking: 21600 };

function refusal(request, body) {
  if (request.headers.authorization !== `Bearer ${TOKEN}`) return 401;
  const people = body?.people;
  if (!Array.isArray(people) || people.length < 2) return 400;
  const allowed = ["id", "lat", "lng", "mode"].join();
  const known = people.every(
    (person) => Object.keys(person).sort().join() === allowed,
  );
  const fields = Object.keys(body).every((field) =>
    ["people", "current"].includes(field),
  );
  return known && fields ? null : 400;
}

createServer(async (request, response) => {
  const answer = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.url === "/healthz") return answer(200, { ok: true });
  if (request.url !== "/v1/fair-point" || request.method !== "POST") {
    return answer(404, { error: "not-found" });
  }
  let text = "";
  for await (const chunk of request) text += chunk;
  const body = JSON.parse(text);
  const status = refusal(request, body);
  if (status !== null) return answer(status, { error: "bad-request" });
  answer(200, {
    v: 1,
    point: body.current ?? { lat: 32.4412, lng: 34.9101 },
    kept: body.current !== undefined,
    people: body.people.map(({ id, mode }, index) => ({
      id,
      seconds: SECONDS[mode] + index * 60,
    })),
    basis: "free-flow",
    dataDate: null,
  });
}).listen(PORT, "127.0.0.1");
