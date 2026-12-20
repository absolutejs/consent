import type { RegionResolution } from './regions';

export type ConsentChoices<Category extends string> = Record<Category, boolean>;

/** The subset of the Web Storage API the store needs. */
export type ConsentStorage = {
	getItem: (key: string) => string | null;
	removeItem: (key: string) => void;
	setItem: (key: string, value: string) => void;
};

export type ConsentProvenance = {
	source: 'accept-all' | 'reject-all' | 'custom';
	region: RegionResolution;
	gpc: boolean;
};

export type ConsentDecision<Category extends string> = {
	choices: Partial<ConsentChoices<Category>>;
	/** Epoch milliseconds; the newer of a local and a remote decision wins. */
	decidedAt: number;
	provenance?: ConsentProvenance;
};

export type ConsentState<Category extends string> = {
	choices: ConsentChoices<Category>;
	/** At least one category has an explicit decision. Other categories can still need a prompt. */
	decided: boolean;
	decidedAt: number | null;
	/** Absent for historical choices whose origin was not recorded. */
	provenance?: ConsentProvenance;
	/** Effective Global Privacy Control signal. */
	gpc: boolean;
	/** Opt-out region, undecided: show a non-blocking notice with a way to
	 *  opt out. False after the visitor dismisses it. */
	needsNotice: boolean;
	/** Opt-in region, undecided: ask before anything optional runs. */
	needsPrompt: boolean;
	region: RegionResolution;
};

export type ConsentStoreOptions<Category extends string> = {
	categories: readonly Category[];
	gpc?: boolean;
	/** Categories blocked whenever GPC is active, including saved grants.
	 *  Defaults to every category. */
	gpcCategories?: readonly Category[];
	/** Categories that default on in opt-out regions. Others stay off until
	 *  chosen everywhere (e.g. advertising, which several US states treat
	 *  as "sharing" with its own disclosure rules). Defaults to every
	 *  category. */
	optOutCategories?: readonly Category[];
	/** Reads a decision persisted by an earlier storage format. */
	migrate?: (raw: unknown) => ConsentDecision<Category> | null;
	now?: () => number;
	region: RegionResolution & { gpc?: boolean };
	/** Pass null to keep decisions in memory only. */
	storage?: ConsentStorage | null;
	storageKey?: string;
};

type Listener<Category extends string> = (
	state: ConsentState<Category>
) => void;

const STORAGE_VERSION = 3;
const DEFAULT_STORAGE_KEY = 'absolute-consent';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const validProvenance = (value: unknown): value is ConsentProvenance => {
	if (!isRecord(value) || !isRecord(value.region)) return false;
	const { region } = value;

	return (
		(value.source === 'accept-all' ||
			value.source === 'reject-all' ||
			value.source === 'custom') &&
		typeof value.gpc === 'boolean' &&
		(region.country === null || typeof region.country === 'string') &&
		(region.regime === 'opt-in' || region.regime === 'opt-out') &&
		(region.source === 'country' ||
			region.source === 'timezone' ||
			region.source === 'unknown')
	);
};

const defaultStorage = () => {
	try {
		return typeof localStorage === 'undefined' ? null : localStorage;
	} catch {
		return null;
	}
};

