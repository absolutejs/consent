import { describe, expect, test } from 'bun:test';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createConsentHealthChecks } from '../src/health';
import { createDbIpCountryResolver } from '../src/server';

const DAY = 86_400_000;
const gz = gzipSync(Buffer.from('8.8.8.0,8.8.8.255,US'));
/* A fetch that never answers until it is aborted. */
const hanging = (_url: unknown, init?: { signal?: AbortSignal | null }) =>
	new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener('abort', () =>
			reject(init.signal?.reason)
		);
	});

describe('DB-IP resolver', () => {
	test('a hung download times out instead of stopping refreshes', async () => {
		const resolver = createDbIpCountryResolver({
			cacheDir: mkdtempSync(join(tmpdir(), 'consent-')),
			fetch: hanging as unknown as typeof fetch,
			onError: () => undefined,
			timeoutMs: 50
		});
		await resolver.ready();
		expect(resolver.status()).toMatchObject({
			answering: false,
			failuresInRow: 1,
			lastFailure: 'The download timed out.',
			loadedAt: null
		});
	});
});

describe('consent health', () => {
	const check = (
		resolver: ReturnType<typeof createDbIpCountryResolver>,
		now = Date.now,
		graceMs?: number
	) => {
		const [definition] = createConsentHealthChecks({
			ipCountry: resolver,
			now,
			...(graceMs === undefined ? {} : { graceMs })
		});
		if (!definition) throw new Error('no check');
		return definition.check();
	};

	test('no check without a resolver; one team check with it', () => {
		expect(createConsentHealthChecks()).toEqual([]);
		const [definition] = createConsentHealthChecks({
			ipCountry: createDbIpCountryResolver({
				cacheDir: mkdtempSync(join(tmpdir(), 'consent-'))
			})
		});
		expect(definition?.name).toBe('consent_ip_country');
		expect(definition?.describe?.audience).toBe('team');
	});

	test('loading passes in the grace period; a failed load fails', async () => {
		const resolver = createDbIpCountryResolver({
			cacheDir: mkdtempSync(join(tmpdir(), 'consent-')),
			fetch: async () => new Response('', { status: 503 }),
			onError: () => undefined
		});
		expect(await check(resolver)).toMatchObject({ status: 'pass' });
		await resolver.ready();
		expect(await check(resolver)).toMatchObject({
			message: expect.stringContaining(
				'No IP country database has loaded'
			),
			status: 'fail'
		});
	});

	test('loaded passes; a refresh failing before expiry warns; expired fails', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'consent-'));
		const file = join(dir, 'dbip-country-lite-2026-09.csv.gz');
		writeFileSync(file, gz);
		const published = Date.UTC(2026, 8, 1);
		utimesSync(file, published / 1000, published / 1000);
		let clock = published + DAY;
		const resolver = createDbIpCountryResolver({
			cacheDir: dir,
			fetch: async () => new Response('', { status: 503 }),
			now: () => clock,
			onError: () => undefined,
			refreshAfterMs: 30 * DAY
		});
		await resolver.ready();
		expect(await check(resolver, () => clock)).toMatchObject({
			status: 'pass'
		});
		clock = published + 26 * DAY;
		await resolver.ready();
		expect(resolver.lookup('8.8.8.8')).toBe('US');
		expect(await check(resolver, () => clock)).toMatchObject({
			message: expect.stringContaining(
				'Refreshing the IP country database failed'
			),
			status: 'warn'
		});
		clock = published + 31 * DAY;
		await resolver.ready();
		expect(resolver.lookup('8.8.8.8')).toBeNull();
		expect(await check(resolver, () => clock)).toMatchObject({
			message: expect.stringContaining('expired 1 day ago'),
			status: 'fail'
		});
	});
});
