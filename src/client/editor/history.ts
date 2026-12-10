/**
 * Undo and redo over whole editor states. The editor records the state just
 * before a change (`record`); a drag or a slider records once when it starts
 * and `settle`s when it ends, so a gesture is one step, and a gesture that
 * ends where it began leaves no step behind.
 */
export class History<T> {
	private past: T[] = [];
	private future: T[] = [];

	constructor(
		/** A deep copy (states are mutated in place by the editor). */
		private readonly copy: (s: T) => T,
		/** Equal states give equal keys (a no-op change is dropped). */
		private readonly key: (s: T) => string,
		private readonly max = 100,
	) {}

	get canUndo(): boolean {
		return this.past.length > 0;
	}
	get canRedo(): boolean {
		return this.future.length > 0;
	}

	/** `before` is about to change: it becomes the undo step; redo is cleared. */
	record(before: T): void {
		this.past.push(this.copy(before));
		if (this.past.length > this.max) this.past.shift();
		this.future = [];
	}

	/** After a gesture: drop its step if `now` is where it started. */
	settle(now: T): void {
		const top = this.past[this.past.length - 1];
		if (top !== undefined && this.key(top) === this.key(now)) this.past.pop();
	}

	/** The state to go back to (null: nothing to undo); `now` becomes redo. */
	undo(now: T): T | null {
		const s = this.past.pop();
		if (s === undefined) return null;
		this.future.push(this.copy(now));
		return s;
	}

	/** The state to go forward to (null: nothing to redo); `now` becomes undo. */
	redo(now: T): T | null {
		const s = this.future.pop();
		if (s === undefined) return null;
		this.past.push(this.copy(now));
		return s;
	}

	clear(): void {
		this.past = [];
		this.future = [];
	}
}
