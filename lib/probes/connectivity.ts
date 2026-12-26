/**
 * "Is it them or is it us?"
 *
 * A probe that gets no HTTP answer looks the same whether the vendor is down
 * or our own DNS or network is. Before we blame the vendor, we ask two hosts
 * run by different companies. If neither answers, the fault is on our side.
 */

const CONTROL_URLS = [
  'https://www.gstatic.com/generate_204',
  'https://www.cloudflare.com/cdn-cgi/trace',
];

export async function canReachInternet(timeoutMs = 5_000): Promise<boolean> {
  try {
    await Promise.any(
      CONTROL_URLS.map((url) =>
        fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' }),
      ),
    );
    return true;
  } catch {
    return false;
  }
}
