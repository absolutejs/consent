import {
	mkdir,
	readdir,
	readFile,
	rename,
	stat,
	writeFile
} from 'node:fs/promises';
import { join } from 'node:path';
import { pid } from 'node:process';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import {
	type ConsentRules,
	DEFAULT_CONSENT_RULES,
	normalizeCountry,
	resolveRegion
} from './regions';

type HeaderSource = { get: (name: string) => string | null };

/** Country headers set by common CDNs. Only pass a header your edge proxy
 *  always overwrites; a client can send any of these itself. */
export const CDN_COUNTRY_HEADERS: readonly string[] = [
	'cf-ipcountry',
	'cloudfront-viewer-country',
	'x-vercel-ip-country',
	'fastly-geo-country-code'
];

/** `Sec-GPC: 1` is the Global Privacy Control request signal. */
export const readGpcHeader = (headers: HeaderSource) =>
	headers
		.get('sec-gpc')
		?.split(',')
		.some((v) => v.trim() === '1') ?? false;

export const countryFromHeaders = (
	headers: HeaderSource,
	trustedHeaders: readonly string[]
) => {
	for (const name of trustedHeaders) {
		const country = normalizeCountry(headers.get(name));
		if (country) return country;
	}

	return null;
};

export type ClientIpOptions = {
	/** A header your proxy sets to the connecting address, overwriting any
	 *  client value (nginx `proxy_set_header X-Real-IP $remote_addr`). */
	trustedHeader?: string;
	/** Proxies that append to X-Forwarded-For. The client address is this
	 *  many entries from the right; entries further left are client-supplied. */
	trustedProxyHops?: number;
};

/** The visitor address as reported by trusted proxies, or null. */
export const clientIpFromHeaders = (
	headers: HeaderSource,
	{ trustedHeader, trustedProxyHops = 0 }: ClientIpOptions
) => {
	if (!Number.isSafeInteger(trustedProxyHops) || trustedProxyHops < 0)
		throw TypeError('Expected a nonnegative integer trustedProxyHops');
	if (trustedHeader) {
		const value = headers.get(trustedHeader)?.trim();
		if (value) return isIP(value) ? value : null;
	}
	if (trustedProxyHops < 1) return null;
	const chain = (headers.get('x-forwarded-for') ?? '')
		.split(',')
		.map((entry) => entry.trim());
	if (
		chain.length < trustedProxyHops ||
		chain.slice(-trustedProxyHops).some((ip) => !isIP(ip))
	)
		return null;
	return chain.at(-trustedProxyHops) ?? null;
};

const IPV4_OCTETS = 4;
const OCTET_MAX = 255;
const OCTET_BITS = 8;
const IPV6_GROUPS = 8;
const GROUP_BITS = 16n;
const GROUP_MAX = 0xffff;
const HEX = 16;
const DECIMAL = 10;
const NOT_FOUND = -1;
const IPV4_BITS = 32n;
const MAPPED_MARKER = 0xffffn;
const IPV4_MAPPED_PREFIX = MAPPED_MARKER << IPV4_BITS;
const IPV4_SPACE = 1n << IPV4_BITS;
const COMPRESSED_HALVES = 2;
const ZERO_ADDRESS = 0n;

export const parseIpv4 = (value: string) => {
	const parts = value.split('.');
	if (parts.length !== IPV4_OCTETS) return null;
	let result = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const octet = parseInt(part, DECIMAL);
		if (octet > OCTET_MAX) return null;
		result = result * (1 << OCTET_BITS) + octet;
	}

	return result;
};

const parseGroups = (section: string) => {
	if (section === '') return [];
	const groups: number[] = [];
	for (const group of section.split(':')) {
		if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
		groups.push(parseInt(group, HEX));
	}

	return groups;
};

export const parseIpv6 = (input: string) => {
	let value = input.trim().replace(/^\[|\]$/g, '');
	const zone = value.indexOf('%');
	if (zone >= 0) value = value.slice(0, zone);
	// Rewrite a trailing dotted IPv4 (`::ffff:1.2.3.4`) as two hex groups.
	const lastColon = value.lastIndexOf(':');
	const embedded = value.slice(lastColon + 1);
	if (embedded.includes('.')) {
		const ipv4 = parseIpv4(embedded);
		if (ipv4 === null) return null;
		const high = Math.floor(ipv4 / (GROUP_MAX + 1)).toString(HEX);
		const low = (ipv4 % (GROUP_MAX + 1)).toString(HEX);
		value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
	}
	const halves = value.split('::');
	if (halves.length > COMPRESSED_HALVES) return null;
	const head = parseGroups(halves[0] ?? '');
	const rest =
		halves.length === COMPRESSED_HALVES ? parseGroups(halves[1] ?? '') : [];
	if (head === null || rest === null) return null;
	const explicit = head.length + rest.length;
	if (halves.length === 1 && explicit !== IPV6_GROUPS) return null;
	if (halves.length === COMPRESSED_HALVES && explicit >= IPV6_GROUPS)
		return null;
	const groups = [
		...head,
		...Array<number>(IPV6_GROUPS - explicit).fill(0),
		...rest
	];

	return groups.reduce(
		(total, group) => (total << GROUP_BITS) + BigInt(group),
		ZERO_ADDRESS
	);
};

