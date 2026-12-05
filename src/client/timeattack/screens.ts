/**
 * Daily Time Attack screens: the hub (medal targets, your best, the
 * leaderboard, Start / Race the next ghost up) and the results after a run
 * (time, medal, rank, percentile). Built like the other menus (ui/screens.ts)
 * so keyboard, gamepad and touch navigation work the same (ui/nav.ts).
 * Styles: ui/timeattack.css.
 */
import {
	MEDALS,
	type Medal,
	type MedalTimes,
	medalFor,
	type TimeBoard,
	type TimeEntry,
} from "../../net/time-attack.ts";
import { TICK_RATE } from "../../sim/index.ts";
import { formatTime, h, Text } from "../ui/dom.ts";
import { Screen } from "../ui/screens.ts";

const time = (ticks: number) => formatTime(ticks / TICK_RATE);

export const MEDAL_NAMES: Record<Medal, string> = {
	gold: "Gold",
	silver: "Silver",
	bronze: "Bronze",
};

function button(label: string, cls = "btn", primary = false) {
	return h(
		"button",
		{ class: cls, type: "button", "data-primary": primary },
		h("span", "btn-label", label),
	);
}

function setLabel(b: HTMLButtonElement, text: string): void {
	const l = b.querySelector(".btn-label");
	if (l) l.textContent = text;
}

/** "Top 4%" (at least 1 %). */
export function topPercent(p: number): string {
	return `Top ${Math.max(1, Math.ceil(p * 100))}%`;
}

/** Three medal targets; earned ones lit. */
class MedalRow {
	readonly el = h("div", "ta-medals");
	private items = new Map<Medal, { el: HTMLElement; t: Text }>();
	constructor() {
		for (const m of MEDALS) {
			const t = h("span", "ta-medal-time", "–:–");
			const el = h(
				"div",
				{ class: `ta-medal ta-${m}` },
				h("i", "ta-medal-dot"),
				h("span", "ta-medal-name", MEDAL_NAMES[m]),
				t,
			);
			this.items.set(m, { el, t: new Text(t) });
			this.el.append(el);
		}
	}
	set(medals: MedalTimes | null, best: number | null): void {
		const earned = medals && best !== null ? medalFor(best, medals) : null;
		const rank = earned ? MEDALS.indexOf(earned) : MEDALS.length;
		for (const [i, m] of MEDALS.entries()) {
			const it = this.items.get(m);
			if (!it) continue;
			it.t.set(medals ? time(medals[m]) : "–:–");
			it.el.classList.toggle("earned", i >= rank);
		}
	}
}

/** The board: top times, then yours if it's further down. */
class BoardView {
	readonly el = h("div", "ta-board");
	private list = h("div", "ta-board-list");
	private status = h("div", { class: "ta-board-status", role: "status" });
	private foot = h("div", "ta-board-foot");
	constructor() {
		this.el.append(
			h("div", "ta-board-head", h("span", "", "Leaderboard"), this.foot),
			this.list,
			this.status,
		);
	}
	setStatus(text: string): void {
		this.status.textContent = text;
		this.status.hidden = text === "";
	}
	set(board: TimeBoard | null): void {
		if (!board) {
			this.list.replaceChildren();
			this.foot.textContent = "";
			return;
		}
		const row = (e: TimeEntry) =>
			h(
				"div",
				{ class: `ta-row${e.you ? " me" : ""}` },
				h("span", "ta-rank", String(e.rank)),
				h("span", "ta-name", e.name),
				h("span", "num", time(e.ticks)),
			);
		const rows = board.top.map(row);
		if (board.you && !board.top.some((e) => e.you))
			rows.push(h("div", "ta-gap", "⋯"), row(board.you));
		this.list.replaceChildren(...rows);
		this.foot.textContent =
			board.you && board.percentile !== null
				? `You: ${board.you.rank} of ${board.total} · ${topPercent(board.percentile)}`
				: `${board.total} ${board.total === 1 ? "driver" : "drivers"} today`;
		if (board.total === 0) this.setStatus("No times yet today. Set the first!");
	}
}

/** The hub: open from the title's Daily time attack chip, or from results. */
export class TimeAttackScreen extends Screen {
	readonly start = button("Start", "btn btn-primary", true);
	readonly ladder = button("Race the next ghost up");
	readonly back = button("Back");
	private sub = h("div", "ta-sub");
	private medals = new MedalRow();
	private best = h("div", "ta-best");
	readonly board = new BoardView();

	constructor() {
		super("timeattack modal", "timeattack");
		this.el.append(
			h(
				"div",
				"panel panel-wide glass ta-panel",
				h("h2", "panel-title", "Daily Time Attack"),
				this.sub,
				this.medals.el,
				this.best,
				this.board.el,
				h(
					"div",
					{ class: "panel-foot", "data-row": "" },
					this.back,
					this.ladder,
					this.start,
				),
			),
		);
		this.ladder.hidden = true;
	}

