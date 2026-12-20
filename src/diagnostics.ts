import {
	absent,
	scanCalls,
	unknown as dynamic,
	type ImportedCall
} from '@absolutejs/doctor/source';
import type { DiagnosticsProvider, Finding } from '@absolutejs/doctor';
import { dirname, join } from 'node:path';
const pkg = '@absolutejs/consent';
const server = pkg + '/server';
const browserCalls = new Set([
	'createConsentStore',
	'resolveRegion',
	'guardConsent'
]);
const serverCalls = new Set([
	'resolveRequestRegion',
	'clientIpFromHeaders',
	'createDbIpCountryResolver'
]);
function sameInstallation(file: string) {
	try {
		return (
			Bun.resolveSync(pkg + '/manifest.json', dirname(file)) ===
			join(import.meta.dir, '../manifest.json')
		);
	} catch {
		return false;
	}
}
function inspect(call: ImportedCall): Pick<Finding, 'detail' | 'status'> {
	const issues = new Set<string>();
	const warnings = new Set<string>();
	let partial = false;
	const text = (v: unknown): v is string =>
		typeof v === 'string' && v.trim() === v && v.length > 0;
	function check(
		key: string,
		valid: (v: unknown) => boolean,
		required = false
	) {
		const v = call.literal(key);
		if (v === dynamic) partial = true;
		else if (v === absent ? required : !valid(v))
			issues.add('Invalid ' + key + '.');
	}
	function names(key: string, required = false) {
		const list = call.members?.(key, 'list');
		if (!list) {
			if (
				call.invalidList?.(key) ||
				(required && call.literal(key) === absent)
			)
				issues.add('Supply an array for ' + key + '.');
			else if (call.literal(key) === dynamic) partial = true;
			return;
		}
		const entries = new Set<string>();
		for (const item of list) {
			const v = item.literal('$self');
			if (v === dynamic) {
				partial = true;
				continue;
			}
			if (!text(v) || entries.has(v))
				issues.add('Check blank or duplicate ' + key + '.');
			else entries.add(v);
		}
		if (required && !list.length)
			issues.add('Supply nonempty ' + key + '.');
		return entries;
	}
	if (call.invalidOptions) issues.add('Supply an options object.');
	const positive = (v: unknown) =>
		typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
	if (call.method === 'applyRemote') {
		check('decidedAt', (v) => v === 0 || positive(v), true);
		const entries = call.members?.('choices', 'registry');
		if (entries) {
			if (!entries.length) issues.add('Supply consent choices.');
			for (const entry of entries) {
				const choice = entry.literal('$self');
				if (choice === dynamic) partial = true;
				else if (typeof choice !== 'boolean')
					issues.add('Use boolean consent choices.');
			}
		} else check('choices', () => false, true);
	} else if (call.name === 'guardConsent') {
		check('category', text, true);
		if (call.literal('store') !== dynamic)
			issues.add('Supply a consent store.');
		const start = call.callback?.('start');
		if (start === dynamic) partial = true;
		else if (start !== true)
			issues.add('Supply a tracker startup function.');
	} else if (call.name === 'createConsentStore') {
		const categories = names('categories', true);
		for (const k of ['gpcCategories', 'optOutCategories']) {
			const list = names(k);
			if (
				categories &&
				list &&
				!partial &&
				[...list].some((c) => !categories.has(c))
			)
				issues.add('Use only declared categories in ' + k + '.');
			if (k === 'gpcCategories' && list?.size === 0 && !partial)
				warnings.add('No categories honor GPC.');
		}
		check('gpc', (v) => typeof v === 'boolean');
		check('storageKey', text);
		if (call.objectLiteral?.('region'))
			check(
				'region.regime',
				(v) => v === 'opt-in' || v === 'opt-out',
				true
			);
		else check('region', () => false, true);
	} else if (call.name === 'createDbIpCountryResolver') {
		check('cacheDir', text, true);
		check('refreshAfterMs', positive);
	} else {
		if (call.from === server) {
			check('trustedProxyHops', (v) => v === 0 || positive(v));
			check('trustedHeader', text);
			const headers = names('countryHeaders');
			if (
				headers?.size ||
				call.literal('trustedHeader') !== absent ||
				positive(call.literal('trustedProxyHops'))
			)
				warnings.add(
					'Verify that the edge overwrites trusted headers and the proxy hop count is exact.'
				);
		}
		if (call.name !== 'clientIpFromHeaders') {
			check('rules.allowTimeZoneOptOut', (v) => typeof v === 'boolean');
			if (call.literal('rules.allowTimeZoneOptOut') === true)
				warnings.add(
					'Time zone inference can enable tracking without a trusted country.'
				);
			check('rules.fallback', (v) => v === 'opt-in' || v === 'opt-out');
			if (call.literal('rules.fallback') === 'opt-out')
				warnings.add(
					'Review the opt-out fallback for unlisted locations.'
				);
		}
	}
	if (issues.size) return { status: 'fail', detail: [...issues].join(' ') };
	if (warnings.size)
		return { status: 'warn', detail: [...warnings].join(' ') };
	return partial
		? {
				status: 'skip',
				detail: 'Dynamic Consent inputs require runtime verification.'
			}
		: {
				status: 'ok',
				detail: 'Static Consent settings checked. Test withdrawal in the running app.'
			};
}
const provider: DiagnosticsProvider = {
	contract: 1,
	check(ctx) {
		const findings: Finding[] = [];
		const scan = scanCalls(
			ctx.root,
			(code) => code.includes(pkg),
			(call, { id, label, file }) => {
				if (
					!(call.from === pkg
						? browserCalls.has(call.name)
						: call.from === server && serverCalls.has(call.name))
				)
					return;
				if (findings.length >= 96) return false;
				const result = sameInstallation(call.importFile ?? file)
					? inspect(call)
					: {
							status: 'skip' as const,
							detail: 'Check this Consent installation from its own project root.'
						};
				findings.push({
					id,
					label:
						label.slice(-60) +
						' ' +
						call.name +
						(call.method ? '.' + call.method : ''),
					...result
				});
			},
			ctx.signal,
			{
				followImports: true,
				methods: new Set(['applyRemote']),
				optionsArguments: new Map(
					['resolveRequestRegion', 'clientIpFromHeaders'].map((k) => [
						JSON.stringify([server, k]),
						1
					])
				)
			}
		);
		if (
			scan.truncated ||
			scan.skipped ||
			scan.configIssues ||
			scan.presetWarning ||
			findings.length >= 96
		)
			findings.push({
				id: 'partial',
				label: 'Consent discovery',
				status: 'warn',
				detail: 'Scan may be incomplete. Review source size, syntax and aliases.'
			});
		if (!findings.length && ctx.scope !== 'quick')
			findings.push({
				id: 'wiring',
				label: 'Consent wiring',
				status: 'skip',
				detail: 'No supported Consent calls found.'
			});
		return findings;
	}
};
export default provider;