export const createConsentStore = <Category extends string>({
	categories,
	gpc,
	gpcCategories = categories,
	migrate,
	now = Date.now,
	optOutCategories = categories,
	region,
	storage = defaultStorage(),
	storageKey = DEFAULT_STORAGE_KEY
}: ConsentStoreOptions<Category>) => {
	const initialGpc =
		gpc === true || readGpc() || ('gpc' in region && region.gpc === true);
	const keys = [...categories];
	const unique = new Set<string>(keys);
	function validateList(list: readonly string[]) {
		if (
			!Array.isArray(list) ||
			list.some(
				(k) =>
					typeof k !== 'string' ||
					!k.trim() ||
					k !== k.trim() ||
					!unique.has(k) ||
					['__proto__', 'constructor', 'prototype'].includes(k)
			) ||
			new Set(list).size !== list.length
		)
			throw TypeError('Invalid or duplicate consent category');
	}
	validateList(categories);
	validateList(gpcCategories);
	validateList(optOutCategories);
	if (
		!keys.length ||
		typeof storageKey !== 'string' ||
		!storageKey.trim() ||
		(gpc !== undefined && typeof gpc !== 'boolean')
	)
		throw TypeError('Invalid consent configuration');
	const covered = new Set(gpcCategories),
		defaults = new Set(optOutCategories);
	const clock = () => {
		const value = now();
		if (!Number.isSafeInteger(value) || value < 0)
			throw TypeError('Invalid consent clock');
		return value;
	};
	const validTime = (value: unknown, at: number): value is number =>
		typeof value === 'number' &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value <= at;
	const snapshotRegion = (r: RegionResolution) => {
		if (
			!validProvenance({ region: r, gpc: false, source: 'custom' }) ||
			(r.regime === 'opt-out' &&
				(r.source === 'unknown' ||
					!r.country ||
					!/^[A-Z]{2}$/.test(r.country) ||
					['XX', 'ZZ'].includes(r.country)))
		)
			throw TypeError('Invalid consent region');
		return Object.freeze({
			country: r.country,
			source: r.source,
			regime: r.regime
		});
	};
	let currentRegion = snapshotRegion(region);
	let currentGpc = initialGpc;
	let noticeAt: number | null = null;
	const decisions = new Map<Category, ConsentDecision<Category>>();
	const pending = new Set<Category>();
	const listeners = new Set<Listener<Category>>();
	function parse(value: unknown, at: number, stored = false) {
		if (
			!isRecord(value) ||
			!isRecord(value.choices) ||
			!validTime(value.decidedAt, at)
		)
			return null;
		if (
			value.provenance !== undefined &&
			!validProvenance(value.provenance)
		)
			return null;
		const provenance = value.provenance as ConsentProvenance | undefined;
		const choices: Partial<ConsentChoices<Category>> = {};
		for (const [key, item] of Object.entries(value.choices)) {
			if (!unique.has(key)) {
				if (stored) continue;
				return null;
			}
			if (
				typeof item !== 'boolean' ||
				(provenance?.source === 'accept-all' && !item) ||
				(provenance?.source === 'reject-all' && item)
			)
				return null;
			choices[key as Category] = item;
		}
		if (!Object.keys(choices).length) return null;
		const decision: ConsentDecision<Category> = {
			choices,
			decidedAt: value.decidedAt
		};
		if (provenance)
			decision.provenance = Object.freeze({
				source: provenance.source,
				gpc: provenance.gpc,
				region: Object.freeze({
					country: provenance.region.country,
					source: provenance.region.source,
					regime: provenance.region.regime
				})
			});
		return decision;
	}
	// Store only explicit choices. Never sync defaults or temporary GPC masking.
	function merge(decision: ConsentDecision<Category>, legacy = false) {
		let changed = false;
		for (const category of keys) {
			if (!Object.hasOwn(decision.choices, category)) continue;
			const choice = decision.choices[category]!;
			if (
				legacy &&
				choice &&
				decision.provenance?.source !== 'accept-all'
			) {
				pending.add(category);
				continue;
			}
			const previous = decisions.get(category);
			if (
				previous &&
				(previous.decidedAt > decision.decidedAt ||
					(previous.decidedAt === decision.decidedAt &&
						(choice || !previous.choices[category])))
			)
				continue;
			decisions.set(
				category,
				Object.freeze({
					...decision,
					choices: Object.freeze({ [category]: choice }) as Partial<
						ConsentChoices<Category>
					>
				})
			);
			pending.delete(category);
			changed = true;
		}
		return changed;
	}
	const exportDecisions = () =>
		keys.flatMap((category) => {
			const value = decisions.get(category);
			return value ? [value] : [];
		});
	function restore() {
		const raw = storage?.getItem(storageKey);
		if (!raw) return;
		const data: unknown = JSON.parse(raw);
		const at = clock();
		if (isRecord(data) && data.version === STORAGE_VERSION) {
			if (Array.isArray(data.pending))
				for (const key of keys)
					if (data.pending.includes(key)) pending.add(key);
			if (Array.isArray(data.decisions))
				for (const value of data.decisions) {
					const decision = parse(value, at, true);
					if (decision) merge(decision);
				}
			if (validTime(data.noticeAt, at)) noticeAt = data.noticeAt;
		} else if (isRecord(data) && data.version === 2) {
			// A v2 custom choice also contained defaults. Preserve denials even
			// if a sibling category or the old provenance is malformed.
			if (isRecord(data.decision) && isRecord(data.decision.choices)) {
				const old = data.decision;
				const documented =
					validProvenance(old.provenance) &&
					old.provenance.source === 'accept-all' &&
					Object.values(data.decision.choices).every(
						(choice) => choice === true
					);
				for (const key of keys) {
					const choice = data.decision.choices[key];
					if (choice === undefined) continue;
					const value = {
						choices: { [key]: choice },
						decidedAt: old.decidedAt,
						provenance: documented ? old.provenance : undefined
					};
					const decision = parse(value, at, true);
					if (decision) merge(decision, true);
					else pending.add(key);
				}
			}
			if (validTime(data.noticeAt, at)) noticeAt = data.noticeAt;
		} else if (migrate) {
			const decision = parse(migrate(data), at, true);
			if (decision) merge(decision, true);
		}
	}
	try {
		restore();
	} catch {
		/* Malformed data or unavailable storage cannot grant an explicit choice. */
	}
	function compute(): ConsentState<Category> {
		const choices = {} as ConsentChoices<Category>;
		let latest: ConsentDecision<Category> | undefined;
		let needsPrompt = false,
			needsNotice = false;
		for (const key of keys) {
			const item = decisions.get(key);
			if (item && (!latest || item.decidedAt > latest.decidedAt))
				latest = item;
			const defaultOn =
				currentRegion.regime === 'opt-out' &&
				defaults.has(key) &&
				!pending.has(key);
			choices[key] =
				!(currentGpc && covered.has(key)) &&
				(item?.choices[key] ?? defaultOn);
			if (!item) {
				if (pending.has(key) || currentRegion.regime === 'opt-in')
					needsPrompt = true;
				else if (defaultOn && noticeAt === null) needsNotice = true;
			}
		}
		return Object.freeze({
			choices: Object.freeze(choices),
			decided: !!latest,
			decidedAt: latest?.decidedAt ?? null,
			provenance: latest?.provenance,
			region: currentRegion,
			gpc: currentGpc,
			needsPrompt,
			needsNotice: !needsPrompt && needsNotice
		});
	}
	let state = compute();
	function emit() {
		state = compute();
		const errors: unknown[] = [];
		for (const listener of [...listeners]) {
			try {
				listener(state);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length)
			throw new AggregateError(errors, 'Consent subscriber failure');
	}
	function save() {
		try {
			storage?.setItem(
				storageKey,
				JSON.stringify({
					version: STORAGE_VERSION,
					noticeAt,
					decisions: exportDecisions(),
					pending: [...pending]
				})
			);
		} catch {
			/* Keep the in-memory decision. */
		}
		emit();
	}
	function decide(
		choices: Partial<ConsentChoices<Category>>,
		source: ConsentProvenance['source'] = 'custom'
	) {
		const at = clock();
		const decision = parse(
			{
				choices,
				decidedAt: at,
				provenance: { source, region: currentRegion, gpc: currentGpc }
			},
			at
		);
		if (!decision) throw TypeError('Invalid consent choices');
		if (merge(decision)) save();
	}
	function all(value: boolean) {
		const choices: Partial<ConsentChoices<Category>> = {};
		for (const key of keys) choices[key] = value;
		decide(choices, value ? 'accept-all' : 'reject-all');
	}
	return {
		acceptAll: () => all(true),
		rejectAll: () => all(false),
		decide: (choices: Partial<ConsentChoices<Category>>) => decide(choices),
		/** Export each explicit category with its own time and provenance for account sync. */
		exportDecisions,
		applyRemote: (value: ConsentDecision<Category>) => {
			const decision = parse(value, clock());
			if (!decision || !merge(decision)) return false;
			save();
			return true;
		},
		clear: () => {
			decisions.clear();
			pending.clear();
			noticeAt = null;
			try {
				storage?.removeItem(storageKey);
			} catch {
				/* Storage is unavailable. */
			}
			emit();
		},
		dismissNotice: () => {
			noticeAt = clock();
			save();
		},
		getState: () => state,
		setGpc: (value: boolean) => {
			if (typeof value !== 'boolean')
				throw TypeError('Invalid GPC signal');
			currentGpc = value;
			emit();
		},
		setRegion: (next: RegionResolution) => {
			currentRegion = snapshotRegion(next);
			emit();
		},
		subscribe: (listener: Listener<Category>) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		}
	};
};

export type ConsentStore<Category extends string> = ReturnType<
	typeof createConsentStore<Category>
>;

/** Reads `navigator.globalPrivacyControl`; false when unavailable (SSR). */
export const readGpc = (
	source: object | undefined = typeof navigator === 'undefined'
		? undefined
		: navigator
) =>
	source !== undefined &&
	'globalPrivacyControl' in source &&
	source.globalPrivacyControl === true;

/** The browser's IANA zone, or null when Intl cannot resolve one. */
export const readTimeZone = () => {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
	} catch {
		return null;
	}
};
