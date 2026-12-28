/** Wrangler hands these over as text: `rules` in wrangler.jsonc. */
declare module "*.geojson" {
  const text: string;
  export default text;
}
/** The same for the tests that run in Node. */
declare module "*.geojson?raw" {
  const text: string;
  export default text;
}
