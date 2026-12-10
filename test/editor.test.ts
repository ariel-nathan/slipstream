import { describe, expect, test } from "bun:test";
import { History } from "../src/client/editor/history.ts";
import { QUICK_SHAPES } from "../src/client/editor/shapes.ts";
import {
	ALL_ENVIRONMENTS,
	buildSpec,
	type TrackSpec,
} from "../src/sim/index.ts";

describe("track editor", () => {
	test("every quick shape is a raceable track in every setting", () => {
		for (const shape of QUICK_SHAPES)
			for (const env of ALL_ENVIRONMENTS) {
				const spec: TrackSpec = {
					env,
					layout: "classic",
					night: false,
					hillSeed: 1,
					hills: 10,
					crests: 0,
					start: null,
					points: shape.points.map((p) => ({ ...p })),
					features: null,
				};
				const b = buildSpec(spec);
				expect(
					b.issues.map((i) => i.message),
					`${shape.id} in ${env}`,
				).toEqual([]);
			}
	});

	test("history: a gesture is one step, a no-op gesture none", () => {
		const h = new History<{ v: number }>(
			(s) => ({ ...s }),
			(s) => String(s.v),
		);
		const s = { v: 0 };
		// A drag from 0 through 1 to 2: one step.
		h.record(s);
		s.v = 1;
		s.v = 2;
		h.settle(s);
		// A drag that ends where it began leaves nothing.
		h.record(s);
		s.v = 5;
		s.v = 2;
		h.settle(s);
		const back = h.undo(s);
		expect(back?.v).toBe(0);
		expect(h.canUndo).toBe(false);
		const fwd = h.redo(back as { v: number });
		expect(fwd?.v).toBe(2);
		// A new change after an undo drops the redo branch.
		h.undo(fwd as { v: number });
		h.record({ v: 0 });
		expect(h.canRedo).toBe(false);
	});
});
