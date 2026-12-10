// Scatter shapes are drawn per shape from one indexed buffer: indexing must
// keep every triangle as it was, and each shape's draw range must hold
// exactly that shape.
import { expect, test } from "bun:test";
import * as THREE from "three/webgpu";
import { indexed } from "../src/client/render/geom.ts";
import { LOOKS } from "../src/client/render/looks.ts";
import { scatterShapes, type Variant } from "../src/client/render/shapes.ts";

/** Per-vertex attribute values in drawing order (through the index if any). */
function expand(g: THREE.BufferGeometry, name: string, from = 0, n?: number) {
	const a = g.getAttribute(name);
	const count = n ?? (g.index ?? a).count;
	const out: number[] = [];
	for (let i = from; i < from + count; i++) {
		const v = g.index ? g.index.getX(i) : i;
		for (let c = 0; c < a.itemSize; c++)
			out.push(a.array[v * a.itemSize + c] as number);
	}
	return out;
}

test("indexing keeps every triangle and shares vertices", () => {
	const src = new THREE.IcosahedronGeometry(1, 2);
	expect(src.index).toBeNull();
	const out = indexed(src);
	expect(out.getAttribute("position").count).toBeLessThan(
		src.getAttribute("position").count / 2,
	);
	for (const name of ["position", "normal", "uv"]) {
		const a = expand(src, name);
		const b = expand(out, name);
		expect(b.length).toBe(a.length);
		for (let i = 0; i < a.length; i++)
			expect(Math.abs((b[i] as number) - (a[i] as number))).toBeLessThan(1e-5);
	}
});

test("each scatter shape's draw range covers its own triangles", () => {
	for (const look of Object.values(LOOKS)) {
		const shapes = scatterShapes(look);
		for (const g of [shapes.trees, shapes.small]) {
			const variants = g.userData.variants as Variant[];
			expect(variants.length).toBe(2);
			const [a, b] = variants as [Variant, Variant];
			expect(a.start).toBe(0);
			expect(b.start).toBe(a.count);
			expect(a.count + b.count).toBe(g.index?.count ?? -1);
			for (const v of variants) {
				expect(v.count % 3).toBe(0);
				// The range's vertices sit inside that shape's bounding sphere.
				const p = expand(g, "position", v.start, v.count);
				for (let i = 0; i < p.length; i += 3) {
					const d = new THREE.Vector3(p[i], p[i + 1], p[i + 2]).distanceTo(
						v.sphere.center,
					);
					expect(d).toBeLessThanOrEqual(v.sphere.radius + 1e-4);
				}
			}
		}
	}
});