/* Compact tables. The first version kept IPv6 bounds as BigInt arrays,
 * codes as strings and the whole CSV split into ~700k line strings: about
 * 220 MB resident for the full database. Bounds now live in typed arrays
 * (IPv6 as high/low 64-bit halves), codes as two packed letters, and the
 * text is scanned in place. */
const CODE_SHIFT = 8;
const HALF_BITS = 64n;
const HALF_WIDTH = 64;
const INITIAL_ROWS = 1024;
const GROWTH = 2;

const packCode = (country: string) =>
	(country.charCodeAt(0) << CODE_SHIFT) | country.charCodeAt(1);

const unpackCode = (packed: number | undefined) =>
	packed === undefined
		? null
		: String.fromCharCode(packed >> CODE_SHIFT, packed & OCTET_MAX);

const highHalf = (value: bigint) => value >> HALF_BITS;
const lowHalf = (value: bigint) => BigInt.asUintN(HALF_WIDTH, value);

/* Columns grow by doubling, so building makes no per-row objects. */
type WordColumn = { data: Uint32Array; length: number };
type CodeColumn = { data: Uint16Array; length: number };
type HalfColumn = { data: BigUint64Array; length: number };

const wordColumn = (rows: number): WordColumn => ({
	data: new Uint32Array(rows),
	length: 0
});
const codeColumn = (rows: number): CodeColumn => ({
	data: new Uint16Array(rows),
	length: 0
});
const halfColumn = (rows: number): HalfColumn => ({
	data: new BigUint64Array(rows),
	length: 0
});

const pushWord = (column: WordColumn, value: number) => {
	if (column.length === column.data.length) {
		const next = new Uint32Array(column.data.length * GROWTH);
		next.set(column.data);
		column.data = next;
	}
	column.data[column.length] = value;
	column.length += 1;
};
const pushCode = (column: CodeColumn, value: number) => {
	if (column.length === column.data.length) {
		const next = new Uint16Array(column.data.length * GROWTH);
		next.set(column.data);
		column.data = next;
	}
	column.data[column.length] = value;
	column.length += 1;
};
const pushHalf = (column: HalfColumn, value: bigint) => {
	if (column.length === column.data.length) {
		const next = new BigUint64Array(column.data.length * GROWTH);
		next.set(column.data);
		column.data = next;
	}
	column.data[column.length] = value;
	column.length += 1;
};

const searchIpv4 = (starts: Uint32Array, ends: Uint32Array, target: number) => {
	let low = 0;
	let high = starts.length - 1;
	while (low <= high) {
		const middle = (low + high) >>> 1;
		if (target < (starts[middle] ?? 0)) high = middle - 1;
		else if (target > (ends[middle] ?? 0)) low = middle + 1;
		else return middle;
	}

	return NOT_FOUND;
};

type Half = { high: bigint; low: bigint };

/* 128-bit compare from 64-bit halves: -1, 0 or 1. */
const compareHalves = (left: Half, right: Half) => {
	if (left.high !== right.high) return left.high < right.high ? NOT_FOUND : 1;
	if (left.low === right.low) return 0;

	return left.low < right.low ? NOT_FOUND : 1;
};

type Ipv6Columns = {
	endHigh: BigUint64Array;
	endLow: BigUint64Array;
	startHigh: BigUint64Array;
	startLow: BigUint64Array;
};

const halfAt = (high: BigUint64Array, low: BigUint64Array, row: number) => {
	const half: Half = {
		high: high[row] ?? ZERO_ADDRESS,
		low: low[row] ?? ZERO_ADDRESS
	};

	return half;
};

const searchIpv6 = (table: Ipv6Columns, address: bigint) => {
	const target: Half = { high: highHalf(address), low: lowHalf(address) };
	let low = 0;
	let high = table.startHigh.length - 1;
	while (low <= high) {
		const middle = (low + high) >>> 1;
		if (
			compareHalves(
				target,
				halfAt(table.startHigh, table.startLow, middle)
			) < 0
		)
			high = middle - 1;
		else if (
			compareHalves(target, halfAt(table.endHigh, table.endLow, middle)) >
			0
		)
			low = middle + 1;
		else return middle;
	}

	return NOT_FOUND;
};

