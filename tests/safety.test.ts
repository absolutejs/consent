import { test, expect } from 'bun:test';
import {
	createConsentStore,
	resolveRegion,
	guardConsent,
	type ConsentDecision
} from '../src';

const categories = ['analytics', 'marketing'] as const;
const us = resolveRegion({ country: 'US' }),
	eu = resolveRegion({ country: 'DE' });
const create = () =>
	createConsentStore({
		categories,
		region: eu,
		now: () => 100,
		storage: null
	});
test('GPC masks remote and local grants without exporting the mask or defaults', () => {
	const s = create();
	s.setGpc(true);
	s.applyRemote({ choices: { analytics: true }, decidedAt: 20 });
	expect(s.getState().choices.analytics).toBe(false);
	expect(s.exportDecisions()).toEqual([
		{ choices: { analytics: true }, decidedAt: 20 }
	]);
	s.acceptAll();
	expect(s.getState().choices).toEqual({
		analytics: false,
		marketing: false
	});
	s.setGpc(false);
	expect(s.getState().choices).toEqual({ analytics: true, marketing: true });
	expect(Object.isFrozen(s.getState().choices)).toBe(true);
});
test('separate clocks, partial updates, denial ties and account round trip', () => {
	const s = create();
	const updates: ConsentDecision<(typeof categories)[number]>[] = [
		{ choices: { marketing: true }, decidedAt: 50 },
		{ choices: { analytics: true }, decidedAt: 20 },
		{ choices: { analytics: false, marketing: false }, decidedAt: 20 }
	];
	for (const v of updates) expect(s.applyRemote(v)).toBe(true);
	expect(s.applyRemote(updates[1]!)).toBe(false);
	const other = create();
	for (const v of s.exportDecisions().reverse()) other.applyRemote(v);
	expect(other.getState().choices).toEqual({
		analytics: false,
		marketing: true
	});
	expect(other.getState().decidedAt).toBe(50);
	for (const at of [NaN, Infinity, -1, 0.2, 101])
		expect(
			s.applyRemote({ choices: { analytics: true }, decidedAt: at })
		).toBe(false);
	expect(
		s.applyRemote({
			choices: { analytics: true, marketing: 'no' as never },
			decidedAt: 55
		})
	).toBe(false);
	expect(s.getState().choices.analytics).toBe(false);
});
test('v2 re-prompts ambiguous grants even after reload and carries denials forward', () => {
	let raw = JSON.stringify({
		version: 2,
		decision: {
			choices: { marketing: false, analytics: true },
			decidedAt: 1
		}
	});
	const load = () =>
		createConsentStore({
			categories,
			region: us,
			storage: {
				getItem: () => raw,
				setItem: (_, v) => {
					raw = v;
				},
				removeItem: () => {
					raw = '';
				}
			}
		});
	const s = load();
	expect(s.getState()).toMatchObject({
		choices: { analytics: false, marketing: false },
		needsPrompt: true
	});
	s.dismissNotice();
	const again = load();
	expect(again.getState().needsPrompt).toBe(true);
	expect(again.exportDecisions()).toEqual([
		{ choices: { marketing: false }, decidedAt: 1 }
	]);
	raw = JSON.stringify({
		version: 2,
		decision: {
			choices: { analytics: true, marketing: true },
			decidedAt: 1,
			provenance: { source: 'accept-all', region: us, gpc: false }
		}
	});
	expect(load().getState().choices.analytics).toBe(true);
});
test('partial decisions never pin the regional defaults for other categories', () => {
	const s = createConsentStore({ categories, region: us, storage: null });
	s.decide({ analytics: true });
	s.setRegion(eu);
	expect(s.getState()).toMatchObject({
		choices: { analytics: true, marketing: false },
		needsPrompt: true
	});
});
test('unknown and time zone hints cannot enable tracking by default', () => {
	const rules = { optOutCountries: ['US'], fallback: 'opt-out' as const };
	expect(resolveRegion({ rules }).regime).toBe('opt-in');
	const timeZone = 'America/New_York';
	expect(resolveRegion({ rules, timeZone }).regime).toBe('opt-in');
	expect(
		resolveRegion({
			rules: { ...rules, allowTimeZoneOptOut: true },
			timeZone
		}).regime
	).toBe('opt-out');
});
test('guard serializes delayed startup, synchronous abort and cleanup before restart', async () => {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	const events: string[] = [];
	const store = create();
	const guard = guardConsent({
		store,
		category: 'analytics',
		async start(signal) {
			events.push('start');
			signal.addEventListener('abort', () => events.push('abort'));
			await ready;
			return () => {
				events.push('stop');
			};
		}
	});
	await guard.settled();
	expect(events).toEqual([]);
	store.acceptAll();
	await Promise.resolve();
	store.setGpc(true);
	expect(events).toEqual(['start', 'abort']);
	store.setGpc(false);
	release();
	await guard.settled();
	expect(events).toEqual(['start', 'abort', 'stop', 'start']);
	await guard.dispose();
	await guard.dispose();
	expect(events).toEqual([
		'start',
		'abort',
		'stop',
		'start',
		'abort',
		'stop'
	]);
});
test('guard survives a throwing subscriber and blocks restart after failed cleanup', async () => {
	const store = create();
	const off = store.subscribe(() => {
		throw Error('subscriber');
	});
	let starts = 0;
	const guard = guardConsent({
		store,
		category: 'marketing',
		start() {
			starts++;
			return () => {
				throw Error('private');
			};
		}
	});
	expect(() => store.acceptAll()).toThrow();
	await guard.settled();
	expect(() => store.setGpc(true)).toThrow();
	off();
	store.setGpc(false);
	await expect(guard.settled()).rejects.toThrow('teardown unconfirmed');
	expect(starts).toBe(1);
	await expect(guard.dispose()).rejects.toThrow();
});
test('immediate withdrawal cancels queued startup and disposal unsubscribes', async () => {
	const store = create();
	const guard = guardConsent({
		store,
		category: 'marketing',
		start() {
			throw Error('unexpected');
		},
		onError() {
			errors++;
		}
	});
	let errors = 0;
	store.acceptAll();
	store.setGpc(true);
	await guard.dispose();
	store.setGpc(false);
	await guard.settled();
	expect(errors).toBe(0);
});

test('SSR GPC cannot be lost on first render to a false browser flag', () => {
	const s = createConsentStore({
		region: { ...us, gpc: true },
		gpc: false,
		categories,
		storage: null
	});
	s.acceptAll();
	expect(s.getState().choices.analytics).toBe(false);
});
test('invalid sibling cannot erase a saved v2 denial', () => {
	const s = createConsentStore({
		categories,
		region: us,
		storage: {
			getItem: () =>
				JSON.stringify({
					version: 2,
					decision: {
						choices: { analytics: 'oops', marketing: false },
						decidedAt: 1
					}
				}),
			setItem() {},
			removeItem() {}
		}
	});
	expect(s.getState()).toMatchObject({
		choices: { marketing: false, analytics: false },
		needsPrompt: true
	});
});
