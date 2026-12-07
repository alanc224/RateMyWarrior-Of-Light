// Builds the results URL. The world segment is optional and both parts are URL-encoded.
export function buildSearchPath(name: string, world: string): string {
  const encodedName = encodeURIComponent(name.trim());
  const trimmedWorld = world.trim();
  return trimmedWorld
    ? `/results/player/${encodeURIComponent(trimmedWorld)}/${encodedName}`
    : `/results/player/${encodedName}`;
}