type Ipv4Builder = { codes: CodeColumn; ends: WordColumn; starts: WordColumn };
type Ipv6Builder = {
	codes: CodeColumn;
	endHigh: HalfColumn;
	endLow: HalfColumn;
	startHigh: HalfColumn;
	startLow: HalfColumn;
};

const createIndexBuilder = () => {
	const ipv4Rows: Ipv4Builder = {
		codes: codeColumn(INITIAL_ROWS),
		ends: wordColumn(INITIAL_ROWS),
		starts: wordColumn(INITIAL_ROWS)
	};
	const ipv6Rows: Ipv6Builder = {
		codes: codeColumn(INITIAL_ROWS),
		endHigh: halfColumn(INITIAL_ROWS),
		endLow: halfColumn(INITIAL_ROWS),
		startHigh: halfColumn(INITIAL_ROWS),
		startLow: halfColumn(INITIAL_ROWS)
	};
	const add = (line: string) => {
		const [start = '', end = '', code = ''] = line.trim().split(',');
		const country = normalizeCountry(code.replaceAll('"', ''));
		if (!country) return;
		const from = start.replaceAll('"', '');
		const upper = end.replaceAll('"', '');
		if (from.includes(':')) {
			const low = parseIpv6(from);
			const high = parseIpv6(upper);
			if (low === null || high === null) return;
			pushHalf(ipv6Rows.startHigh, highHalf(low));
			pushHalf(ipv6Rows.startLow, lowHalf(low));
			pushHalf(ipv6Rows.endHigh, highHalf(high));
			pushHalf(ipv6Rows.endLow, lowHalf(high));
			pushCode(ipv6Rows.codes, packCode(country));

			return;
		}
		const low = parseIpv4(from);
		const high = parseIpv4(upper);
		if (low === null || high === null) return;
		pushWord(ipv4Rows.starts, low);
		pushWord(ipv4Rows.ends, high);
		pushCode(ipv4Rows.codes, packCode(country));
	};
	const finish = () => {
		const ipv4Codes = ipv4Rows.codes.data.slice(0, ipv4Rows.codes.length);
		const ipv4Starts = ipv4Rows.starts.data.slice(
			0,
			ipv4Rows.starts.length
		);
		const ipv4Ends = ipv4Rows.ends.data.slice(0, ipv4Rows.ends.length);
		const ipv6Codes = ipv6Rows.codes.data.slice(0, ipv6Rows.codes.length);
		const ipv6: Ipv6Columns = {
			endHigh: ipv6Rows.endHigh.data.slice(0, ipv6Rows.endHigh.length),
			endLow: ipv6Rows.endLow.data.slice(0, ipv6Rows.endLow.length),
			startHigh: ipv6Rows.startHigh.data.slice(
				0,
				ipv6Rows.startHigh.length
			),
			startLow: ipv6Rows.startLow.data.slice(0, ipv6Rows.startLow.length)
		};
		const lookupV4 = (address: number) =>
			unpackCode(ipv4Codes[searchIpv4(ipv4Starts, ipv4Ends, address)]);

		return {
			size: ipv4Codes.length + ipv6Codes.length,
			/** Country for an IPv4/IPv6 address string, or null if unlisted. */
			lookup: (address: string) => {
				const ipv4Address = parseIpv4(address.trim());
				if (ipv4Address !== null) return lookupV4(ipv4Address);
				const ipv6Address = parseIpv6(address);
				if (ipv6Address === null) return null;
				const mapped = ipv6Address - IPV4_MAPPED_PREFIX;
				if (mapped >= ZERO_ADDRESS && mapped < IPV4_SPACE)
					return lookupV4(parseInt(mapped.toString(HEX), HEX));

				return unpackCode(ipv6Codes[searchIpv6(ipv6, ipv6Address)]);
			}
		};
	};

	return { add, finish };
};

/* Calls `visit` for each line of `text` from `from`, without splitting the
 * whole text into an array; returns where it stopped (after `limit` lines
 * or at the end). */
const eachLine = (
	text: string,
	from: number,
	limit: number,
	visit: (line: string) => void
) => {
	let position = from;
	for (let count = 0; count < limit && position < text.length; count += 1) {
		const newline = text.indexOf('\n', position);
		const stop = newline === NOT_FOUND ? text.length : newline;
		visit(text.slice(position, stop));
		position = stop + 1;
	}

	return position;
};

