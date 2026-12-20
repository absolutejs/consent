import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const bundle = await readFile(new URL('../dist/index.js', import.meta.url));
const browser = await chromium.launch({
	executablePath: process.env.CHROME_BIN
});
try {
	const page = await browser.newPage();
	let requests = 0;
	await page.route('**/*', async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/consent.js')
			return route.fulfill({
				contentType: 'text/javascript',
				body: bundle
			});
		if (path === '/analytics') {
			requests++;
			return route.fulfill({ body: 'ok' });
		}
		return route.fulfill({
			contentType: 'text/html',
			body: '<!doctype html><title>Consent</title>'
		});
	});
	await page.addInitScript(() =>
		Object.defineProperty(navigator, 'globalPrivacyControl', {
			value: true
		})
	);
	await page.goto('https://consent.invalid/');
	await page.evaluate(async () => {
		const c = await import('/consent.js');
		const store = c.createConsentStore({
			categories: ['analytics'],
			region: c.resolveRegion({ country: 'US' })
		});
		store.acceptAll();
	});
	await page.reload();
	const result = await page.evaluate(async () => {
		const c = await import('/consent.js');
		const store = c.createConsentStore({
			categories: ['analytics'],
			region: c.resolveRegion({ country: 'US' })
		});
		const events = [];
		const guard = c.guardConsent({
			store,
			category: 'analytics',
			async start(signal) {
				events.push('start');
				signal.addEventListener('abort', () => events.push('abort'));
				await fetch('/analytics', { signal });
				return () => events.push('stop');
			}
		});
		await guard.settled();
		const before = events.length;
		const saved = store.exportDecisions()[0].choices.analytics;
		store.setGpc(false);
		await guard.settled();
		store.setGpc(true);
		await guard.dispose();
		return { before, saved, events };
	});
	assert.deepEqual(result, {
		before: 0,
		saved: true,
		events: ['start', 'abort', 'stop']
	});
	assert.equal(requests, 1);
	console.log(
		'Chromium verified storage, GPC, activation, withdrawal and cleanup'
	);
} finally {
	await browser.close();
}
