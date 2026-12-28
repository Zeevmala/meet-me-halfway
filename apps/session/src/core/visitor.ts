/**
 * Whose requests count together: one IPv4 address, or one IPv6 /64, which is
 * what a home or a phone is given and can pick addresses from at will. Null
 * for this machine itself, which is never where a visitor comes from.
 */
export function visitorOf(address: string | null): string | null {
  if (address === null || address === "") return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = (mapped ?? address).toLowerCase();
  if (ip.startsWith("127.") || ip === "::1") return null;
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const front = groups(head);
  const back = groups(tail ?? "");
  const zeros = tail === undefined ? 0 : 8 - front.length - back.length;
  const all = [
    ...front,
    ...Array<string>(Math.max(0, zeros)).fill("0"),
    ...back,
  ];
  return all
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}
