// @vitest-environment node
// happy-dom drops the Host header, which is what these tests vary.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

/**
 * Under `next start` the request URL always says `localhost:3000`, and
 * `x-forwarded-proto: http` is set even with no proxy in front. So these
 * tests keep the URL fixed and vary only the Host header, like the server.
 */
function request(host: string, proto: string, path = '/login?next=%2Fdashboard') {
  return middleware(
    new NextRequest(`http://localhost:3000${path}`, {
      headers: { host, 'x-forwarded-proto': proto },
    }),
  );
}

describe('production HTTP -> HTTPS redirect', () => {
  beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));
  afterEach(() => vi.unstubAllEnvs());

  it.each(['localhost:3000', 'LOCALHOST', '127.0.0.1:3000', '[::1]:3000'])(
    'serves %s over plain HTTP',
    (host) => {
      const res = request(host, 'http');
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
    },
  );

  it.each([
    'claimrail.example',
    'localhost.evil.example',
    '127.0.0.1.evil.example',
    '10.0.0.5:3000',
  ])('sends %s to HTTPS on the same host, path and query', (host) => {
    const res = request(host, 'http');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${host}/login?next=%2Fdashboard`);
  });

  it('does not redirect a request the proxy received over HTTPS', () => {
    expect(request('claimrail.example', 'https').status).toBe(200);
  });
});
