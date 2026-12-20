import type { ConsentStore } from './store';

type Cleanup = () => void | Promise<void>;
export type ConsentGuardOptions<Category extends string> = {
	store: ConsentStore<Category>;
	category: NoInfer<Category>;
	/** Start only after permission. Respect abort during startup and return teardown. */
	start: (signal: AbortSignal) => Cleanup | Promise<Cleanup>;
	onError?: (phase: 'start' | 'cleanup') => void;
};

/** Serialize tracker lifetimes. Abort immediately, even while startup is pending.
 * A failed teardown blocks reactivation to prevent overlapping trackers. */
export function guardConsent<Category extends string>({
	store,
	category,
	start,
	onError
}: ConsentGuardOptions<Category>) {
	if (
		!Object.hasOwn(store.getState().choices, category) ||
		typeof start !== 'function'
	)
		throw TypeError('Invalid consent guard');
	let closed = false,
		blocked = false;
	let active: AbortController | undefined;
	let cleanup: Cleanup | undefined;
	let tail = Promise.resolve();
	function report(phase: 'start' | 'cleanup') {
		try {
			Promise.resolve(onError?.(phase)).catch(() => {});
		} catch {
			/* Error reporting cannot prevent withdrawal. */
		}
	}
	function withdraw() {
		const previous = active;
		if (!previous) return;
		active = undefined;
		// Queue teardown before abort so a synchronous re-grant cannot race it.
		tail = tail.then(async () => {
			const stop = cleanup;
			cleanup = undefined;
			if (!stop) return;
			try {
				await stop();
			} catch {
				blocked = true;
				report('cleanup');
			}
		});
		previous.abort();
	}
	function sync() {
		if (closed || blocked || store.getState().choices[category] !== true) {
			withdraw();
			return;
		}
		if (active) return;
		const session = new AbortController();
		active = session;
		tail = tail.then(async () => {
			if (
				blocked ||
				session.signal.aborted ||
				store.getState().choices[category] !== true
			)
				return;
			try {
				const stop = await start(session.signal);
				if (typeof stop !== 'function') {
					blocked = true;
					throw TypeError('Missing tracker cleanup');
				}
				cleanup = stop;
			} catch {
				const cancelled = session.signal.aborted;
				session.abort();
				if (!cancelled) report('start');
			}
		});
	}
	const unsubscribe = store.subscribe(sync);
	sync();
	async function settled() {
		let current;
		do {
			current = tail;
			await current;
		} while (current !== tail);
		if (blocked) throw Error('Consent tracker teardown unconfirmed');
	}
	return {
		settled,
		dispose() {
			closed = true;
			unsubscribe();
			withdraw();
			return settled();
		}
	};
}
