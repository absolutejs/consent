/**
 * `@absolutejs/consent/health` — a health check, for `@absolutejs/health`,
 * of the DB-IP country database behind `createDbIpCountryResolver`.
 *
 *   const geo = createDbIpCountryResolver({ cacheDir: '.cache/geo' });
 *   const checker = createHealthChecker({
 *     checks: createConsentHealthChecks({ ipCountry: geo }),
 *   });
 *
 * Without a database, every visitor a CDN header doesn't place gets no
 * country, so the strictest rules (opt-in everywhere). That is safe but
 * wrong for most visitors, and nothing else says it happened. The check
 * never starts a download and never names an address.
 */
import type {
	CheckResult,
	HealthCheckDefinition,
	HealthDescription
} from '@absolutejs/health';
import type { DbIpResolverStatus } from './server';

export type ConsentHealthOptions = {
	/** The resolver from `createDbIpCountryResolver`. */
	ipCountry?: { status: () => DbIpResolverStatus };
	/** After the checks are created, how long a database still loading
	 *  passes. Default 5 min (the first download can take a while). */
	graceMs?: number;
	/** Suggested status page heading, for a check you make public. */
	group?: string;
	/** Change the check's title, impact, audience, group or summary. */
	describe?: Partial<HealthDescription>;
	/** Clock, for tests. */
	now?: () => number;
};

const DAY = 86_400_000;
const days = (ms: number) => {
	const count = Math.max(1, Math.round(ms / DAY));
	return `${count} ${count === 1 ? 'day' : 'days'}`;
};

export const createConsentHealthChecks = (
	options: ConsentHealthOptions = {}
): HealthCheckDefinition[] => {
	const now = options.now ?? Date.now;
	const startedAt = now();
	const graceMs = options.graceMs ?? 5 * 60_000;
	const audience = options.describe?.audience ?? 'team';
	const verdict = (
		status: CheckResult['status'],
		message: string,
		observed: Record<string, unknown>
	): CheckResult => ({ message, observed, status });
	const resolver = options.ipCountry;
	if (!resolver) return [];
	return [
		{
			check: () => {
				const status = resolver.status();
				const observed = {
					failuresInRow: status.failuresInRow,
					lastFailure: status.lastFailure,
					loadedAt: status.loadedAt
				};
				const why = status.lastFailure
					? ` (${status.lastFailure})`
					: '';
				if (status.loadedAt === null)
					return now() - startedAt < graceMs &&
						status.failuresInRow === 0
						? verdict(
								'pass',
								'The IP country database is loading',
								observed
							)
						: verdict(
								'fail',
								`No IP country database has loaded${why}, so visitors get the strictest consent rules`,
								observed
							);
				const age = now() - status.loadedAt;
				if (!status.answering)
					return verdict(
						'fail',
						`The IP country database expired ${days(age - status.refreshAfterMs)} ago${why}, so visitors get the strictest consent rules`,
						observed
					);
				if (status.failuresInRow > 0)
					return verdict(
						'warn',
						`Refreshing the IP country database failed${why}; the loaded one is ${days(age)} old and expires in ${days(status.refreshAfterMs - age)}`,
						observed
					);
				return verdict(
					'pass',
					'The IP country database is loaded',
					observed
				);
			},
			describe: {
				impact: 'degraded',
				summary:
					'The DB-IP country database is missing or expired, so visitors a CDN header does not place get the strictest consent rules (opt-in) wherever they are.',
				title: 'Consent IP country database',
				...(options.group &&
					audience === 'public' && { group: options.group }),
				...options.describe,
				audience,
				source: '@absolutejs/consent'
			},
			kind: 'readiness',
			name: 'consent_ip_country'
		}
	];
};
