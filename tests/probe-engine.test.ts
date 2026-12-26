import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'node:dns/promises';
import { probeUrl } from '@/lib/probes/engine';

/** fetch that fails for the vendor, and answers for our own check only when online. */
function mockNetwork({ online }: { online: boolean }) {
  globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
    if (online && !url.startsWith('https://example.com')) return new Response('', { status: 200 });
    throw new Error('ECONNREFUSED');
  });
}

describe('probeUrl', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.215.14', family: 4 }] as never);
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns up for 200 status with low latency', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('up');
    expect(result.httpStatus).toBe(200);
  });

  it('rejects internal URLs via SSRF guard', async () => {
    const result = await probeUrl('http://127.0.0.1:5432');
    expect(result.status).toBe('inconclusive');
    expect(result.errorMessage).toContain('URL rejected');
  });

  it('returns down for 5xx', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('boom', { status: 503 }));
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('down');
    expect(result.httpStatus).toBe(503);
  });

  it('returns degraded for 4xx (excluding 401/403)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('degraded');
  });

  it('returns up for 401 (auth required still means the service is up)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('up');
  });

  it('does not call a hostname that resolves to a private address an outage', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never);
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('inconclusive');
    expect(result.errorMessage).toContain('private IP');
  });

  it('returns down when the vendor has a DNS outage and we are online', async () => {
    vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('getaddrinfo ENOTFOUND example.com'));
    mockNetwork({ online: true });
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('down');
    expect(result.errorMessage).toContain('ENOTFOUND');
  });

  it('is inconclusive when DNS fails and we are offline', async () => {
    vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('getaddrinfo EAI_AGAIN example.com'));
    mockNetwork({ online: false });
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('inconclusive');
  });

  it('is inconclusive when the request fails and we are offline', async () => {
    mockNetwork({ online: false });
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('inconclusive');
  });

  it('returns down on network error', async () => {
    mockNetwork({ online: true });
    const result = await probeUrl('https://example.com');
    expect(result.status).toBe('down');
    expect(result.errorMessage).toContain('ECONNREFUSED');
  });
});