/** Builds an in-memory IP→country index from DB-IP's country CSV
 *  (`start,end,CC` rows, ascending, IPv4 then IPv6). Synchronous; prefer
 *  {@link buildIpCountryIndex} for a full database inside a server. */
export const createIpCountryIndex = (csv: string) => {
	const builder = createIndexBuilder();
	eachLine(csv, 0, Number.POSITIVE_INFINITY, builder.add);

	return builder.finish();
};

const DEFAULT_CHUNK_LINES = 5_000;

/** Same as {@link createIpCountryIndex} but yields to the event loop
 *  between chunks, so indexing the full ~700k-row database (about 2s of
 *  CPU) never stalls in-flight requests. */
export const buildIpCountryIndex = async (
	csv: string,
	chunkLines = DEFAULT_CHUNK_LINES
) => {
	const builder = createIndexBuilder();
	let lines = 1;
	for (
		let newline = csv.indexOf('\n');
		newline !== NOT_FOUND;
		newline = csv.indexOf('\n', newline + 1)
	)
		lines += 1;
	let position = 0;
	const chunks = Array.from(
		{ length: Math.ceil(lines / chunkLines) },
		(_, chunk) => chunk
	);
	await chunks.reduce(
		(previous) =>
			previous.then(async () => {
				position = eachLine(csv, position, chunkLines, builder.add);
				// Let queued requests run between chunks.
				await sleep(0);
			}),
		Promise.resolve()
	);

	return builder.finish();
};

export type IpCountryIndex = ReturnType<typeof createIpCountryIndex>;

export type DbIpResolverOptions = {
	/** Directory for the downloaded monthly database. */
	cacheDir: string;
	fetch?: typeof fetch;
	/** Reported whenever a download or parse fails; lookups return null
	 *  until a database loads. */
	onError?: (error: unknown) => void;
	now?: () => number;
	/** Re-download once the cached file is older than this. */
	refreshAfterMs?: number;
	/** Give up on a download that hasn't finished in this long, so a hung
	 *  connection can't stop refreshes for good. Default 60 s. */
	timeoutMs?: number;
};

/** What the resolver has loaded and how its downloads are going, for a
 *  health check (`@absolutejs/consent/health`). */
export type DbIpResolverStatus = {
	/** Whether a database is loaded and within `refreshAfterMs`. */
	answering: boolean;
	/** When the loaded database was published (its file time), or null. */
	loadedAt: number | null;
	refreshAfterMs: number;
	lastAttemptAt: number | null;
	/** Loads or downloads that failed since the last one that worked. */
	failuresInRow: number;
	lastFailureAt: number | null;
	/** Why the last one failed, in the resolver's own words. */
	lastFailure: string | null;
};

const DAY_MS = 86_400_000;
const DEFAULT_REFRESH_DAYS = 35;
const DEFAULT_TIMEOUT_MS = 60_000;
/* Start replacing the database at this share of refreshAfterMs, while the
 * loaded one still answers, so a failed download has time to be retried
 * (and reported) before lookups stop. */
const REFRESH_AT = 0.8;
const FILE_PATTERN = /^dbip-country-lite-(\d{4}-\d{2})\.csv\.gz$/;
const MONTH_DIGITS = 2;

const monthKey = (time: number, monthsBack: number) => {
	const date = new Date(time);
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() - monthsBack);

	const month = `${date.getUTCMonth() + 1}`.padStart(MONTH_DIGITS, '0');

	return `${date.getUTCFullYear()}-${month}`;
};

/** IP→country using the free DB-IP "IP to Country Lite" database (CC BY
 *  4.0 — show "IP Geolocation by DB-IP" with a link to https://db-ip.com
 *  where you disclose it). Loads the newest cached copy, downloads a fresh
 *  one when it is missing or stale, and never blocks a lookup on the
 *  network. */