	setTrack(name: string, day: string): void {
		this.sub.textContent = `${name} · ${day} · 3 laps, no bots, no items`;
	}

	setMedals(medals: MedalTimes | null, best: number | null): void {
		this.medals.set(medals, best);
		if (best === null)
			this.best.textContent = "No time on this device yet today";
		else {
			const m = medals ? medalFor(best, medals) : null;
			this.best.textContent = `Your best · ${time(best)}${m ? ` · ${MEDAL_NAMES[m]}` : ""}`;
		}
	}

	/** `ladder`: the ghost just ahead (null hides the button). */
	setLadder(ladder: TimeEntry | null): void {
		this.ladder.hidden = ladder === null;
		if (ladder)
			setLabel(this.ladder, `Race ${ladder.name} · ${time(ladder.ticks)}`);
	}

	setBusy(busy: boolean): void {
		this.start.disabled = busy;
		this.ladder.disabled = busy;
		setLabel(this.start, busy ? "Loading…" : "Start");
	}
}

export interface RunSummary {
	ticks: number;
	medal: Medal | null;
	improved: boolean;
	/** The next medal up and how far off it was (ticks), if any. */
	next: { medal: Medal; gap: number } | null;
}

export class TimeAttackResults extends Screen {
	readonly again = button("Race again", "btn btn-primary", true);
	readonly ladder = button("Race the next ghost up");
	readonly leaderboard = button("Leaderboard");
	readonly title = button("Title");
	private time = h("div", "ta-time");
	private medal = h("div", "ta-badge");
	private fresh = h("div", "res-note");
	private sub = h("div", "res-sub");
	private next = h("div", "ta-next");
	private status = h("div", { class: "ta-status", role: "status" });
	private rank = h("div", "ta-rank-line");

	constructor() {
		super("timeattack-results modal", "timeattack-results");
		this.el.append(
			h(
				"div",
				"panel panel-wide glass ta-panel",
				h(
					"div",
					"res-head",
					this.medal,
					h("div", "ta-head-text", this.time, this.sub),
					this.fresh,
				),
				this.next,
				this.rank,
				this.status,
				h(
					"div",
					{ class: "panel-foot", "data-row": "" },
					this.title,
					this.leaderboard,
					this.ladder,
					this.again,
				),
			),
		);
		this.ladder.hidden = true;
	}

	/** A run just ended (before it's verified): show what the HUD said. */
	begin(trackName: string): void {
		this.time.textContent = "…";
		this.medal.className = "ta-badge";
		this.medal.textContent = "";
		this.fresh.classList.remove("on", "fresh");
		this.sub.textContent = `Daily Time Attack · ${trackName}`;
		this.next.textContent = "";
		this.rank.textContent = "";
		this.setStatus("Checking the run…");
		this.ladder.hidden = true;
	}

	setRun(r: RunSummary): void {
		this.time.textContent = time(r.ticks);
		this.medal.className = `ta-badge${r.medal ? ` ta-${r.medal}` : ""}`;
		this.medal.textContent = r.medal ? MEDAL_NAMES[r.medal] : "No medal";
		this.fresh.textContent = r.improved ? "New best" : "";
		this.fresh.classList.toggle("on", r.improved);
		this.fresh.classList.toggle("fresh", r.improved);
		this.next.textContent = r.next
			? `${MEDAL_NAMES[r.next.medal]} was ${(r.next.gap / TICK_RATE).toFixed(3)} s away`
			: r.medal === "gold"
				? "Faster than the staff ghost"
				: "";
	}

	setBoard(board: TimeBoard | null): void {
		this.rank.textContent =
			board?.you && board.percentile !== null
				? `Rank ${board.you.rank} of ${board.total} · ${topPercent(board.percentile)}`
				: "";
	}

	setLadder(ladder: TimeEntry | null): void {
		this.ladder.hidden = ladder === null;
		if (ladder)
			setLabel(this.ladder, `Race ${ladder.name} · ${time(ladder.ticks)}`);
	}

	setStatus(text: string): void {
		this.status.textContent = text;
	}
}

/** Short-lived notes over the screen ("Top 10% today"). */
export class Toasts {
	readonly el = h("div", { class: "toasts ta-toasts", "aria-live": "polite" });
	show(text: string, cls = ""): void {
		const t = h("div", `toast glass ${cls}`, text);
		this.el.append(t);
		setTimeout(() => t.classList.add("out"), 4200);
		setTimeout(() => t.remove(), 4800);
	}
}
