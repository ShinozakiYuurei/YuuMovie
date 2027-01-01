/** Pick a reviewed source only for a missing or known broken circuit URL.
 * @param {{nameZh?: string|null, poster?: string|null}} movie
 * @param {{title: string, url: string, replaces?: string}} [source]
 */
export function posterSource(movie, source) {
  if (source && movie.nameZh?.startsWith(source.title) &&
      (!movie.poster || movie.poster === source.replaces)) return source.url;
  return movie.poster ?? null;
}
