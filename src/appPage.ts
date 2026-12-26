/** A dead connection (a tunnel, a hotel login page) never fails, it just never answers. */
export const PAGE_WAIT_MS = 2500;

/**
 * The newest page if the network brings it in time, otherwise the stored one. With nothing stored it waits
 * for the network. A page is stored only if there is none yet: the worker installed the stored one together
 * with its scripts, and a newer page without its own scripts would open blank offline.
 */
export async function appPage(network: Promise<Response>, stored: () => Promise<Response | undefined>, store: (page: Response) => void): Promise<Response> {
  const answer = network.catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), PAGE_WAIT_MS); });
  const first = await Promise.race([answer, late]);
  clearTimeout(timer);

  const kept = await stored();
  if (kept && (first === 'late' || !first)) return kept;
  const page = first === 'late' ? await answer : first;
  if (page?.ok && !kept) store(page.clone());
  return page ?? Response.error();
}
