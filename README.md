# `@absolutejs/consent`

Regional tracking preferences for browser and server applications.

## Migrating to 0.3

- GPC blocks covered categories even after accept-all. It masks saved choices while active. The initial signal combines the browser, the supplied flag and the SSR region. Call `setGpc` when the effective signal changes. Only exclude categories from `gpcCategories` after reviewing your policy.
- A browser zone is a hint. By default only a trusted country can turn on opt-out defaults. Unknown locations require opt-in. To deliberately enable time-zone inference, set `rules.allowTimeZoneOptOut` to true. Verify your edge configuration and choose policy with counsel.
- Local storage v3 reads v2 denials and documented accept-all grants. Other past grants stay off pending a fresh choice because v2 saved defaults alongside explicit decisions. Use `needsPrompt` and `needsNotice` to render the UI. A partial decision can still need a prompt. Coordinate the upgrade across clients before writing the new storage format.
- Merge one explicit category at a time on the server and client. Use `exportDecisions()` to sync saved choices and their original timestamps and provenance. The effective state includes defaults and GPC masking, so never upload it as a grant. Reject future or malformed decisions and let denial win equal timestamps. Apply the same v2 migration to historical account data before calling `applyRemote`. Keep storage keys scoped to the signed-in account. `clear()` resets to regional defaults and does not send a denial.
- Run `absolute doctor --consent` or `absolute-doctor --consent` for static diagnostics. Use `--metadata-only` to disable installed providers.

## Browser

```ts
import {
	createConsentStore,
	guardConsent,
	readTimeZone,
	resolveRegion
} from '@absolutejs/consent';

const store = createConsentStore({
	categories: ['analytics', 'marketing'],
	region: ssrRegion ?? resolveRegion({ timeZone: readTimeZone() })
});

const analytics = guardConsent({
	store,
	category: 'analytics',
	async start(signal) {
		// Keep this module free of initialization side effects.
		const tracker = await import('./analytics');
		if (signal.aborted) return () => {};
		const session = await tracker.start({ signal });
		return () => session.stop();
	},
	onError: (phase) => console.warn('Tracker lifecycle failed', phase)
});

// Wire UI actions to store.acceptAll(), store.rejectAll() or store.decide(...).
// Apply each authenticated account update via store.applyRemote(decision).
// On unmount, await analytics.dispose().
```

The guard handles initial permission and subsequent changes. Withdrawal aborts immediately. Startup and cleanup run serially. A startup that finishes late must still return its cleanup function. A failed cleanup prevents restart and rejects `settled()` or `dispose()`. A tracker must honor its abort signal and tear down its own resources. No guard can retract an already transmitted request. A startup that never settles blocks restart and disposal.

For memory-only choices, set `storage: null`. Use `migrate` to read formats older than v2. The host must verify identity and authorize remote writes.

## Server

```ts
import {
	createDbIpCountryResolver,
	resolveRequestRegion
} from '@absolutejs/consent/server';

const geo = createDbIpCountryResolver({
	cacheDir: '.cache/geo',
	onError: console.error
});
void geo.ready();

const region = resolveRequestRegion(request.headers, {
	lookup: geo.lookup,
	// nginx: proxy_set_header X-Real-IP $remote_addr;
	trustedHeader: 'x-real-ip'
});
// { country: 'US', regime: 'opt-out', source: 'country', gpc: false }
```

Only name headers your own proxy overwrites. `X-Forwarded-For` entries left
of your trusted hops, and CDN country headers your edge does not set, are
client-controlled.

The resolver loads the newest cached database, downloads the current month
from DB-IP when the cache is missing or older than 35 days (falling back to
the previous month early in a month), indexes it in chunks that yield to the
event loop, and returns `null` until a fresh index has loaded — never blocking a request
on the network.

### Attribution

DB-IP Lite is licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Where you disclose
the lookup (for example your privacy policy), include:
`IP Geolocation by <a href="https://db-ip.com">DB-IP</a>`.

## Rules

```ts
import {
	DEFAULT_CONSENT_RULES,
	OPT_IN_REQUIRED_COUNTRIES
} from '@absolutejs/consent';

DEFAULT_CONSENT_RULES; // { fallback: 'opt-in', optOutCountries: ['US'] }
```

`OPT_IN_REQUIRED_COUNTRIES` (EEA + GB + CH) is exported for apps that choose
the inverse policy: opt-out everywhere except those countries.

## License

BSL 1.1 — see [LICENSE](./LICENSE).

## Health check

`@absolutejs/consent/health` gives a check for `@absolutejs/health` (an
optional peer) of the DB-IP database behind `createDbIpCountryResolver`:

```ts
import { createConsentHealthChecks } from '@absolutejs/consent/health';

createConsentHealthChecks({ ipCountry: geo });
```

`consent_ip_country` fails when no database has loaded (after a 5-minute
`graceMs`) or the loaded one expired, since visitors a CDN header doesn't
place then get the strictest rules. It warns while a refresh keeps failing
before expiry. It reads the resolver's new `status()`, which never starts a
download and names no address.

The resolver now starts refreshing at 80% of `refreshAfterMs`, while the
loaded database still answers, and gives up on a download after `timeoutMs`
(default 60 s).