export const createDbIpCountryResolver = ({
	cacheDir,
	fetch: fetcher = fetch,
	now = Date.now,
	onError,
	refreshAfterMs = DEFAULT_REFRESH_DAYS * DAY_MS,
	timeoutMs = DEFAULT_TIMEOUT_MS
}: DbIpResolverOptions) => {
	let index: IpCountryIndex | null = null;
	let loadedAt = 0;
	let pending: Promise<void> | null = null;
	if (
		typeof cacheDir !== 'string' ||
		!cacheDir.trim() ||
		!Number.isSafeInteger(refreshAfterMs) ||
		refreshAfterMs <= 0 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs <= 0
	)
		throw TypeError(
			'Expected cacheDir and positive integer refreshAfterMs and timeoutMs'
		);
	let lastAttempt = -Infinity;
	let failuresInRow = 0;
	let lastFailureAt: number | null = null;
	let lastFailure: string | null = null;
	const failed = (error: unknown) => {
		failuresInRow += 1;
		lastFailureAt = now();
		lastFailure =
			error instanceof Error && error.name === 'TimeoutError'
				? 'The download timed out.'
				: error instanceof Error
					? error.message
					: 'It failed.';
		onError?.(error);
	};

	const load = async (path: string) => {
		const bytes = await readFile(path);
		const next = await buildIpCountryIndex(
			new TextDecoder().decode(gunzipSync(bytes))
		);
		if (next.size === 0) throw new Error(`Empty DB-IP database: ${path}`);
		index = next;
		loadedAt = Math.min(now(), (await stat(path)).mtimeMs);
	};
	const newestCached = async () => {
		const names = await readdir(cacheDir).catch(() => []);
		const newest = names
			.filter((name) => FILE_PATTERN.test(name))
			.sort()
			.at(NOT_FOUND);

		return newest ? join(cacheDir, newest) : null;
	};
	const fetchMonth = async (monthsBack: number) => {
		const name = `dbip-country-lite-${monthKey(now(), monthsBack)}.csv.gz`;
		const signal = AbortSignal.timeout(timeoutMs);
		const response = await fetcher(
			`https://download.db-ip.com/free/${name}`,
			{ signal }
		);
		if (!response.ok) return false;
		const path = join(cacheDir, name);
		// Write then rename so a second process sharing the cache never
		// reads a half-written file.
		const partial = `${path}.${pid}.partial`;
		const body = await response.arrayBuffer();
		await writeFile(partial, new Uint8Array(body));
		await rename(partial, path);
		await load(path);

		return true;
	};
	const download = async () => {
		await mkdir(cacheDir, { recursive: true });
		// The current month is published early in the month; fall back to
		// the previous one until it appears.
		if (await fetchMonth(0)) return;
		if (await fetchMonth(1)) return;
		throw new Error('No DB-IP country database is available to download.');
	};
	const refreshDue = () =>
		!index || now() - loadedAt > refreshAfterMs * REFRESH_AT;
	const refresh = async () => {
		lastAttempt = now();
		try {
			const cached = index ? null : await newestCached();
			if (cached) {
				try {
					await load(cached);
				} catch (error) {
					failed(error);
				}
			}
			if (refreshDue()) await download();
			if (index) failuresInRow = 0;
		} catch (error) {
			failed(error);
		}
	};
	const ensureFresh = () => {
		if (
			!refreshDue() ||
			pending ||
			now() - lastAttempt < Math.min(DAY_MS, refreshAfterMs)
		)
			return pending;
		pending = refresh().finally(() => {
			pending = null;
		});

		return pending;
	};

	return {
		/** Country for an address; null until a database has loaded. */
		lookup: (address: string | null | undefined) => {
			void ensureFresh();

			return address &&
				index &&
				now() >= loadedAt &&
				now() - loadedAt <= refreshAfterMs
				? index.lookup(address)
				: null;
		},
		/** Resolves once the first load (cache or download) settles. */
		ready: () => ensureFresh() ?? Promise.resolve(),
		/** What is loaded and how downloads are going. Never starts one. */
		status: (): DbIpResolverStatus => ({
			answering:
				index !== null &&
				now() >= loadedAt &&
				now() - loadedAt <= refreshAfterMs,
			failuresInRow,
			lastAttemptAt: Number.isFinite(lastAttempt) ? lastAttempt : null,
			lastFailure,
			lastFailureAt,
			loadedAt: index ? loadedAt : null,
			refreshAfterMs
		})
	};
};

export type RequestRegionOptions = ClientIpOptions & {
	/** Trusted edge country headers, checked before the IP lookup. */
	countryHeaders?: readonly string[];
	lookup?: (address: string | null) => string | null;
	rules?: ConsentRules;
	/** Browser zone if the client sent one (e.g. a cookie). */
	timeZone?: string | null;
};

/** Region and GPC for a request, for seeding the browser store during SSR
 *  so the right banner renders on first paint. */
export const resolveRequestRegion = (
	headers: HeaderSource,
	{
		countryHeaders = [],
		lookup,
		rules = DEFAULT_CONSENT_RULES,
		timeZone,
		...ipOptions
	}: RequestRegionOptions
) => {
	let country = countryFromHeaders(headers, countryHeaders);
	if (!country && lookup) {
		const ip = clientIpFromHeaders(headers, ipOptions);
		if (ip) country = lookup(ip);
	}

	return {
		...resolveRegion({ country, rules, timeZone }),
		gpc: readGpcHeader(headers)
	};
};
